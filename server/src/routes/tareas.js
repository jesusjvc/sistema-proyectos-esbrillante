import { Router } from 'express'
import multer from 'multer'
import prisma from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { ordenAlFinal, ordenAntesDe, ordenDespuesDe } from '../lib/orden.js'
import { emitirCambio } from '../lib/eventos.js'
import { resolverComentariosDeTareas } from '../lib/correccionesRevision.js'
import { tareaLeCorresponde } from '../lib/permisos.js'
import { crearTareaCustom, activarTareasClienteDisponibles, dependenciasResueltas, asegurarResponsableValido, destinatariosDeTarea } from '../lib/tareaHelpers.js'
import { notificarAsignacion } from '../lib/notificaciones.js'
import { crearNotificacion } from '../lib/notificacionesHelper.js'
import { MODULOS_CLIENTE } from '../lib/modulosCliente.js'
import { obtenerOCrearCarpetaRecursos, obtenerOCrearCarpetaProyecto, subirArchivo, driveConfigurado } from '../lib/drive.js'
import comentariosRouter from './comentarios.js'

const router = Router({ mergeParams: true })
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })

router.use('/:tareaId/comentarios', comentariosRouter)

const ESTADOS_TABLERO = ['pendiente', 'en_proceso', 'revision', 'completada']
const PRIORIDADES = ['urgente', 'normal', 'cuando_se_pueda']

async function getProyecto(slug) {
  return prisma.proyecto.findFirst({
    where: { OR: [{ slug }, { id: slug }] },
    include: { tareas: true },
  })
}

async function logEntry(proyectoId, usuario, accion, detalle = '') {
  return prisma.logEntry.create({ data: { proyectoId, usuario, accion, detalle } })
}

// Cierre transitivo: si A depende de tareaId y B depende de A, ambas cuentan
// como dependientes aunque B no mencione a tareaId directamente.
function dependientesTransitivos(tareaId, todasLasTareas) {
  const vistos = new Set()
  const cola = [tareaId]
  while (cola.length) {
    const actual = cola.shift()
    for (const t of todasLasTareas) {
      if (t.id === tareaId || vistos.has(t.id)) continue
      if (t.dependencias.includes(actual)) {
        vistos.add(t.id)
        cola.push(t.id)
      }
    }
  }
  return todasLasTareas.filter((t) => vistos.has(t.id))
}

// Avisa a quienes les toca la tarea (según destinatariosDeTarea) de una acción que
// alguien más acaba de hacer sobre ella. crearNotificacion ya excluye al actor.
async function notificarDestinatarios(p, tarea, actor, tipo, mensaje) {
  const destinatarioIds = await destinatariosDeTarea(tarea, p.equipo)
  await crearNotificacion({ destinatarioIds, tipo, mensaje, actor, proyecto: p, tarea })
}

function normalizarFechaLimite(valor) {
  if (!valor) return null
  const fecha = new Date(`${String(valor).slice(0, 10)}T12:00:00.000Z`)
  if (Number.isNaN(fecha.getTime())) {
    const error = new Error('Fecha límite inválida')
    error.status = 400
    throw error
  }
  return fecha
}

