import prisma from './prisma.js'
import { crearTareaCustom } from './tareaHelpers.js'
import { getFaseActual } from './avance.js'
import { logEntry } from './logEntry.js'
import { emitirCambio, emitirCambioAnotaciones } from './eventos.js'
import { RESPONSABLE_POR_TIPO } from './notificarRevision.js'

const ESTADOS_ABIERTOS = ['pendiente', 'en_proceso', 'revision']
const TITULO = 'Aplicar correcciones de la revisión'

// Serializa por prototipo: el cliente puede pulsar "Terminar revisión" varias
// veces seguidas y cada clic llega como una petición aparte.
const enCurso = new Map()

// Al terminar una revisión con comentarios pendientes, el proyecto gana una
// tarea para aplicarlos. Mientras esa tarea siga abierta, otra revisión del
// mismo prototipo la actualiza en vez de crear otra; una vez completada, una
// nueva ronda de comentarios sí abre una tarea nueva. Regresa la acción hecha.
export function tareaCorreccionesDeRevision(prototipo, urlPrototipo) {
  const previo = enCurso.get(prototipo.id) || Promise.resolve()
  const siguiente = previo.catch(() => {}).then(() => aplicar(prototipo, urlPrototipo))
  enCurso.set(prototipo.id, siguiente)
  siguiente.finally(() => { if (enCurso.get(prototipo.id) === siguiente) enCurso.delete(prototipo.id) }).catch(() => {})
  return siguiente
}

async function aplicar(prototipo, urlPrototipo) {
  if (!prototipo.proyectoId) return { accion: 'sin_proyecto' }
  const pendientes = await prisma.anotacion.count({ where: { prototipoId: prototipo.id, estado: 'pendiente' } })
  if (!pendientes) return { accion: 'sin_comentarios' }

  const p = await prisma.proyecto.findUnique({ where: { id: prototipo.proyectoId }, include: { tareas: true } })
  if (!p) return { accion: 'sin_proyecto' }

  const marca = `/p/${prototipo.slug}`
  const descripcion = `El cliente terminó de revisar "${prototipo.nombreOriginal}" y hay ${pendientes} `
    + `${pendientes === 1 ? 'comentario pendiente' : 'comentarios pendientes'}.\n`
    + `Revisar y aplicar: ${urlPrototipo}\n`
    + 'Al aplicar cada uno, márcalo como resuelto en el widget de revisión.'

  const abierta = p.tareas.find((t) => !t.esCliente && ESTADOS_ABIERTOS.includes(t.estado)
    && t.titulo.startsWith(TITULO) && t.descripcion.includes(marca))
  if (abierta) {
    await prisma.tarea.update({ where: { id: abierta.id }, data: { descripcion } })
    await logEntry(p.id, 'Sistema', 'Tarea de correcciones actualizada', `${abierta.titulo} — ${pendientes} pendientes`)
    emitirCambio(p.id)
    return { accion: 'actualizada', tareaId: abierta.id }
  }

  const responsable = await responsableDe(prototipo.tipo)
  const datos = {
    fase: p.tipo === 'continuo' ? 1 : getFaseActual(p),
    titulo: `${TITULO}: ${prototipo.nombreOriginal}`.slice(0, 200),
    descripcion,
    prioridad: 'urgente',
  }
  let tarea
  try {
    tarea = await crearTareaCustom(p, { ...datos, responsable })
  } catch {
    // El responsable por tipo ya no es válido: la tarea queda para el equipo.
    tarea = await crearTareaCustom(p, { ...datos, responsable: 'equipo' })
  }
  await logEntry(p.id, 'Sistema', 'Tarea de correcciones creada', `${tarea.titulo} — ${pendientes} pendientes`)
  emitirCambio(p.id)
  return { accion: 'creada', tareaId: tarea.id }
}

async function responsableDe(tipo) {
  const email = RESPONSABLE_POR_TIPO[tipo]
  if (!email) return 'equipo'
  const u = await prisma.user.findFirst({ where: { email, activo: true }, select: { id: true } })
  return u?.id || 'equipo'
}

const SLUG_EN_TAREA = /\/p\/([a-z0-9][a-z0-9-]*)/i

// Completar la tarea de correcciones da por aplicados los comentarios
// pendientes de su prototipo: no quedan cambios sueltos en el widget. De mejor
// esfuerzo: si falla, la tarea igual queda completada.
export async function resolverComentariosDeTareas(tareas, usuario) {
  for (const t of tareas) {
    if (t.esCliente || !t.titulo?.startsWith(TITULO)) continue
    const slug = SLUG_EN_TAREA.exec(t.descripcion || '')?.[1]
    if (!slug) continue
    try {
      const proto = await prisma.prototipo.findUnique({ where: { slug }, select: { id: true, nombreOriginal: true, proyectoId: true } })
      if (!proto || proto.proyectoId !== t.proyectoId) continue
      const { count } = await prisma.anotacion.updateMany({ where: { prototipoId: proto.id, estado: 'pendiente' }, data: { estado: 'resuelto' } })
      if (!count) continue
      await logEntry(t.proyectoId, usuario, 'Comentarios del prototipo resueltos', `${count} de "${proto.nombreOriginal}" al completar "${t.titulo}"`)
      emitirCambioAnotaciones(slug)
    } catch (err) {
      console.error('No se pudieron resolver los comentarios de la tarea de correcciones:', err)
    }
  }
}

// Comentarios pendientes por prototipo del proyecto, para que el coordinador
// IA no dé por terminado algo que todavía tiene cambios por aplicar.
export async function comentariosPendientesDe(proyectoId) {
  const protos = await prisma.prototipo.findMany({
    where: { proyectoId },
    select: { slug: true, nombreOriginal: true, _count: { select: { anotaciones: { where: { estado: 'pendiente' } } } } },
  })
  return protos.filter((x) => x._count.anotaciones).map((x) => ({ prototipo: x.nombreOriginal, slug: x.slug, comentariosPendientes: x._count.anotaciones }))
}
