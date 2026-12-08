// Foco ↔ OpenWA en línea: webhook de mensajes, reconciliación periódica,
// vigilancia de la sesión (alerta si se cae) y los datos del monitor de
// grupos. Todo es de mejor esfuerzo — si OpenWA falla, se registra y el
// server sigue.

import crypto from 'node:crypto'
import prisma from './prisma.js'
import {
  openwaConfigurado, urlOpenwa, obtenerSesion, sesionConectada, listarChats, infoGrupo, mensajesRecientes, contactoDe,
} from './openwa.js'
import {
  AUTOR_EQUIPO, DIAS_RETENCION, claveMensaje, clasificarAutor, entradaGrupo, gruposDe, grupoNormalizado,
  ingerirMensajes, proyectosActivos, registrarAlertaWhatsApp,
} from './whatsappIngesta.js'
import { enviarGoogleChat } from './googleChat.js'
import { crearNotificacion } from './notificacionesHelper.js'

const CLAVE_ESTADO = 'whatsapp.sesion'
const HORAS_REALERTA = 6
// Una sola revisión fallida puede ser un parpadeo de red o un reinicio de
// OpenWA; se alerta cuando la caída se confirma en la siguiente.
const FALLOS_PARA_ALERTAR = 2
const HORAS_SIN_SINCRONIZAR = 48

// ── Firma del webhook

export function firmaWebhookValida(cuerpoCrudo, firma) {
  const secreto = process.env.OPENWA_WEBHOOK_SECRET
  if (!secreto || !cuerpoCrudo || typeof firma !== 'string') return false
  const esperada = `sha256=${crypto.createHmac('sha256', secreto).update(cuerpoCrudo).digest('hex')}`
  const a = Buffer.from(firma.trim())
  const b = Buffer.from(esperada)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// ── Estado persistente de la sesión (sobrevive reinicios para el enfriamiento)

export async function leerEstadoSesion() {
  const fila = await prisma.configSistema.findUnique({ where: { clave: CLAVE_ESTADO } })
  return fila?.valor || null
}

async function guardarEstadoSesion(valor) {
  await prisma.configSistema.upsert({
    where: { clave: CLAVE_ESTADO },
    create: { clave: CLAVE_ESTADO, valor },
    update: { valor },
  })
}

// ── Nombres de chat (el webhook trae solo el chatId)

let cacheChats = { en: 0, porId: new Map(), porNombre: new Map() }
const TTL_CHATS_MS = 10 * 60_000

function guardarCacheChats(chats) {
  const grupos = chats.filter((c) => String(c.id || '').endsWith('@g.us') && (c.name || '').trim())
  cacheChats = {
    en: Date.now(),
    porId: new Map(grupos.map((c) => [c.id, c.name.trim()])),
    porNombre: new Map(grupos.map((c) => [grupoNormalizado(c.name), c.id])),
  }
}

async function nombreDeChat(chatId) {
  const vigente = Date.now() - cacheChats.en < TTL_CHATS_MS
  if (vigente && cacheChats.porId.has(chatId)) return cacheChats.porId.get(chatId)
  // Un grupo nuevo o renombrado no está en el caché: se refresca, pero no
  // más de una vez por minuto aunque lleguen muchos mensajes de grupos no
  // rastreados.
  if (!vigente || Date.now() - cacheChats.en > 60_000) guardarCacheChats(await listarChats())
  return cacheChats.porId.get(chatId) || null
}

export function _reiniciarCacheChats() {
  cacheChats = { en: 0, porId: new Map(), porNombre: new Map() }
}

const telefonoDeJid = (jid) => (/@c\.us$|@s\.whatsapp\.net$/.test(String(jid || '')) ? String(jid).split('@')[0] : null)
const aFecha = (ts) => new Date(Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts))

