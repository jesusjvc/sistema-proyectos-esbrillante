import { randomUUID } from 'crypto'
import prisma from './prisma.js'
import { generarTexto, iaConfigurada } from './ia.js'
import { extraerJson } from './planIA.js'
import { calcularSalud } from './salud.js'
import { DIAS_RETENCION, clasificarAutor, equipoDeFoco, gruposDe, grupoNormalizado } from './whatsappIngesta.js'
import { actividadDeGrupo } from './monitorWhatsapp.js'
import { normalizarNombre } from './clienteMatching.js'
import { crearTareaCustom, activarTareasClienteDisponibles, dependenciasResueltas, destinatariosDeTarea } from './tareaHelpers.js'
import { crearNotificacion } from './notificacionesHelper.js'
import { openwaConfigurado, enviarTexto, listarChats } from './openwa.js'
import { logEntry } from './logEntry.js'
import { emitirCambio } from './eventos.js'
import { resolverComentariosDeTareas, comentariosPendientesDe } from './correccionesRevision.js'

// Coordinador IA del status: lee lo que pasó en los grupos de WhatsApp del
// proyecto junto con sus tareas y notas, deja un resumen como nota de status
// y propone acciones concretas (confirmar una tarea que el chat da por
// hecha, crear la tarea del cliente que falta, un mensaje de seguimiento).
// Nada se aplica solo: cada sugerencia espera a que alguien la aplique o la
// descarte con un clic.

export const AUTOR_IA = 'Foco (IA)'
export const TIPOS_SUGERENCIA = ['confirmar_completada', 'crear_tarea_cliente', 'crear_tarea_equipo', 'mensaje_grupo']
const MAX_SUGERENCIAS = 5
const MAX_MENSAJES = 150
const MAX_TAREAS_ABIERTAS = 60
const MAX_COMPLETADAS = 20
const DIAS_COMPLETADAS = 14
const ESTADOS_ABIERTOS = ['pendiente', 'en_proceso', 'revision']
const CLAVE_DIARIO = 'coordinadorIA.diario'
const HORA_DIARIO = 8
const ZONA_HORARIA = 'America/Mexico_City'
const VIGENCIA_TRABAJO_MS = 10 * 60_000

const SISTEMA = `Eres el coordinador de proyectos de EsBrillante, una agencia de desarrollo web, diseño y marketing digital en México.
Tu trabajo: que el status de un proyecto en Foco (el sistema interno) no quede desactualizado frente a lo que pasa en el grupo de WhatsApp con el cliente.
Recibes en JSON: el proyecto, su salud calculada, sus tareas (abiertas y completadas hace poco, con id, responsable y si son del cliente), las notas de status recientes, la actividad de cada grupo y los mensajes de los últimos días (con lado "cliente", "equipo" o "desconocido"), y las sugerencias que siguen pendientes.

Responde SOLO un objeto JSON, sin texto alrededor:
{
  "informe": {
    "dondeEstamos": "1 a 3 oraciones: en qué va el proyecto de verdad y quién tiene la pelota",
    "enCurso": ["lo que el equipo está haciendo ahora, con quién lo hace (ej. \"Mario — ajustes de fotos del catálogo\")"],
    "pendienteCliente": ["lo que espera del cliente, si hay algo"],
    "siguientePaso": "1 oración: lo próximo que tiene que pasar para avanzar"
  },
  "sugerencias": [
    { "tipo": "confirmar_completada", "tareaId": "<id de una tarea ABIERTA del equipo>", "titulo": "...", "detalle": "...", "motivo": "qué mensaje lo indica" },
    { "tipo": "crear_tarea_cliente", "tareaId": "<opcional: tarea relacionada>", "titulo": "Revisar el sitio y enviar comentarios", "detalle": "instrucciones claras para el cliente", "motivo": "..." },
    { "tipo": "crear_tarea_equipo", "titulo": "...", "detalle": "...", "motivo": "..." },
    { "tipo": "mensaje_grupo", "grupo": "<nombre del grupo>", "titulo": "...", "texto": "borrador del mensaje para el grupo del cliente", "motivo": "..." }
  ]
}

Reglas:
- confirmar_completada: solo si los mensajes dan a entender que una tarea abierta del equipo ya se hizo (ej. "ya te mandé el diseño"). Usa el id exacto de la lista.
- crear_tarea_cliente: cuando la pelota quedó del lado del cliente y no existe ya una tarea abierta del cliente con esa intención (ej. revisar una entrega y mandar comentarios).
- crear_tarea_equipo: algo que el cliente pidió en el chat y no está en las tareas abiertas.
- mensaje_grupo: un seguimiento corto, cordial y profesional, en español de México, cuando el cliente lleva tiempo sin responder o espera respuesta. Sin emojis excesivos, sin prometer fechas que no estén en las tareas.
- Cambios pendientes: lo que los mensajes o los comentarios de prototipos (comentariosPendientesEnPrototipos) muestran sin hacer debe quedar en una tarea abierta; si ninguna lo cubre, sugiere crear_tarea_equipo. Cerrar una tarea da por resueltos sus puntos: no sugieras confirmar_completada de una tarea cuyos cambios siguen pendientes según los mensajes.
- No repitas tareas que ya existen ni sugerencias que ya están pendientes. Máximo ${MAX_SUGERENCIAS} sugerencias; si no hace falta nada, "sugerencias": [].
- El informe es para el equipo interno, en español: concreto, sin relleno. Listas vacías si no hay nada.
- No inventes hechos que no estén en los datos.`

