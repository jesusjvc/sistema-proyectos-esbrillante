import { Router } from 'express'
import prisma from '../lib/prisma.js'
import { requireAuthOrApiKey } from '../middleware/auth.js'
import { gruposDe, ingerirMensajes, registrarAlertaWhatsApp } from '../lib/whatsappIngesta.js'
import { firmaWebhookValida, procesarEventoWebhook } from '../lib/monitorWhatsapp.js'

const router = Router()

// Integración de WhatsApp. /grupos, /mensajes y /alerta los consume el puente
// local (whatsapp-bridge/) con la misma API key del MCP — siguen vivos
// mientras el puente conviva con OpenWA en línea. /webhook lo llama OpenWA
// directo (firmado con OPENWA_WEBHOOK_SECRET). La ingesta y las alertas
// viven en lib/whatsappIngesta.js.

// GET /api/integraciones/whatsapp/grupos — qué grupos rastrear (el puente
// lo consulta al arrancar y cada hora para recoger altas/cambios).
router.get('/grupos', requireAuthOrApiKey, async (req, res) => {
  try {
    const proyectos = await prisma.proyecto.findMany({ where: { status: 'activo' } })
    const grupos = proyectos.flatMap((p) =>
      gruposDe(p)
        .filter((g) => g.canal === 'whatsapp')
        .map((g) => ({
          proyectoId: p.id,
          slug: p.slug,
          cliente: p.cliente?.nombreComercial || p.slug,
          grupo: g.nombre,
          ...(g.etiqueta ? { etiqueta: g.etiqueta } : {}),
          ...(g.nota ? { nota: g.nota } : {}),
        })),
    )
    res.json(grupos)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/integraciones/whatsapp/mensajes — lote de mensajes de UN grupo:
// { grupo, mensajes: [{ autor, texto, fecha }] }. Asigna a los proyectos que
// rastrean ese grupo (sin importar mayúsculas), ignora los que ya llegaron
// por OpenWA y purga lo que pasa de la retención — el resumen diario
// (NotaProyecto) y la última actividad del grupo es lo que queda permanente.
router.post('/mensajes', requireAuthOrApiKey, async (req, res) => {
  const { grupo, mensajes } = req.body
  const nombreGrupo = typeof grupo === 'string' ? grupo.trim() : ''
  if (!nombreGrupo) return res.status(400).json({ error: 'Falta el grupo' })
  if (!Array.isArray(mensajes) || !mensajes.length) return res.status(400).json({ error: 'mensajes debe ser una lista con contenido' })
  if (mensajes.length > 2000) return res.status(400).json({ error: 'Demasiados mensajes en un solo lote (máx. 2000)' })

  try {
    const resultado = await ingerirMensajes(nombreGrupo, mensajes)
    if (resultado.sinDestino) {
      return res.status(404).json({ error: `Ningún proyecto activo tiene el grupo de WhatsApp "${nombreGrupo}" — revísalo en la Info clave del proyecto` })
    }
    res.json({ ok: true, ...resultado })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/integraciones/whatsapp/alerta — el puente la llama cuando detecta
// la sesión de OpenWA desconectada, para dejar constancia visible en el
// panel admin. Mismo mecanismo que la tool MCP nota_interna (logEntry +
// emitirCambio), no un modelo nuevo.
// { motivo: string, proyectoIds?: string[] } — sin proyectoIds, afecta a
// todos los proyectos activos con al menos un grupo de WhatsApp (mismo
// filtro que GET /grupos).
router.post('/alerta', requireAuthOrApiKey, async (req, res) => {
  const { motivo, proyectoIds } = req.body
  const texto = typeof motivo === 'string' ? motivo.trim() : ''
  if (!texto) return res.status(400).json({ error: 'Falta el motivo' })

  try {
    const proyectos = await registrarAlertaWhatsApp(texto, { proyectoIds })
    if (!proyectos.length) {
      return res.status(404).json({ error: 'No hay proyectos afectados para registrar la alerta' })
    }
    res.json({ ok: true, proyectos })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/integraciones/whatsapp/webhook — eventos de OpenWA (mensajes de
// grupos rastreados y cambios de la sesión). Sin sesión ni API key: la
// autenticidad la da la firma HMAC del cuerpo crudo. Un error interno
// responde 500 para que OpenWA reintente; la reconciliación cubre el resto.
router.post('/webhook', async (req, res) => {
  if (!process.env.OPENWA_WEBHOOK_SECRET) return res.status(503).json({ error: 'Webhook de OpenWA no configurado' })
  if (!firmaWebhookValida(req.rawBody, req.get('X-OpenWA-Signature'))) return res.status(401).json({ error: 'Firma inválida' })
  try {
    const resultado = await procesarEventoWebhook(req.body || {})
    res.json({ ok: true, ...resultado })
  } catch (err) {
    console.error('Error procesando webhook de OpenWA:', err)
    res.status(500).json({ error: 'Error interno' })
  }
})

export { gruposDe }
export default router