// El autor llega como id interno (@lid) sin teléfono y a veces sin nombre: se
// resuelve con OpenWA. Si la consulta falla se queda lo que traía el mensaje.
async function resolverAutor(jid, autor, telefono) {
  if (!String(jid || '').endsWith('@lid')) return { autor, telefono }
  try {
    const c = await contactoDe(jid)
    return { autor: c.nombre || autor, telefono: telefono || c.telefono }
  } catch {
    return { autor, telefono }
  }
}

async function telefonoSesion() {
  return (await leerEstadoSesion())?.telefono || null
}

// ── Webhook

export async function procesarEventoWebhook(payload) {
  const evento = String(payload.event || '')
  if (evento.startsWith('session.')) {
    const estado = await revisarSesionWhatsapp()
    return { evento, sesion: estado?.estado || null }
  }
  if (evento !== 'message.received' && evento !== 'message.sent') return { evento, ignorado: true }

  const d = payload.data || {}
  const saliente = evento === 'message.sent' || !!d.fromMe
  const chatId = d.chatId || (saliente ? d.to : d.from)
  const texto = String(d.body || '').trim()
  if (!String(chatId || '').endsWith('@g.us') || !texto || !d.timestamp) return { evento, ignorado: true }

  const nombre = await nombreDeChat(chatId)
  if (!nombre) return { evento, ignorado: true }

  const quien = saliente
    ? { autor: AUTOR_EQUIPO, telefono: null }
    : await resolverAutor(
      d.author,
      d.contact?.pushName || d.contact?.name || d.author || 'Desconocido',
      d.senderPhone || telefonoDeJid(d.author) || d.contact?.number || null,
    )
  const resultado = await ingerirMensajes(nombre, [{
    ...quien,
    texto,
    fecha: aFecha(d.timestamp),
    idExterno: claveMensaje(d.id),
    saliente,
  }], { telefonoSesion: await telefonoSesion(), idGrupo: chatId })
  if (resultado.sinDestino) return { evento, ignorado: true }
  return { evento, guardados: resultado.guardados, duplicados: resultado.duplicados }
}

// ── Reconciliación: trae lo que el webhook no entregó (caídas, reintentos
// agotados, Foco reiniciando).

export async function reconciliarWhatsApp() {
  if (!openwaConfigurado()) return { saltado: 'OpenWA no configurado' }
  const estado = await leerEstadoSesion()
  if (estado?.estado === 'desconectado') return { saltado: 'Sesión de WhatsApp desconectada' }

  const proyectos = await proyectosActivos()
  // Con el id de WhatsApp guardado se ubica el chat aunque lo hayan
  // renombrado en WhatsApp; sin él, por nombre como siempre.
  const grupos = [...new Map(
    proyectos.flatMap((p) => gruposDe(p).filter((g) => g.canal === 'whatsapp').map((g) => [g.idWhatsapp || grupoNormalizado(g.nombre), g])),
  ).values()]
  if (!grupos.length) return { sincronizados: 0, grupos: 0 }

  guardarCacheChats(await listarChats())
  const tel = estado?.telefono || null
  const piso = new Date(Date.now() - DIAS_RETENCION * 24 * 3600_000)
  let guardados = 0
  const detalles = []
  for (const { nombre, idWhatsapp, ultimoLado, ultimoAutor } of grupos) {
    try {
      const chatId = idWhatsapp || cacheChats.porNombre.get(grupoNormalizado(nombre))
      if (!chatId) {
        detalles.push(`"${nombre}": no aparece en la sesión`)
        continue
      }
      const corregidos = await corregirAutoresLid(nombre)
      const ultimo = await prisma.mensajeWhatsApp.findFirst({
        where: { grupo: { equals: nombre, mode: 'insensitive' } },
        orderBy: { fechaMensaje: 'desc' },
        select: { fechaMensaje: true },
      })
      // Margen de 15 min hacia atrás: los duplicados se descartan en la
      // ingesta. Si la actividad guardada no supo de qué lado era el autor, se
      // relee toda la retención para recalcularla con los autores resueltos.
      const recalcular = corregidos || ultimoLado === 'desconocido' || String(ultimoAutor || '').endsWith('@lid')
      const desde = ultimo && !recalcular ? new Date(Math.max(ultimo.fechaMensaje.getTime() - 15 * 60_000, piso.getTime())) : piso

      const nombresPorId = {}
      try {
        for (const p of (await infoGrupo(chatId)).participants || []) if (p.name) nombresPorId[p.id] = p.name
      } catch {
        // Sin participantes los autores caen al pushName o al id crudo.
      }

      const crudos = (await mensajesRecientes(chatId, { desde }))
        .filter((m) => (m.body || '').trim() && m.timestamp)
        .filter((m) => ['incoming', 'outgoing'].includes(String(m.direction || '').toLowerCase()))
      const mensajes = []
      for (const m of crudos) {
        const saliente = String(m.direction).toLowerCase() === 'outgoing'
        const quien = saliente
          ? { autor: AUTOR_EQUIPO, telefono: null }
          : await resolverAutor(
            m.author,
            m.contact?.pushName || m.chatName || nombresPorId[m.author] || m.author || 'Desconocido',
            telefonoDeJid(m.author) || telefonoDeJid(m.from),
          )
        mensajes.push({ ...quien, texto: m.body, fecha: aFecha(m.timestamp), idExterno: claveMensaje(m.waMessageId), saliente })
      }
      if (!mensajes.length) continue
      const r = await ingerirMensajes(nombre, mensajes, { proyectos, telefonoSesion: tel, idGrupo: chatId })
      guardados += r.guardados || 0
      if (r.guardados) detalles.push(`"${nombre}": ${r.guardados} nuevo(s)`)
    } catch (err) {
      console.error(`[whatsapp-sync] Error con "${nombre}":`, err.message)
      detalles.push(`"${nombre}": error (${err.message.slice(0, 80)})`)
    }
  }
  return { sincronizados: guardados, grupos: grupos.length, detalles: detalles.join(' · ') }
}

