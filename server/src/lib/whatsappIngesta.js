// Ingesta única de mensajes de grupos de WhatsApp — la usan el endpoint del
// puente local (POST /api/integraciones/whatsapp/mensajes), el webhook de
// OpenWA y la reconciliación periódica. Los grupos rastreados viven en Info
// clave de cada proyecto: infoClave.grupos[] con { nombre, etiqueta, nota,
// canal, idWhatsapp? } (+ la última actividad que escribe esta ingesta); un proyecto puede
// tener varios. infoClave.grupoWhatsapp (string único) es la forma legada y
// sigue leyéndose.

import prisma from './prisma.js'
import { emitirCambio } from './eventos.js'
import { normalizarNombre, normalizarTelefono } from './clienteMatching.js'

export const DIAS_RETENCION = 7
export const AUTOR_EQUIPO = 'Equipo (WhatsApp)'

export function grupoNormalizado(valor) {
  return String(valor || '').trim().toLowerCase()
}

export function gruposDe(proyecto) {
  const ic = proyecto.proyecto?.infoClave || {}
  const propios = (ic.grupos || [])
    .filter((g) => g && typeof g.nombre === 'string' && g.nombre.trim())
    .map((g) => ({
      nombre: g.nombre.trim(),
      etiqueta: (g.etiqueta || '').trim(),
      nota: (g.nota || '').trim(),
      canal: g.canal === 'google-chat' ? 'google-chat' : 'whatsapp',
      idWhatsapp: typeof g.idWhatsapp === 'string' && g.idWhatsapp ? g.idWhatsapp : null,
    }))
  if (propios.length) return propios
  const legado = typeof ic.grupoWhatsapp === 'string' ? ic.grupoWhatsapp.trim() : ''
  return legado ? [{ nombre: legado, etiqueta: '', nota: '', canal: 'whatsapp', idWhatsapp: null }] : []
}

// Con id de WhatsApp en ambos lados manda el id (el grupo pudo renombrarse en
// WhatsApp, o dos grupos pueden llamarse igual); si falta en alguno, el nombre.
export function grupoCoincide(grupo, nombreGrupo, idGrupo = null) {
  if (grupo.idWhatsapp && idGrupo) return grupo.idWhatsapp === idGrupo
  return grupoNormalizado(grupo.nombre) === grupoNormalizado(nombreGrupo)
}

// Entrada cruda de infoClave.grupos[] (con la actividad guardada) de un grupo.
export function entradaGrupo(proyecto, nombreGrupo) {
  const grupos = proyecto.proyecto?.infoClave?.grupos || []
  return grupos.find((g) => g && grupoNormalizado(g.nombre) === grupoNormalizado(nombreGrupo)) || null
}

export function proyectosActivos() {
  return prisma.proyecto.findMany({ where: { status: 'activo' }, include: { clienteRef: true } })
}

// El id que OpenWA da a un mensaje puede venir serializado
// ("false_<chat>@g.us_<clave>") o solo como la clave; el sufijo es lo estable.
export function claveMensaje(id) {
  const texto = String(id || '').trim()
  return texto ? texto.split('_').pop().slice(0, 120) : null
}

function contactosCliente(proyecto) {
  const c = proyecto.cliente || {}
  const ref = proyecto.clienteRef || {}
  return [
    { nombre: c.contactoNombre, whatsapp: c.whatsapp },
    { nombre: ref.contactoNombre, whatsapp: ref.whatsapp },
    ...(Array.isArray(c.participantes) ? c.participantes : []),
  ]
    .map((p) => ({ nombre: normalizarNombre(p?.nombre), tel: normalizarTelefono(String(p?.whatsapp || '')) }))
    .filter((p) => p.nombre || p.tel)
}

const primerNombre = (n) => (n || '').split(' ')[0]

// 'equipo' | 'cliente' | 'desconocido'. Señales fuertes primero (mensaje
// enviado desde la sesión propia, teléfono), luego nombre completo y al final
// el primer nombre solo si apunta a un único lado (los pushName de WhatsApp
// suelen ser solo el nombre de pila).
export function clasificarAutor({ autor, telefono, saliente }, proyecto, nombresEquipo = [], telefonoSesion = null, telefonosEquipo = []) {
  if (saliente) return 'equipo'
  const nAutor = normalizarNombre(autor)
  if (nAutor && nAutor === normalizarNombre(AUTOR_EQUIPO)) return 'equipo'

  const tel = normalizarTelefono(String(telefono || ''))
  const delEquipo = [telefonoSesion, ...telefonosEquipo].map((t) => normalizarTelefono(String(t || ''))).filter(Boolean)
  if (tel && delEquipo.includes(tel)) return 'equipo'
  const cliente = contactosCliente(proyecto)
  if (tel && cliente.some((c) => c.tel === tel)) return 'cliente'
  if (!nAutor) return tel ? 'cliente' : 'desconocido'

  const equipo = nombresEquipo.map(normalizarNombre).filter(Boolean)
  if (cliente.some((c) => c.nombre === nAutor)) return 'cliente'
  if (equipo.includes(nAutor)) return 'equipo'

  const pila = primerNombre(nAutor)
  const esCliente = cliente.some((c) => primerNombre(c.nombre) === pila)
  const esEquipo = equipo.some((n) => primerNombre(n) === pila)
  if (esCliente !== esEquipo) return esCliente ? 'cliente' : 'equipo'
  // Los grupos son del proyecto: quien tiene teléfono y no es del equipo está
  // del lado del cliente aunque no esté dado de alta (p. ej. un intermediario).
  return tel && !esEquipo ? 'cliente' : 'desconocido'
}