function errorConStatus(mensaje, status) {
  const err = new Error(mensaje)
  err.status = status
  return err
}

const clave = (texto) => normalizarNombre(texto).replace(/\s+/g, ' ')

function textoLimpio(valor, max) {
  return typeof valor === 'string' ? valor.trim().slice(0, max) : ''
}

async function nombresPorId() {
  const usuarios = await prisma.user.findMany({ select: { id: true, nombre: true } })
  return new Map(usuarios.map((u) => [u.id, u.nombre]))
}

async function nombresResponsables(tarea, equipo, nombres) {
  if (tarea.esCliente) return ['cliente']
  const ids = await destinatariosDeTarea(tarea, equipo)
  const lista = ids.map((id) => nombres.get(id)).filter(Boolean)
  return lista.length ? lista : [tarea.responsable]
}

async function cargarProyecto(proyectoId) {
  return prisma.proyecto.findUnique({
    where: { id: proyectoId },
    include: {
      tareas: true,
      log: { orderBy: { fecha: 'desc' }, take: 1 },
      clienteRef: true,
      mensajesWhatsapp: { orderBy: { fechaMensaje: 'desc' }, take: 1 },
    },
  })
}

async function contextoDelProyecto(p) {
  const ahora = Date.now()
  const nombres = await nombresPorId()
  const desde = new Date(ahora - DIAS_RETENCION * 24 * 3600_000)
  const [mensajes, notas, pendientes, equipoFoco, comentariosPrototipos] = await Promise.all([
    prisma.mensajeWhatsApp.findMany({
      where: { proyectoId: p.id, fechaMensaje: { gte: desde } },
      orderBy: { fechaMensaje: 'desc' },
      take: MAX_MENSAJES,
    }),
    prisma.notaProyecto.findMany({ where: { proyectoId: p.id }, orderBy: { creadoEn: 'desc' }, take: 8 }),
    prisma.sugerenciaIA.findMany({ where: { proyectoId: p.id, estado: 'pendiente' } }),
    equipoDeFoco(),
    comentariosPendientesDe(p.id),
  ])

  const abiertas = p.tareas.filter((t) => ESTADOS_ABIERTOS.includes(t.estado)).slice(0, MAX_TAREAS_ABIERTAS)
  const limiteCompletadas = ahora - DIAS_COMPLETADAS * 24 * 3600_000
  const completadas = p.tareas
    .filter((t) => t.estado === 'completada' && t.completadaEn && t.completadaEn.getTime() >= limiteCompletadas)
    .sort((a, b) => b.completadaEn - a.completadaEn)
    .slice(0, MAX_COMPLETADAS)
  const tareaParaModelo = async (t) => ({
    id: t.id,
    titulo: t.titulo,
    estado: t.estado,
    delCliente: t.esCliente,
    responsable: (await nombresResponsables(t, p.equipo, nombres)).join(', '),
    ...(t.fechaLimite ? { fechaLimite: t.fechaLimite.toISOString().slice(0, 10) } : {}),
    ...(t.completadaEn ? { completadaEn: t.completadaEn.toISOString() } : {}),
  })

  const grupos = gruposDe(p).filter((g) => g.canal === 'whatsapp')
  return {
    proyecto: {
      nombre: p.cliente?.nombreComercial || p.slug,
      tipo: p.tipo,
      descripcion: p.proyecto?.descripcion || '',
      fechaEntrega: p.proyecto?.fechaEntrega || null,
    },
    salud: calcularSalud(p),
    tareasAbiertas: await Promise.all(abiertas.map(tareaParaModelo)),
    tareasCompletadasRecientes: await Promise.all(completadas.map(tareaParaModelo)),
    comentariosPendientesEnPrototipos: comentariosPrototipos,
    notasDeStatus: notas.map((n) => ({ autor: n.autor, fecha: n.creadoEn.toISOString(), texto: n.texto.slice(0, 600) })),
    grupos: grupos.map((g) => ({ nombre: g.nombre, ...actividadDeGrupo(p, g.nombre, ahora) })),
    mensajes: mensajes.reverse().map((m) => ({
      grupo: m.grupo,
      fecha: m.fechaMensaje.toISOString(),
      autor: m.autor,
      lado: clasificarAutor({ autor: m.autor }, p, equipoFoco.nombres, null, equipoFoco.telefonos),
      texto: m.texto.slice(0, 800),
    })),
    sugerenciasPendientes: pendientes.map((s) => ({ tipo: s.tipo, tareaId: s.tareaId, titulo: s.titulo })),
  }
}

