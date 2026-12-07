import { Router } from 'express'
import prisma from '../lib/prisma.js'
import { requireAdmin } from '../middleware/auth.js'
import { datosMonitor, leerEstadoSesion, reconciliarWhatsApp, revisarSesionWhatsapp } from '../lib/monitorWhatsapp.js'
import { crearGrupo, gruposDeSesion, openwaConfigurado, registrarWebhook, telefonoWhatsapp } from '../lib/openwa.js'
import { grupoNormalizado } from '../lib/whatsappIngesta.js'
import { logEntry } from '../lib/logEntry.js'
import { emitirCambio } from '../lib/eventos.js'

const router = Router()

// Personas del equipo que entran por defecto a los grupos que se crean desde
// Foco (por primer nombre, debe haber un solo miembro activo con ese nombre).
const EQUIPO_POR_DEFECTO = ['Melisa', 'Mario']

function errorGrupo(mensaje, status) {
  const err = new Error(mensaje)
  err.status = status
  return err
}

const sinAcentos = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase()

function proyectoPorSlug(slug) {
  const s = String(slug || '').trim()
  if (!s) return null
  return prisma.proyecto.findFirst({ where: { OR: [{ slug: s }, { id: s }] }, include: { clienteRef: true } })
}

function gruposWhatsappDe(proyecto) {
  const ic = proyecto.proyecto?.infoClave || {}
  const grupos = (Array.isArray(ic.grupos) ? ic.grupos : []).filter((g) => g?.nombre && g.canal !== 'google-chat')
  if (grupos.length || (Array.isArray(ic.grupos) && ic.grupos.length)) return grupos
  return ic.grupoWhatsapp ? [{ nombre: ic.grupoWhatsapp }] : []
}

export function nombreSugeridoGrupo(proyecto) {
  const cliente = (proyecto.clienteRef?.nombreComercial || proyecto.cliente?.nombreComercial || '').trim()
  const nombre = (proyecto.proyecto?.nombre || '').trim()
  const texto = cliente && nombre && sinAcentos(cliente) !== sinAcentos(nombre) ? `${cliente} · ${nombre}` : cliente || nombre
  return texto.slice(0, 100)
}

// Propuesta de participantes: contacto del cliente, sus participantes y el
// equipo por defecto. Sin teléfono se listan igual (para avisar que falta)
// pero sin seleccionar.
export async function sugerenciaGrupo(proyecto) {
  const c = proyecto.cliente || {}
  const ref = proyecto.clienteRef || {}
  const participantes = []
  const vistos = new Set()
  const agregar = (nombre, telefonoCrudo, origen) => {
    const n = String(nombre || '').trim()
    const telefono = telefonoWhatsapp(telefonoCrudo)
    const clave = telefono || `nombre:${sinAcentos(n)}`
    if ((!n && !telefono) || vistos.has(clave)) return
    vistos.add(clave)
    participantes.push({ nombre: n || `+${telefono}`, telefono, origen, seleccionado: !!telefono })
  }

  agregar(c.contactoPrincipal || c.contactoNombre || ref.contactoNombre || c.nombreComercial, c.whatsapp || ref.whatsapp, 'cliente')
  const extras = [
    ...(Array.isArray(c.participantes) ? c.participantes : []),
    ...(Array.isArray(ref.participantes) ? ref.participantes : []),
  ]
  for (const p of extras) agregar(p?.nombre, p?.whatsapp, 'participante')

  const activos = await prisma.user.findMany({ where: { activo: true }, select: { nombre: true, whatsapp: true } })
  for (const buscado of EQUIPO_POR_DEFECTO) {
    const coincidencias = activos.filter((u) => sinAcentos(u.nombre).split(/\s+/)[0] === sinAcentos(buscado))
    if (coincidencias.length === 1) agregar(coincidencias[0].nombre, coincidencias[0].whatsapp, 'equipo')
  }
  return { nombre: nombreSugeridoGrupo(proyecto), participantes }
}