// Mensajes guardados antes de resolver los @lid quedaron con el id interno
// como autor: se reemplaza por el nombre del contacto. Regresa cuántos cambió.
async function corregirAutoresLid(grupo) {
  const filas = await prisma.mensajeWhatsApp.findMany({
    where: { grupo: { equals: grupo, mode: 'insensitive' }, autor: { endsWith: '@lid' } },
    distinct: ['autor'],
    select: { autor: true },
  })
  let cambiados = 0
  for (const { autor } of filas) {
    const { autor: nombre } = await resolverAutor(autor, autor, null)
    if (nombre === autor) continue
    const r = await prisma.mensajeWhatsApp.updateMany({ where: { grupo: { equals: grupo, mode: 'insensitive' }, autor }, data: { autor: nombre } })
    cambiados += r.count
  }
  return cambiados
}

// ── Vigilancia de la sesión

async function idsAdmins() {
  const admins = await prisma.user.findMany({ where: { rol: 'ADMIN', activo: true }, select: { id: true } })
  return admins.map((a) => a.id)
}

function comoReconectar(sesionId) {
  const url = urlOpenwa()
  return `Para reconectar: abre el dashboard de OpenWA (${url}) y escanea el QR desde WhatsApp → Dispositivos vinculados, `
    + `o pide un código de emparejamiento sin QR con POST ${url}/api/sessions/${sesionId || '<sesion>'}/pairing-code (con el número del teléfono) `
    + 'y captúralo en WhatsApp → Dispositivos vinculados → Vincular con número de teléfono.'
}

async function avisar(textoChat, textoCampana) {
  await enviarGoogleChat(textoChat)
  try {
    await crearNotificacion({ destinatarioIds: await idsAdmins(), tipo: 'whatsapp_sesion', mensaje: textoCampana })
  } catch (err) {
    console.error('No se pudo notificar en Foco la sesión de WhatsApp:', err.message)
  }
}