export async function equipoDeFoco() {
  const usuarios = await prisma.user.findMany({ where: { activo: true }, select: { nombre: true, whatsapp: true } })
  return { nombres: usuarios.map((u) => u.nombre), telefonos: usuarios.map((u) => u.whatsapp).filter(Boolean) }
}

// Guarda en infoClave.grupos[] la última actividad del grupo — persiste más
// allá de la retención de 7 días de los mensajes. Solo avanza, nunca retrocede.
// Corre en cada mensaje: con la fila bloqueada se relee y se escribe en la
// misma transacción, para no pisar un cambio que un usuario guardó en el
// proyecto (Info clave, fechas, fases) entre la lectura y la escritura.
async function actualizarActividad(proyectoId, nombreRegistrado, clasificados) {
  if (!clasificados.length) return
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "proyectos" WHERE id = ${proyectoId} FOR UPDATE`
    const fresco = await tx.proyecto.findUnique({ where: { id: proyectoId } })
    if (fresco) await escribirActividad(tx, fresco, nombreRegistrado, clasificados)
  })
}

async function escribirActividad(tx, fresco, nombreRegistrado, clasificados) {
  const proyectoId = fresco.id
  const infoClave = { ...(fresco.proyecto?.infoClave || {}) }
  let grupos = Array.isArray(infoClave.grupos) ? [...infoClave.grupos] : []
  let idx = grupos.findIndex((g) => g && grupoNormalizado(g.nombre) === grupoNormalizado(nombreRegistrado))
  if (idx < 0) {
    // Forma legada (solo grupoWhatsapp): se promueve a grupos[] para poder
    // guardar la actividad; gruposDe lee lo mismo de ambas formas.
    if (grupos.length || grupoNormalizado(infoClave.grupoWhatsapp) !== grupoNormalizado(nombreRegistrado)) return
    grupos = [{ nombre: nombreRegistrado, etiqueta: '', nota: '', canal: 'whatsapp' }]
    idx = 0
  }

  const entrada = { ...grupos[idx] }
  const masNuevo = (lista) => lista.reduce((a, b) => (!a || b.fecha > a.fecha ? b : a), null)
  const mayor = (actual, fecha) => (fecha && (!actual || fecha > new Date(actual)) ? fecha.toISOString() : actual || null)

  const ultimo = masNuevo(clasificados)
  let cambio = false
  const previo = entrada.ultimoMensajeEn ? new Date(entrada.ultimoMensajeEn) : null
  // El mismo último mensaje vuelve a llegar con el autor ya resuelto (antes
  // solo traía el id interno de WhatsApp): se corrige autor y lado.
  const corregido = previo && ultimo.fecha.getTime() === previo.getTime()
    && (ultimo.autor !== entrada.ultimoAutor || ultimo.lado !== entrada.ultimoLado)
  if (!previo || ultimo.fecha > previo || corregido) {
    entrada.ultimoMensajeEn = ultimo.fecha.toISOString()
    entrada.ultimoAutor = ultimo.autor
    entrada.ultimoLado = ultimo.lado
    cambio = true
  }
  const ultCliente = masNuevo(clasificados.filter((m) => m.lado === 'cliente'))?.fecha
  const ultEquipo = masNuevo(clasificados.filter((m) => m.lado === 'equipo'))?.fecha
  const nuevoCliente = mayor(entrada.ultimoClienteEn, ultCliente)
  const nuevoEquipo = mayor(entrada.ultimoEquipoEn, ultEquipo)
  if (nuevoCliente !== (entrada.ultimoClienteEn || null)) { entrada.ultimoClienteEn = nuevoCliente; cambio = true }
  if (nuevoEquipo !== (entrada.ultimoEquipoEn || null)) { entrada.ultimoEquipoEn = nuevoEquipo; cambio = true }
  if (!cambio) return

  grupos[idx] = entrada
  infoClave.grupos = grupos
  await tx.proyecto.update({ where: { id: proyectoId }, data: { proyecto: { ...fresco.proyecto, infoClave } } })
}

// mensajes: [{ autor, texto, fecha, idExterno?, telefono?, saliente? }];
// idGrupo (chat id @g.us), cuando quien llama lo conoce, permite ubicar el
// grupo aunque se haya renombrado en WhatsApp.
// Devuelve { guardados, descartados, duplicados, proyectos, purgados } o, si
// ningún proyecto activo rastrea el grupo, { sinDestino: true }.
export async function ingerirMensajes(nombreGrupo, mensajes, { proyectos, telefonoSesion = null, idGrupo = null } = {}) {
  const lista = proyectos || (await proyectosActivos())
  const destinos = lista.flatMap((p) =>
    gruposDe(p)
      .filter((g) => g.canal === 'whatsapp' && grupoCoincide(g, nombreGrupo, idGrupo))
      .map((g) => ({ proyecto: p, nombreRegistrado: g.nombre })),
  )
  if (!destinos.length) return { sinDestino: true }

  const validos = []
  let descartados = 0
  for (const m of mensajes) {
    const texto = String(m?.texto || '').trim().slice(0, 4000)
    const fecha = m?.fecha ? new Date(m.fecha) : null
    if (!texto || !fecha || Number.isNaN(fecha.getTime())) {
      descartados++
      continue
    }
    validos.push({
      texto,
      fecha,
      autor: String(m.autor || 'Desconocido').trim().slice(0, 120) || 'Desconocido',
      idExterno: m.idExterno ? String(m.idExterno).slice(0, 120) : null,
      telefono: m.telefono || null,
      saliente: !!m.saliente,
    })
  }
  if (!validos.length) return { guardados: 0, descartados, duplicados: 0, proyectos: destinos.map((d) => d.proyecto.slug), purgados: 0 }

  // Duplicados: el mismo mensaje puede llegar por webhook, reconciliación y
  // el puente local (este último sin id) — se reconoce por id de WhatsApp o
  // por (segundo del mensaje, texto).
  const fechas = validos.map((m) => m.fecha.getTime())
  const existentes = await prisma.mensajeWhatsApp.findMany({
    where: {
      proyectoId: { in: destinos.map((d) => d.proyecto.id) },
      fechaMensaje: { gte: new Date(Math.min(...fechas) - 1000), lte: new Date(Math.max(...fechas) + 1000) },
    },
    select: { proyectoId: true, grupo: true, idExterno: true, fechaMensaje: true, texto: true },
  })
  const clave = (proyectoId, fecha, texto) => `${proyectoId}|${Math.floor(fecha.getTime() / 1000)}|${texto}`
  const vistosId = new Set(existentes.filter((e) => e.idExterno).map((e) => `${e.proyectoId}|${e.idExterno}`))
  const vistosTexto = new Set(existentes.map((e) => clave(e.proyectoId, e.fechaMensaje, e.texto)))

  const equipo = await equipoDeFoco()
  const filas = []
  let duplicados = 0
  for (const { proyecto, nombreRegistrado } of destinos) {
    const clasificados = []
    for (const m of validos) {
      const lado = clasificarAutor(m, proyecto, equipo.nombres, telefonoSesion, equipo.telefonos)
      clasificados.push({ ...m, lado })
      const kTexto = clave(proyecto.id, m.fecha, m.texto)
      if ((m.idExterno && vistosId.has(`${proyecto.id}|${m.idExterno}`)) || vistosTexto.has(kTexto)) {
        duplicados++
        continue
      }
      vistosTexto.add(kTexto)
      if (m.idExterno) vistosId.add(`${proyecto.id}|${m.idExterno}`)
      filas.push({ proyectoId: proyecto.id, grupo: nombreRegistrado, autor: m.autor, texto: m.texto, fechaMensaje: m.fecha, idExterno: m.idExterno })
    }
    await actualizarActividad(proyecto.id, nombreRegistrado, clasificados)
  }

  const guardados = filas.length ? await prisma.mensajeWhatsApp.createMany({ data: filas, skipDuplicates: true }) : { count: 0 }
  if (guardados.count) for (const { proyecto } of destinos) emitirCambio(proyecto.id)

  // Retención: borrar lo anterior a la ventana — barato y auto-mantenido en
  // cada ingest (no depende de un job aparte).
  const limite = new Date(Date.now() - DIAS_RETENCION * 24 * 3600_000)
  const purgados = await prisma.mensajeWhatsApp.deleteMany({ where: { creadoEn: { lt: limite } } })

  return {
    guardados: guardados.count,
    descartados,
    duplicados: duplicados + (filas.length - guardados.count),
    proyectos: destinos.map(({ proyecto }) => proyecto.slug),
    purgados: purgados.count,
  }
}

// Nota interna "Alerta automática" en los proyectos afectados — sin
// proyectoIds, todos los activos con al menos un grupo de WhatsApp.
export async function registrarAlertaWhatsApp(texto, { proyectoIds, usuario = 'Puente WhatsApp (automático)' } = {}) {
  let proyectos
  if (Array.isArray(proyectoIds) && proyectoIds.length) {
    proyectos = await prisma.proyecto.findMany({ where: { id: { in: proyectoIds } } })
  } else {
    const activos = await prisma.proyecto.findMany({ where: { status: 'activo' } })
    proyectos = activos.filter((p) => gruposDe(p).some((g) => g.canal === 'whatsapp'))
  }
  if (!proyectos.length) return []

  await prisma.logEntry.createMany({
    data: proyectos.map((p) => ({
      proyectoId: p.id,
      usuario,
      accion: 'Alerta automática',
      detalle: texto.slice(0, 2000),
    })),
  })
  for (const p of proyectos) emitirCambio(p.id)
  return proyectos.map((p) => p.slug)
}
