import { Router } from 'express'
import { requireAdmin } from '../middleware/auth.js'
import { datosMonitor, reconciliarWhatsApp, revisarSesionWhatsapp } from '../lib/monitorWhatsapp.js'
import { openwaConfigurado, registrarWebhook } from '../lib/openwa.js'

const router = Router()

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