// El informe se guarda como una nota de texto con secciones fijas; las vacías
// se omiten. Acepta también el "resumen" suelto de la versión anterior.
export function textoInforme(crudo) {
  const inf = crudo?.informe
  if (!inf || typeof inf !== 'object') return textoLimpio(crudo?.resumen, 2000)
  const lista = (v) => (Array.isArray(v) ? v : []).map((x) => textoLimpio(x, 300)).filter(Boolean)
  const secciones = [
    ['Dónde estamos', textoLimpio(inf.dondeEstamos, 800)],
    ['En qué se trabaja', lista(inf.enCurso).map((x) => `• ${x}`).join('\n')],
    ['Pendiente del cliente', lista(inf.pendienteCliente).map((x) => `• ${x}`).join('\n')],
    ['Siguiente paso', textoLimpio(inf.siguientePaso, 400)],
  ]
  return secciones.filter(([, cuerpo]) => cuerpo).map(([titulo, cuerpo]) => `${titulo}\n${cuerpo}`).join('\n\n').slice(0, 3000)
}

function respuestaValida(texto) {
  const json = extraerJson(texto)
  return !!json && !!textoInforme(json)
    && (json.sugerencias === undefined || Array.isArray(json.sugerencias))
}

// Descarta lo que no se puede aplicar tal cual: tipos desconocidos, ids de
// tareas que no son de este proyecto, tareas que ya existen y lo que ya está
// pendiente. El modelo puede equivocarse; aquí no se confía en él.
export function sanitizarSugerencias(crudas, { tareas, pendientes, grupos }) {
  const porId = new Map(tareas.map((t) => [t.id, t]))
  const abiertasPorClave = new Set(tareas
    .filter((t) => ESTADOS_ABIERTOS.includes(t.estado))
    .map((t) => `${t.esCliente ? 'cliente' : 'equipo'}:${clave(t.titulo)}`))
  const vistas = new Set(pendientes.map((s) => (s.tareaId && s.tipo === 'confirmar_completada' ? `${s.tipo}:${s.tareaId}` : `${s.tipo}:${clave(s.titulo)}`)))
  const hayMensajePendiente = pendientes.some((s) => s.tipo === 'mensaje_grupo')
  const nombresGrupo = new Map(grupos.map((g) => [grupoNormalizado(g.nombre), g.nombre]))
  const resultado = []

  for (const s of Array.isArray(crudas) ? crudas : []) {
    if (resultado.length >= MAX_SUGERENCIAS) break
    if (!s || !TIPOS_SUGERENCIA.includes(s.tipo)) continue
    const tareaId = typeof s.tareaId === 'string' && s.tareaId.trim() ? s.tareaId.trim() : null
    if (tareaId && !porId.has(tareaId)) continue
    const sugerencia = {
      tipo: s.tipo,
      tareaId,
      titulo: textoLimpio(s.titulo, 160),
      detalle: textoLimpio(s.detalle, 600),
      motivo: textoLimpio(s.motivo, 400),
      texto: null,
      grupo: null,
    }

    if (s.tipo === 'confirmar_completada') {
      const tarea = tareaId && porId.get(tareaId)
      if (!tarea || tarea.esCliente || !ESTADOS_ABIERTOS.includes(tarea.estado)) continue
      if (!sugerencia.titulo) sugerencia.titulo = `Confirmar si "${tarea.titulo}" ya está terminada`
    } else if (s.tipo === 'mensaje_grupo') {
      sugerencia.texto = textoLimpio(s.texto, 1500)
      if (!sugerencia.texto || !nombresGrupo.size || hayMensajePendiente) continue
      sugerencia.grupo = nombresGrupo.get(grupoNormalizado(s.grupo)) || [...nombresGrupo.values()][0]
      if (!sugerencia.titulo) sugerencia.titulo = 'Mensaje de seguimiento al grupo'
    } else {
      if (!sugerencia.titulo) continue
      const lado = s.tipo === 'crear_tarea_cliente' ? 'cliente' : 'equipo'
      if (abiertasPorClave.has(`${lado}:${clave(sugerencia.titulo)}`)) continue
    }

    const llave = sugerencia.tipo === 'confirmar_completada' ? `${sugerencia.tipo}:${sugerencia.tareaId}` : `${sugerencia.tipo}:${clave(sugerencia.titulo)}`
    if (vistas.has(llave)) continue
    vistas.add(llave)
    resultado.push(sugerencia)
  }
  return resultado
}

