// Cliente de la API de OpenWA (gateway de WhatsApp). Todas las llamadas
// llevan timeout y, si fallan, lanzan un Error con `.status` (0 = no hubo
// respuesta) — quien llama decide; nunca debe tumbar el flujo principal.

const TIMEOUT_MS = 15_000
const ESTADOS_CONECTADOS = ['ready', 'connected']

function config() {
  return {
    url: (process.env.OPENWA_URL || '').trim().replace(/\/$/, ''),
    llave: (process.env.OPENWA_API_KEY || '').trim(),
    sesion: (process.env.OPENWA_SESION || '').trim(),
  }
}

// La instancia en línea está detrás de Caddy con autenticación básica, además
// de la llave propia de OpenWA: se mandan las dos cuando hay usuario.
function autenticacionProxy() {
  const usuario = process.env.OPENWA_BASIC_USER
  if (!usuario) return {}
  const clave = process.env.OPENWA_BASIC_PASS || ''
  return { Authorization: `Basic ${Buffer.from(`${usuario}:${clave}`).toString('base64')}` }
}

export function openwaConfigurado() {
  const { url, llave } = config()
  return !!(url && llave)
}

export function urlOpenwa() {
  return config().url
}

function errorOpenwa(mensaje, status = 0) {
  const err = new Error(mensaje)
  err.status = status
  return err
}