// POST /api/proyectos/:slug/tareas/masivo
// Aplica una sola operación a varias tareas de forma atómica. Además de
// evitar estados parciales, valida todas las tareas antes de modificar una.
router.post('/masivo', requireAuth, async (req, res) => {
  const { slug } = req.params
  const { tareaIds, tipo, valor } = req.body
  const ids = [...new Set(Array.isArray(tareaIds) ? tareaIds : [])]
  const tiposPermitidos = ['estado', 'responsable', 'prioridad', 'fechaLimite', 'eliminar']

  if (!ids.length || ids.length > 100) return res.status(400).json({ error: 'Selecciona entre 1 y 100 tareas' })
  if (!tiposPermitidos.includes(tipo)) return res.status(400).json({ error: 'Acción masiva inválida' })

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const seleccionadas = ids.map((id) => p.tareas.find((tarea) => tarea.id === id)).filter(Boolean)
    if (seleccionadas.length !== ids.length) return res.status(404).json({ error: 'Una o más tareas no existen en este proyecto' })
    if (seleccionadas.some((tarea) => !tareaLeCorresponde(tarea, p.equipo, req.user))) {
      return res.status(403).json({ error: 'No tienes permiso para operar una o más tareas seleccionadas' })
    }
    if (tipo === 'estado' && !ESTADOS_TABLERO.includes(valor)) return res.status(400).json({ error: 'Estado inválido' })
    if (tipo === 'prioridad' && !PRIORIDADES.includes(valor)) return res.status(400).json({ error: 'Prioridad inválida' })
    if (tipo === 'responsable') await asegurarResponsableValido(p, valor)
    if (tipo === 'eliminar' && seleccionadas.some((tarea) => !tarea.custom)) {
      return res.status(400).json({ error: 'Solo se pueden eliminar tareas personalizadas' })
    }
    if (tipo === 'eliminar') {
      const dependientes = p.tareas.filter((tarea) => !ids.includes(tarea.id) && tarea.dependencias.some((id) => ids.includes(id)))
      if (dependientes.length) {
        return res.status(400).json({ error: `No se pueden eliminar: ${dependientes.length} tarea${dependientes.length === 1 ? '' : 's'} depende${dependientes.length === 1 ? '' : 'n'} de la selección` })
      }
    }

    const fechaLimite = tipo === 'fechaLimite' ? normalizarFechaLimite(valor) : undefined
    const ahora = new Date()
    const usuario = req.user.nombre

    await prisma.$transaction(async (tx) => {
      if (tipo === 'eliminar') {
        await tx.tarea.deleteMany({ where: { id: { in: ids }, proyectoId: p.id } })
      } else if (tipo === 'estado') {
        const idsQueCambian = seleccionadas.filter((tarea) => tarea.estado !== valor).map((tarea) => tarea.id)
        let siguienteOrden = ordenAlFinal(p.tareas.filter((tarea) => tarea.estado === valor && !idsQueCambian.includes(tarea.id)))
        for (const tarea of seleccionadas) {
          if (tarea.estado === valor) continue
          const data = { estado: valor, orden: siguienteOrden++ }
          if (valor === 'completada') {
            data.completadaPor = usuario
            data.completadaEn = ahora
          } else if (tarea.estado === 'completada') {
            data.completadaPor = null
            data.completadaEn = null
          }
          if (valor === 'en_proceso') data.asignadoA = usuario
          await tx.tarea.update({ where: { id: tarea.id }, data })
        }
      } else {
        const data = tipo === 'fechaLimite' ? { fechaLimite } : { [tipo]: valor }
        await tx.tarea.updateMany({ where: { id: { in: ids }, proyectoId: p.id }, data })
      }

      if (tipo === 'estado' && valor === 'completada') await activarTareasClienteDisponibles(p.id, tx)

      await tx.logEntry.create({
        data: {
          proyectoId: p.id,
          usuario,
          accion: tipo === 'eliminar' ? 'Tareas eliminadas' : 'Tareas actualizadas',
          detalle: `${seleccionadas.length} tarea${seleccionadas.length === 1 ? '' : 's'} · ${tipo}`,
        },
      })
    })

    if (tipo === 'estado') {
      const columnaLabel = { pendiente: 'Todo', en_proceso: 'Doing', revision: 'Revisión', completada: 'Done' }[valor]
      const cambiaron = seleccionadas.filter((tarea) => tarea.estado !== valor)
      if (valor === 'completada') await resolverComentariosDeTareas(cambiaron, usuario)
      const titulosPorDestinatario = new Map()
      for (const tarea of cambiaron) {
        const destinatarioIds = await destinatariosDeTarea(tarea, p.equipo)
        for (const id of destinatarioIds) {
          if (!titulosPorDestinatario.has(id)) titulosPorDestinatario.set(id, [])
          titulosPorDestinatario.get(id).push(tarea.titulo)
        }
      }
      const tipoNotif = valor === 'completada' ? 'tarea_completada' : 'tarea_estado_cambiado'
      await Promise.all([...titulosPorDestinatario.entries()].map(([destinatarioId, titulos]) => {
        const lista = titulos.length > 3 ? `${titulos.slice(0, 3).join(', ')} y ${titulos.length - 3} más` : titulos.join(', ')
        const mensaje = `${usuario} movió ${titulos.length} de tus tareas a ${columnaLabel}: ${lista}`
        return crearNotificacion({ destinatarioIds: [destinatarioId], tipo: tipoNotif, mensaje, actor: req.user, proyecto: p })
      }))
    }

    emitirCambio(p.id)

    // La asignación masiva avisa UNA vez por persona con todas las tareas que
    // recibió, no un correo por tarea.
    if (tipo === 'responsable') {
      await notificarAsignacion(p, seleccionadas.map((tarea) => ({ ...tarea, responsable: valor })), req.user)
    }

    res.json({ ok: true, actualizadas: seleccionadas.length })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// Defensa en profundidad: en la UI, "Mis tareas" ya no ofrece iniciar/completar
// una tarea bloqueada, pero eso es solo convención de frontend — sin esto,
// nada impide llamar estos endpoints directo sobre una tarea con dependencias
// pendientes.
// POST /api/proyectos/:slug/tareas/:tareaId/iniciar
router.post('/:tareaId/iniciar', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const usuario = req.user.nombre

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tarea = await prisma.tarea.findFirst({ where: { id: tareaId, proyectoId: p.id } })
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tarea, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para operar esta tarea' })
    }
    if (!dependenciasResueltas(tarea, p.tareas)) {
      return res.status(400).json({ error: 'Esta tarea depende de otras que aún no se completan.' })
    }

    await prisma.tarea.update({
      where: { id: tareaId },
      data: { estado: 'en_proceso', asignadoA: usuario },
    })
    await logEntry(p.id, usuario, 'Tarea en proceso', tarea.titulo)

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/tareas/:tareaId/completar
router.post('/:tareaId/completar', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const usuario = req.user.nombre

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tarea = await prisma.tarea.findFirst({ where: { id: tareaId, proyectoId: p.id } })
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tarea, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para operar esta tarea' })
    }
    if (!dependenciasResueltas(tarea, p.tareas)) {
      return res.status(400).json({ error: 'Esta tarea depende de otras que aún no se completan.' })
    }

    await prisma.tarea.update({
      where: { id: tareaId },
      data: { estado: 'completada', completadaPor: usuario, completadaEn: new Date() },
    })
    await logEntry(p.id, usuario, 'Tarea completada', tarea.titulo)
    await activarTareasClienteDisponibles(p.id)
    await notificarDestinatarios(p, tarea, req.user, 'tarea_completada', `${usuario} completó "${tarea.titulo}"`)
    await resolverComentariosDeTareas([tarea], usuario)

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/tareas/:tareaId/reabrir
router.post('/:tareaId/reabrir', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const usuario = req.user.nombre

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tarea = await prisma.tarea.findFirst({ where: { id: tareaId, proyectoId: p.id } })
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })

    await prisma.tarea.update({
      where: { id: tareaId },
      data: { estado: 'pendiente', completadaPor: null, completadaEn: null, asignadoA: null },
    })
    await logEntry(p.id, usuario, 'Tarea reabierta', tarea.titulo)
    await notificarDestinatarios(p, tarea, req.user, 'tarea_estado_cambiado', `${usuario} reabrió "${tarea.titulo}"`)

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/tareas/:tareaId/omitir
router.post('/:tareaId/omitir', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const usuario = req.user.nombre

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tarea = await prisma.tarea.findFirst({ where: { id: tareaId, proyectoId: p.id } })
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })

    await prisma.tarea.update({ where: { id: tareaId }, data: { estado: 'omitida' } })
    await logEntry(p.id, usuario, 'Tarea omitida', tarea.titulo)
    await notificarDestinatarios(p, tarea, req.user, 'tarea_estado_cambiado', `${usuario} omitió "${tarea.titulo}"`)

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/tareas/:tareaId/mover
// Cambia de columna (estado) y/o reordena una tarjeta dentro de un tablero
// Kanban (proyectos de tipo "continuo"). El orden se calcula entre las
// tareas que ya están en la columna destino (mismo `estado`), no por fase.
router.post('/:tareaId/mover', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const { estado, antesDeTareaId, despuesDeTareaId } = req.body
  const usuario = req.user.nombre

  if (!ESTADOS_TABLERO.includes(estado)) {
    return res.status(400).json({ error: `Estado inválido: "${estado}"` })
  }

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tarea = p.tareas.find((t) => t.id === tareaId)
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tarea, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para operar esta tarea' })
    }

    const refId = antesDeTareaId || despuesDeTareaId
    let orden
    if (refId) {
      const ref = p.tareas.find((t) => t.id === refId && t.estado === estado)
      if (!ref) return res.status(400).json({ error: `No se encontró la tarjeta de referencia "${refId}" en esa columna.` })
      const columna = p.tareas.filter((t) => t.estado === estado && t.id !== tareaId).sort((a, b) => a.orden - b.orden)
      orden = antesDeTareaId ? ordenAntesDe(columna, ref) : ordenDespuesDe(columna, ref)
    } else {
      const columna = p.tareas.filter((t) => t.estado === estado && t.id !== tareaId)
      orden = ordenAlFinal(columna)
    }

    const data = { estado, orden }
    if (estado === 'completada' && tarea.estado !== 'completada') {
      data.completadaPor = usuario
      data.completadaEn = new Date()
    } else if (estado !== 'completada' && tarea.estado === 'completada') {
      data.completadaPor = null
      data.completadaEn = null
    }
    if (estado === 'en_proceso') data.asignadoA = usuario

    await prisma.tarea.update({ where: { id: tareaId }, data })

    const columnaLabel = { pendiente: 'Todo', en_proceso: 'Doing', revision: 'Revisión', completada: 'Done' }[estado]
    await logEntry(p.id, usuario, 'Tarjeta movida', `${tarea.titulo} → ${columnaLabel}`)
    if (data.estado === 'completada') await activarTareasClienteDisponibles(p.id)
    if (data.estado === 'completada' && tarea.estado !== 'completada') await resolverComentariosDeTareas([tarea], usuario)
    if (tarea.estado !== estado) {
      const tipo = estado === 'completada' ? 'tarea_completada' : 'tarea_estado_cambiado'
      await notificarDestinatarios(p, tarea, req.user, tipo, `${usuario} movió "${tarea.titulo}" a ${columnaLabel}`)
    }

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/tareas/:tareaId/reordenar
// Reordena una tarea dentro de su misma fase (proyectos "finito"), sin
// tocar su estado — a diferencia de /mover, que reordena por columna
// Kanban (estado) en proyectos "continuo".
router.post('/:tareaId/reordenar', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const { antesDeTareaId, despuesDeTareaId } = req.body

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tarea = p.tareas.find((t) => t.id === tareaId)
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tarea, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para operar esta tarea' })
    }

    const refId = antesDeTareaId || despuesDeTareaId
    let orden
    if (refId) {
      const ref = p.tareas.find((t) => t.id === refId && t.fase === tarea.fase)
      if (!ref) return res.status(400).json({ error: `No se encontró la tarea de referencia "${refId}" en esa fase.` })
      const faseOrdenada = p.tareas.filter((t) => t.fase === tarea.fase && t.id !== tareaId).sort((a, b) => a.orden - b.orden)
      orden = antesDeTareaId ? ordenAntesDe(faseOrdenada, ref) : ordenDespuesDe(faseOrdenada, ref)
    } else {
      const faseSinTarea = p.tareas.filter((t) => t.fase === tarea.fase && t.id !== tareaId)
      orden = ordenAlFinal(faseSinTarea)
    }

    await prisma.tarea.update({ where: { id: tareaId }, data: { orden } })

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/tareas/:tareaId/adjuntos — archivo del equipo a
// Drive (misma carpeta de respuestas del proyecto); en la tarea quedan
// nombre + enlace + quién subió.
router.post('/:tareaId/adjuntos', requireAuth, upload.single('archivo'), async (req, res) => {
  const { slug, tareaId } = req.params
  const usuario = req.user.nombre

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const tarea = p.tareas.find((t) => t.id === tareaId)
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tarea, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para adjuntar archivos a esta tarea' })
    }
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo' })
    if (!driveConfigurado()) return res.status(503).json({ error: 'La subida de archivos todavía no está configurada' })

    const carpetaId = await obtenerOCrearCarpetaProyecto(p)
    if (!p.driveRespuestasId) await prisma.proyecto.update({ where: { id: p.id }, data: { driveRespuestasId: carpetaId } })
    const subido = await subirArchivo({ carpetaId, nombre: req.file.originalname, mimeType: req.file.mimetype, buffer: req.file.buffer })

    const adjuntos = [...(Array.isArray(tarea.adjuntos) ? tarea.adjuntos : []), {
      nombre: req.file.originalname,
      url: subido.url,
      subidoPor: usuario,
      fecha: new Date().toISOString(),
    }]
    await prisma.tarea.update({ where: { id: tareaId }, data: { adjuntos } })
    await logEntry(p.id, usuario, 'Archivo adjunto', `${req.file.originalname} → "${tarea.titulo}"`)
    emitirCambio(p.id)
    res.json({ ok: true, adjuntos })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// DELETE /api/proyectos/:slug/tareas/:tareaId/adjuntos — quita el enlace de
// la tarea (el archivo permanece en Drive). Body: { url }
router.delete('/:tareaId/adjuntos', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const { url } = req.body || {}

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const tarea = p.tareas.find((t) => t.id === tareaId)
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tarea, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para editar los adjuntos de esta tarea' })
    }

    const adjuntos = (Array.isArray(tarea.adjuntos) ? tarea.adjuntos : []).filter((a) => a.url !== url)
    if (adjuntos.length === (tarea.adjuntos || []).length) return res.status(404).json({ error: 'Adjunto no encontrado' })

    await prisma.tarea.update({ where: { id: tareaId }, data: { adjuntos } })
    await logEntry(p.id, req.user.nombre, 'Adjunto quitado', `"${tarea.titulo}"`)
    emitirCambio(p.id)
    res.json({ ok: true, adjuntos })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// PUT /api/proyectos/:slug/tareas/:tareaId
router.put('/:tareaId', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const usuario = req.user.nombre
  const campos = ['titulo', 'descripcion', 'queHacer', 'necesitasAntes', 'plantillaMensaje',
    'queEntregas', 'responsable', 'instruccionesCliente', 'plazoHoras',
    'esRutaCritica', 'soloKarlaOAdmin', 'esCliente', 'dependencias', 'avisosDesactivados',
    'prioridad', 'fechaLimite', 'modulo']

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const tareaActual = p.tareas.find((tarea) => tarea.id === tareaId)
    if (!tareaActual) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tareaActual, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para editar esta tarea' })
    }

    const data = {}
    campos.forEach((c) => { if (req.body[c] !== undefined) data[c] = req.body[c] })

    if (data.fechaLimite !== undefined) {
      if (!data.fechaLimite) {
        data.fechaLimite = null
      } else {
        data.fechaLimite = normalizarFechaLimite(data.fechaLimite)
      }
    }

    if (data.responsable) await asegurarResponsableValido(p, data.responsable)

    if (data.dependencias) {
      const idsProyecto = new Set(p.tareas.map((t) => t.id))
      const invalidos = data.dependencias.filter((id) => id === tareaId || !idsProyecto.has(id))
      if (invalidos.length > 0) {
        return res.status(400).json({ error: `Dependencias inválidas: ${invalidos.join(', ')}` })
      }
    }

    const tarea = await prisma.tarea.update({ where: { id: tareaId }, data })
    await logEntry(p.id, usuario, 'Tarea editada', tarea.titulo)
    await activarTareasClienteDisponibles(p.id)
    if (data.responsable && data.responsable !== tareaActual.responsable) {
      await notificarDestinatarios(p, tarea, req.user, 'tarea_reasignada', `${usuario} te asignó "${tarea.titulo}"`)
    }

    // Si la edición cambió el responsable, avisa por correo a quien la
    // recibió (no hace nada si quedó "equipo"/"cliente" o si el destinatario
    // es quien mismo asignó).
    if (data.responsable !== undefined && data.responsable !== tareaActual.responsable) {
      await notificarAsignacion(p, [tarea], req.user)
    }

    emitirCambio(p.id)
    res.json(tarea)
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/tareas  (agregar tarea custom)
router.post('/', requireAuth, async (req, res) => {
  const { slug } = req.params
  const usuario = req.user.nombre

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const { fase, columna, titulo, descripcion, instruccionesCliente, responsable, esCliente, plazoHoras, dependencias, prioridad, fechaLimite, modulo } = req.body
    const moduloValido = esCliente && MODULOS_CLIENTE[modulo] ? modulo : null

    // Solicitud estructurada: si el equipo no escribió instrucciones a mano,
    // la plantilla del módulo las genera.
    let instrucciones = instruccionesCliente
    if (moduloValido && !instrucciones?.trim()) {
      instrucciones = MODULOS_CLIENTE[moduloValido].plantilla({ conDrive: false, urlDrive: null })
    }

    const nueva = await crearTareaCustom(p, { fase, columna, titulo, descripcion, instruccionesCliente: instrucciones, responsable, esCliente, plazoHoras, dependencias, prioridad, fechaLimite, modulo: moduloValido })

    // Módulo "recursos": prepara la subcarpeta de Drive y adjunta el enlace
    // en la tarea — el portal del cliente muestra el botón de subida. La
    // tarea ya quedó creada arriba, así que un fallo de Drive acá es "mejor
    // esfuerzo": se loguea y se sigue, en vez de devolver 500 por una tarea
    // que en realidad sí se creó (y arriesgar que el cliente la duplique).
    if (moduloValido === 'recursos' && driveConfigurado()) {
      try {
        const urlDrive = await obtenerOCrearCarpetaRecursos(p)
        if (urlDrive) {
          await prisma.tarea.update({
            where: { id: nueva.id },
            data: {
              driveFolderUrl: urlDrive,
              instruccionesCliente: MODULOS_CLIENTE.recursos.plantilla({ conDrive: true, urlDrive }),
            },
          })
          nueva.driveFolderUrl = urlDrive
          nueva.instruccionesCliente = MODULOS_CLIENTE.recursos.plantilla({ conDrive: true, urlDrive })
        }
      } catch (err) {
        console.error('Error creando carpeta de Drive para tarea de recursos:', err)
      }
    }

    await logEntry(p.id, usuario, 'Tarea agregada', nueva.titulo)

    if (!nueva.esCliente && nueva.responsable !== 'equipo') {
      await notificarAsignacion(p, [nueva], req.user)
    }

    emitirCambio(p.id)
    res.status(201).json(nueva)
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// DELETE /api/proyectos/:slug/tareas/:tareaId
router.delete('/:tareaId', requireAuth, async (req, res) => {
  const { slug, tareaId } = req.params
  const usuario = req.user.nombre
  const cascada = req.body?.cascada === true

  try {
    const p = await getProyecto(slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tarea = await prisma.tarea.findFirst({ where: { id: tareaId, proyectoId: p.id } })
    if (!tarea) return res.status(404).json({ error: 'Tarea no encontrada' })
    if (!tareaLeCorresponde(tarea, p.equipo, req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para eliminar esta tarea' })
    }
    if (!tarea.custom) return res.status(400).json({ error: 'Solo se pueden eliminar tareas personalizadas' })

    const dependientes = dependientesTransitivos(tareaId, p.tareas)
    // La cascada no puede saltarse las mismas reglas que protegen el borrado
    // directo: si algún dependiente transitivo no es personalizado o el
    // usuario no tiene permiso sobre él, no se ofrece ni se ejecuta cascada.
    const dependienteBloqueado = dependientes.find((d) => !d.custom || !tareaLeCorresponde(d, p.equipo, req.user))
    if (dependienteBloqueado) {
      return res.status(403).json({ error: `No se puede eliminar en cascada: "${dependienteBloqueado.titulo}" no es una tarea personalizada o no tienes permiso sobre ella` })
    }
    if (dependientes.length && !cascada) {
      const mensaje = dependientes.length === 1
        ? `No se puede eliminar porque "${dependientes[0].titulo}" depende de esta tarea`
        : `No se puede eliminar porque ${dependientes.length} tareas dependen de esta tarea`
      return res.status(400).json({ error: mensaje, dependientes: dependientes.map((d) => ({ id: d.id, titulo: d.titulo })) })
    }

    if (dependientes.length) {
      // Cascada confirmada por el usuario: se borra la tarea original más todos
      // sus dependientes transitivos en una sola transacción, para no dejar
      // tareas con `dependencias` apuntando a un id que ya no existe.
      const todasLasBorradas = [tarea, ...dependientes]
      await prisma.$transaction(async (tx) => {
        await tx.tarea.deleteMany({ where: { id: { in: todasLasBorradas.map((t) => t.id) } } })
        for (const t of todasLasBorradas) {
          await tx.logEntry.create({ data: { proyectoId: p.id, usuario, accion: 'Tarea eliminada', detalle: t.titulo } })
        }
      })
      emitirCambio(p.id)
      return res.json({ ok: true, eliminadas: todasLasBorradas.map((t) => t.titulo) })
    }

    await prisma.tarea.delete({ where: { id: tareaId } })
    await logEntry(p.id, usuario, 'Tarea eliminada', tarea.titulo)

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

export default router