// Genera el resumen y las sugerencias de un proyecto y los guarda. Lanza si
// la IA no responde; quien lo llame decide si es de mejor esfuerzo.
export async function actualizarStatusIA(proyectoId, { usuario = AUTOR_IA, motivo = 'manual' } = {}) {
  const p = await cargarProyecto(proyectoId)
  if (!p) throw errorConStatus('Proyecto no encontrado', 404)
  const contexto = await contextoDelProyecto(p)
  const { texto, modelo } = await generarTexto({
    sistema: SISTEMA,
    mensajes: [{ role: 'user', content: `Actualiza el status de este proyecto:\n${JSON.stringify(contexto, null, 2)}` }],
    maxTokens: 6000,
    validar: respuestaValida,
  })
  const crudo = extraerJson(texto)
  const resumen = textoInforme(crudo)
  const pendientes = await prisma.sugerenciaIA.findMany({ where: { proyectoId: p.id, estado: 'pendiente' } })
  const sugerencias = sanitizarSugerencias(crudo.sugerencias, {
    tareas: p.tareas,
    pendientes,
    grupos: gruposDe(p).filter((g) => g.canal === 'whatsapp'),
  })

  const [nota, ...creadas] = await prisma.$transaction([
    prisma.notaProyecto.create({ data: { proyectoId: p.id, autor: AUTOR_IA, autorId: null, texto: resumen } }),
    ...sugerencias.map((s) => prisma.sugerenciaIA.create({ data: { proyectoId: p.id, ...s } })),
  ])
  await logEntry(p.id, usuario, 'Status actualizado con IA',
    `${motivo === 'diario' ? 'Resumen diario' : 'A pedido'} — ${creadas.length} ${creadas.length === 1 ? 'sugerencia' : 'sugerencias'} (${modelo})`).catch(() => {})
  emitirCambio(p.id)
  return { nota, sugerencias: creadas, modelo }
}