async function alertarCaida(estado, primera) {
  const desde = new Date(estado.desde).toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })
  const titulo = primera ? '⚠️ WhatsApp (OpenWA) desconectado' : '⚠️ WhatsApp (OpenWA) sigue desconectado'
  const detalle = `${titulo} desde ${desde} — los grupos de los proyectos dejaron de sincronizar mensajes. Motivo: ${estado.mensaje}`
  await avisar(`*${titulo}*\n${detalle}\n${comoReconectar(estado.sesionId)}`, `${detalle}. ${comoReconectar(estado.sesionId)}`)
  try {
    await registrarAlertaWhatsApp(`${detalle}`, { usuario: 'Monitor WhatsApp (automático)' })
  } catch (err) {
    console.error('No se pudo registrar la alerta de WhatsApp en los proyectos:', err.message)
  }
}

let revisionEnCurso = null

// Revisa la sesión de OpenWA y alerta en la transición a caída (confirmada),
// luego como mucho cada HORAS_REALERTA mientras siga caída, y una sola vez al
// recuperarse.
export function revisarSesionWhatsapp({ ahora = new Date() } = {}) {
  if (!openwaConfigurado()) return Promise.resolve(null)
  if (!revisionEnCurso) {
    revisionEnCurso = revisar(ahora).finally(() => { revisionEnCurso = null })
  }
  return revisionEnCurso
}

async function revisar(ahora) {
  const previo = (await leerEstadoSesion()) || {}
  let sesion = null
  let mensaje
  try {
    sesion = await obtenerSesion()
    if (!sesion) mensaje = process.env.OPENWA_SESION ? `No existe la sesión "${process.env.OPENWA_SESION}" en OpenWA` : 'OpenWA no tiene sesiones'
    else if (!sesionConectada(sesion)) mensaje = `La sesión "${sesion.name || sesion.id}" está en estado "${sesion.status || 'desconocido'}"${sesion.lastError ? ` (${sesion.lastError})` : ''}`
  } catch (err) {
    mensaje = err.message
  }

  const iso = ahora.toISOString()
  const base = {
    estadoOpenwa: sesion?.status || null,
    sesionId: sesion?.id || sesion?.name || previo.sesionId || null,
    telefono: sesion?.phone || previo.telefono || null,
    ultimaRevision: iso,
  }

  if (!mensaje) {
    const estado = {
      ...base,
      estado: 'conectado',
      desde: previo.estado === 'conectado' ? previo.desde : iso,
      mensaje: `Sesión "${sesion.name || sesion.id}" conectada`,
      fallosSeguidos: 0,
      alertaActiva: false,
      ultimaAlerta: null,
    }
    await guardarEstadoSesion(estado)
    if (previo.alertaActiva) {
      const texto = `✅ WhatsApp (OpenWA) reconectado — la sincronización de los grupos sigue normal (estuvo caído desde ${new Date(previo.desde).toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })}).`
      await avisar(texto, texto)
    }
    return estado
  }

  const estado = {
    ...base,
    estado: 'desconectado',
    desde: previo.estado === 'desconectado' ? previo.desde : iso,
    mensaje,
    fallosSeguidos: (previo.estado === 'desconectado' ? previo.fallosSeguidos || 0 : 0) + 1,
    alertaActiva: !!previo.alertaActiva,
    ultimaAlerta: previo.ultimaAlerta || null,
  }
  let alerta = null
  if (!estado.alertaActiva && estado.fallosSeguidos >= FALLOS_PARA_ALERTAR) alerta = 'primera'
  else if (estado.alertaActiva && (!estado.ultimaAlerta || ahora - new Date(estado.ultimaAlerta) >= HORAS_REALERTA * 3600_000)) alerta = 'repetida'
  if (alerta) {
    estado.alertaActiva = true
    estado.ultimaAlerta = iso
  }
  // Se guarda antes de avisar: si el aviso tarda o falla, la siguiente
  // revisión no repite la alerta.
  await guardarEstadoSesion(estado)
  if (alerta) await alertarCaida(estado, alerta === 'primera')
  return estado
}

// ── Monitor de grupos (GET /api/whatsapp/monitor y tool MCP)

