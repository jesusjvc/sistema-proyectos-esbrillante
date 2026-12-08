import 'dotenv/config'
import express from 'express'
import cookieParser from 'cookie-parser'
import cors from 'cors'

import authRouter from './routes/auth.js'
import proyectosRouter from './routes/proyectos.js'
import tareasRouter from './routes/tareas.js'
import miembrosRouter from './routes/miembros.js'
import integracionesWhatsAppRouter from './routes/integracionesWhatsApp.js'
import whatsappRouter from './routes/whatsapp.js'
import integracionesCorreoRouter from './routes/integracionesCorreo.js'
import clienteRouter from './routes/cliente.js'
import clientesRouter from './routes/clientes.js'
import incidenciasRouter from './routes/incidencias.js'
import mcpRouter from './routes/mcp.js'
import eventosRouter from './routes/eventos.js'
import notificacionesRouter from './routes/notificaciones.js'
import oauthRouter from './routes/oauth.js'
import wellKnownRouter from './routes/wellKnown.js'
import prototiposRouter from './routes/prototipos.js'
import prototiposPublicoRouter from './routes/prototiposPublico.js'
import plantillasRouter from './routes/plantillas.js'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
import { revisarRecordatoriosVencidos } from './lib/recordatorios.js'
import { sincronizarGoogleChat } from './lib/chatSync.js'
import { sincronizarPagosPerfex } from './lib/pagosPerfex.js'
import { openwaConfigurado } from './lib/openwa.js'
import { reconciliarWhatsApp, revisarSesionWhatsapp } from './lib/monitorWhatsapp.js'
import { iaConfigurada } from './lib/ia.js'
import { revisarStatusDiario } from './lib/coordinadorIA.js'

const app = express()
const PORT = process.env.PORT || 3001

// Necesario para que req.protocol refleje https (vía X-Forwarded-Proto) al
// correr detrás de un proxy — usado por las URLs absolutas de metadata OAuth.
app.set('trust proxy', 1)

// CLIENT_URL admite varios orígenes separados por coma — necesario mientras
// el sistema vive en más de un dominio (foco.esbrillante.mx y el dominio
// anterior en transición).
const origenesPermitidos = (process.env.CLIENT_URL || 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim())

// El widget de revisión corre en el dominio de prototipos y llama al host del
// API con la cookie de sesión. Ese origen se admite SOLO en las rutas del
// widget, nunca en el resto del API: el HTML de un prototipo es arbitrario y,
// con CORS abierto, podría leer proyectos/clientes como el staff con sesión.
// Va antes del cors global porque ese responde el preflight y corta la cadena.
const origenesRevision = [...origenesPermitidos]
if (process.env.PROTOTIPOS_PUBLIC_URL) origenesRevision.push(new URL(process.env.PROTOTIPOS_PUBLIC_URL).origin)
app.use(
  ['/api/anotaciones', '/api/prototipos/yo', '/p/:slug/finalizar-revision'],
  cors({ origin: origenesRevision, credentials: true }),
)

app.use(cors({
  origin: origenesPermitidos,
  credentials: true,
}))
// El cuerpo crudo se conserva para validar firmas HMAC de webhooks (OpenWA
// firma los bytes exactos que envía, no el JSON re-serializado).
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf } }))
app.use(express.urlencoded({ extended: true }))
app.use(cookieParser())