// Grupos de la sesión de WhatsApp, con el proyecto de Foco que ya rastrea cada
// uno (por id de WhatsApp si se guardó, si no por nombre).
export async function gruposDisponibles() {
  const grupos = await gruposDeSesion()
  const proyectos = await prisma.proyecto.findMany({ select: { slug: true, status: true, proyecto: true } })
  const porId = new Map()
  const porNombre = new Map()
  // Los activos al final para que ganen si dos proyectos rastrean el mismo grupo.
  for (const p of proyectos.sort((a, b) => (a.status === 'activo') - (b.status === 'activo'))) {
    const vinculo = { slug: p.slug, nombre: p.proyecto?.nombre || p.slug }
    for (const g of gruposWhatsappDe(p)) {
      if (g.idWhatsapp) porId.set(g.idWhatsapp, vinculo)
      else porNombre.set(grupoNormalizado(g.nombre), vinculo)
    }
  }
  return grupos
    .filter((g) => g?.id)
    .map((g) => ({
      id: g.id,
      nombre: g.name || g.subject || g.id,
      participantes: g.participantsCount ?? g.participants?.length ?? null,
      vinculadoA: porId.get(g.id) || porNombre.get(grupoNormalizado(g.name)) || null,
    }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { sensitivity: 'base' }))
}

// Crea el grupo en WhatsApp y lo vincula al proyecto. Lanza errores con
// .status (400/404/409 validación, 503 sin OpenWA, 502 si OpenWA falla).
export async function crearGrupoParaProyecto({ slug, nombre, participantes, usuario }) {
  const nombreLimpio = String(nombre || '').trim()
  if (!nombreLimpio) throw errorGrupo('Falta el nombre del grupo', 400)
  if (nombreLimpio.length > 100) throw errorGrupo('El nombre del grupo admite máximo 100 caracteres', 400)
  if (!Array.isArray(participantes) || !participantes.length) throw errorGrupo('Agrega al menos un participante', 400)
  const telefonos = []
  for (const crudo of participantes) {
    const tel = telefonoWhatsapp(typeof crudo === 'object' && crudo ? crudo.telefono : crudo)
    if (!tel) throw errorGrupo(`Teléfono inválido: "${typeof crudo === 'object' ? crudo?.telefono ?? '' : crudo}" — usa 10 dígitos o el número con lada de país`, 400)
    if (!telefonos.includes(tel)) telefonos.push(tel)
  }

  const proyecto = await proyectoPorSlug(slug)
  if (!proyecto) throw errorGrupo('Proyecto no encontrado', 404)
  const repetido = (p) => gruposWhatsappDe(p).some((g) => grupoNormalizado(g.nombre) === grupoNormalizado(nombreLimpio))
  if (repetido(proyecto)) throw errorGrupo(`El proyecto ya tiene un grupo llamado "${nombreLimpio}"`, 409)
  if (!openwaConfigurado()) throw errorGrupo('OpenWA no configurado (faltan OPENWA_URL / OPENWA_API_KEY)', 503)

  // El número de la sesión crea el grupo y queda dentro solo; WhatsApp no
  // acepta agregarlo además como participante.
  const telSesion = telefonoWhatsapp((await leerEstadoSesion().catch(() => null))?.telefono)
  const aAgregar = telefonos.filter((t) => t !== telSesion)
  if (!aAgregar.length) throw errorGrupo('Agrega al menos un participante además del número conectado a OpenWA', 400)

  let creado
  try {
    creado = await crearGrupo(nombreLimpio, aAgregar)
  } catch (err) {
    throw errorGrupo(`No se pudo crear el grupo en WhatsApp: ${err.message}`, 502)
  }
  const idWhatsapp = creado?.id || creado?.groupId || creado?.gid || null
  const nombreFinal = String(creado?.name || nombreLimpio).trim().slice(0, 200)

  // El grupo ya existe en WhatsApp: desde aquí no se rechaza, se vincula
  // releyendo con la fila bloqueada para no pisar cambios concurrentes.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "proyectos" WHERE id = ${proyecto.id} FOR UPDATE`
    const fresco = await tx.proyecto.findUnique({ where: { id: proyecto.id } })
    const infoClave = { ...(fresco.proyecto?.infoClave || {}) }
    let grupos = Array.isArray(infoClave.grupos) ? [...infoClave.grupos] : []
    if (!grupos.length && infoClave.grupoWhatsapp) grupos = [{ nombre: infoClave.grupoWhatsapp, etiqueta: '', nota: '', canal: 'whatsapp' }]
    const idx = grupos.findIndex((g) => g && g.canal !== 'google-chat' && grupoNormalizado(g.nombre) === grupoNormalizado(nombreFinal) && !g.idWhatsapp)
    const entrada = { nombre: nombreFinal, etiqueta: 'Cliente', nota: '', canal: 'whatsapp', ...(idWhatsapp ? { idWhatsapp } : {}) }
    if (idx >= 0) grupos[idx] = { ...grupos[idx], ...(idWhatsapp ? { idWhatsapp } : {}) }
    else grupos.push(entrada)
    infoClave.grupos = grupos
    infoClave.grupoWhatsapp = grupos[0]?.nombre || null
    await tx.proyecto.update({ where: { id: proyecto.id }, data: { proyecto: { ...fresco.proyecto, infoClave } } })
  })

  await logEntry(proyecto.id, usuario || 'Sistema', 'Grupo de WhatsApp creado', `"${nombreFinal}" con ${aAgregar.length} participante(s)`)
  emitirCambio(proyecto.id)
  return { slug: proyecto.slug, nombre: nombreFinal, idWhatsapp, participantes: aAgregar }
}

