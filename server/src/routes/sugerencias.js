import { Router } from 'express'
import prisma from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { usuarioCoordinaProyecto } from '../lib/permisos.js'
import { listarSugerencias, aplicarSugerencia, descartarSugerencia } from '../lib/coordinadorIA.js'

const router = Router({ mergeParams: true })

// Sugerencias del coordinador IA de un proyecto. Cualquiera del equipo las
// ve en el tab Status; aplicarlas o descartarlas es de un admin o de quien
// coordina el proyecto, igual que cambiar su equipo.

async function proyectoDe(req, res, { soloQuienCoordina = false } = {}) {
  const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
  if (!p) {
    res.status(404).json({ error: 'Proyecto no encontrado' })
    return null
  }
  if (soloQuienCoordina && req.user.rol !== 'ADMIN' && !usuarioCoordinaProyecto(p.equipo, req.user.id)) {
    res.status(403).json({ error: 'Solo un admin o quien coordina el proyecto puede resolver sugerencias' })
    return null
  }
  return p
}

function responderError(res, err, generico) {
  if (err.status) return res.status(err.status).json({ error: err.message })
  console.error(err)
  return res.status(500).json({ error: generico })
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const p = await proyectoDe(req, res)
    if (!p) return
    res.json(await listarSugerencias(p))
  } catch (err) {
    responderError(res, err, 'Error interno')
  }
})

// Body opcional según el tipo: { accion: 'preguntar' | 'completar' } para
// confirmar_completada, { titulo, detalle } para crear tareas, { texto } para
// el mensaje al grupo — lo que la persona haya editado antes de aplicar.
router.post('/:id/aplicar', requireAuth, async (req, res) => {
  try {
    const p = await proyectoDe(req, res, { soloQuienCoordina: true })
    if (!p) return
    const { accion, titulo, detalle, texto } = req.body || {}
    res.json(await aplicarSugerencia(p, req.params.id, { accion, titulo, detalle, texto }, req.user))
  } catch (err) {
    responderError(res, err, 'Error aplicando la sugerencia')
  }
})

router.post('/:id/descartar', requireAuth, async (req, res) => {
  try {
    const p = await proyectoDe(req, res, { soloQuienCoordina: true })
    if (!p) return
    res.json(await descartarSugerencia(p, req.params.id, req.user))
  } catch (err) {
    responderError(res, err, 'Error descartando la sugerencia')
  }
})

export default router