function esperandoDe(lado) {
  if (lado === 'cliente') return 'equipo'
  if (lado === 'equipo') return 'cliente'
  return null
}

export function actividadDeGrupo(proyecto, nombreGrupo, ahora = Date.now()) {
  const e = entradaGrupo(proyecto, nombreGrupo) || {}
  const ultimoMensajeEn = e.ultimoMensajeEn || null
  const ultimoLado = ultimoMensajeEn ? (e.ultimoLado || 'desconocido') : null
  const esperando = ultimoMensajeEn ? esperandoDe(ultimoLado) : null
  const horas = ultimoMensajeEn ? (ahora - new Date(ultimoMensajeEn).getTime()) / 3600_000 : null
  return {
    ultimoMensajeEn,
    ultimoAutor: e.ultimoAutor || null,
    ultimoLado,
    ultimoClienteEn: e.ultimoClienteEn || null,
    ultimoEquipoEn: e.ultimoEquipoEn || null,
    esperando,
    horasEsperando: esperando ? Math.round(horas * 10) / 10 : null,
    sincronizacion: !ultimoMensajeEn ? 'sin_dato' : horas <= HORAS_SIN_SINCRONIZAR ? 'ok' : 'revisar',
  }
}

// Grupos cuya actividad aún no se guardó (ej. mensajes de antes de este
// cambio) se completan con el último mensaje retenido, clasificado al vuelo.
async function completarDesdeMensajes(proyecto, nombreGrupo, actividad, nombresEquipo, telSesion) {
  if (actividad.ultimoMensajeEn) return actividad
  const m = await prisma.mensajeWhatsApp.findFirst({
    where: { proyectoId: proyecto.id, grupo: { equals: nombreGrupo, mode: 'insensitive' } },
    orderBy: { fechaMensaje: 'desc' },
  })
  if (!m) return actividad
  const lado = clasificarAutor({ autor: m.autor }, proyecto, nombresEquipo, telSesion)
  const horas = (Date.now() - m.fechaMensaje.getTime()) / 3600_000
  const esperando = esperandoDe(lado)
  return {
    ...actividad,
    ultimoMensajeEn: m.fechaMensaje.toISOString(),
    ultimoAutor: m.autor,
    ultimoLado: lado,
    ...(lado === 'cliente' ? { ultimoClienteEn: m.fechaMensaje.toISOString() } : {}),
    ...(lado === 'equipo' ? { ultimoEquipoEn: m.fechaMensaje.toISOString() } : {}),
    esperando,
    horasEsperando: esperando ? Math.round(horas * 10) / 10 : null,
    sincronizacion: horas <= HORAS_SIN_SINCRONIZAR ? 'ok' : 'revisar',
  }
}

export async function datosMonitor({ slug } = {}) {
  const estado = await leerEstadoSesion()
  const sesion = {
    configurada: openwaConfigurado(),
    estado: estado?.estado || null,
    desde: estado?.desde || null,
    ultimaRevision: estado?.ultimaRevision || null,
    mensaje: estado?.mensaje || null,
  }

  let proyectos = await proyectosActivos()
  if (slug) proyectos = proyectos.filter((p) => p.slug === slug || p.id === slug)
  const nombresEquipo = (await prisma.user.findMany({ where: { activo: true }, select: { nombre: true } })).map((u) => u.nombre)
  const ahora = Date.now()
  const grupos = []
  for (const p of proyectos) {
    for (const g of gruposDe(p).filter((x) => x.canal === 'whatsapp')) {
      const actividad = await completarDesdeMensajes(p, g.nombre, actividadDeGrupo(p, g.nombre, ahora), nombresEquipo, estado?.telefono)
      grupos.push({
        proyectoSlug: p.slug,
        proyectoNombre: p.proyecto?.nombre || p.cliente?.nombreComercial || p.slug,
        grupo: g.nombre,
        ...(g.etiqueta ? { etiqueta: g.etiqueta } : {}),
        ...actividad,
      })
    }
  }
  return { sesion, grupos }
}