// GET /api/whatsapp/grupos-disponibles — grupos de la sesión para elegir uno
// existente en vez de escribir el nombre a mano.
router.get('/grupos-disponibles', requireAdmin, async (req, res) => {
  if (!openwaConfigurado()) return res.status(503).json({ error: 'OpenWA no configurado' })
  try {
    res.json({ grupos: await gruposDisponibles() })
  } catch (err) {
    console.error('Error listando grupos de OpenWA:', err.message)
    res.status(502).json({ error: err.message })
  }
})

// GET /api/whatsapp/crear-grupo/sugerencia?slug= — nombre y participantes
// propuestos para la vista previa (nada se crea aquí).
router.get('/crear-grupo/sugerencia', requireAdmin, async (req, res) => {
  try {
    const proyecto = await proyectoPorSlug(req.query.slug)
    if (!proyecto) return res.status(404).json({ error: 'Proyecto no encontrado' })
    res.json(await sugerenciaGrupo(proyecto))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/whatsapp/crear-grupo — { slug, nombre, participantes: [telefono] }.
// Crea el grupo en WhatsApp (el cliente lo ve de inmediato) y lo vincula.
router.post('/crear-grupo', requireAdmin, async (req, res) => {
  const { slug, nombre, participantes } = req.body || {}
  try {
    res.status(201).json(await crearGrupoParaProyecto({ slug, nombre, participantes, usuario: req.user.nombre }))
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// GET /api/whatsapp/monitor — estado de la sesión de OpenWA y última
// actividad por grupo (quién habló al último y a quién le toca responder).
router.get('/monitor', requireAdmin, async (req, res) => {
  try {
    res.json(await datosMonitor())
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/whatsapp/webhook/registrar — alta (o actualización) del webhook
// de Foco en OpenWA, firmado con OPENWA_WEBHOOK_SECRET. Se corre una vez al
// poner OpenWA en línea; body opcional { url } para otro dominio.
router.post('/webhook/registrar', requireAdmin, async (req, res) => {
  if (!openwaConfigurado()) return res.status(400).json({ error: 'OpenWA no configurado (faltan OPENWA_URL / OPENWA_API_KEY)' })
  const secreto = process.env.OPENWA_WEBHOOK_SECRET || ''
  if (secreto.length < 16) return res.status(400).json({ error: 'OPENWA_WEBHOOK_SECRET debe tener al menos 16 caracteres' })
  const url = typeof req.body?.url === 'string' && req.body.url.trim()
    ? req.body.url.trim()
    : 'https://api-proyectos.esbrillante.mx/api/integraciones/whatsapp/webhook'
  try {
    const webhook = await registrarWebhook(url, secreto)
    res.json({ ok: true, id: webhook.id, url: webhook.url, events: webhook.events, actualizado: webhook.actualizado })
  } catch (err) {
    console.error('Error registrando el webhook en OpenWA:', err.message)
    res.status(502).json({ error: err.message })
  }
})

// POST /api/whatsapp/sincronizar — revisa la sesión y reconcilia ya, sin
// esperar al timer (útil justo después de reconectar).
router.post('/sincronizar', requireAdmin, async (req, res) => {
  if (!openwaConfigurado()) return res.status(400).json({ error: 'OpenWA no configurado (faltan OPENWA_URL / OPENWA_API_KEY)' })
  try {
    const sesion = await revisarSesionWhatsapp()
    const reconciliacion = await reconciliarWhatsApp()
    res.json({ ok: true, sesion: { estado: sesion?.estado, mensaje: sesion?.mensaje }, reconciliacion })
  } catch (err) {
    console.error(err)
    res.status(502).json({ error: err.message })
  }
})

export default router