app.use('/api/auth', authRouter)
app.use('/api/proyectos', proyectosRouter)
app.use('/api/plantillas', plantillasRouter)
app.use('/api/miembros', miembrosRouter)
app.use('/api/prototipos', prototiposRouter)
// Sin prefijo a propósito: replica /p/:slug y /api/anotaciones/* del servicio
// viejo (esbrillante-pages-mcp) tal cual — públicas, el cliente externo sin
// cuenta las sigue usando igual, y el equipo con sesión de Foco activa queda
// identificado solo (ver resolverIdentidadRevisor).
app.use(prototiposPublicoRouter)
app.use('/resources', express.static(path.join(__dirname, '../resources')))
app.use('/api/cliente', clienteRouter)
app.use('/api/clientes', clientesRouter)
app.use('/api/incidencias', incidenciasRouter)
app.use('/api/integraciones/whatsapp', integracionesWhatsAppRouter)
app.use('/api/whatsapp', whatsappRouter)
app.use('/api/integraciones/correo', integracionesCorreoRouter)
app.use('/mcp', mcpRouter)
app.use('/api/eventos', eventosRouter)
app.use('/api/notificaciones', notificacionesRouter)
app.use('/oauth', oauthRouter)
app.use('/.well-known', wellKnownRouter)

app.get('/api/health', (req, res) => res.json({ ok: true }))

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'El archivo supera el límite de 20 MB' })
  console.error(err)
  res.status(500).json({ error: 'Error interno' })
})

app.listen(PORT, () => console.log(`Server running on port ${PORT}`))

// Recordatorios de tareas de cliente vencidas: revisa cada hora y una vez al
// arrancar. No debe tumbar el server si falla (Mailjet caído, etc).
revisarRecordatoriosVencidos().catch((err) => console.error('Error revisando recordatorios:', err))
setInterval(() => {
  revisarRecordatoriosVencidos().catch((err) => console.error('Error revisando recordatorios:', err))
}, 60 * 60 * 1000)

// Google Chat: sincroniza cada hora los mensajes nuevos de los espacios
// registrados en la Info clave de proyectos activos (canal 'google-chat').
// Idempotente (cursor por createTime en la BD) y no tumba el server si falla.
sincronizarGoogleChat().catch((err) => console.error('Error sincronizando Google Chat:', err))
setInterval(() => {
  sincronizarGoogleChat().catch((err) => console.error('Error sincronizando Google Chat:', err))
}, 60 * 60 * 1000)

// Pagos: revisa cada hora en Perfex las facturas ligadas a proyectos que aún
// no están pagadas; un anticipo o fase pagada se confirma sola.
sincronizarPagosPerfex().catch((err) => console.error('Error sincronizando pagos de Perfex:', err))
setInterval(() => {
  sincronizarPagosPerfex().catch((err) => console.error('Error sincronizando pagos de Perfex:', err))
}, 60 * 60 * 1000)

// WhatsApp vía OpenWA en línea (solo si OPENWA_URL/OPENWA_API_KEY están
// puestas): la sesión se revisa cada 5 min (alerta si se cae) y cada 15 min
// se reconcilia lo que el webhook no haya entregado.
if (openwaConfigurado()) {
  const revisarYReconciliar = () => revisarSesionWhatsapp()
    .catch((err) => console.error('Error revisando la sesión de WhatsApp:', err))
    .then(() => reconciliarWhatsApp())
    .catch((err) => console.error('Error reconciliando WhatsApp:', err))
  revisarYReconciliar()
  setInterval(() => {
    revisarSesionWhatsapp().catch((err) => console.error('Error revisando la sesión de WhatsApp:', err))
  }, 5 * 60 * 1000)
  setInterval(() => {
    reconciliarWhatsApp().catch((err) => console.error('Error reconciliando WhatsApp:', err))
  }, 15 * 60 * 1000)
}

// Status diario con IA: a partir de las 8:00 (hora de Ciudad de México)
// resume los proyectos activos con mensajes nuevos de WhatsApp y deja
// sugerencias. Se revisa cada 15 min; el día queda marcado en la BD, así que
// corre una sola vez aunque el server se reinicie.
if (iaConfigurada()) {
  revisarStatusDiario().catch((err) => console.error('Error en el status diario con IA:', err))
  setInterval(() => {
    revisarStatusDiario().catch((err) => console.error('Error en el status diario con IA:', err))
  }, 15 * 60 * 1000)
}