async function llamar(ruta, { method = 'GET', body } = {}) {
  const { url, llave } = config()
  if (!url || !llave) throw errorOpenwa('OpenWA no configurado (faltan OPENWA_URL / OPENWA_API_KEY)', 0)
  let res
  try {
    res = await fetch(`${url}/api${ruta}`, {
      method,
      headers: { 'X-API-Key': llave, ...autenticacionProxy(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw errorOpenwa(`OpenWA no responde: ${err.name === 'TimeoutError' ? 'tiempo agotado' : err.message}`, 0)
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw errorOpenwa(`OpenWA ${res.status} en ${ruta.split('?')[0]}: ${data.message || data.error || res.statusText}`, res.status)
  return data
}

const lista = (data, ...claves) => (Array.isArray(data) ? data : claves.map((k) => data?.[k]).find(Array.isArray) || [])

export function sesionConectada(sesion) {
  return !!sesion && ESTADOS_CONECTADOS.includes(String(sesion.status || '').toLowerCase())
}

// Sesión a usar: la de OPENWA_SESION (por id o nombre) o, sin ella, la
// primera conectada / la primera que haya. Regresa null si no existe.
export async function obtenerSesion() {
  const { sesion } = config()
  const sesiones = lista(await llamar('/sessions'), 'sessions', 'data')
  if (sesion) return sesiones.find((s) => s.id === sesion || s.name === sesion) || null
  return sesiones.find(sesionConectada) || sesiones[0] || null
}

async function idSesion() {
  const s = await obtenerSesion()
  if (!s) throw errorOpenwa('OpenWA no tiene la sesión configurada', 404)
  return s.id || s.name
}

export async function listarChats() {
  const id = await idSesion()
  return lista(await llamar(`/sessions/${encodeURIComponent(id)}/chats`), 'chats', 'data')
}

export async function listarGrupos() {
  return (await listarChats()).filter((c) => c.isGroup || c.kind === 'group' || String(c.id || '').endsWith('@g.us'))
}

export async function infoGrupo(chatId) {
  const id = await idSesion()
  return llamar(`/sessions/${encodeURIComponent(id)}/groups/${encodeURIComponent(chatId)}`)
}

// Mensajes de un chat, del más nuevo al más viejo. `desde` (Date) acota por
// hora del mensaje, no por hora de ingesta.
export async function mensajesRecientes(chatId, { desde, limite = 500 } = {}) {
  const id = await idSesion()
  const params = new URLSearchParams({ chatId, limit: String(limite), inlineMedia: 'false' })
  if (desde) params.set('since', String(desde.getTime()))
  const data = await llamar(`/sessions/${encodeURIComponent(id)}/messages?${params}`)
  return lista(data, 'messages', 'data')
}

export async function enviarTexto(chatId, texto) {
  const id = await idSesion()
  return llamar(`/sessions/${encodeURIComponent(id)}/messages/send-text`, { method: 'POST', body: { chatId, text: texto } })
}

// OpenWA firma cada entrega con HMAC-SHA256 del cuerpo usando `secreto`
// (cabecera X-OpenWA-Signature: sha256=<hex>).
export async function registrarWebhook(url, secreto) {
  const id = await idSesion()
  const ruta = `/sessions/${encodeURIComponent(id)}/webhooks`
  const existentes = lista(await llamar(ruta), 'webhooks', 'data')
  const previo = existentes.find((w) => w.url === url)
  const body = {
    url,
    events: ['message.received', 'message.sent', 'session.status', 'session.disconnected'],
    secret: secreto,
    retryCount: 3,
  }
  if (previo) return { ...(await llamar(`${ruta}/${encodeURIComponent(previo.id)}`, { method: 'PUT', body })), actualizado: true }
  return { ...(await llamar(ruta, { method: 'POST', body })), actualizado: false }
}

// Teléfono para WhatsApp: solo dígitos con lada de país. Un número de 10
// dígitos se toma como de México (52) y el prefijo móvil viejo 521 se quita,
// porque WhatsApp ya identifica esas cuentas como 52 + 10 dígitos. null si no
// parece un teléfono.
export function telefonoWhatsapp(valor) {
  let d = String(valor ?? '').replace(/\D/g, '')
  if (d.length === 10) d = `52${d}`
  if (d.length === 13 && d.startsWith('521')) d = `52${d.slice(3)}`
  return d.length >= 11 && d.length <= 15 ? d : null
}

// WhatsApp identifica a muchos participantes con un id interno (@lid) en vez
// de su teléfono; OpenWA lo traduce al contacto con nombre y número. Se guarda
// en memoria porque cada mensaje de grupo lo vuelve a necesitar.
const cacheContactos = new Map()
const TTL_CONTACTO_MS = 24 * 3600_000

export async function contactoDe(jid) {
  const previo = cacheContactos.get(jid)
  if (previo && Date.now() - previo.en < TTL_CONTACTO_MS) return previo.contacto
  const id = await idSesion()
  const c = await llamar(`/sessions/${encodeURIComponent(id)}/contacts/${encodeURIComponent(jid)}`)
  const contacto = { nombre: String(c?.name || c?.pushName || '').trim() || null, telefono: telefonoWhatsapp(c?.number) }
  cacheContactos.set(jid, { en: Date.now(), contacto })
  return contacto
}

export async function gruposDeSesion() {
  const id = await idSesion()
  return lista(await llamar(`/sessions/${encodeURIComponent(id)}/groups`), 'groups', 'data')
}

// Crea el grupo en WhatsApp: el cliente ve el grupo y a quién se agregó, así
// que quien llama ya debe tener la confirmación explícita.
export async function crearGrupo(nombre, telefonos) {
  const id = await idSesion()
  const participantes = await Promise.all(telefonos.map((t) => idWhatsappDe(id, t)))
  return llamar(`/sessions/${encodeURIComponent(id)}/groups`, {
    method: 'POST',
    body: { name: nombre, participants: participantes },
  })
}

// Foco guarda 52 + 10 dígitos, pero muchas cuentas de México siguen
// registradas en WhatsApp como 521…: se pregunta el id real para que el
// participante sí se agregue. Si la consulta falla se usa el número tal cual.
async function idWhatsappDe(sesion, telefono) {
  try {
    const r = await llamar(`/sessions/${encodeURIComponent(sesion)}/contacts/check/${encodeURIComponent(telefono)}`)
    return r?.whatsappId || `${telefono}@c.us`
  } catch {
    return `${telefono}@c.us`
  }
}