// ── Generación a pedido en segundo plano (mismo patrón que el plan IA) ──

async function escribirEstadoStatusIA(proyectoId, decidir) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "proyectos" WHERE id = ${proyectoId} FOR UPDATE`
    const actual = await tx.proyecto.findUnique({ where: { id: proyectoId }, select: { proyecto: true } })
    const datos = actual?.proyecto || {}
    const statusIA = decidir(datos.statusIA || null)
    if (statusIA === undefined) return null
    await tx.proyecto.update({ where: { id: proyectoId }, data: { proyecto: { ...datos, statusIA } } })
    return statusIA
  })
}

// Responde de inmediato; el resultado llega por el aviso de cambios.
// `terminado` nunca rechaza: { ok, sugerencias } o { ok: false, mensaje }.
export async function iniciarStatusIA(proyecto, usuario) {
  if (!iaConfigurada()) throw errorConStatus('La IA no está configurada en el servidor', 503)
  const trabajo = randomUUID()
  await escribirEstadoStatusIA(proyecto.id, (previo) => {
    if (previo?.estado === 'generando' && Date.now() - (Date.parse(previo.iniciadoEn) || 0) < VIGENCIA_TRABAJO_MS) {
      throw errorConStatus('La IA ya está actualizando el status de este proyecto — espera a que termine', 409)
    }
    return { estado: 'generando', trabajo, iniciadoEn: new Date().toISOString(), iniciadoPor: usuario }
  })
  emitirCambio(proyecto.id)

  const terminado = (async () => {
    let resultado
    try {
      const { sugerencias } = await actualizarStatusIA(proyecto.id, { usuario })
      resultado = { ok: true, sugerencias }
    } catch (err) {
      if (!err?.status) console.error('Error actualizando el status con IA:', err)
      resultado = { ok: false, mensaje: err?.status ? err.message : 'Error actualizando el status con IA' }
    }
    try {
      await escribirEstadoStatusIA(proyecto.id, (previo) => {
        if (previo?.trabajo !== trabajo) return undefined
        return resultado.ok
          ? { estado: 'listo', terminadoEn: new Date().toISOString() }
          : { estado: 'error', mensaje: resultado.mensaje, terminadoEn: new Date().toISOString() }
      })
    } catch (err) {
      console.error('No se pudo guardar el estado del status IA:', err)
    } finally {
      emitirCambio(proyecto.id)
    }
    return resultado
  })()
  return { trabajo, terminado }
}

// ── Sugerencias: listar, aplicar, descartar ──

export async function listarSugerencias(proyecto) {
  const [pendientes, resueltas, nombres] = await Promise.all([
    prisma.sugerenciaIA.findMany({ where: { proyectoId: proyecto.id, estado: 'pendiente' }, orderBy: { creadoEn: 'asc' } }),
    prisma.sugerenciaIA.findMany({ where: { proyectoId: proyecto.id, estado: { not: 'pendiente' } }, orderBy: { resueltoEn: 'desc' }, take: 10 }),
    nombresPorId(),
  ])
  const tareas = await prisma.tarea.findMany({
    where: { proyectoId: proyecto.id, id: { in: [...pendientes, ...resueltas].map((s) => s.tareaId).filter(Boolean) } },
  })
  const porId = new Map(tareas.map((t) => [t.id, t]))
  const conTarea = async (s) => {
    const t = s.tareaId && porId.get(s.tareaId)
    if (!t) return { ...s, tarea: null }
    return { ...s, tarea: { id: t.id, titulo: t.titulo, estado: t.estado, responsables: await nombresResponsables(t, proyecto.equipo, nombres) } }
  }
  return { pendientes: await Promise.all(pendientes.map(conTarea)), resueltas: await Promise.all(resueltas.map(conTarea)) }
}

function faseParaNuevaTarea(p, tareaRelacionada) {
  if (tareaRelacionada) return tareaRelacionada.fase
  const abiertas = p.tareas.filter((t) => ESTADOS_ABIERTOS.includes(t.estado))
  if (abiertas.length) return Math.min(...abiertas.map((t) => t.fase))
  return p.tareas.length ? Math.max(...p.tareas.map((t) => t.fase)) : 1
}

async function chatDelGrupo(p, nombreGrupo) {
  const grupos = gruposDe(p).filter((g) => g.canal === 'whatsapp')
  const grupo = grupos.find((g) => grupoNormalizado(g.nombre) === grupoNormalizado(nombreGrupo)) || grupos[0]
  if (!grupo) throw errorConStatus('El proyecto no tiene grupo de WhatsApp', 409)
  if (grupo.idWhatsapp) return { chatId: grupo.idWhatsapp, nombre: grupo.nombre }
  const chat = (await listarChats()).find((c) => String(c.id || '').endsWith('@g.us') && grupoNormalizado(c.name) === grupoNormalizado(grupo.nombre))
  if (!chat) throw errorConStatus(`El grupo "${grupo.nombre}" no aparece en la sesión de WhatsApp`, 409)
  return { chatId: chat.id, nombre: grupo.nombre }
}

// Mismos pasos que completar una tarea desde el tablero (POST
// /tareas/:id/completar): dependencias resueltas, log, liberar las tareas del
// cliente que dependían de ella y avisar a quienes les toca.
async function completarTarea(p, tarea, actor) {
  if (!dependenciasResueltas(tarea, p.tareas)) {
    throw errorConStatus('Esta tarea depende de otras que aún no se completan.', 400)
  }
  const { count } = await prisma.tarea.updateMany({
    where: { id: tarea.id, estado: { not: 'completada' } },
    data: { estado: 'completada', completadaPor: actor.nombre, completadaEn: new Date() },
  })
  if (!count) return false
  await logEntry(p.id, actor.nombre, 'Tarea completada', tarea.titulo)
  await activarTareasClienteDisponibles(p.id)
  const destinatarioIds = await destinatariosDeTarea(tarea, p.equipo)
  await crearNotificacion({ destinatarioIds, tipo: 'tarea_completada', mensaje: `${actor.nombre} completó "${tarea.titulo}"`, actor, proyecto: p, tarea })
  await resolverComentariosDeTareas([tarea], actor.nombre)
  return true
}

async function ejecutarSugerencia(p, s, { accion, titulo, detalle, texto }, actor) {
  if (s.tipo === 'confirmar_completada') {
    const tarea = p.tareas.find((t) => t.id === s.tareaId)
    if (!tarea) throw errorConStatus('La tarea de esta sugerencia ya no existe', 409)
    if (accion === 'preguntar') {
      const destinatarioIds = await destinatariosDeTarea(tarea, p.equipo)
      if (!destinatarioIds.length) throw errorConStatus('La tarea no tiene responsable a quien preguntar', 400)
      await crearNotificacion({
        destinatarioIds,
        tipo: 'tarea_confirmar',
        mensaje: `${actor.nombre} pregunta: ¿ya terminaste "${tarea.titulo}"? Si sí, márcala como completada.`,
        actor,
        proyecto: p,
        tarea,
      })
      return { cambios: {}, detalle: `Se preguntó al responsable si terminó "${tarea.titulo}"` }
    }
    if (accion === 'completar') {
      const completada = await completarTarea(p, tarea, actor)
      return { cambios: {}, detalle: completada ? `"${tarea.titulo}" marcada como completada` : `"${tarea.titulo}" ya estaba completada` }
    }
    throw errorConStatus('Indica la acción: "preguntar" o "completar"', 400)
  }

  if (s.tipo === 'crear_tarea_cliente' || s.tipo === 'crear_tarea_equipo') {
    const esCliente = s.tipo === 'crear_tarea_cliente'
    const tituloFinal = textoLimpio(titulo, 160) || s.titulo
    const detalleFinal = typeof detalle === 'string' ? detalle.trim().slice(0, 2000) : s.detalle
    const relacionada = s.tareaId ? p.tareas.find((t) => t.id === s.tareaId) : null
    const nueva = await crearTareaCustom(p, {
      fase: faseParaNuevaTarea(p, relacionada),
      titulo: tituloFinal,
      descripcion: esCliente ? '' : detalleFinal,
      instruccionesCliente: esCliente ? detalleFinal : '',
      responsable: esCliente ? 'cliente' : 'equipo',
      esCliente,
    })
    await logEntry(p.id, actor.nombre, 'Tarea agregada', nueva.titulo)
    return { cambios: { titulo: tituloFinal, detalle: detalleFinal }, detalle: `Tarea ${esCliente ? 'del cliente' : 'del equipo'} creada: "${nueva.titulo}"`, tarea: nueva }
  }

  if (s.tipo === 'mensaje_grupo') {
    const textoFinal = textoLimpio(texto, 1500) || s.texto
    if (!textoFinal) throw errorConStatus('El mensaje está vacío', 400)
    if (!openwaConfigurado()) throw errorConStatus('WhatsApp (OpenWA) no está configurado en el servidor', 503)
    const { chatId, nombre } = await chatDelGrupo(p, s.grupo)
    try {
      await enviarTexto(chatId, textoFinal)
    } catch (err) {
      throw errorConStatus(`No se pudo enviar el mensaje por WhatsApp: ${err.message}`, 502)
    }
    return { cambios: { texto: textoFinal, grupo: nombre }, detalle: `Mensaje enviado al grupo "${nombre}"` }
  }

  throw errorConStatus('Tipo de sugerencia desconocido', 400)
}

async function sugerenciaDelProyecto(proyectoId, sugerenciaId) {
  const s = await prisma.sugerenciaIA.findFirst({ where: { id: sugerenciaId, proyectoId } })
  if (!s) throw errorConStatus('Sugerencia no encontrada', 404)
  if (s.estado !== 'pendiente') throw errorConStatus('Esta sugerencia ya se resolvió', 409)
  return s
}

// Se reclama la sugerencia antes de actuar (solo una "pendiente" pasa a
// "aplicada") para que un doble clic no cree dos tareas ni mande el mensaje
// dos veces; si la acción falla, regresa a pendiente.
export async function aplicarSugerencia(proyecto, sugerenciaId, opciones, actor) {
  const s = await sugerenciaDelProyecto(proyecto.id, sugerenciaId)
  const { count } = await prisma.sugerenciaIA.updateMany({
    where: { id: s.id, estado: 'pendiente' },
    data: { estado: 'aplicada', resueltoEn: new Date(), resueltoPor: actor.nombre },
  })
  if (!count) throw errorConStatus('Esta sugerencia ya se resolvió', 409)

  try {
    const p = await prisma.proyecto.findUnique({ where: { id: proyecto.id }, include: { tareas: true } })
    const resultado = await ejecutarSugerencia(p, s, opciones || {}, actor)
    if (Object.keys(resultado.cambios).length) {
      await prisma.sugerenciaIA.update({ where: { id: s.id }, data: resultado.cambios })
    }
    await logEntry(proyecto.id, actor.nombre, 'Sugerencia de Foco aplicada', resultado.detalle)
    return { ok: true, detalle: resultado.detalle, ...(resultado.tarea ? { tarea: resultado.tarea } : {}) }
  } catch (err) {
    await prisma.sugerenciaIA.updateMany({
      where: { id: s.id, estado: 'aplicada' },
      data: { estado: 'pendiente', resueltoEn: null, resueltoPor: null },
    }).catch((e) => console.error('No se pudo regresar la sugerencia a pendiente:', e))
    throw err
  } finally {
    emitirCambio(proyecto.id)
  }
}

export async function descartarSugerencia(proyecto, sugerenciaId, actor) {
  const s = await sugerenciaDelProyecto(proyecto.id, sugerenciaId)
  const { count } = await prisma.sugerenciaIA.updateMany({
    where: { id: s.id, estado: 'pendiente' },
    data: { estado: 'descartada', resueltoEn: new Date(), resueltoPor: actor.nombre },
  })
  if (!count) throw errorConStatus('Esta sugerencia ya se resolvió', 409)
  await logEntry(proyecto.id, actor.nombre, 'Sugerencia de Foco descartada', s.titulo)
  emitirCambio(proyecto.id)
  return { ok: true }
}

// ── Resumen diario por la mañana ──

function fechaYHoraLocal(ahora) {
  const partes = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(ahora).map((p) => [p.type, p.value]))
  return { dia: `${partes.year}-${partes.month}-${partes.day}`, hora: Number(partes.hour) }
}

// Marca el día como corrido antes de trabajar, con la fila bloqueada: si dos
// instancias del server o dos timers coinciden, solo una pasa.
async function reclamarCorridaDelDia(ahora) {
  const { dia } = fechaYHoraLocal(ahora)
  return prisma.$transaction(async (tx) => {
    await tx.configSistema.upsert({ where: { clave: CLAVE_DIARIO }, create: { clave: CLAVE_DIARIO, valor: {} }, update: {} })
    await tx.$executeRaw`SELECT 1 FROM "config_sistema" WHERE clave = ${CLAVE_DIARIO} FOR UPDATE`
    const fila = await tx.configSistema.findUnique({ where: { clave: CLAVE_DIARIO } })
    const previo = fila?.valor || {}
    if (previo.dia === dia) return null
    await tx.configSistema.update({ where: { clave: CLAVE_DIARIO }, data: { valor: { dia, corridaEn: ahora.toISOString() } } })
    return previo.corridaEn ? new Date(previo.corridaEn) : new Date(ahora.getTime() - 24 * 3600_000)
  })
}

let diarioEnCurso = null

export function revisarStatusDiario({ ahora = new Date() } = {}) {
  if (!diarioEnCurso) {
    diarioEnCurso = correrDiario(ahora).finally(() => { diarioEnCurso = null })
  }
  return diarioEnCurso
}

async function correrDiario(ahora) {
  if (!iaConfigurada()) return { saltado: 'IA no configurada' }
  if (fechaYHoraLocal(ahora).hora < HORA_DIARIO) return { saltado: 'Todavía no es hora' }
  const desde = await reclamarCorridaDelDia(ahora)
  if (!desde) return { saltado: 'Ya corrió hoy' }

  // Solo proyectos con conversación nueva desde la corrida anterior: sin
  // mensajes nuevos el resumen de ayer sigue vigente.
  const proyectos = await prisma.proyecto.findMany({
    where: { status: 'activo', mensajesWhatsapp: { some: { creadoEn: { gt: desde } } } },
    select: { id: true, slug: true },
  })
  const actualizados = []
  for (const p of proyectos) {
    try {
      await actualizarStatusIA(p.id, { motivo: 'diario' })
      actualizados.push(p.slug)
    } catch (err) {
      console.error(`Error en el status diario con IA de "${p.slug}":`, err.message)
    }
  }
  return { actualizados, revisados: proyectos.length }
}
