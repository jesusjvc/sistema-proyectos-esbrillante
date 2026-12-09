import { Router } from 'express'
import { randomUUID } from 'crypto'
import { z } from 'zod'
import { generarPasswordSimple, generarAccessToken } from '../lib/passwords.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import prisma from '../lib/prisma.js'
import { requireMcpAuth } from '../middleware/auth.js'
import { tareaLeCorresponde, tareaLeTocaPorAsignacion, validarYNormalizarEquipo } from '../lib/permisos.js'
import { materializarTareasDesdePlantilla } from '../lib/plantillaHelpers.js'
import { vincularFactura, marcarPagadoDesdeInicio } from '../lib/pagosPerfex.js'
import { importarAlcance, cambiarEstadoConcepto } from '../lib/alcancePerfex.js'
import { iaConfigurada } from '../lib/ia.js'
import { iniciarGeneracionPlan, aplicarBorradorPlan, iniciarAjustePlan, borradorPlanVigente } from '../lib/planIA.js'
import { iniciarStatusIA, listarSugerencias, aplicarSugerencia, descartarSugerencia } from '../lib/coordinadorIA.js'
import { calcularReprogramacion, aplicarReprogramacion } from '../lib/fechasPlan.js'
import { calcularAvance, getFaseActual, contarPendientesCliente, tieneRespuestaNueva } from '../lib/avance.js'
import { calcularSalud, DIAS_INACTIVIDAD } from '../lib/salud.js'
import { contarPorColumna, estadoDeColumna } from '../lib/kanban.js'
import { generarSlug } from '../lib/slug.js'
import { logEntry } from '../lib/logEntry.js'
import { ordenAlFinal, ordenAntesDe, ordenDespuesDe } from '../lib/orden.js'
import { emitirCambio } from '../lib/eventos.js'
import { obtenerOCrearCarpetaProyecto, obtenerOCrearCarpetaRecursos, listarArchivosCarpeta, driveConfigurado } from '../lib/drive.js'
import { MODULOS_CLIENTE, validarFormaPreguntas } from '../lib/modulosCliente.js'
import { chatEspacios, chatEnviar } from '../lib/googleChat.js'
import {
  listarPrototipos,
  obtenerPrototipoPorSlug,
  publicarPrototipo,
  registrarPaginaExterna,
  eliminarPrototipo,
} from '../lib/prototipoService.js'
import { listarAnotaciones, crearAnotacion, resolverMultiplesAnotaciones } from '../lib/anotacionService.js'
import { emitirCambioAnotaciones } from '../lib/eventos.js'
import { resolverComentariosDeTareas } from '../lib/correccionesRevision.js'
import { urlPublicaPrototipos } from '../lib/baseUrl.js'
import { notificarMencion, notificarAsignacion } from '../lib/notificaciones.js'
import { activarTareasClienteDisponibles, dependenciasResueltas, aprobarSolicitud, destinatariosDeTarea, asegurarResponsableValido } from '../lib/tareaHelpers.js'
import { crearNotificacion } from '../lib/notificacionesHelper.js'
import { dominioDesde } from '../lib/clientesCrm.js'
import { crmConfigurado } from '../lib/perfexClient.js'
import { resolverClienteTicket } from '../lib/resolverCliente.js'
import { gruposDe } from './integracionesWhatsApp.js'
import { actividadDeGrupo, datosMonitor } from '../lib/monitorWhatsapp.js'
import { crearGrupoParaProyecto, gruposDisponibles, sugerenciaGrupo } from './whatsapp.js'
import { openwaConfigurado } from '../lib/openwa.js'

const router = Router()

const PORTAL_CLIENTE_BASE_URL = 'https://proyectosweb.esbrillante.mx/cliente'

// Link con contraseña (login manual) — alterno, hoy secundario frente al de
// acceso directo. Se mantiene por si se prefiere compartir usuario+contraseña
// en vez de un link con token.
function urlPortalClienteConContrasena(slug) {
  return `${PORTAL_CLIENTE_BASE_URL}/${slug}`
}

// Enlace privado de acceso directo (sin contraseña) — solo quien lo tenga
// entra. Es el link PRINCIPAL que se comparte con el cliente (más fácil que
// dictar una contraseña); la contraseña normal sigue funcionando como alterna.
function urlAccesoDirecto(slug, token) {
  return `${PORTAL_CLIENTE_BASE_URL}/${slug}?token=${token}`
}

// El editor de descripción de tareas (EditorEnriquecido) guarda HTML — un agente por MCP lee
// mejor texto plano. Sin librería de parseo de HTML en el proyecto; suficiente para el HTML
// simple que produce ese editor (párrafos, saltos, negritas, listas, links).
function htmlATexto(html) {
  if (!html) return ''
  return html
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Campos de detalle de una tarea del equipo (descripción libre, o los de una tarea materializada
// desde plantilla) — se omiten si están vacíos para no inflar la respuesta de ver_proyecto con
// tareas que no tienen nada más que el título. Antes ninguna tarea de ver_proyecto los incluía,
// así que un agente no tenía forma de leer lo que alguien haya escrito ahí (reportado por el
// usuario: "Conectar sistema a la Web real..." en E&E Shipping tenía detalle invisible por MCP).
function detalleTarea(t) {
  return {
    ...(t.descripcion ? { descripcion: htmlATexto(t.descripcion) } : {}),
    ...(t.queHacer ? { queHacer: htmlATexto(t.queHacer) } : {}),
    ...(t.necesitasAntes ? { necesitasAntes: htmlATexto(t.necesitasAntes) } : {}),
    ...(t.queEntregas ? { queEntregas: htmlATexto(t.queEntregas) } : {}),
    ...(t.ejecutor === 'agente' ? { ejecutor: 'agente' } : {}),
    ...(t.duracionDias ? { duracionDias: t.duracionDias } : {}),
  }
}

function ok(text) {
  return { content: [{ type: 'text', text }] }
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

async function getProyecto(slug) {
  return prisma.proyecto.findFirst({
    where: { OR: [{ slug }, { id: slug }] },
    include: {
      // comentarios take 1: a calcularSalud solo le importa el comentario más
      // reciente (última actividad); ningún tool lee el hilo completo.
      tareas: { include: { comentarios: { orderBy: { creadoEn: 'desc' }, take: 1 } } },
      log: { orderBy: { fecha: 'desc' }, take: 1 },
      solicitudes: { orderBy: { creadaEn: 'desc' } },
      // Últimas notas de status (tab "Status" del panel) para ver_proyecto.
      notas: { orderBy: { creadoEn: 'desc' }, take: 10 },
    },
  })
}

// Indicador de sincronización por grupo de WhatsApp, calculado on-demand
// sobre los mensajes ya recibidos (no consulta OpenWA en vivo): "ok" si el
// último mensaje llegó dentro de HORAS_SIN_SINCRONIZAR, "revisar" si pasó más
// tiempo (puede ser inactividad real del grupo o que la sincronización esté
// fallando — ej. la sesión de OpenWA caída), "sin_datos" si nunca llegó uno.
const HORAS_SIN_SINCRONIZAR = 48

const CAMPOS_ACTIVIDAD_GRUPO = ['ultimoMensajeEn', 'ultimoAutor', 'ultimoLado', 'ultimoClienteEn', 'ultimoEquipoEn']
function actividadGuardada(p, nombreGrupo) {
  const previo = (p.proyecto?.infoClave?.grupos || [])
    .find((g) => g && String(g.nombre || '').trim().toLowerCase() === String(nombreGrupo || '').trim().toLowerCase())
  return Object.fromEntries(CAMPOS_ACTIVIDAD_GRUPO.filter((c) => previo?.[c]).map((c) => [c, previo[c]]))
}
async function estadoGrupoWhatsapp(proyectoId, nombreGrupo, ahora = Date.now()) {
  const ultimo = await prisma.mensajeWhatsApp.findFirst({
    where: { proyectoId, grupo: nombreGrupo },
    orderBy: { fechaMensaje: 'desc' },
    select: { fechaMensaje: true },
  })
  if (!ultimo) return { ultimoMensaje: null, estado: 'sin_datos' }
  const estado = (ahora - ultimo.fechaMensaje.getTime()) <= HORAS_SIN_SINCRONIZAR * 3600_000 ? 'ok' : 'revisar'
  return { ultimoMensaje: ultimo.fechaMensaje.toISOString(), estado }
}

// Mismo helper que server/src/routes/tareas.js — avisa a quienes les toca la
// tarea de una acción hecha desde una tool MCP. actor es `usuario` (req.user
// o IDENTIDAD_MCP_COMPARTIDA); crearNotificacion ya excluye al actor.
async function notificarDestinatarios(p, tarea, actor, tipo, mensaje) {
  const destinatarioIds = await destinatariosDeTarea(tarea, p.equipo)
  await crearNotificacion({ destinatarioIds, tipo, mensaje, actor, proyecto: p, tarea })
}

// Valida que los IDs de dependencias existan en el proyecto y no se autorreferencien.
// tareaId se pasa al editar una tarea existente, para que no pueda depender de sí misma.
function validarDependencias(p, dependeDeTareaIds, tareaId = null) {
  if (!dependeDeTareaIds || dependeDeTareaIds.length === 0) return null
  if (tareaId && dependeDeTareaIds.includes(tareaId)) {
    return 'Una tarea no puede depender de sí misma.'
  }
  const idsProyecto = new Set(p.tareas.map((t) => t.id))
  const invalidos = dependeDeTareaIds.filter((id) => !idsProyecto.has(id))
  if (invalidos.length > 0) {
    return `No se encontraron estas tareas en el proyecto "${p.slug}": ${invalidos.join(', ')}.`
  }
  return null
}

// Sentinels fijos de `responsable` que no son una persona concreta — distintos de los roles por
// proyecto (copy/disenador/programador/redes), que ya no se asignan desde MCP: ahora toda
// asignación a una persona se hace por nombre y se resuelve a su userId.
const RESPONSABLES_FIJOS = ['equipo', 'karla', 'admin']

// Resuelve el `responsable` que llega de un tool MCP: puede ser uno de los sentinels fijos
// ("equipo"/"karla"/"admin") o el nombre de un compañero activo del equipo (coincidencia parcial,
// igual que "mencionar" en comentar_actividad) — se resuelve a su userId antes de guardar, así el
// resto del código (asegurarResponsableValido, tareaLeCorresponde, destinatariosDeTarea) sigue
// tratándolo como una asignación directa a una persona sin saber nada de nombres.
async function resolverResponsable(responsable) {
  if (responsable === undefined) return { value: undefined }
  const normalizado = responsable.trim().toLowerCase()
  if (!normalizado) {
    return { error: 'El responsable no puede quedar en blanco. Usa "equipo" para dejarla sin asignar en particular, o el nombre de un compañero.' }
  }
  if (RESPONSABLES_FIJOS.includes(normalizado)) return { value: normalizado }

  const activos = await prisma.user.findMany({ where: { activo: true }, select: { id: true, nombre: true } })
  const exacto = activos.find((u) => (u.nombre || '').trim().toLowerCase() === normalizado)
  if (exacto) return { value: exacto.id }

  const coincidencias = activos.filter((u) => (u.nombre || '').toLowerCase().includes(normalizado))
  if (coincidencias.length === 0) {
    return { error: `No encontré a ningún compañero activo con el nombre "${responsable}". Usa "equipo" para dejarla sin asignar en particular, o revisa el nombre.` }
  }
  if (coincidencias.length > 1) {
    return { error: `"${responsable}" coincide con varias personas (${coincidencias.map((u) => u.nombre).join(', ')}) — sé más específico.` }
  }
  return { value: coincidencias[0].id }
}

// Decide en qué fase y en qué posición (orden) cae una tarea nueva (o una
// existente que se está reposicionando, vía excluirId para no interferir
// con su propia posición anterior).
// Si se da antesDeTareaId/despuesDeTareaId, la fase se toma de esa tarea de
// referencia (ignora el parámetro fase) y se inserta justo junto a ella.
// Si no, se agrega al final de la fase indicada (o la fase actual del proyecto).
//
// Tareas creadas antes de que existiera este campo quedaron todas con
// orden=0 (empatadas) — si detecta empates en la fase, primero renumera
// esas tareas de forma estable antes de calcular el punto medio, si no
// insertar "antes/después" de algo empatado no mueve nada de verdad.
async function resolverFaseYOrden(p, { fase, antesDeTareaId, despuesDeTareaId }, excluirId = null) {
  const refId = antesDeTareaId || despuesDeTareaId
  if (refId) {
    if (refId === excluirId) return { error: 'Una tarea no puede posicionarse antes/después de sí misma.' }
    const refOriginal = p.tareas.find((t) => t.id === refId)
    if (!refOriginal) return { error: `No se encontró la tarea de referencia "${refId}".` }

    let tareasFase = p.tareas.filter((t) => t.fase === refOriginal.fase && t.id !== excluirId).sort((a, b) => a.orden - b.orden)

    const hayEmpates = new Set(tareasFase.map((t) => t.orden)).size !== tareasFase.length
    if (hayEmpates) {
      tareasFase = tareasFase.map((t, idx) => ({ ...t, orden: idx }))
      await Promise.all(tareasFase.map((t) => prisma.tarea.update({ where: { id: t.id }, data: { orden: t.orden } })))
    }

    const ref = tareasFase.find((t) => t.id === refId)
    const orden = antesDeTareaId ? ordenAntesDe(tareasFase, ref) : ordenDespuesDe(tareasFase, ref)
    return { faseFinal: refOriginal.fase, orden }
  }
  const faseFinal = fase ?? getFaseActual(p)
  const tareasFase = p.tareas.filter((t) => t.fase === faseFinal)
  return { faseFinal, orden: ordenAlFinal(tareasFase) }
}

// Equivalente a resolverFaseYOrden pero para proyectos "continuo": el
// agrupador no es `fase` (siempre 1, sin significado) sino `estado`, que es
// lo que define la columna del tablero Kanban (ver server/src/lib/kanban.js).
async function resolverColumnaYOrden(p, { columna, antesDeTareaId, despuesDeTareaId }, excluirId = null) {
  const refId = antesDeTareaId || despuesDeTareaId
  if (refId) {
    if (refId === excluirId) return { error: 'Una tarjeta no puede posicionarse antes/después de sí misma.' }
    const refOriginal = p.tareas.find((t) => t.id === refId)
    if (!refOriginal) return { error: `No se encontró la tarjeta de referencia "${refId}".` }

    const tareasColumna = p.tareas.filter((t) => t.estado === refOriginal.estado && t.id !== excluirId).sort((a, b) => a.orden - b.orden)
    const ref = tareasColumna.find((t) => t.id === refId)
    const orden = antesDeTareaId ? ordenAntesDe(tareasColumna, ref) : ordenDespuesDe(tareasColumna, ref)
    return { estadoFinal: refOriginal.estado, orden }
  }
  const estadoFinal = estadoDeColumna(columna) || 'pendiente'
  const tareasColumna = p.tareas.filter((t) => t.estado === estadoFinal && t.id !== excluirId)
  return { estadoFinal, orden: ordenAlFinal(tareasColumna) }
}

function resumenSiguiente(p, t) {
  const detalle = detalleTarea(t)
  return {
    slug: p.slug,
    proyecto: p.cliente?.nombreComercial || '(sin nombre)',
    tareaId: t.id,
    titulo: t.titulo,
    ...(p.tipo === 'continuo' ? {} : { fase: t.fase }),
    ...(t.frente ? { frente: t.frente } : {}),
    responsable: t.responsable,
    ...(t.prioridad && t.prioridad !== 'normal' ? { prioridad: t.prioridad } : {}),
    ...(t.fechaLimite ? { fechaLimite: t.fechaLimite } : {}),
    ...(detalle.queHacer ? { queHacer: detalle.queHacer.slice(0, 400) } : detalle.descripcion ? { descripcion: detalle.descripcion.slice(0, 400) } : {}),
    ...(detalle.queEntregas ? { queEntregas: detalle.queEntregas.slice(0, 400) } : {}),
  }
}

// El trabajo de la IA sigue en segundo plano aunque se acabe la espera; se
// espera un rato para que un agente reciba el resultado en la misma llamada.
const ESPERA_PLAN_MS = 4 * 60_000

function esperarConLimite(promesa, ms) {
  let temporizador
  const limite = new Promise((resolve) => { temporizador = setTimeout(resolve, ms, null) })
  return Promise.race([promesa, limite]).finally(() => clearTimeout(temporizador))
}

function resumenBorradorPlan(crudo) {
  const b = borradorPlanVigente(crudo)
  if (b.estado === 'generando') return { estado: 'generando', iniciadoEn: b.iniciadoEn, iniciadoPor: b.iniciadoPor }
  if (b.estado === 'error') return { estado: 'error', mensaje: b.mensaje }
  return {
    estado: 'listo',
    ...(b.ajustando ? { ajustando: true, ajuste: b.ajustandoMensaje } : {}),
    ...(b.ultimoError ? { ultimoError: b.ultimoError.mensaje } : {}),
    tareas: b.tareas.length,
    refs: b.tareas.map(({ ref, titulo }) => `${ref}: ${titulo}`),
    supuestos: b.supuestos,
    preguntas: b.preguntas,
  }
}

// Misma selección que la bandeja "Mis tareas" del frontend (src/lib/bandejaTareas.js):
// un admin solo ve lo asignado a su persona — tareaLeCorresponde le da acceso total
// (y al coordinador/asistente sobre su proyecto) porque sirve para autorizar, no para
// armar una bandeja. Las tareas con responsable
// "equipo" quedan "al aire" y solo se listan aparte cuando se filtra por un proyecto.
// identidadCompartida: con MCP_API_KEY no hay persona, así que se listan todas las
// tareas del equipo del proyecto.
export function siguienteActividadDe(proyectos, usuario, { identidadCompartida = false, conSinAsignar = false } = {}) {
  const enCurso = []
  const disponibles = []
  const sinAsignar = []
  const esAdmin = usuario.rol === 'ADMIN'
  for (const p of proyectos) {
    for (const t of [...p.tareas].sort((a, b) => a.orden - b.orden)) {
      if (t.esCliente || t.estado === 'completada' || t.estado === 'omitida') continue
      if (!identidadCompartida) {
        if (t.soloKarlaOAdmin && !usuario.esKarla && !esAdmin) continue
        if (esAdmin ? t.responsable !== usuario.id : !tareaLeTocaPorAsignacion(t, p.equipo, usuario)) continue
      }
      if (t.estado === 'en_proceso') {
        if (identidadCompartida || t.asignadoA === usuario.nombre) enCurso.push({ ...resumenSiguiente(p, t), asignadoA: t.asignadoA })
        continue
      }
      if (t.estado !== 'pendiente' || !dependenciasResueltas(t, p.tareas)) continue
      if (t.responsable === 'equipo' && !identidadCompartida) {
        if (conSinAsignar) sinAsignar.push(resumenSiguiente(p, t))
        continue
      }
      disponibles.push(resumenSiguiente(p, t))
    }
  }
  return { enCurso, disponibles, ...(conSinAsignar ? { sinAsignar } : {}) }
}

// baseProto: dominio público de prototipos, para armar los links que se le
// devuelven a la IA (y que esta suele compartir con el cliente).
function buildServer(usuario, baseProto) {
  const server = new McpServer({ name: 'esbrillante-seguimiento', version: '1.0.0' })

  server.registerTool(
    'listar_proyectos',
    {
      title: 'Listar proyectos',
      description: 'Lista los proyectos activos (excluye los que aún no confirman anticipo) con su slug, cliente, nombre del proyecto (si tiene), paquete, status, tipo, cuántas tareas tiene pendientes el cliente y si respondió algo que el admin todavía no ha visto — útil para priorizar en qué proyecto hace falta dar seguimiento. Proyectos "finito" incluyen % de avance; proyectos "continuo" incluyen en su lugar el conteo de tarjetas por columna del tablero Kanban (columnas).',
      inputSchema: {},
    },
    async () => {
      const proyectos = await prisma.proyecto.findMany({
        where: { status: { not: 'pendiente_anticipo' } },
        include: {
          tareas: { include: { comentarios: { orderBy: { creadoEn: 'desc' }, take: 1 } } },
          // 20 entradas: tieneRespuestaNueva escanea varias; a salud solo le
          // sirve la primera.
          log: { orderBy: { fecha: 'desc' }, take: 20 },
        },
        orderBy: { creadoEn: 'desc' },
      })
      const resumen = proyectos.map((p) => {
        const salud = calcularSalud(p)
        return {
          slug: p.slug,
          cliente: p.cliente?.nombreComercial || '(sin nombre)',
          ...(p.proyecto?.nombre ? { nombre: p.proyecto.nombre } : {}),
          paquete: p.proyecto?.paquete || '(sin paquete)',
          etiquetas: p.etiquetas,
          status: p.status,
          tipo: p.tipo,
          ...(p.tipo === 'continuo' ? { columnas: contarPorColumna(p) } : { avance: calcularAvance(p) }),
          pendientesCliente: contarPendientesCliente(p),
          respuestaNuevaSinRevisar: tieneRespuestaNueva(p),
          salud: { nivel: salud.nivel, diasSinActividad: salud.diasSinActividad, sinResponsable: salud.tareasEquipoSinResponsable },
        }
      })
      return ok(JSON.stringify(resumen, null, 2))
    },
  )

  server.registerTool(
    'crear_proyecto',
    {
      title: 'Crear proyecto',
      description: 'Da de alta un proyecto nuevo en el Sistema de Seguimiento para poder empezar a reportarle avance. No confirma pagos ni cierra proyectos: anticipoConfirmado es solo informativo (si es false, el proyecto queda en status "pendiente_anticipo" hasta que se confirme desde el panel admin). La respuesta incluye el slug, la contraseña del portal del cliente, y urlPortalCliente — el link PRINCIPAL para compartir con el cliente: YA incluye el token de acceso directo, así que entra sin pedir contraseña (ej. "https://proyectosweb.esbrillante.mx/cliente/{slug}?token=..."). urlPortalClienteConContrasena es el link alterno sin token, para cuando prefieras compartir usuario+contraseña en vez de un link. No hace falta construir ninguno manualmente. Soporta dos tipos de proyecto (parámetro tipo): "finito" (default, con fases y fecha de entrega) o "continuo" (servicio recurrente sin fecha de cierre, gestionado con un tablero Kanban de columnas Todo/Doing/Revisión/Done — en ese caso se ignoran fases y fechaEstimadaEntrega; usa registrar_actividad/solicitar_al_cliente con el parámetro columna, y mover_a_revision, para trabajar sobre el tablero). Para un proyecto que corresponda a un paquete conocido (no un caso muy a medida), usa listar_plantillas primero y pasa plantillaId aquí — así el proyecto arranca con el checklist real de actividades core y sus dependencias correctas, en vez de tener que inventarlas una por una con registrar_actividad/solicitar_al_cliente después.',
      inputSchema: {
        clienteNombre: z.string().describe('Nombre comercial del cliente'),
        nombre: z.string().optional().describe('Nombre del proyecto, distinto del cliente (ej. "Sitio Web", "SEO mensual"). Se muestra como "Cliente · Nombre" y distingue varios proyectos del mismo cliente.'),
        contactoNombre: z.string().optional().describe('Nombre del contacto principal del cliente'),
        correo: z.string().optional().describe('Correo del contacto principal'),
        paquete: z.string().optional().describe('Nombre del paquete/tipo de proyecto. Default: "Personalizado"'),
        descripcion: z.string().optional().describe('Descripción libre de qué trata el proyecto y qué se busca lograr — le da contexto al equipo. Se puede editar después con editar_proyecto.'),
        tipo: z.enum(['finito', 'continuo']).optional().describe('Tipo de proyecto. "finito" (default): tiene fases y converge a una entrega. "continuo": servicio recurrente sin fecha de cierre, se gestiona con un tablero Kanban (Todo/Doing/Revisión/Done) en vez de fases — en este modo se ignoran fases y fechaEstimadaEntrega.'),
        fases: z.array(z.object({
          numero: z.number().int(),
          nombre: z.string(),
          fechaEstimada: z.string().optional().describe('Fecha estimada de esa fase, YYYY-MM-DD'),
          requierePago: z.boolean().optional().describe('true si esta fase no arranca hasta confirmar un pago adicional (ej. Parte A de Fase 2)'),
          pagoConfirmado: z.boolean().optional().describe('true si ese pago ya se confirmó'),
        })).optional()
          .describe('Fases del proyecto en orden, ej. [{"numero":1,"nombre":"Fase 1 — Auth","fechaEstimada":"2026-08-15"}]. Si se omite, usa un default genérico de 3 fases (Planeación/Desarrollo/Entrega) — o las fases de la plantilla si se pasó plantillaId. Solo aplica a tipo "finito"; se ignora en proyectos "continuo".'),
        fechaInicio: z.string().optional().describe('Fecha de inicio en formato YYYY-MM-DD. Default: hoy'),
        fechaEstimadaEntrega: z.string().optional().describe('Fecha estimada de entrega en formato YYYY-MM-DD. Solo aplica a tipo "finito".'),
        anticipoConfirmado: z.boolean().describe('true SOLO si consta que el anticipo/pago inicial ya fue confirmado y recibido. Si no estás seguro, usa false.'),
        passwordCliente: z.string().optional().describe('Contraseña de acceso al portal del cliente. Si se omite, se genera una automáticamente.'),
        plantillaId: z.string().optional().describe('ID de una plantilla (ver listar_plantillas) para arrancar el proyecto con su checklist real de actividades y dependencias, en vez de vacío. Las tareas se filtran por condicionesTecnicas/extras igual que en el asistente de "Nuevo proyecto" del panel admin.'),
        condicionesTecnicas: z.record(z.boolean()).optional().describe('Flags técnicos del proyecto (ej. requiereCloudflare, requiereCorreos, requiereAnalytics, requiereSearchConsole, requierePluginAdicional, requiereCapacitacion) — determinan qué tareas condicionales de la plantilla se incluyen. Solo aplica si se pasa plantillaId.'),
        extras: z.array(z.string()).optional().describe('Nombres exactos de los extras contratados (ej. "Carga de productos (Ecommerce)", "Pasarela de pago (Stripe / MercadoPago / PayPal)", "Blog con entradas iniciales", "SEO avanzado") — también determinan qué tareas condicionales de la plantilla se incluyen. Solo aplica si se pasa plantillaId.'),
        equipo: z.object({
          copy: z.union([z.string(), z.array(z.string())]).optional().describe('userId (o varios, si más de una persona cubre este rol en el proyecto) de quien hace copy/contenido'),
          disenador: z.union([z.string(), z.array(z.string())]).optional().describe('userId (o varios) de quien diseña'),
          programador: z.union([z.string(), z.array(z.string())]).optional().describe('userId (o varios) de quien programa, o "no_aplica" si el proyecto no lo requiere'),
          redes: z.union([z.string(), z.array(z.string())]).optional().describe('userId (o varios) de quien lleva redes sociales en este proyecto'),
          adminProyecto: z.union([z.string(), z.array(z.string())]).optional().describe('userId (o varios) de quien administra/coordina el proyecto'),
          asistente: z.union([z.string(), z.array(z.string())]).optional().describe('userId (o varios) de quien asiste al coordinador: puede ver y ajustar cualquier tarea del equipo de este proyecto (iniciar, completar, editar, reasignar), igual que el coordinador. No se le asignan tareas por rol.'),
        }).optional().describe('Quiénes participan en el equipo de este proyecto, por rol (userId de un usuario real del sistema — un rol puede tener más de una persona, ej. dos diseñadores). Importante definirlo desde la creación: sin esto, las tareas de rol genérico (responsable=copy/disenador/programador/redes) no le aparecen a nadie en "Mis tareas" hasta que se asigne después.'),
        areas: z.array(z.enum(['web', 'diseno_grafico', 'redes_sociales'])).optional().describe('Área(s) de trabajo a las que pertenece el proyecto — determina a quién le aparece por defecto en su dashboard (cada admin ve por defecto solo los proyectos de su área). Un proyecto integral que cruza varias áreas lleva varias en el arreglo. Si se omite, el proyecto queda visible en cualquier filtro de área.'),
        driveFolderId: z.string().optional().describe('ID de una carpeta de Drive YA EXISTENTE para usar como carpeta del proyecto (ej. si el cliente ya compartió una carpeta propia) — si se omite, el sistema crea una carpeta nueva automáticamente (requiere Drive configurado en el servidor). Es el ID de la carpeta, no la URL completa. Visible después con ver_proyecto como driveFolderUrl, y listable con listar_archivos_drive_proyecto.'),
      },
    },
    async ({ clienteNombre, nombre, contactoNombre, correo, paquete, descripcion, tipo, fases, fechaInicio, fechaEstimadaEntrega, anticipoConfirmado, passwordCliente, plantillaId, condicionesTecnicas, extras, equipo, areas, driveFolderId }) => {
      const slug = generarSlug(clienteNombre)
      const tipoFinal = tipo === 'continuo' ? 'continuo' : 'finito'
      const password = passwordCliente || generarPasswordSimple()
      const accessToken = generarAccessToken()
      const paqueteFinal = paquete || 'Personalizado'

      let equipoFinal = {}
      try {
        equipoFinal = await validarYNormalizarEquipo(prisma, equipo)
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }

      let tareasFinal = []
      if (tipoFinal === 'finito' && plantillaId) {
        try {
          tareasFinal = await materializarTareasDesdePlantilla(plantillaId, condicionesTecnicas, extras)
        } catch (err) {
          if (err.status) return fail(err.message)
          throw err
        }
      }

      const plantillaUsada = plantillaId ? await prisma.plantilla.findUnique({ where: { id: plantillaId }, select: { fases: true } }) : null
      const fasesFinal = tipoFinal === 'continuo' ? [] : (fases?.length ? fases : plantillaUsada?.fases?.length ? plantillaUsada.fases : [
        { numero: 1, nombre: 'Planeación' },
        { numero: 2, nombre: 'Desarrollo' },
        { numero: 3, nombre: 'Entrega' },
      ])

      const p = await prisma.$transaction(async (tx) => {
        const proyecto = await tx.proyecto.create({
          data: {
            slug,
            tipo: tipoFinal,
            status: anticipoConfirmado ? 'activo' : 'pendiente_anticipo',
            cliente: { nombreComercial: clienteNombre, contactoNombre: contactoNombre || '', correo: correo || '', whatsapp: '', participantes: [] },
            proyecto: {
              paquete: paqueteFinal,
              ...(nombre?.trim() ? { nombre: nombre.trim().slice(0, 80) } : {}),
              descripcion: descripcion || '',
              fases: fasesFinal,
              extras: extras || [],
              fechaInicio: fechaInicio || new Date().toISOString().slice(0, 10),
              fechaEstimadaEntrega: tipoFinal === 'continuo' ? null : (fechaEstimadaEntrega || null),
              anticipoConfirmado,
            },
            condicionesTecnicas: condicionesTecnicas || {},
            equipo: equipoFinal,
            areas: areas || [],
            driveRespuestasId: driveFolderId || null,
            passwordCliente: password,
            clienteAccessToken: accessToken,
            linksCliente: { drive: '', brief: '', boceto: '', diseno: '' },
            tiempos: { inicio: anticipoConfirmado ? new Date().toISOString() : null, cierre: null, pausas: [] },
          },
        })

        if (tareasFinal.length) {
          await tx.tarea.createMany({ data: tareasFinal.map((t) => ({ ...t, proyectoId: proyecto.id })) })
        }

        return proyecto
      })
      await logEntry(p.id, usuario.nombre, 'Proyecto creado', `Paquete: ${paqueteFinal}${plantillaId ? ` — desde plantilla (${tareasFinal.length} tareas)` : ''}`)
      await activarTareasClienteDisponibles(p.id)

      let avisoDrive = ''
      if (!driveFolderId && driveConfigurado()) {
        try {
          const carpetaId = await obtenerOCrearCarpetaProyecto(p)
          await prisma.proyecto.update({ where: { id: p.id }, data: { driveRespuestasId: carpetaId } })
        } catch (err) {
          console.error('Error creando carpeta de Drive al crear proyecto:', err)
          avisoDrive = ' (No se pudo crear la carpeta de Drive automáticamente — revisa los logs del servidor.)'
        }
      }

      emitirCambio(p.id)

      const avisoAnticipo = anticipoConfirmado ? '' : ' Status: "pendiente_anticipo" — confirma el anticipo desde el panel admin cuando corresponda.'
      const resumenTareas = tareasFinal.length
        ? `\nTareas creadas desde la plantilla (${tareasFinal.length}): ${JSON.stringify(tareasFinal.map((t) => ({ id: t.id, titulo: t.titulo, fase: t.fase, responsable: t.responsable })))}\nUsa editar_actividad con estos IDs si necesitas reasignar alguna a una persona específica.`
        : ''
      return ok(`Proyecto "${clienteNombre}" creado (tipo: ${tipoFinal}). slug: "${p.slug}". Contraseña del portal del cliente: "${password}". urlPortalCliente (link principal, ya con token — entra sin pedir contraseña): "${urlAccesoDirecto(p.slug, accessToken)}". urlPortalClienteConContrasena (alterno, sin token): "${urlPortalClienteConContrasena(p.slug)}".${avisoAnticipo}${avisoDrive}${resumenTareas}`)
    },
  )

  server.registerTool(
    'listar_plantillas',
    {
      title: 'Listar plantillas de proyecto',
      description: 'Lista las plantillas (checklists de actividades por tipo de paquete web) disponibles, con sus fases y tareas — incluyendo dependencias entre tareas, condicion (para qué se filtran con condicionesTecnicas/extras al crear el proyecto) y responsable. Úsala ANTES de crear_proyecto para elegir la plantilla que mejor corresponda al paquete contratado, en vez de inventar el checklist de actividades desde cero — así el proyecto arranca con las actividades core correctas y en el orden correcto.',
      inputSchema: {},
    },
    async () => {
      const plantillas = await prisma.plantilla.findMany({
        include: { tareas: { orderBy: [{ fase: 'asc' }, { orden: 'asc' }] } },
        orderBy: { creadoEn: 'asc' },
      })
      const resumen = plantillas.map((pl) => ({
        id: pl.id,
        nombre: pl.nombre,
        area: pl.area,
        descripcion: pl.descripcion || null,
        fases: pl.fases,
        tareas: pl.tareas.map((t) => ({
          id: t.id,
          fase: t.fase,
          titulo: t.titulo,
          responsable: t.responsable,
          dependencias: t.dependencias,
          condicion: t.condicion,
          esCliente: t.esCliente,
        })),
      }))
      return ok(JSON.stringify(resumen, null, 2))
    },
  )

  server.registerTool(
    'cambiar_tipo_proyecto',
    {
      title: 'Cambiar tipo de proyecto',
      description: 'Convierte un proyecto ya existente entre "finito" (fases) y "continuo" (tablero Kanban Todo/Doing/Revisión/Done) — útil cuando un proyecto se dio de alta con el tipo equivocado. Al pasar a "continuo" las tareas conservan su estado actual (que es justo lo que define su columna en el tablero: pendiente→Todo, en_proceso→Doing, completada→Done) y solo se resetea su fase. Al volver a "finito" todas las tareas quedan en Fase 1 (hay que reorganizarlas a mano con editar_actividad) y cualquier tarjeta en Revisión pasa a "en proceso". No pierde tareas ni las borra.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        tipo: z.enum(['finito', 'continuo']).describe('Nuevo tipo del proyecto'),
      },
    },
    async ({ slug, tipo }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (p.tipo === tipo) return ok(`El proyecto "${slug}" ya es de tipo "${tipo}".`)

      if (tipo === 'continuo') {
        await prisma.proyecto.update({ where: { id: p.id }, data: { tipo, proyecto: { ...p.proyecto, fases: [] } } })
        await prisma.tarea.updateMany({ where: { proyectoId: p.id }, data: { fase: 1 } })
      } else {
        const fasesFinal = p.proyecto?.fases?.length ? p.proyecto.fases : [
          { numero: 1, nombre: 'Planeación' },
          { numero: 2, nombre: 'Desarrollo' },
          { numero: 3, nombre: 'Entrega' },
        ]
        await prisma.proyecto.update({ where: { id: p.id }, data: { tipo, proyecto: { ...p.proyecto, fases: fasesFinal } } })
        await prisma.tarea.updateMany({ where: { proyectoId: p.id }, data: { fase: 1 } })
        await prisma.tarea.updateMany({ where: { proyectoId: p.id, estado: 'revision' }, data: { estado: 'en_proceso' } })
      }

      await logEntry(p.id, usuario.nombre, 'Tipo de proyecto cambiado', `${p.tipo} → ${tipo}`)
      emitirCambio(p.id)

      return ok(`Proyecto "${slug}" convertido a tipo "${tipo}".`)
    },
  )

  server.registerTool(
    'actualizar_fase',
    {
      title: 'Actualizar fecha o estado de pago de una fase',
      description: 'Actualiza la fecha estimada y/o el estado de pago de una fase ya existente en un proyecto (ej. marcar que se confirmó el pago que desbloquea la Fase 2, o ajustar su fecha estimada). Solo actualiza los campos que se manden. Visible de inmediato en el portal del cliente.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        numero: z.number().int().describe('Número de la fase a actualizar'),
        fechaEstimada: z.string().optional().describe('Nueva fecha estimada, YYYY-MM-DD'),
        requierePago: z.boolean().optional().describe('true si esta fase requiere confirmar un pago para arrancar'),
        pagoConfirmado: z.boolean().optional().describe('true si ese pago ya se confirmó (desbloquea la fase en el portal del cliente)'),
      },
    },
    async ({ slug, numero, fechaEstimada, requierePago, pagoConfirmado }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (p.tipo === 'continuo') return fail(`El proyecto "${slug}" es de tipo continuo y no usa fases. Usa registrar_actividad/solicitar_al_cliente con columna, o mover_a_revision, para trabajar sobre su tablero Kanban.`)

      const fases = p.proyecto?.fases || []
      const idx = fases.findIndex((f) => f.numero === numero)
      if (idx === -1) return fail(`El proyecto "${slug}" no tiene una fase número ${numero}.`)

      const faseActualizada = { ...fases[idx] }
      if (fechaEstimada !== undefined) faseActualizada.fechaEstimada = fechaEstimada
      if (requierePago !== undefined) faseActualizada.requierePago = requierePago
      if (pagoConfirmado !== undefined) faseActualizada.pagoConfirmado = pagoConfirmado

      const fasesFinal = [...fases]
      fasesFinal[idx] = faseActualizada

      await prisma.proyecto.update({
        where: { id: p.id },
        data: { proyecto: { ...p.proyecto, fases: fasesFinal } },
      })
      await logEntry(p.id, usuario.nombre, 'Fase actualizada', `Fase ${numero} — ${faseActualizada.nombre}`)
      await activarTareasClienteDisponibles(p.id)
      emitirCambio(p.id)

      return ok(`Fase ${numero} ("${faseActualizada.nombre}") actualizada.`)
    },
  )

  server.registerTool(
    'importar_alcance',
    {
      title: 'Importar lo contratado desde la propuesta de Perfex',
      description: 'Trae al proyecto lo que el cliente contrató según su propuesta en Perfex, SIN precios: cada concepto con su descripción y detalle. Los addons opcionales quedan "por_confirmar" hasta confirmarlos o descartarlos con actualizar_alcance. Es la base para armar el plan de trabajo. Reimportar conserva lo ya confirmado o descartado. Solo admins.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        propuesta: z.string().describe('Número de la propuesta (ej. "PROEB-000467"), su id ("467") o su link del CRM'),
        confirmarCompartida: z.boolean().optional().describe('true para ligarla aunque ya esté ligada a otro proyecto (p. ej. una propuesta con dos servicios que se trabajan por separado)'),
      },
    },
    async ({ slug, propuesta, confirmarCompartida }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede importar el alcance.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (!crmConfigurado()) return fail('El CRM no está configurado en el servidor.')
      try {
        const alcance = await importarAlcance(p, propuesta, usuario.nombre, { confirmarCompartida: confirmarCompartida === true })
        return ok(JSON.stringify(alcance, null, 2))
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'actualizar_alcance',
    {
      title: 'Confirmar o descartar un addon del alcance',
      description: 'Cambia el estado de un concepto opcional (addon) del alcance importado de Perfex: "confirmado" si el cliente sí lo contrató, "descartado" si no, o "por_confirmar" para regresarlo. Los conceptos base no se cambian. Ver los ids con ver_proyecto (campo alcance). Solo admins.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        conceptoId: z.string().describe('id del concepto, tal como aparece en alcance.conceptos de ver_proyecto'),
        estado: z.enum(['confirmado', 'descartado', 'por_confirmar']).describe('Nuevo estado del addon'),
      },
    },
    async ({ slug, conceptoId, estado }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede actualizar el alcance.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      try {
        const concepto = await cambiarEstadoConcepto(p, conceptoId, estado, usuario.nombre)
        return ok(`"${concepto.descripcion}" quedó ${estado.replace('_', ' ')}.`)
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'generar_plan_ia',
    {
      title: 'Generar con IA el borrador del plan de trabajo',
      description: 'La IA interna propone el plan de trabajo del proyecto a partir de su alcance contratado (importar_alcance primero): fases, tareas en orden con dependencias, quién las hace (equipo o cliente), si las ejecuta un agente de IA (Claude Code, OpenCode) una vez que una persona las inicia, duración en días, supuestos y preguntas por confirmar. Solo planea conceptos incluidos o confirmados. NO crea tareas: deja un borrador que se aplica con aplicar_plan_ia. Si el proyecto tiene sitio actual (contexto técnico, dominio o un dominio en el alcance), antes lo revisa (páginas, sitemap, tecnología); si no puede entrar, agrega como primera tarea que un agente local lo revise. Generarlo de nuevo reemplaza el borrador anterior. Se afina después con afinar_plan_ia. La IA trabaja en segundo plano: esta herramienta espera hasta 4 minutos y regresa el borrador si ya terminó; si no, avisa que sigue generando y el resultado se consulta después con ver_proyecto (borradorPlan.estado: generando, listo o error con su mensaje). Solo admins.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        notas: z.string().max(2000).optional().describe('Contexto o indicaciones para la IA antes de armar el plan (ej. "el cliente ya tiene el contenido listo", "no incluyas redes sociales"). Tienen prioridad sobre las plantillas.'),
      },
    },
    async ({ slug, notas }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede generar el plan con IA.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (!iaConfigurada()) return fail('La IA no está configurada en el servidor.')
      try {
        const { terminado } = await iniciarGeneracionPlan(p, usuario.nombre, { notas })
        const resultado = await esperarConLimite(terminado, ESPERA_PLAN_MS)
        if (!resultado) return ok('La IA sigue armando el plan en segundo plano. Revisa en unos minutos con ver_proyecto (borradorPlan.estado).')
        if (resultado.descartado) return fail('El borrador se descartó o se volvió a generar mientras la IA trabajaba.')
        if (!resultado.ok) return fail(`No se pudo generar el plan: ${resultado.mensaje}`)
        return ok(JSON.stringify(resultado.borradorPlan, null, 2))
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'afinar_plan_ia',
    {
      title: 'Afinar con IA el borrador del plan de trabajo',
      description: 'Pide a la IA un ajuste al borrador de plan existente (generar_plan_ia primero), como en un chat: "quita las tareas de redes", "agrega una ronda de revisión más", "junta las fases 2 y 3". La IA recibe el plan actual y la conversación previa y regresa el plan completo corregido más una respuesta corta de lo que cambió. NO crea tareas: el borrador se sigue aplicando con aplicar_plan_ia. Si la IA responde algo inválido, el borrador anterior se conserva. La IA trabaja en segundo plano: esta herramienta espera hasta 4 minutos y regresa el plan ajustado si ya terminó; si no, avisa que sigue ajustando y el resultado se consulta después con ver_proyecto (borradorPlan.ajustando / ultimoError). Solo admins.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        instruccion: z.string().min(1).max(2000).describe('El ajuste que se quiere en el plan, en lenguaje natural'),
      },
    },
    async ({ slug, instruccion }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede afinar el plan con IA.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (!iaConfigurada()) return fail('La IA no está configurada en el servidor.')
      try {
        const { terminado } = await iniciarAjustePlan(p, instruccion, usuario.nombre)
        const resultado = await esperarConLimite(terminado, ESPERA_PLAN_MS)
        if (!resultado) return ok('La IA sigue aplicando el ajuste en segundo plano. Revisa en unos minutos con ver_proyecto (borradorPlan.ajustando).')
        if (resultado.descartado) return fail('El borrador se descartó o se volvió a generar mientras la IA trabajaba.')
        if (!resultado.ok) return fail(`No se pudo ajustar el plan (el borrador anterior se conserva): ${resultado.mensaje}`)
        const respuesta = resultado.borradorPlan.conversacion.at(-1)?.texto || ''
        return ok(`${respuesta}\n\n${JSON.stringify(resultado.borradorPlan, null, 2)}`)
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'aplicar_plan_ia',
    {
      title: 'Crear las tareas del borrador de plan IA',
      description: 'Convierte el borrador de plan generado con generar_plan_ia en tareas reales del proyecto, con sus dependencias, ejecutor y duración. Se pueden dejar fuera tareas del borrador por su ref; las dependencias hacia ellas se quitan. Agrega al proyecto las fases del borrador que no existan y calcula la entrega, las fechas de etapa y la fecha límite de cada tarea del equipo (días hábiles por dependencias y duración). Al terminar, el borrador se borra. Solo admins.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        excluirRefs: z.array(z.string()).optional().describe('refs de las tareas del borrador que NO se deben crear (campo ref de cada tarea en generar_plan_ia o ver_proyecto)'),
      },
    },
    async ({ slug, excluirRefs }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede aplicar el plan.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      try {
        const { creadas } = await aplicarBorradorPlan(p, { excluirRefs: excluirRefs || [] }, usuario.nombre)
        return ok(`Plan aplicado: ${creadas} tarea${creadas === 1 ? '' : 's'} creada${creadas === 1 ? '' : 's'}.`)
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'actualizar_status_ia',
    {
      title: 'Actualizar con IA el status del proyecto',
      description: 'La IA interna lee los mensajes recientes del grupo de WhatsApp del proyecto, sus tareas y notas de status, deja un resumen como nota de status (autor "Foco (IA)") y propone sugerencias de un clic: confirmar una tarea que el chat da por terminada, crear una tarea del cliente o del equipo, o un mensaje de seguimiento para el grupo. Nada se aplica solo: revisa las sugerencias con ver_sugerencias y resuélvelas con aplicar_sugerencia o descartar_sugerencia. Solo admin.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
      },
    },
    async ({ slug }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede actualizar el status con IA.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (!iaConfigurada()) return fail('La IA no está configurada en el servidor.')
      try {
        const { terminado } = await iniciarStatusIA(p, usuario.nombre)
        const resultado = await esperarConLimite(terminado, ESPERA_PLAN_MS)
        if (!resultado) return ok('La IA sigue trabajando en segundo plano. Revisa en unos minutos con ver_sugerencias.')
        if (!resultado.ok) return fail(`No se pudo actualizar el status: ${resultado.mensaje}`)
        return ok(JSON.stringify(await listarSugerencias(p), null, 2))
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'ver_sugerencias',
    {
      title: 'Ver sugerencias de Foco',
      description: 'Lista las sugerencias del coordinador IA de un proyecto: "pendientes" (por aplicar o descartar) y las últimas "resueltas". Cada una trae id, tipo (confirmar_completada | crear_tarea_cliente | crear_tarea_equipo | mensaje_grupo), titulo, detalle, motivo, texto (borrador del mensaje al grupo) y la tarea relacionada con sus responsables. Solo admin.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
      },
    },
    async ({ slug }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede ver las sugerencias de Foco.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      return ok(JSON.stringify(await listarSugerencias(p), null, 2))
    },
  )

  server.registerTool(
    'aplicar_sugerencia',
    {
      title: 'Aplicar una sugerencia de Foco',
      description: 'Aplica una sugerencia pendiente (ver_sugerencias). confirmar_completada exige accion: "preguntar" (notifica en Foco al responsable preguntando si ya terminó la tarea; la tarea sigue abierta) o "completar" (la marca completada como desde el tablero). crear_tarea_cliente / crear_tarea_equipo crean la tarea; titulo y detalle opcionales la editan antes de crearla. mensaje_grupo envía el mensaje al grupo de WhatsApp del proyecto; texto opcional reemplaza el borrador. Si el envío falla, la sugerencia sigue pendiente. Solo admin.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        id: z.string().describe('ID de la sugerencia (de ver_sugerencias)'),
        accion: z.enum(['preguntar', 'completar']).optional().describe('Solo para confirmar_completada: "preguntar" al responsable o "completar" la tarea'),
        titulo: z.string().max(160).optional().describe('Solo para crear tareas: título final de la tarea, si se quiere cambiar el sugerido'),
        detalle: z.string().max(2000).optional().describe('Solo para crear tareas: descripción o instrucciones para el cliente, si se quieren cambiar'),
        texto: z.string().max(1500).optional().describe('Solo para mensaje_grupo: texto final del mensaje, si se quiere cambiar el borrador'),
      },
    },
    async ({ slug, id, accion, titulo, detalle, texto }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede aplicar sugerencias de Foco.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      try {
        const resultado = await aplicarSugerencia(p, id, { accion, titulo, detalle, texto }, usuario)
        return ok(resultado.detalle)
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'descartar_sugerencia',
    {
      title: 'Descartar una sugerencia de Foco',
      description: 'Descarta una sugerencia pendiente del coordinador IA (ver_sugerencias) sin hacer nada más; queda registrada como descartada. Solo admin.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        id: z.string().describe('ID de la sugerencia (de ver_sugerencias)'),
      },
    },
    async ({ slug, id }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede descartar sugerencias de Foco.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      try {
        await descartarSugerencia(p, id, usuario)
        return ok('Sugerencia descartada.')
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'reprogramar_fechas',
    {
      title: 'Reprogramar las fechas del proyecto con el avance real',
      description: 'Úsala cuando hay atrasos o desfase en el workflow y las fechas ya no cuadran. Recalcula con el avance real: las tareas completadas terminan el día en que se completaron y las pendientes o en curso empiezan hoy (o al terminar su dependencia) y duran sus duracionDias en días hábiles. Sin aplicar, solo muestra la vista previa (entrega estimada antes → después, etapas y fechas límite de tareas del equipo que cambian). Con aplicar=true guarda los cambios y queda en el Historial. Nunca pisa fechas puestas a mano. No aplica a proyectos continuos. Solo admins.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        aplicar: z.boolean().optional().describe('true para guardar las nuevas fechas; sin él (o false) solo devuelve la vista previa'),
      },
    },
    async ({ slug, aplicar }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede reprogramar las fechas.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      try {
        const r = aplicar ? await aplicarReprogramacion(p, usuario.nombre) : calcularReprogramacion(p)
        if (!r.hayCambios) return ok('Las fechas ya están al día; no hay nada que reprogramar.')
        const lineas = [aplicar ? 'Fechas reprogramadas.' : 'Vista previa (no se guardó nada; usa aplicar=true para guardar):']
        if (r.entregaNueva !== r.entregaAntes) {
          const desfase = r.diasDesfase != null ? ` (${r.diasDesfase >= 0 ? '+' : ''}${r.diasDesfase} días hábiles)` : ''
          lineas.push(r.entregaManual
            ? `Entrega: la calculada sería ${r.entregaNueva}${desfase}, pero se conserva ${r.entregaAntes} porque se puso a mano.`
            : `Entrega: ${r.entregaAntes || 'sin fecha'} → ${r.entregaNueva}${desfase}`)
        }
        for (const f of r.fases) lineas.push(`Etapa ${f.numero}${f.nombre ? ` (${f.nombre})` : ''}: ${f.antes || 'sin fecha'} → ${f.nueva}`)
        for (const t of r.tareas) lineas.push(`Tarea "${t.titulo}": ${t.antes || 'sin fecha'} → ${t.nueva}`)
        if (r.fechasManuales) lineas.push(`Se respetan ${r.fechasManuales} fecha${r.fechasManuales === 1 ? '' : 's'} puesta${r.fechasManuales === 1 ? '' : 's'} a mano.`)
        return ok(lineas.join('\n'))
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'vincular_factura',
    {
      title: 'Ligar una factura de Perfex al anticipo o a una fase',
      description: 'Liga una factura del CRM (Perfex) a un proyecto para que Foco siga su pago solo: cuando el anticipo queda pagado, el proyecto se activa; cuando se paga la factura de una fase, esa fase se desbloquea. Foco guarda solo el número, el estado (pendiente, parcial, pagada, vencida, cancelada) y el porcentaje pagado — nunca montos. Revisa Perfex al ligarla y luego cada hora. Con pagadoDesdeInicio=true (sin numero) marca anticipo y todas las fases como pagadas, para clientes que liquidan todo de entrada. Solo admins.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        numero: z.string().optional().describe('Número de factura de Perfex tal como aparece en el CRM (ej. "EB-002481") o su id interno'),
        destino: z.string().optional().describe('"anticipo" o "fase:<número>" (ej. "fase:3"). Requerido junto con numero'),
        pagadoDesdeInicio: z.boolean().optional().describe('true para marcar el proyecto como pagado por completo desde el inicio, sin factura'),
        confirmarCompartida: z.boolean().optional().describe('true para ligar la factura aunque ya esté ligada a otro proyecto (una factura que cubre dos servicios)'),
      },
    },
    async ({ slug, numero, destino, pagadoDesdeInicio, confirmarCompartida }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede ligar facturas o marcar pagos.')
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (pagadoDesdeInicio) {
        await marcarPagadoDesdeInicio(p, usuario.nombre)
        return ok(`Proyecto "${slug}" marcado como pagado desde el inicio: anticipo y fases con pago confirmados.`)
      }
      if (!numero || !destino) return fail('Manda numero y destino ("anticipo" o "fase:<número>"), o pagadoDesdeInicio=true.')
      if (!crmConfigurado()) return fail('El CRM no está configurado en el servidor.')
      try {
        const pago = await vincularFactura(p, { numero, destino, confirmarCompartida: confirmarCompartida === true }, usuario.nombre)
        return ok(`Factura ${pago.numero} ligada a ${destino} — estado: ${pago.estado}, ${pago.porcentaje}% pagado. Status del proyecto: ${p.status}.`)
      } catch (err) {
        if (err.status) return fail(err.message)
        throw err
      }
    },
  )

  server.registerTool(
    'editar_proyecto',
    {
      title: 'Editar nombre, descripción, info clave, fecha de entrega o carpeta de Drive del proyecto',
      description: 'Actualiza el nombre del proyecto (ej. "Sitio Web", se muestra como "Cliente · Nombre"), la descripción libre del proyecto, su información clave, su fecha estimada de entrega y/o su carpeta de Drive asociada. Manda solo los campos que quieras cambiar — no toca los que omitas. La descripción se sobreescribe por completo (no se concatena). infoClave reemplaza por completo la info clave (dominio, grupoWhatsapp, extras) — lee ver_proyecto primero y manda el objeto completo. fechaEstimadaEntrega no aplica a proyectos "continuo" (no tienen fecha de cierre); para la fecha de una fase puntual usa actualizar_fase.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        nombre: z.string().optional().describe('Nuevo nombre del proyecto, sin el nombre del cliente (ej. "Sitio Web", "SEO mensual"), máx. 80 caracteres. Pasa "" para quitarlo y mostrar solo el nombre del cliente.'),
        descripcion: z.string().optional().describe('Nueva descripción del proyecto'),
        fechaEstimadaEntrega: z.string().optional().describe('Nueva fecha estimada de entrega, formato YYYY-MM-DD. Solo aplica a proyectos "finito".'),
        infoClave: z.object({
          dominio: z.string().nullable().optional().describe('Dominio del proyecto (ej. midominio.com)'),
          grupoWhatsapp: z.string().nullable().optional().describe('Grupo de WhatsApp único (forma legado — usa grupos si hay varios)'),
          grupos: z.array(z.object({
            nombre: z.string().describe('Nombre exacto del grupo en WhatsApp o del espacio en Google Chat'),
            etiqueta: z.string().optional().describe('Etiqueta corta del enfoque (ej. "Diseños", "Prototipos", "Copywriting")'),
            nota: z.string().optional().describe('Nota del enfoque de ese grupo'),
            canal: z.enum(['whatsapp', 'google-chat']).optional().describe('Canal del grupo: whatsapp (default, lo sincroniza el puente OpenWA) o google-chat (espacio de Google Chat, lo sincroniza el server)'),
          })).optional().describe('Grupos de WhatsApp / espacios de Google Chat del proyecto — un proyecto puede tener varios (trabajo en paralelo). Reemplaza la lista completa; el primer grupo queda como principal.'),
          extras: z.array(z.object({ etiqueta: z.string(), valor: z.string() })).optional().describe('Datos libres adicionales (ej. "Redes sociales del cliente", "Hosting")'),
        }).optional().describe('Información clave del proyecto — reemplaza el objeto completo'),
        driveFolderId: z.string().nullable().optional().describe('ID de la carpeta de Drive del proyecto (no la URL completa). Pasa "" o null para quitar la asociación actual. No crea la carpeta — solo la vincula; para crear una automáticamente, omite este campo al usar crear_proyecto.'),
      },
    },
    async ({ slug, nombre, descripcion, fechaEstimadaEntrega, infoClave, driveFolderId }) => {
      if (nombre === undefined && descripcion === undefined && fechaEstimadaEntrega === undefined && infoClave === undefined && driveFolderId === undefined) {
        return fail('Manda al menos nombre, descripcion, fechaEstimadaEntrega, infoClave o driveFolderId.')
      }
      if (infoClave?.grupos !== undefined) {
        const invalidos = infoClave.grupos.filter((g) => !g || !String(g.nombre || '').trim())
        if (invalidos.length) return fail('Cada grupo necesita al menos su nombre.')
      }

      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (fechaEstimadaEntrega !== undefined && p.tipo === 'continuo') {
        return fail(`El proyecto "${slug}" es de tipo continuo y no tiene fecha de entrega.`)
      }

      const cambios = {}
      if (nombre !== undefined) cambios.nombre = nombre.trim().slice(0, 80)
      if (descripcion !== undefined) cambios.descripcion = descripcion
      if (fechaEstimadaEntrega !== undefined) cambios.fechaEstimadaEntrega = fechaEstimadaEntrega
      if (infoClave !== undefined) {
        cambios.infoClave = {
          dominio: infoClave.dominio ?? p.proyecto?.infoClave?.dominio ?? null,
          grupoWhatsapp: infoClave.grupoWhatsapp ?? p.proyecto?.infoClave?.grupoWhatsapp ?? null,
          // Grupos múltiples: si mandan grupos[], el primero queda como
          // grupoWhatsapp (forma legada) para no dejar dos fuentes de verdad.
          ...(infoClave.grupos !== undefined
            ? {
                // La última actividad (la escribe la ingesta de WhatsApp) se
                // conserva por nombre: no viene en lo que manda el agente.
                grupos: infoClave.grupos.map((g) => ({
                  ...actividadGuardada(p, g.nombre),
                  nombre: String(g.nombre).trim().slice(0, 200),
                  etiqueta: String(g.etiqueta || '').trim().slice(0, 80),
                  nota: String(g.nota || '').trim().slice(0, 500),
                  canal: g.canal === 'google-chat' ? 'google-chat' : 'whatsapp',
                })),
                grupoWhatsapp: infoClave.grupoWhatsapp ?? infoClave.grupos[0]?.nombre ?? null,
              }
            : { grupoWhatsapp: p.proyecto?.infoClave?.grupoWhatsapp ?? null }),
          extras: infoClave.extras ?? p.proyecto?.infoClave?.extras ?? [],
        }
      }

      await prisma.proyecto.update({
        where: { id: p.id },
        data: {
          proyecto: { ...p.proyecto, ...cambios },
          ...(driveFolderId !== undefined ? { driveRespuestasId: driveFolderId || null } : {}),
        },
      })

      const detalleCampos = Object.keys(cambios).map((c) => c === 'nombre' ? `nombre → ${cambios.nombre || '(sin nombre)'}` : c === 'descripcion' ? 'descripción' : c === 'infoClave' ? 'info clave' : `entrega → ${fechaEstimadaEntrega}`)
      if (driveFolderId !== undefined) detalleCampos.push(driveFolderId ? 'carpeta de Drive' : 'carpeta de Drive removida')
      const detalle = detalleCampos.join(', ')
      await logEntry(p.id, usuario.nombre, 'Proyecto editado', detalle)
      emitirCambio(p.id)

      return ok(`Proyecto "${slug}" actualizado (${detalle}).`)
    },
  )

  server.registerTool(
    'ver_proyecto',
    {
      title: 'Ver estado de un proyecto',
      description: 'Devuelve status, las tareas en proceso y pendientes (del equipo y del cliente), las respuestas recientes que el cliente ya envió desde su portal, y las solicitudes de cambio pendientes que el cliente levantó por su cuenta (texto y/o link de archivo en ambos casos — los archivos nunca se transfieren por MCP, solo el link para descargarlos, ej. para leer su contenido con WebFetch). También incluye el slug y urlPortalCliente — el link PRINCIPAL del portal, ya con el token de acceso directo (entra sin pedir contraseña; ej. "https://proyectosweb.esbrillante.mx/cliente/{slug}?token=..."), más urlPortalClienteConContrasena como alterno sin token. No hace falta construir ninguno manualmente. En proyectos "finito" incluye fase actual y % de avance; en proyectos "continuo" incluye en su lugar "columnas" con el tablero Kanban (tarjetas agrupadas en todo/doing/revision/done, ya con todas las tarjetas no omitidas — ahí las completadas ya son visibles). "tareasEnProceso" lista las tareas del equipo marcadas como en proceso (iniciar_actividad) — antes quedaban invisibles aquí, lo que podía atorar faseActual sin que se notara por qué. Cada tarea en tareasEnProceso/tareasPendientesEquipo incluye su "responsable" — si dice "equipo" es porque quedó sin un rol específico asignado (le aparece a cualquiera del equipo del proyecto en "Mis tareas"); vale la pena revisarlas y reasignarlas con editar_actividad a una persona puntual. En proyectos "finito" también incluye "resumenFases": el conteo de tareas por estado en cada fase — útil si faseActual no coincide con lo esperado. Cada tarea listada incluye "frente" cuando la tarea lo tiene (proyectos integrales que combinan varios objetivos, ver registrar_actividad/editar_actividad) — se omite el campo si la tarea no tiene frente asignado. También incluye "descripcion" (y, si viene de una plantilla, "queHacer"/"necesitasAntes"/"queEntregas") cuando alguien escribió detalle ahí — antes ver_proyecto solo mostraba el título y ese detalle era invisible por MCP; se omiten los campos vacíos para no inflar la respuesta. Por default, en proyectos "finito" una tarea del equipo ya completada NO aparece en ningún listado (para enfocarse en qué falta) — pasa incluirCompletadas:true si necesitas referenciar, comentar o reabrir una tarea que ya se completó (ej. para encadenarle una dependencia, o si registrar_actividad/completar_actividad no te devolvió el id y necesitas buscarlo por título). También incluye "salud": la clasificación del proyecto en "atrasado" (tareas de cliente con plazo vencido o del equipo con fecha límite pasada), "estancado" (7+ días sin movimiento) o "avanza", con "motivos" que detallan las tareas exactas implicadas. Si el proyecto tiene una carpeta de Drive asociada, incluye "driveFolderUrl" (se omite el campo si no tiene ninguna) — úsala con listar_archivos_drive_proyecto para ver su contenido, o edítala con editar_proyecto (driveFolderId).',      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        incluirCompletadas: z.boolean().optional().describe('Solo aplica a proyectos "finito". Si es true, agrega "tareasCompletadas" con las tareas del equipo ya completadas (id, fase, título, responsable, completadaPor, completadaEn). No cambia ningún otro listado — el propósito principal de esta tool sigue siendo mostrar qué falta.'),
      },
    },
    async ({ slug, incluirCompletadas }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      // Backfill perezoso: proyectos creados antes de este campo no tienen
      // token todavía — se genera y guarda la primera vez que se consulta.
      let accessToken = p.clienteAccessToken
      if (!accessToken) {
        accessToken = generarAccessToken()
        await prisma.proyecto.update({ where: { id: p.id }, data: { clienteAccessToken: accessToken } })
      }

      const resumen = {
        slug: p.slug,
        urlPortalCliente: urlAccesoDirecto(p.slug, accessToken),
        urlPortalClienteConContrasena: urlPortalClienteConContrasena(p.slug),
        tipo: p.tipo,
        cliente: p.cliente?.nombreComercial || '(sin nombre)',
        ...(p.proyecto?.nombre ? { nombre: p.proyecto.nombre } : {}),
        paquete: p.proyecto?.paquete || '(sin paquete)',
        etiquetas: p.etiquetas,
        descripcion: p.proyecto?.descripcion || null,
        status: p.status,
        // Carpeta de Drive del proyecto — se omite si no tiene una asociada
        // (ver crear_proyecto/editar_proyecto con driveFolderId, o
        // listar_archivos_drive_proyecto para ver su contenido).
        ...(p.driveRespuestasId ? { driveFolderUrl: `https://drive.google.com/drive/folders/${p.driveRespuestasId}` } : {}),
        // Lo contratado (de la propuesta de Perfex, sin precios) y el estado
        // de los pagos ligados — se omiten si el proyecto no los tiene.
        ...(p.proyecto?.alcance ? { alcance: { titulo: p.proyecto.alcance.titulo, conceptos: p.proyecto.alcance.conceptos.map(({ id, descripcion, detalle, estado }) => ({ id, descripcion, detalle, estado })) } } : {}),
        ...(p.proyecto?.borradorPlan ? { borradorPlan: resumenBorradorPlan(p.proyecto.borradorPlan) } : {}),
        ...(p.proyecto?.pagos?.length ? { pagos: p.proyecto.pagos.map(({ numero, destino, estado, porcentaje }) => ({ numero, destino, estado, porcentaje })) } : {}),
      }

      if (p.tipo === 'continuo') {
        resumen.columnas = Object.fromEntries(
          Object.entries(contarPorColumna(p)).map(([columna, total]) => [columna, total]),
        )
        resumen.tarjetas = p.tareas
          .filter((t) => !t.esCliente && t.estado !== 'omitida')
          .sort((a, b) => a.orden - b.orden)
          .map((t) => ({ id: t.id, estado: t.estado, titulo: t.titulo, ...detalleTarea(t) }))
      } else {
        const fase = getFaseActual(p)
        const fases = p.proyecto?.fases || []
        resumen.avance = calcularAvance(p)
        resumen.faseActual = fase
        resumen.faseNombre = fases.find((f) => f.numero === fase)?.nombre || ''
        // Resumen por fase — útil para diagnosticar cuando el avance no
        // coincide con lo esperado (ej. una tarea con un estado atípico
        // atorando el cálculo de faseActual).
        resumen.resumenFases = fases.map((f) => {
          const tareasF = p.tareas.filter((t) => t.fase === f.numero)
          const porEstado = {}
          for (const t of tareasF) porEstado[t.estado] = (porEstado[t.estado] || 0) + 1
          return { numero: f.numero, nombre: f.nombre, totalTareas: tareasF.length, porEstado }
        })
        if (incluirCompletadas) {
          resumen.tareasCompletadas = p.tareas
            .filter((t) => !t.esCliente && t.estado === 'completada')
            .sort((a, b) => new Date(b.completadaEn) - new Date(a.completadaEn))
            .map((t) => ({ id: t.id, fase: t.fase, ...(t.frente ? { frente: t.frente } : {}), titulo: t.titulo, responsable: t.responsable, completadaPor: t.completadaPor, completadaEn: t.completadaEn, ...detalleTarea(t) }))
        }
      }

      resumen.tareasEnProceso = p.tareas
        .filter((t) => !t.esCliente && t.estado === 'en_proceso')
        .sort((a, b) => a.orden - b.orden)
        .map((t) => ({ id: t.id, fase: t.fase, ...(t.frente ? { frente: t.frente } : {}), titulo: t.titulo, responsable: t.responsable, ...detalleTarea(t) }))
      resumen.tareasPendientesEquipo = p.tareas
        .filter((t) => !t.esCliente && t.estado === 'pendiente')
        .sort((a, b) => a.orden - b.orden)
        .map((t) => ({ id: t.id, fase: t.fase, ...(t.frente ? { frente: t.frente } : {}), titulo: t.titulo, responsable: t.responsable, ...detalleTarea(t) }))
      resumen.tareasPendientesCliente = p.tareas
        .filter((t) => t.esCliente && t.estado === 'pendiente')
        .sort((a, b) => a.orden - b.orden)
        .map((t) => ({ id: t.id, fase: t.fase, ...(t.frente ? { frente: t.frente } : {}), titulo: t.titulo, ...(t.modulo ? { modulo: t.modulo } : {}), ...(t.preguntas ? { preguntas: t.preguntas } : {}), instrucciones: t.instruccionesCliente, plazoHoras: t.plazoHoras }))
      // Notas de status recientes (tab "Status") + info clave del proyecto.
      resumen.notasStatus = (p.notas || []).map((n) => ({ autor: n.autor, texto: n.texto, creadoEn: n.creadoEn }))
      resumen.infoClave = p.proyecto?.infoClave || null
      resumen.respuestasClienteRecientes = p.tareas
        .filter((t) => t.esCliente && t.estado === 'completada' && (t.respuestaTexto || t.respuestaArchivoUrl || t.respuestaDatos))
        .sort((a, b) => new Date(b.completadaEn) - new Date(a.completadaEn))
        .slice(0, 10)
        .map((t) => ({
          id: t.id,
          titulo: t.titulo,
          respuestaTexto: t.respuestaTexto || null,
          archivoUrl: t.respuestaArchivoUrl || null,
          archivoNombre: t.respuestaArchivoNombre || null,
          // Respuesta de un módulo con formulario (ej. registrante_dominio) —
          // objeto con los campos exactos que llenó el cliente, no texto libre.
          ...(t.respuestaDatos ? { respuestaDatos: t.respuestaDatos } : {}),
          respondidoEn: t.completadaEn,
        }))
      resumen.solicitudesPendientes = p.solicitudes
        .filter((s) => s.estado === 'pendiente')
        .map((s) => ({
          id: s.id,
          titulo: s.titulo,
          descripcion: s.descripcion || null,
          archivoUrl: s.archivoUrl || null,
          archivoNombre: s.archivoNombre || null,
          creadaEn: s.creadaEn,
        }))

      // Clasificación de salud: atrasado / estancado / avanza, con los
      // motivos concretos (tareas vencidas, inactividad, espera al cliente).
      resumen.salud = calcularSalud(p)

      return ok(JSON.stringify(resumen, null, 2))
    },
  )

  server.registerTool(
    'listar_archivos_drive_proyecto',
    {
      title: 'Listar archivos de la carpeta de Drive del proyecto',
      description: 'Lista los archivos (y subcarpetas) de la carpeta de Drive asociada al proyecto — más recientes primero. Requiere que el proyecto ya tenga una carpeta asociada (ver "driveFolderUrl" en ver_proyecto; si no tiene, asígnala con editar_proyecto usando driveFolderId, o deja que crear_proyecto cree una automáticamente). Usa las credenciales propias del servidor, así que funciona aunque la carpeta no esté compartida con tu cuenta de Drive personal — sirve en particular cuando la carpeta es del cliente. No descarga el contenido de los archivos, solo el listado con su link (webViewLink) para abrirlos o pasarlos a WebFetch si hace falta leer su contenido.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
      },
    },
    async ({ slug }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (!p.driveRespuestasId) return fail(`El proyecto "${slug}" todavía no tiene una carpeta de Drive asociada. Asígnala con editar_proyecto (driveFolderId) — ver_proyecto mostrará "driveFolderUrl" una vez asignada.`)
      if (!driveConfigurado()) return fail('Drive no está configurado en el servidor (faltan GOOGLE_SERVICE_ACCOUNT_KEY/DRIVE_RESPUESTAS_ROOT_ID).')

      try {
        const archivos = await listarArchivosCarpeta(p.driveRespuestasId)
        return ok(JSON.stringify({ driveFolderUrl: `https://drive.google.com/drive/folders/${p.driveRespuestasId}`, archivos }, null, 2))
      } catch (err) {
        console.error('Error listando archivos de Drive:', err)
        return fail('No se pudo listar la carpeta de Drive — revisa los logs del servidor.')
      }
    },
  )

  server.registerTool(
    'ver_salud_proyectos',
    {
      title: 'Ver salud de los proyectos',
      description: `Clasifica los proyectos ACTIVOS por su estado de avance y detecta atrasos: "atrasado" (hay tareas del cliente con plazo vencido, o tareas del equipo con fecha límite ya pasada), "estancado" (sin ningún movimiento —log, completados, comentarios— hace ${DIAS_INACTIVIDAD}+ días) o "avanza" (sin obstáculos — el equipo puede seguir trabajando). Devuelve por proyecto los motivos concretos: títulos de las tareas implicadas, días de atraso, días sin actividad, cuántas tareas del equipo no tienen fecha límite aún (buenas candidatas para coordinar fechas con el equipo) y cuántas quedaron sin responsable asignado (motivo "equipo_sin_responsable" — nadie las tiene en su bandeja de "Mis tareas"; reasígnalas con editar_actividad, que además avisa por correo a quien las recibe). Úsala para responder "¿qué proyectos están atrasados y por qué?", "¿en cuáles se puede continuar?" o para armar un resumen de status. Los proyectos no activos (en_pausa, pendiente_anticipo, completado) no se clasifican — solo aparecen en "otros" como conteo. Con el parámetro estado filtras a un solo grupo.`,
      inputSchema: {
        estado: z.enum(['atrasado', 'estancado', 'avanza', 'todos']).optional().describe('Filtrar a un solo nivel de salud. Default: "todos".'),
      },
    },
    async ({ estado = 'todos' }) => {
      const proyectos = await prisma.proyecto.findMany({
        include: {
          tareas: { include: { comentarios: { orderBy: { creadoEn: 'desc' }, take: 1 } } },
          log: { orderBy: { fecha: 'desc' }, take: 1 },
          // Último mensaje de WhatsApp — calcularSalud() lo considera como
          // señal de actividad junto con log/tareas/comentarios.
          mensajesWhatsapp: { orderBy: { fechaMensaje: 'desc' }, take: 1 },
        },
        orderBy: { creadoEn: 'desc' },
      })

      const clasificados = proyectos.map((p) => ({ p, salud: calcularSalud(p) }))
      const conteos = { atrasado: 0, estancado: 0, avanza: 0, completo: 0 }
      const otros = {}
      for (const { p, salud } of clasificados) {
        if (salud.nivel) conteos[salud.nivel]++
        else otros[p.status] = (otros[p.status] || 0) + 1
      }

      const ORDEN_NIVEL = { atrasado: 0, estancado: 1, avanza: 2 }
      const lista = clasificados
        .filter(({ salud }) => salud.nivel && (estado === 'todos' || salud.nivel === estado))
        .sort((a, b) => (ORDEN_NIVEL[a.salud.nivel] - ORDEN_NIVEL[b.salud.nivel])
          || (a.p.cliente?.nombreComercial || '').localeCompare(b.p.cliente?.nombreComercial || ''))
        .map(({ p, salud }) => ({
          slug: p.slug,
          cliente: p.cliente?.nombreComercial || '(sin nombre)',
          tipo: p.tipo,
          paquete: p.proyecto?.paquete || '(sin paquete)',
          etiquetas: p.etiquetas,
          salud: {
            nivel: salud.nivel,
            resumen: salud.resumen,
            motivos: salud.motivos,
            diasSinActividad: salud.diasSinActividad,
            tareasEquipoSinFecha: salud.tareasEquipoSinFecha,
            tareasEquipoSinResponsable: salud.tareasEquipoSinResponsable,
          },
        }))

      return ok(JSON.stringify({
        conteos,
        ...(Object.keys(otros).length ? { otros } : {}),
        proyectos: lista,
      }, null, 2))
    },
  )

  server.registerTool(
    'nota_status',
    {
      title: 'Agregar nota de status',
      description: 'Agrega una nota al hilo de "Status" del proyecto — la bitácora del equipo de qué ha pasado y por qué sigue atorado (ej. "ya no quedan actividades, falta que el cliente haga pruebas finales", "el cliente pidió mover el VoBo a la próxima semana"). Interno del equipo: nunca se muestra al cliente. Las notas aparecen en el panel (tab Status) y en ver_proyecto (notasStatus). Para datos estructurados (dominio, grupo de WhatsApp, redes del cliente) usa editar_proyecto con infoClave en vez de una nota.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        texto: z.string().describe('Contenido de la nota (máx. 5000 caracteres)'),
      },
    },
    async ({ slug, texto }) => {
      const limpio = texto?.trim()
      if (!limpio) return fail('La nota no puede estar vacía.')
      if (limpio.length > 5000) return fail('La nota no puede exceder 5000 caracteres.')

      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const nota = await prisma.notaProyecto.create({
        data: { proyectoId: p.id, autor: usuario.nombre, autorId: usuario.id, texto: limpio },
      })
      await logEntry(p.id, usuario.nombre, 'Nota de status', limpio.slice(0, 80))
      emitirCambio(p.id)

      return ok(`Nota de status agregada a ${p.cliente?.nombreComercial || slug} (${new Date(nota.creadoEn).toISOString()}).`)
    },
  )

  server.registerTool(
    'ver_mensajes_whatsapp',
    {
      title: 'Ver mensajes de WhatsApp',
      description: 'Mensajes de WhatsApp de los grupos de proyecto (capturados por el puente OpenWA local), con retención de 7 días. Sin slug: los mensajes de las últimas 48 h agrupados por proyecto — el punto de partida para resumir la actividad del día y detectar datos valiosos (decisiones, accesos, redes del cliente) para registrarlos en la Info clave o como nota de status. Con slug: mensajes de ese proyecto en la ventana de dias indicada (máx. 7). Con grupo: filtra además a un solo grupo del proyecto (nombre exacto, sin distinguir mayúsculas) — útil cuando el proyecto tiene varios grupos y solo te importa uno.',
      inputSchema: {
        slug: z.string().optional().describe('Slug o ID del proyecto — si se omite, devuelve los mensajes recientes de todos los proyectos con actividad'),
        dias: z.number().int().optional().describe('Ventana en días hacia atrás. Default 2, máximo 7 (retención).'),
        grupo: z.string().optional().describe('Nombre exacto del grupo de WhatsApp — filtra a ese grupo dentro del/los proyecto(s) consultado(s).'),
      },
    },
    async ({ slug, dias, grupo }) => {
      const ventana = Math.min(Math.max(dias ?? 2, 1), 7)
      const desde = new Date(Date.now() - ventana * 24 * 3600_000)

      const where = {
        fechaMensaje: { gte: desde },
        ...(slug ? { proyecto: { OR: [{ slug }, { id: slug }] } } : {}),
        ...(grupo ? { grupo: { equals: grupo, mode: 'insensitive' } } : {}),
      }
      const mensajes = await prisma.mensajeWhatsApp.findMany({
        where,
        orderBy: { fechaMensaje: 'asc' },
        take: 1000,
        include: { proyecto: { select: { slug: true, cliente: true } } },
      })
      if (!mensajes.length) return ok('Sin mensajes de WhatsApp en la ventana consultada.')

      const porProyecto = new Map()
      for (const m of mensajes) {
        const clave = m.proyecto.slug
        if (!porProyecto.has(clave)) {
          porProyecto.set(clave, { slug: m.proyecto.slug, cliente: m.proyecto.cliente?.nombreComercial || clave, total: 0, grupos: {}, mensajes: [] })
        }
        const entrada = porProyecto.get(clave)
        entrada.total++
        if (!entrada.grupos[m.grupo]) entrada.grupos[m.grupo] = 0
        entrada.grupos[m.grupo]++
        entrada.mensajes.push({ grupo: m.grupo, autor: m.autor, texto: m.texto.slice(0, 500), fecha: m.fechaMensaje })
      }

      return ok(JSON.stringify({
        ventanaDias: ventana,
        proyectos: [...porProyecto.values()].map(({ mensajes, ...resto }) => ({
          ...resto,
          // Mensajes ordenados por grupo primero (un proyecto puede tener
          // varios grupos con enfoques distintos) y luego por fecha.
          mensajes: [...mensajes].sort((a, b) => (a.grupo === b.grupo ? new Date(a.fecha) - new Date(b.fecha) : a.grupo.localeCompare(b.grupo))),
        })),
      }, null, 2))
    },
  )

  server.registerTool(
    'listar_grupos_whatsapp',
    {
      title: 'Listar grupos de WhatsApp vinculados a un proyecto',
      description: 'Lista los grupos de WhatsApp vinculados al proyecto (infoClave.grupos[] con canal "whatsapp") con la fecha de su último mensaje sincronizado y un indicador: "ok" (hubo mensaje en las últimas 48 h), "revisar" (pasaron más de 48 h desde el último mensaje — puede ser inactividad real del grupo o que la sincronización esté fallando, ej. la sesión de OpenWA caída) o "sin_datos" (nunca llegó un mensaje de ese grupo). Cálculo puro sobre los mensajes ya recibidos — no consulta OpenWA en vivo. Incluye la última actividad guardada del grupo (persiste más allá de los 7 días de mensajes): ultimoMensajeEn, ultimoAutor, ultimoLado ("cliente" | "equipo" | "desconocido"), ultimoClienteEn, ultimoEquipoEn y esperando ("equipo" si el último mensaje fue del cliente y nadie del equipo respondió después, "cliente" si el último fue del equipo) con horasEsperando.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
      },
    },
    async ({ slug }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const grupos = gruposDe(p).filter((g) => g.canal === 'whatsapp')
      if (!grupos.length) return fail(`El proyecto "${slug}" no tiene grupos de WhatsApp vinculados — agrégalo con editar_proyecto (infoClave.grupos) o con vincular_grupo_whatsapp.`)

      const ahora = Date.now()
      const resultado = []
      for (const g of grupos) {
        const { ultimoMensaje, estado } = await estadoGrupoWhatsapp(p.id, g.nombre, ahora)
        const { ultimoMensajeEn, ultimoAutor, ultimoLado, ultimoClienteEn, ultimoEquipoEn, esperando, horasEsperando } = actividadDeGrupo(p, g.nombre, ahora)
        resultado.push({
          nombre: g.nombre,
          ...(g.etiqueta ? { etiqueta: g.etiqueta } : {}),
          ultimoMensaje,
          estado,
          ultimoMensajeEn,
          ultimoAutor,
          ultimoLado,
          ultimoClienteEn,
          ultimoEquipoEn,
          esperando,
          horasEsperando,
        })
      }

      return ok(JSON.stringify({ slug: p.slug, grupos: resultado }, null, 2))
    },
  )

  server.registerTool(
    'monitor_whatsapp',
    {
      title: 'Monitor de grupos de WhatsApp',
      description: 'Estado de la sesión de WhatsApp en OpenWA (configurada, estado "conectado" | "desconectado" | null si nunca se revisó, desde cuándo, última revisión y mensaje) y, por cada grupo de WhatsApp de los proyectos activos, su última actividad: quién habló al último (ultimoAutor, ultimoLado "cliente" | "equipo" | "desconocido"), ultimoClienteEn, ultimoEquipoEn, esperando ("equipo" = el cliente escribió y nadie del equipo ha respondido; "cliente" = el equipo fue el último), horasEsperando y sincronizacion ("ok" < 48 h, "revisar", "sin_dato"). Úsala para saber qué grupos tienen al cliente esperando respuesta.',
      inputSchema: {
        slug: z.string().optional().describe('Slug o ID de un proyecto para ver solo sus grupos; omítelo para todos los proyectos activos'),
        soloEsperandoEquipo: z.boolean().optional().describe('true = solo los grupos donde el cliente espera respuesta del equipo, del que más lleva esperando al que menos'),
      },
    },
    async ({ slug, soloEsperandoEquipo }) => {
      const datos = await datosMonitor({ slug })
      if (slug && !datos.grupos.length) return fail(`El proyecto "${slug}" no está activo o no tiene grupos de WhatsApp vinculados.`)
      if (soloEsperandoEquipo) {
        datos.grupos = datos.grupos
          .filter((g) => g.esperando === 'equipo')
          .sort((a, b) => (b.horasEsperando || 0) - (a.horasEsperando || 0))
      }
      return ok(JSON.stringify(datos, null, 2))
    },
  )

  server.registerTool(
    'vincular_grupo_whatsapp',
    {
      title: 'Vincular o desvincular un grupo de WhatsApp al proyecto',
      description: 'Agrega o quita una entrada de infoClave.grupos[] del proyecto sin tener que mandar la lista completa (a diferencia de editar_proyecto, que reemplaza todo el objeto infoClave). Con accion "vincular": agrega el grupo, o si ya existe uno con el mismo nombre exacto (sin distinguir mayúsculas) actualiza su etiqueta/nota en vez de duplicarlo. Con accion "desvincular": quita el grupo por nombre exacto.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        accion: z.enum(['vincular', 'desvincular']).describe('"vincular" agrega/actualiza, "desvincular" quita'),
        nombre: z.string().describe('Nombre exacto del grupo en WhatsApp'),
        etiqueta: z.string().optional().describe('Etiqueta corta del enfoque (ej. "Diseños") — solo aplica al vincular'),
        nota: z.string().optional().describe('Nota del enfoque de ese grupo — solo aplica al vincular'),
        idWhatsapp: z.string().optional().describe('Id del grupo en WhatsApp (termina en @g.us, ver listar_grupos_disponibles_whatsapp) — opcional al vincular; con él la sincronización reconoce el grupo aunque lo renombren'),
      },
    },
    async ({ slug, accion, nombre, etiqueta, nota, idWhatsapp }) => {
      const nombreLimpio = String(nombre || '').trim()
      if (!nombreLimpio) return fail('Falta el nombre exacto del grupo.')
      const idLimpio = String(idWhatsapp || '').trim()
      if (idLimpio && !/^[\w.-]+@g\.us$/.test(idLimpio)) return fail('idWhatsapp debe ser el id del grupo, terminado en @g.us.')

      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const actuales = p.proyecto?.infoClave?.grupos || []
      const idx = actuales.findIndex((g) => g && String(g.nombre || '').trim().toLowerCase() === nombreLimpio.toLowerCase())

      let nuevos
      let detalle
      if (accion === 'vincular') {
        const previo = idx >= 0 ? actuales[idx] : null
        const entrada = {
          ...(previo || {}),
          nombre: nombreLimpio.slice(0, 200),
          etiqueta: String(etiqueta ?? previo?.etiqueta ?? '').trim().slice(0, 80),
          nota: String(nota ?? previo?.nota ?? '').trim().slice(0, 500),
          canal: previo?.canal === 'google-chat' ? 'google-chat' : 'whatsapp',
          ...(idLimpio ? { idWhatsapp: idLimpio } : {}),
        }
        nuevos = idx >= 0 ? actuales.map((g, i) => (i === idx ? entrada : g)) : [...actuales, entrada]
        detalle = idx >= 0 ? `grupo "${nombreLimpio}" actualizado` : `grupo "${nombreLimpio}" vinculado`
      } else {
        if (idx < 0) return fail(`El proyecto "${slug}" no tiene un grupo llamado "${nombreLimpio}".`)
        nuevos = actuales.filter((_, i) => i !== idx)
        detalle = `grupo "${nombreLimpio}" desvinculado`
      }

      await prisma.proyecto.update({
        where: { id: p.id },
        data: {
          proyecto: {
            ...p.proyecto,
            infoClave: {
              ...(p.proyecto?.infoClave || {}),
              grupos: nuevos,
              // Primer grupo como grupoWhatsapp (forma legada) — mismo
              // criterio que editar_proyecto para no dejar dos fuentes de verdad.
              grupoWhatsapp: nuevos[0]?.nombre ?? null,
            },
          },
        },
      })

      await logEntry(p.id, usuario.nombre, 'Grupo de WhatsApp', detalle)
      emitirCambio(p.id)

      return ok(`Proyecto "${slug}": ${detalle}.`)
    },
  )

  server.registerTool(
    'listar_grupos_disponibles_whatsapp',
    {
      title: 'Listar los grupos de la sesión de WhatsApp',
      description: 'Solo admin. Consulta en vivo a OpenWA los grupos de WhatsApp de la sesión conectada: [{ id, nombre, participantes, vinculadoA: { slug, nombre } | null }] ordenados por nombre. vinculadoA indica el proyecto de Foco que ya rastrea ese grupo (por id de WhatsApp o por nombre). Úsala antes de vincular_grupo_whatsapp para elegir un grupo existente (pasa su id como idWhatsapp) o antes de crear_grupo_whatsapp para no duplicar.',
      inputSchema: {
        buscar: z.string().optional().describe('Texto para filtrar por nombre del grupo (sin distinguir mayúsculas ni acentos)'),
      },
    },
    async ({ buscar }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede consultar los grupos de WhatsApp.')
      if (!openwaConfigurado()) return fail('OpenWA no está configurado en Foco (faltan OPENWA_URL / OPENWA_API_KEY).')
      let grupos
      try {
        grupos = await gruposDisponibles()
      } catch (err) {
        return fail(`OpenWA no respondió: ${err.message}`)
      }
      const plano = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      if (buscar?.trim()) grupos = grupos.filter((g) => plano(g.nombre).includes(plano(buscar.trim())))
      return ok(JSON.stringify({ total: grupos.length, grupos }, null, 2))
    },
  )

  server.registerTool(
    'crear_grupo_whatsapp',
    {
      title: 'Crear un grupo de WhatsApp para el proyecto',
      description: 'Solo admin. Crea un grupo de WhatsApp nuevo desde la sesión de OpenWA y lo vincula al proyecto (infoClave.grupos con etiqueta "Cliente" y su id de WhatsApp), registrándolo en el Historial. El cliente ve el grupo y a los participantes en cuanto se crea, por eso SIEMPRE regresa primero una vista previa (nombre y participantes propuestos, quién no tiene WhatsApp) sin crear nada; solo crea el grupo cuando se llama con confirmar: true. Sin participantes usa la sugerencia: contacto del cliente, participantes del cliente con WhatsApp y Melisa y Mario del equipo.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        nombre: z.string().optional().describe('Nombre del grupo (máx. 100 caracteres); por defecto "<cliente> · <proyecto>"'),
        participantes: z.array(z.string()).optional().describe('Teléfonos de WhatsApp a agregar (10 dígitos o con lada de país, ej. 5215512345678); omítelo para usar los sugeridos que sí tienen teléfono'),
        confirmar: z.boolean().optional().describe('true = crear el grupo de verdad (después de revisar la vista previa con el usuario); omitido o false = solo vista previa'),
      },
    },
    async ({ slug, nombre, participantes, confirmar }) => {
      if (usuario.rol !== 'ADMIN') return fail('Solo un admin puede crear grupos de WhatsApp.')
      const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug }, { id: slug }] }, include: { clienteRef: true } })
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      const sugerencia = await sugerenciaGrupo(p)
      const nombreFinal = String(nombre || '').trim() || sugerencia.nombre
      const telefonos = participantes?.length
        ? participantes
        : sugerencia.participantes.filter((x) => x.seleccionado).map((x) => x.telefono)

      if (!confirmar) {
        return ok(JSON.stringify({
          vistaPrevia: true,
          aviso: 'No se creó nada. El cliente verá el grupo en cuanto se cree: confirma con el usuario y vuelve a llamar con confirmar: true.',
          slug: p.slug,
          nombre: nombreFinal,
          participantes: participantes?.length ? participantes.map((t) => ({ telefono: t })) : sugerencia.participantes,
          sinWhatsapp: participantes?.length ? [] : sugerencia.participantes.filter((x) => !x.telefono).map((x) => x.nombre),
          openwaConfigurado: openwaConfigurado(),
        }, null, 2))
      }
      try {
        const r = await crearGrupoParaProyecto({ slug: p.slug, nombre: nombreFinal, participantes: telefonos, usuario: usuario.nombre })
        return ok(`Grupo "${r.nombre}" creado en WhatsApp con ${r.participantes.length} participante(s) y vinculado al proyecto "${r.slug}"${r.idWhatsapp ? ` (id ${r.idWhatsapp})` : ''}.`)
      } catch (err) {
        return fail(err.message)
      }
    },
  )

  server.registerTool(
    'enviar_chat',
    {
      title: 'Enviar mensaje al espacio de Google Chat',
      description: 'Envía un mensaje al espacio de Google Chat registrado en la Info clave del proyecto (canal google-chat), como el usuario del Workspace configurado — aparece como enviado por esa cuenta. Útil para coordinar con el equipo (pedir fechas de entrega, avisar avances, solicitar información): el mensaje llega al espacio donde ya conversa el equipo, no es un correo. Si el proyecto no tiene espacio de Google Chat registrado, falla diciéndolo.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        texto: z.string().describe('Mensaje a enviar (texto plano, máx. 4000 caracteres)'),
      },
    },
    async ({ slug, texto }) => {
      const limpio = String(texto || '').trim()
      if (!limpio) return fail('El mensaje no puede estar vacío.')

      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const gruposChat = (p.proyecto?.infoClave?.grupos || []).filter((g) => g && g.canal === 'google-chat' && g.nombre)
      if (!gruposChat.length) {
        return fail(`El proyecto "${slug}" no tiene espacios de Google Chat en su Info clave — agrégalo con editar_proyecto (grupos[] con canal "google-chat").`)
      }

      let espacios
      try {
        espacios = await chatEspacios()
      } catch (err) {
        return fail(`No se pudo consultar los espacios de Google Chat: ${err instanceof Error ? err.message : String(err)}`)
      }
      const destino = gruposChat
        .map((g) => ({ g, espacio: espacios.find((e) => (e.nombre || '').trim().toLowerCase() === g.nombre.trim().toLowerCase()) }))
        .find((x) => x.espacio)
      if (!destino) {
        return fail(`El espacio "${gruposChat[0].nombre}" no aparece entre los espacios accesibles — revisa el nombre en la Info clave.`)
      }

      try {
        await chatEnviar(destino.espacio.id, limpio)
      } catch (err) {
        return fail(`No se pudo enviar el mensaje a Google Chat: ${err instanceof Error ? err.message : String(err)}`)
      }
      await logEntry(p.id, usuario.nombre, 'Mensaje enviado a Google Chat', `${destino.g.nombre}: ${limpio.slice(0, 80)}`)
      emitirCambio(p.id)

      return ok(`Mensaje enviado al espacio "${destino.g.nombre}" (${p.cliente?.nombreComercial || slug}).`)
    },
  )

  server.registerTool(
    'registrar_actividad',
    {
      title: 'Registrar actividad',
      description: 'Agrega una actividad no contemplada en el checklist original. En proyectos "finito", completada es OBLIGATORIO: pasa true si ya se hizo (para reportar avance ya ocurrido) o false si es trabajo por hacer/planear — no hay default, así se evita marcar como completada una actividad que en realidad hay que planear. En proyectos "continuo" (tablero Kanban) usa el parámetro columna en vez de fase/completada para elegir en qué columna aparece (default "todo"). Si es del equipo (no esCliente), aparece en el portal del cliente dentro de "¿Qué está haciendo el equipo?" (o en el tablero, si es continuo). Importante para el orden: si esta actividad debe aparecer antes o después de otra ya existente (ver ver_proyecto), usa antesDeTareaId/despuesDeTareaId — si no se especifica ninguno, se agrega al final de la fase o columna, lo cual puede quedar fuera de orden lógico. La respuesta incluye el "id" de la tarea creada — guárdalo si otra actividad debe depender de esta (dependeDeTareaIds) o si vas a referenciarla después (antesDeTareaId/despuesDeTareaId/completar_actividad/editar_actividad); no hace falta volver a llamar ver_proyecto solo para obtenerlo.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        titulo: z.string().describe('Título breve de la actividad'),
        descripcion: z.string().optional().describe('Detalle interno de la actividad. Admite HTML mínimo si ayuda a la claridad (<p>, <strong>, <em>, <ul>/<ol>/<li>) — se renderiza formateado en el portal; si se manda texto plano se preservan los saltos de línea igual.'),
        responsable: z.string().optional().describe('A quién le corresponde esta actividad: el nombre de un compañero activo del equipo (se busca por coincidencia, no hace falta su id) — queda asignada directamente a esa persona y, si todavía no participaba en este proyecto, se agrega sola al equipo. "karla"/"admin" siguen siendo sentinels fijos. Usa "equipo" (default si se omite) solo cuando de verdad le pueda tocar a cualquiera del equipo del proyecto — abusar de este valor es lo que hace que a la gente le aparezcan en "Mis tareas" actividades que no son lo suyo.'),
        fase: z.number().int().optional().describe('Número de fase; si se omite, usa la fase actual del proyecto. Se ignora si se da antesDeTareaId/despuesDeTareaId, o si el proyecto es de tipo "continuo" (usa columna en su lugar).'),
        completada: z.boolean().optional().describe('Obligatorio en proyectos "finito": true si ya se hizo (reportar avance ya ocurrido), false si es trabajo pendiente por hacer/planear. Sin default — decide explícitamente en cada llamada. Se ignora en proyectos "continuo" (usa columna en su lugar).'),
        columna: z.enum(['todo', 'doing', 'revision', 'done']).optional().describe('Solo para proyectos tipo "continuo": columna del tablero Kanban donde debe caer la tarjeta. Default: "todo". Se ignora si se da antesDeTareaId/despuesDeTareaId (se usa la columna de esa tarjeta de referencia).'),
        frente: z.string().optional().describe('Solo para proyectos integrales que combinan varios objetivos sin fases compartidas (ej. video corporativo + sitio + redes, donde "Config Técnica" no significa nada para el video). Texto libre (ej. "Video", "Sitio web", "Redes") — la vista del proyecto agrupa las tareas por este valor cuando lo tienen. Omite este campo en proyectos de un solo frente de trabajo.'),
        antesDeTareaId: z.string().optional().describe('ID de otra tarea del proyecto antes de la cual debe quedar esta actividad'),
        despuesDeTareaId: z.string().optional().describe('ID de otra tarea del proyecto después de la cual debe quedar esta actividad'),
        dependeDeTareaIds: z.array(z.string()).optional().describe('IDs de tareas de este mismo proyecto que deben quedar completadas antes de que esta actividad se considere disponible.'),
      },
    },
    async ({ slug, titulo, descripcion, responsable, fase, completada, columna, frente, antesDeTareaId, despuesDeTareaId, dependeDeTareaIds }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const resueltoResponsable = await resolverResponsable(responsable)
      if (resueltoResponsable.error) return fail(resueltoResponsable.error)

      const errorDeps = validarDependencias(p, dependeDeTareaIds)
      if (errorDeps) return fail(errorDeps)

      const esContinuo = p.tipo === 'continuo'
      if (!esContinuo && completada === undefined) {
        return fail('Falta "completada": pasa true si esta actividad ya se hizo, o false si es trabajo pendiente por hacer/planear. No tiene default para evitar marcar como completado algo que en realidad hay que planear.')
      }

      const posicion = esContinuo
        ? await resolverColumnaYOrden(p, { columna, antesDeTareaId, despuesDeTareaId })
        : await resolverFaseYOrden(p, { fase, antesDeTareaId, despuesDeTareaId })
      if (posicion.error) return fail(posicion.error)

      const marcarCompletada = esContinuo ? posicion.estadoFinal === 'completada' : completada === true
      const estadoFinal = esContinuo ? posicion.estadoFinal : (marcarCompletada ? 'completada' : 'pendiente')

      const responsableFinal = resueltoResponsable.value || 'equipo'
      await asegurarResponsableValido(p, responsableFinal)

      const id = randomUUID()
      await prisma.tarea.create({
        data: {
          id,
          proyectoId: p.id,
          fase: esContinuo ? 1 : posicion.faseFinal,
          orden: posicion.orden,
          titulo,
          descripcion: descripcion || '',
          responsable: responsableFinal,
          frente: frente || null,
          dependencias: dependeDeTareaIds || [],
          custom: true,
          estado: estadoFinal,
          completadaPor: marcarCompletada ? usuario.nombre : null,
          completadaEn: marcarCompletada ? new Date() : null,
        },
      })
      await logEntry(p.id, usuario.nombre, marcarCompletada ? 'Tarea agregada y completada' : 'Tarea agregada', titulo)
      if (marcarCompletada) await activarTareasClienteDisponibles(p.id)

      // Si nació con responsable específico (y queda pendiente), avisa por
      // correo a quien la recibió — igual que el alta desde el panel.
      if (!marcarCompletada && responsableFinal !== 'equipo') {
        notificarAsignacion(p, [{ titulo, responsable: responsableFinal }], usuario)
          .catch((err) => console.error('Error notificando asignación:', err))
      }
      emitirCambio(p.id)

      const ubicacion = esContinuo ? `columna "${posicion.estadoFinal}"` : `fase ${posicion.faseFinal}`
      return ok(`Actividad "${titulo}" registrada en ${ubicacion}${esContinuo ? '' : (marcarCompletada ? ' y marcada como completada' : ' (pendiente)')}. id: "${id}"`)
    },
  )

  server.registerTool(
    'solicitar_al_cliente',
    {
      title: 'Solicitar algo al cliente',
      description: 'Crea una tarea pendiente para el cliente. Por defecto aparece de inmediato en su portal dentro de "Necesitamos tu respuesta" (esto no cambia entre proyectos "finito" y "continuo" — las tareas del cliente no viven en el tablero Kanban). MÓDULOS: con el parámetro modulo la solicitud se vuelve estructurada — "dominio" (pide los datos para registrar el dominio EN TEXTO LIBRE; al responder el cliente, el dominio queda registrado en la Info clave del proyecto), "recursos" (pide fotos/logo/textos y crea la subcarpeta "Recursos" en el Drive del proyecto, adjuntando el enlace en la tarjeta para que suba ahí), "vobo" (aceptación formal del proyecto; su respuesta queda registrada como VoBo), y "registrante_dominio" (FORMULARIO real con los datos de registrante WHOIS — nombre, apellido, empresa opcional, dirección, país, ciudad, estado, código postal, correo, código de país del teléfono y teléfono —, no texto libre; al responder, los campos exactos quedan en respuestaDatos de la tarea, visibles vía ver_proyecto en respuestasClienteRecientes, y se agregan también a Info clave del proyecto. Úsalo cuando ya sepas el nombre del dominio y necesites iniciar el registro con el registrador; usa "dominio" antes si todavía hace falta confirmar qué dominio quiere el cliente). PREGUNTAS LIBRES: en vez de un módulo fijo, usa el parámetro preguntas para armar tu propio formulario con preguntas abiertas (texto libre), cerradas (Sí/No) u opción múltiple (el cliente puede marcar varias opciones a la vez, checkboxes) — no se puede combinar con modulo. Al responder, las respuestas quedan estructuradas en respuestaDatos de la tarea (clave = id de cada pregunta, que se devuelve en la respuesta de esta tool) y un resumen legible "pregunta: respuesta" en respuestaTexto, ambos visibles vía ver_proyecto. No se escribe nada en Info clave (a diferencia de los módulos) — es de uso libre, sin interpretación automática. Con modulo o preguntas puedes omitir instrucciones y se usa la plantilla del módulo o un encabezado genérico. Si el orden importa (ej. debe pedirse antes de otra tarea del checklist), usa antesDeTareaId/despuesDeTareaId. Si la solicitud no debe estar disponible para el cliente hasta que el equipo termine algo primero, usa dependeDeTareaIds — la tarea queda oculta para el cliente hasta que esas tareas se marquen completadas. Si la solicitud implica que el cliente suba archivo(s) SIN módulo, usa pedirArchivos: true para que se genere automáticamente el link de la carpeta de Drive del proyecto. La respuesta incluye el "id" de la tarea creada, por si otra actividad debe depender de ella.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        titulo: z.string().describe('Título breve de lo que se necesita'),
        instrucciones: z.string().optional().describe('Instrucciones claras para el cliente. Admite HTML mínimo si ayuda a la claridad (<p>, <strong>, <em>, <ul>/<ol>/<li>) — se renderiza formateado en su portal. Si se omite y se pasa modulo o preguntas, se usa la plantilla del módulo o un encabezado genérico.'),
        modulo: z.enum(['dominio', 'recursos', 'vobo', 'registrante_dominio']).optional().describe('Convierte la solicitud en estructurada: dominio (datos para registrar/conectar el dominio, al responder queda en Info clave), recursos (fotos/logo/textos con subcarpeta de Drive lista para subir), vobo (aceptación formal del proyecto), o registrante_dominio (formulario real con los datos de registrante WHOIS — nombre, dirección, correo, teléfono — en vez de texto libre; al responder queda en respuestaDatos de la tarea y se agrega a Info clave). No se puede combinar con preguntas.'),
        preguntas: z.array(z.object({
          texto: z.string().describe('Texto de la pregunta, tal cual se le muestra al cliente'),
          tipo: z.enum(['abierta', 'cerrada', 'opcion_multiple']).describe('abierta: respuesta libre en texto. cerrada: Sí/No. opcion_multiple: el cliente puede marcar una o varias de "opciones" (checkboxes).'),
          opciones: z.array(z.string()).optional().describe('Lista de opciones a mostrar — obligatoria y con al menos 2 valores si tipo es "opcion_multiple"; se ignora en los otros tipos.'),
          requerida: z.boolean().optional().describe('Si es false, el cliente puede dejarla sin responder. Por defecto true.'),
        })).optional().describe('Arma un formulario de PREGUNTAS LIBRES en vez de un módulo fijo (ver descripción). No se puede combinar con modulo.'),
        plazoHoras: z.number().int().optional().describe('Plazo sugerido en horas'),
        fase: z.number().int().optional().describe('Número de fase; si se omite, usa la fase actual del proyecto. Se ignora si se da antesDeTareaId/despuesDeTareaId, o si el proyecto es de tipo "continuo".'),
        antesDeTareaId: z.string().optional().describe('ID de otra tarea del proyecto antes de la cual debe quedar esta solicitud'),
        despuesDeTareaId: z.string().optional().describe('ID de otra tarea del proyecto después de la cual debe quedar esta solicitud'),
        dependeDeTareaIds: z.array(z.string()).optional().describe('IDs de tareas de este mismo proyecto (típicamente del equipo) que deben quedar completadas antes de que esta solicitud aparezca disponible para el cliente.'),
        pedirArchivos: z.boolean().optional().describe('True si se le va a pedir al cliente subir archivo(s) (fotos, logo, documentos, materiales). Crea o reutiliza la carpeta de Drive del proyecto y adjunta el link directo en la tarjeta de la solicitud.'),
      },
    },
    async ({ slug, titulo, instrucciones, modulo, preguntas, plazoHoras, fase, antesDeTareaId, despuesDeTareaId, dependeDeTareaIds, pedirArchivos }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const errorDeps = validarDependencias(p, dependeDeTareaIds)
      if (errorDeps) return fail(errorDeps)

      const moduloValido = modulo && MODULOS_CLIENTE[modulo] ? modulo : null
      if (modulo && !moduloValido) return fail(`Módulo inválido: "${modulo}". Valores: dominio, recursos, vobo, registrante_dominio.`)
      if (moduloValido && preguntas) return fail('No puedes combinar "modulo" con "preguntas" — son dos formas distintas de estructurar la solicitud; usa una u otra.')

      let preguntasFinal = null
      if (preguntas) {
        const errorForma = validarFormaPreguntas(preguntas)
        if (errorForma) return fail(errorForma)
        preguntasFinal = preguntas.map((pr, i) => ({
          id: `p${i + 1}`,
          texto: pr.texto.trim(),
          tipo: pr.tipo,
          ...(pr.tipo === 'opcion_multiple' ? { opciones: pr.opciones } : {}),
          requerida: pr.requerida !== false,
        }))
      }

      let instruccionesFinal = instrucciones?.trim() || null
      if (!instruccionesFinal && !moduloValido && !preguntasFinal) {
        return fail('Falta "instrucciones": describe qué necesita el cliente, o pasa un modulo (dominio, recursos, vobo, registrante_dominio) o preguntas para usar una plantilla.')
      }

      const esContinuo = p.tipo === 'continuo'
      const posicion = esContinuo
        ? await resolverColumnaYOrden(p, { columna: 'todo', antesDeTareaId, despuesDeTareaId })
        : await resolverFaseYOrden(p, { fase, antesDeTareaId, despuesDeTareaId })
      if (posicion.error) return fail(posicion.error)

      let driveFolderUrl = null
      let avisoDrive = ''
      if (moduloValido === 'recursos') {
        // Subcarpeta "Recursos" — el portal muestra el botón de subida cuando
        // la tarea tiene driveFolderUrl. obtenerOCrearCarpetaRecursos ya hace
        // su propio try/catch interno y devuelve null en caso de fallo, pero
        // el try/catch también aquí mantiene el mismo patrón defensivo que
        // la rama "pedirArchivos" de abajo, por si alguna vez cambia esa
        // garantía interna.
        try {
          driveFolderUrl = await obtenerOCrearCarpetaRecursos(p)
          if (!driveFolderUrl) avisoDrive = ' (Drive no está configurado en el servidor — la solicitud se creó sin el link de la carpeta.)'
        } catch (err) {
          console.error('Error creando carpeta de Recursos para la solicitud:', err)
          avisoDrive = ' (No se pudo crear la carpeta de Drive — revisa los logs del servidor; la solicitud se creó sin el link.)'
        }
      } else if (pedirArchivos) {
        if (driveConfigurado()) {
          try {
            const carpetaId = await obtenerOCrearCarpetaProyecto(p)
            if (!p.driveRespuestasId) await prisma.proyecto.update({ where: { id: p.id }, data: { driveRespuestasId: carpetaId } })
            driveFolderUrl = `https://drive.google.com/drive/folders/${carpetaId}`
          } catch (err) {
            console.error('Error creando carpeta de Drive para la solicitud:', err)
            avisoDrive = ' (No se pudo crear la carpeta de Drive — revisa los logs del servidor; la solicitud se creó sin el link.)'
          }
        } else {
          avisoDrive = ' (Drive no está configurado en el servidor — la solicitud se creó sin el link de la carpeta.)'
        }
      }

      if (!instruccionesFinal && moduloValido) {
        instruccionesFinal = MODULOS_CLIENTE[moduloValido].plantilla({ conDrive: !!driveFolderUrl, urlDrive: driveFolderUrl })
      } else if (!instruccionesFinal && preguntasFinal) {
        instruccionesFinal = '<p>Por favor responde las siguientes preguntas.</p>'
      }

      const completadasIds = new Set(p.tareas.filter((t) => t.estado === 'completada').map((t) => t.id))
      const disponibleDeInicio = (dependeDeTareaIds || []).every((d) => completadasIds.has(d))

      const id = randomUUID()
      await prisma.tarea.create({
        data: {
          id,
          proyectoId: p.id,
          fase: esContinuo ? 1 : posicion.faseFinal,
          orden: posicion.orden,
          titulo,
          responsable: 'cliente',
          esCliente: true,
          instruccionesCliente: instruccionesFinal,
          modulo: moduloValido,
          preguntas: preguntasFinal,
          plazoHoras: plazoHoras ?? null,
          dependencias: dependeDeTareaIds || [],
          custom: true,
          estado: 'pendiente',
          driveFolderUrl,
          disponibleDesde: disponibleDeInicio ? new Date() : null,
        },
      })
      await logEntry(p.id, usuario.nombre, 'Solicitud al cliente creada', titulo)
      emitirCambio(p.id)

      const nota = dependeDeTareaIds?.length ? ' (queda oculta para el cliente hasta completar sus dependencias)' : ''
      const notaPreguntas = preguntasFinal ? ` ids de preguntas: ${preguntasFinal.map((pr) => `${pr.id}="${pr.texto}"`).join(', ')}.` : ''
      return ok(`Se creó la solicitud "${titulo}" para el cliente${moduloValido ? ` con el módulo ${moduloValido}` : ''}${preguntasFinal ? ` con ${preguntasFinal.length} pregunta(s) libre(s)` : ''}${esContinuo ? '' : ` en fase ${posicion.faseFinal}`}${nota}.${avisoDrive} id: "${id}".${notaPreguntas}`)
    },
  )

  server.registerTool(
    'mi_siguiente_actividad',
    {
      title: 'Mi siguiente actividad',
      description: 'Devuelve las actividades de la persona autenticada (OAuth o API key personal): "enCurso" (tareas que ya marcó en proceso con iniciar_actividad) y "disponibles" (tareas del equipo pendientes, con dependencias resueltas, que le corresponden por rol o asignación directa), ordenadas como en el plan. Cada una trae slug, tareaId, titulo, fase (proyectos "finito"), responsable y, si existe, queHacer/queEntregas resumidos. Pensada para que un agente de IA la llame al empezar una sesión de trabajo y sepa qué reportar con iniciar_actividad / comentar_actividad / completar_actividad. Con "slug" se limita a ese proyecto y agrega "sinAsignar" (tareas disponibles con responsable "equipo", que nadie ha tomado). Con la API key compartida (sin persona) "slug" es obligatorio y se listan todas las tareas del equipo del proyecto.',
      inputSchema: {
        slug: z.string().optional().describe('Slug o ID del proyecto para filtrar (ej. el que indica el CLAUDE.md del repo del cliente). Si se omite, revisa todos los proyectos activos o en pausa.'),
      },
    },
    async ({ slug }) => {
      const identidadCompartida = usuario.id === 'mcp'
      if (identidadCompartida && !slug) {
        return fail('Estás conectado con la API key compartida, que no identifica a ninguna persona — no se puede saber qué actividades son "tuyas". Pasa "slug" para ver las tareas del equipo de ese proyecto, o conéctate con tu cuenta (OAuth) o tu API key personal.')
      }

      let proyectos
      if (slug) {
        const p = await getProyecto(slug)
        if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
        proyectos = [p]
      } else {
        proyectos = await prisma.proyecto.findMany({
          where: { status: { in: ['activo', 'en_pausa'] } },
          include: { tareas: true },
          orderBy: { creadoEn: 'desc' },
        })
      }

      const resultado = siguienteActividadDe(proyectos, usuario, { identidadCompartida, conSinAsignar: !!slug })
      const vacio = !resultado.enCurso.length && !resultado.disponibles.length && !(resultado.sinAsignar || []).length
      if (vacio) {
        return ok(slug
          ? `No tienes actividades en curso ni disponibles en "${slug}". Si vas a trabajar en algo que no está en el plan, regístralo con registrar_actividad.`
          : 'No tienes actividades en curso ni disponibles en los proyectos activos. Si vas a trabajar en algo que no está en el plan, regístralo con registrar_actividad.')
      }
      return ok(JSON.stringify(resultado, null, 2))
    },
  )

  server.registerTool(
    'iniciar_actividad',
    {
      title: 'Marcar actividad en proceso',
      description: 'Marca una tarea del checklist del equipo como "en proceso" — es decir, que alguien está trabajando en ella activamente ahora mismo, no solo que está disponible. Úsala cuando de verdad empieces a trabajar en algo, no para todo lo que esté disponible en paralelo: el objetivo es que el cliente y el equipo vean qué se está haciendo de verdad, no una lista de todo lo que técnicamente se podría hacer. Para saber qué te toca, usa mi_siguiente_actividad.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        tareaId: z.string().describe('ID de la tarea a marcar en proceso'),
      },
    },
    async ({ slug, tareaId }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const tarea = p.tareas.find((t) => t.id === tareaId)
      if (!tarea) return fail(`No se encontró la tarea "${tareaId}" en el proyecto "${slug}".`)
      if (!tareaLeCorresponde(tarea, p.equipo, usuario)) {
        return fail(`"${tarea.titulo}" no te corresponde en este proyecto — no estás asignado a él o a ese rol.`)
      }

      await prisma.tarea.update({
        where: { id: tareaId },
        data: { estado: 'en_proceso', asignadoA: usuario.nombre },
      })
      await logEntry(p.id, usuario.nombre, 'Tarea en proceso', tarea.titulo)
      await notificarDestinatarios(p, tarea, usuario, 'tarea_estado_cambiado', `${usuario.nombre} marcó "${tarea.titulo}" en proceso`)
      emitirCambio(p.id)

      return ok(`"${tarea.titulo}" marcada en proceso.`)
    },
  )

  server.registerTool(
    'completar_actividad',
    {
      title: 'Completar actividad existente',
      description: 'Marca como completada una tarea que ya existe — tanto del checklist del equipo como una solicitud al cliente (tareasPendientesEquipo o tareasPendientesCliente de ver_proyecto). Úsala también para cerrar una solicitud al cliente cuando responda por otro canal (WhatsApp, correo): pasa "respuesta" para dejar registrado qué contestó. Márcala solo cuando el entregable esté hecho y verificado.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        tareaId: z.string().describe('ID de la tarea a completar (ver_proyecto lista los IDs pendientes)'),
        respuesta: z.string().optional().describe('Si se está cerrando una solicitud al cliente, qué fue lo que respondió'),
      },
    },
    async ({ slug, tareaId, respuesta }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const tarea = p.tareas.find((t) => t.id === tareaId)
      if (!tarea) return fail(`No se encontró la tarea "${tareaId}" en el proyecto "${slug}".`)
      // Cerrar una solicitud al cliente (ej. respondió por WhatsApp) es un
      // relay, no una tarea de especialidad — cualquiera del equipo puede
      // hacerlo, no solo quien tenga el rol asignado en proyecto.equipo.
      if (!tarea.esCliente && !tareaLeCorresponde(tarea, p.equipo, usuario)) {
        return fail(`"${tarea.titulo}" no te corresponde en este proyecto — no estás asignado a él o a ese rol.`)
      }

      await prisma.tarea.update({
        where: { id: tareaId },
        data: { estado: 'completada', completadaPor: usuario.nombre, completadaEn: new Date() },
      })
      await logEntry(p.id, usuario.nombre, 'Tarea completada', respuesta ? `${tarea.titulo} — Respuesta: ${respuesta}` : tarea.titulo)
      await activarTareasClienteDisponibles(p.id)
      await notificarDestinatarios(p, tarea, usuario, 'tarea_completada', `${usuario.nombre} completó "${tarea.titulo}"`)
      await resolverComentariosDeTareas([tarea], usuario.nombre)
      emitirCambio(p.id)

      return ok(`Tarea "${tarea.titulo}" marcada como completada.${respuesta ? ' Respuesta registrada en el log.' : ''}`)
    },
  )

  server.registerTool(
    'mover_a_revision',
    {
      title: 'Mover tarjeta a Revisión',
      description: 'Solo para proyectos de tipo "continuo": mueve una tarjeta del tablero Kanban a la columna "Revisión" (ej. cuando el trabajo ya está hecho pero falta que alguien lo revise antes de darlo por Done). Para las demás transiciones usa iniciar_actividad (→ Doing), completar_actividad (→ Done) o cancelar_actividad (→ archivada).',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        tareaId: z.string().describe('ID de la tarjeta a mover a Revisión'),
      },
    },
    async ({ slug, tareaId }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (p.tipo !== 'continuo') return fail(`El proyecto "${slug}" no es de tipo continuo — no tiene columna de Revisión.`)

      const tarea = p.tareas.find((t) => t.id === tareaId)
      if (!tarea) return fail(`No se encontró la tarjeta "${tareaId}" en el proyecto "${slug}".`)
      if (!tareaLeCorresponde(tarea, p.equipo, usuario)) {
        return fail(`"${tarea.titulo}" no te corresponde en este proyecto — no estás asignado a él o a ese rol.`)
      }

      await prisma.tarea.update({
        where: { id: tareaId },
        data: { estado: 'revision', completadaPor: null, completadaEn: null },
      })
      await logEntry(p.id, usuario.nombre, 'Tarjeta movida', `${tarea.titulo} → Revisión`)
      await notificarDestinatarios(p, tarea, usuario, 'tarea_estado_cambiado', `${usuario.nombre} movió "${tarea.titulo}" a Revisión`)
      emitirCambio(p.id)

      return ok(`"${tarea.titulo}" movida a Revisión.`)
    },
  )

  server.registerTool(
    'editar_actividad',
    {
      title: 'Editar actividad o solicitud',
      description: 'Corrige el título, descripción, instrucciones, responsable, plazo, dependencias o posición de una tarea ya creada (del equipo o del cliente). Solo actualiza los campos que se manden. Para reordenarla, pasa antesDeTareaId o despuesDeTareaId — mueve la tarea a esa posición. En proyectos "finito" puede cambiar de fase si la tarea de referencia está en otra fase. En proyectos "continuo" puede cambiar de columna del tablero Kanban si la tarea de referencia está en otra columna (equivalente a arrastrarla).',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        tareaId: z.string().describe('ID de la tarea a editar'),
        titulo: z.string().optional().describe('Nuevo título'),
        descripcion: z.string().optional().describe('Nueva descripción interna. Admite HTML mínimo si ayuda a la claridad (<p>, <strong>, <em>, <ul>/<ol>/<li>) — se renderiza formateado; si se manda texto plano se preservan los saltos de línea igual.'),
        responsable: z.string().optional().describe('Reasignar a quién le corresponde esta actividad: el nombre de un compañero activo del equipo (se busca por coincidencia) para asignarla directamente a esa persona — si todavía no participaba en este proyecto, se agrega sola al equipo. También acepta "equipo" (sin asignar en particular, lo que vale la pena revisar y reasignar) o los sentinels fijos "karla"/"admin".'),
        instrucciones: z.string().optional().describe('Nuevas instrucciones para el cliente (solo aplica a solicitudes al cliente). Admite HTML mínimo si ayuda a la claridad (<p>, <strong>, <em>, <ul>/<ol>/<li>) — se renderiza formateado; si se manda texto plano se preservan los saltos de línea igual.'),
        plazoHoras: z.number().int().optional().describe('Nuevo plazo en horas'),
        frente: z.string().optional().describe('Agrupador libre para proyectos integrales que combinan varios objetivos sin fases compartidas (ej. "Video", "Sitio web", "Redes") — la vista del proyecto agrupa por este valor. Pasa "" (string vacío) para quitarlo.'),
        prioridad: z.enum(['urgente', 'normal', 'cuando_se_pueda']).optional().describe('Prioridad de esta tarea para el equipo — distinta de plazoHoras (que solo aplica a tareas del cliente). Determina el orden en "Mis tareas".'),
        fechaLimite: z.string().optional().describe('Fecha límite del equipo para esta tarea, formato YYYY-MM-DD. Distinta del plazo del cliente.'),
        antesDeTareaId: z.string().optional().describe('Reposicionar esta tarea justo antes de otra (por ID)'),
        despuesDeTareaId: z.string().optional().describe('Reposicionar esta tarea justo después de otra (por ID)'),
        dependeDeTareaIds: z.array(z.string()).optional().describe('Reemplaza la lista de tareas de las que depende esta actividad — mientras no estén todas completadas, esta tarea queda oculta/bloqueada para quien deba trabajarla (si es del cliente, no aparece en su portal). Pasa un array vacío para quitar todas las dependencias.'),
      },
    },
    async ({ slug, tareaId, titulo, descripcion, responsable, instrucciones, plazoHoras, frente, prioridad, fechaLimite, antesDeTareaId, despuesDeTareaId, dependeDeTareaIds }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const tarea = p.tareas.find((t) => t.id === tareaId)
      if (!tarea) return fail(`No se encontró la tarea "${tareaId}" en el proyecto "${slug}".`)

      const errorDeps = validarDependencias(p, dependeDeTareaIds, tareaId)
      if (errorDeps) return fail(errorDeps)

      const data = {}
      if (titulo !== undefined) data.titulo = titulo
      if (descripcion !== undefined) data.descripcion = descripcion
      if (responsable !== undefined) {
        const resueltoResponsable = await resolverResponsable(responsable)
        if (resueltoResponsable.error) return fail(resueltoResponsable.error)
        await asegurarResponsableValido(p, resueltoResponsable.value)
        data.responsable = resueltoResponsable.value
      }
      if (instrucciones !== undefined) data.instruccionesCliente = instrucciones
      if (plazoHoras !== undefined) data.plazoHoras = plazoHoras
      if (frente !== undefined) data.frente = frente || null
      if (prioridad !== undefined) data.prioridad = prioridad
      if (fechaLimite !== undefined) data.fechaLimite = new Date(fechaLimite)
      if (dependeDeTareaIds !== undefined) data.dependencias = dependeDeTareaIds

      if (antesDeTareaId || despuesDeTareaId) {
        const posicion = p.tipo === 'continuo'
          ? await resolverColumnaYOrden(p, { antesDeTareaId, despuesDeTareaId }, tareaId)
          : await resolverFaseYOrden(p, { antesDeTareaId, despuesDeTareaId }, tareaId)
        if (posicion.error) return fail(posicion.error)
        if (p.tipo === 'continuo') {
          data.estado = posicion.estadoFinal
          if (posicion.estadoFinal === 'completada' && tarea.estado !== 'completada') {
            data.completadaPor = usuario.nombre
            data.completadaEn = new Date()
          } else if (posicion.estadoFinal !== 'completada' && tarea.estado === 'completada') {
            data.completadaPor = null
            data.completadaEn = null
          }
        } else {
          data.fase = posicion.faseFinal
        }
        data.orden = posicion.orden
      }

      if (!Object.keys(data).length) return fail('No se especificó ningún campo para editar.')

      const tareaActualizada = await prisma.tarea.update({ where: { id: tareaId }, data })
      await logEntry(p.id, usuario.nombre, 'Tarea editada', tarea.titulo)
      await activarTareasClienteDisponibles(p.id)
      if (data.responsable && data.responsable !== tarea.responsable) {
        await notificarDestinatarios(p, tareaActualizada, usuario, 'tarea_reasignada', `${usuario.nombre} te asignó "${tarea.titulo}"`)
        // Además del aviso in-app, correo a quien la recibió.
        notificarAsignacion(p, [tareaActualizada], usuario)
          .catch((err) => console.error('Error notificando asignación:', err))
      }
      emitirCambio(p.id)

      return ok(`"${tarea.titulo}" actualizada.`)
    },
  )

  server.registerTool(
    'cancelar_actividad',
    {
      title: 'Cancelar actividad o solicitud',
      description: 'Cancela una tarea del equipo o una solicitud al cliente que ya no aplica. No la borra: queda marcada como omitida y desaparece de las listas de pendientes de ver_proyecto.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        tareaId: z.string().describe('ID de la tarea a cancelar'),
        motivo: z.string().optional().describe('Por qué se cancela'),
      },
    },
    async ({ slug, tareaId, motivo }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const tarea = p.tareas.find((t) => t.id === tareaId)
      if (!tarea) return fail(`No se encontró la tarea "${tareaId}" en el proyecto "${slug}".`)

      await prisma.tarea.update({ where: { id: tareaId }, data: { estado: 'omitida' } })
      await logEntry(p.id, usuario.nombre, 'Tarea cancelada', motivo ? `${tarea.titulo} — ${motivo}` : tarea.titulo)
      await notificarDestinatarios(p, tarea, usuario, 'tarea_estado_cambiado', `${usuario.nombre} canceló "${tarea.titulo}"`)
      emitirCambio(p.id)

      return ok(`"${tarea.titulo}" cancelada.`)
    },
  )

  server.registerTool(
    'nota_interna',
    {
      title: 'Agregar nota interna',
      description: 'Registra una nota libre en el log de actividad del proyecto. Solo visible en el panel admin — nunca en el portal del cliente.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        mensaje: z.string().describe('Contenido de la nota'),
      },
    },
    async ({ slug, mensaje }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      await logEntry(p.id, usuario.nombre, 'Nota', mensaje)
      emitirCambio(p.id)

      return ok('Nota interna registrada.')
    },
  )

  server.registerTool(
    'crear_solicitud_interna',
    {
      title: 'Registrar un ticket de trabajo suelto',
      description: 'Registra un ticket de trabajo que llegó por fuera del portal del cliente (WhatsApp, teléfono, o detectado por el propio equipo) — típico de mantenimiento web (corregir una falla, actualizar información) o trabajo suelto de diseño. A diferencia de una solicitud del portal, este NO queda pendiente de aprobación: se crea y se convierte en tarea real de inmediato, porque ya lo capturó alguien del equipo con criterio. Úsalo sobre un proyecto "continuo" que sirva de cola de tickets (uno por sitio para mantenimiento, uno por cliente para diseño suelto) — el ticket cae directo en su tablero Kanban.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto continuo que sirve de cola de tickets'),
        titulo: z.string().describe('Título breve del ticket'),
        descripcion: z.string().optional().describe('Detalle de qué hay que hacer'),
        tipo: z.enum(['falla', 'actualizacion', 'preventivo', 'consulta']).optional().describe('Naturaleza del ticket, para reportes después'),
        cobertura: z.enum(['incluido', 'adicional', 'por_valorar']).optional().describe('Si cae dentro de lo ya contratado, es trabajo adicional, o hay que revisarlo — solo se guarda como dato, no dispara ningún flujo de aprobación de cobro'),
        origen: z.enum(['whatsapp', 'telefono', 'interno']).optional().describe('De dónde vino el ticket (default "interno" — detectado por el equipo, no reportado directamente por el cliente)'),
        sitioId: z.string().optional().describe('ID del Sitio (mantenimiento web) al que pertenece este ticket, si aplica'),
        clienteId: z.string().optional().describe('ID del Cliente (diseño u otro trabajo suelto) al que pertenece este ticket, si aplica'),
        responsable: z.string().optional().describe('A quién le corresponde — mismo criterio que registrar_actividad (nombre de un compañero activo, o "equipo"/"karla"/"admin").'),
        columna: z.enum(['todo', 'doing', 'revision', 'done']).optional().describe('Columna del tablero Kanban donde debe caer (default "todo")'),
        prioridad: z.enum(['urgente', 'normal', 'cuando_se_pueda']).optional(),
        fechaLimite: z.string().optional().describe('Fecha límite del equipo, formato YYYY-MM-DD'),
      },
    },
    async ({ slug, titulo, descripcion, tipo, cobertura, origen, sitioId, clienteId, responsable, columna, prioridad, fechaLimite }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)
      if (p.tipo !== 'continuo') return fail(`El proyecto "${slug}" no es de tipo continuo — los tickets sueltos deben caer en un proyecto continuo que sirva de cola (uno por sitio o por cliente).`)

      const resueltoResponsable = await resolverResponsable(responsable)
      if (resueltoResponsable.error) return fail(resueltoResponsable.error)

      const solicitud = await prisma.solicitud.create({
        data: {
          proyectoId: p.id,
          titulo,
          descripcion: descripcion || '',
          tipo: tipo || null,
          cobertura: cobertura || null,
          origen: origen || 'interno',
          sitioId: sitioId || null,
          clienteId: clienteId || null,
        },
      })

      const { tarea } = await aprobarSolicitud(p, solicitud, { columna, responsable: resueltoResponsable.value, prioridad, fechaLimite }, usuario.nombre)
      await logEntry(p.id, usuario.nombre, 'Ticket registrado', `${solicitud.titulo} — origen: ${solicitud.origen}`)
      emitirCambio(p.id)

      return ok(`Ticket "${titulo}" registrado y agregado al tablero (id de la tarea: ${tarea.id}).`)
    },
  )

  server.registerTool(
    'listar_prototipos',
    {
      title: 'Listar prototipos y páginas web',
      description: 'Lista los prototipos/páginas web publicados en prototipos.esbrillante.mx (con su slug, tipo, estado y cuántos comentarios pendientes tiene cada uno) — úsala para encontrar el slug de un prototipo antes de leer o resolver sus comentarios con ver_comentarios_prototipo/resolver_comentario_prototipo. Nota: el slug de un prototipo es independiente del slug del proyecto en este sistema de seguimiento.',
      inputSchema: {
        proyectoSlug: z.string().optional().describe('Si se da, solo devuelve los prototipos ligados a este proyecto. Si se omite, devuelve todos.'),
      },
    },
    async ({ proyectoSlug }) => {
      let proyectoId
      if (proyectoSlug) {
        const p = await getProyecto(proyectoSlug)
        if (!p) return fail(`No existe el proyecto "${proyectoSlug}".`)
        proyectoId = p.id
      }
      const resumen = (await listarPrototipos({ proyectoId })).map((p) => ({
        slug: p.slug,
        nombre: p.nombreOriginal,
        tipo: p.tipo,
        estado: p.estado,
        comentariosPendientes: p.comentariosPendientes ?? 0,
        url: `${baseProto}/p/${p.slug}`,
        urlExterna: p.urlExterna || null,
        proyectoSlug: p.proyectoSlug || null,
      }))
      return ok(JSON.stringify(resumen, null, 2))
    },
  )

  server.registerTool(
    'publicar_prototipo',
    {
      title: 'Publicar prototipo o página web',
      description: "Publica un prototipo o página web en prototipos.esbrillante.mx y devuelve su URL pública (con el widget de revisión para que el cliente comente). tipo='prototipo' para bocetos/wireframes, tipo='pagina_web' para la propuesta/demo real del sitio. Si la página ya vive en otro lado (Vercel, Elementor, Shopify...), usa modo='url' para solo registrar el link — no se sube HTML. Si ya existe uno con ese nombre (modo='html'), NO se sobreescribe: la respuesta trae requiereConfirmacion y las opciones; pregúntale al usuario y vuelve a llamar con accion='reemplazar' (mismo link) o accion='nueva_version' (link nuevo -v2, -v3...). Pasa proyectoSlug para que quede ligado al proyecto desde que se publica.",
      inputSchema: {
        nombre: z.string().describe("Nombre del cliente o propuesta, de él sale el slug del link. Ej: 'Dr Garcia Propuesta'"),
        proyectoSlug: z.string().optional().describe('Slug o ID del proyecto de este sistema al que pertenece. Muy recomendado: sin esto queda "Sin proyecto asignado".'),
        tipo: z.enum(['prototipo', 'pagina_web']).optional().describe("'prototipo' (default) = boceto/wireframe. 'pagina_web' = propuesta/demo real del sitio. Con modo='url' siempre queda como pagina_web."),
        modo: z.enum(['html', 'url']).optional().describe("'html' (default) = sube y aloja el HTML. 'url' = solo registra una página ya alojada externamente."),
        html: z.string().optional().describe("HTML completo de la página (máx. 5 MB). Requerido con modo='html'."),
        url: z.string().optional().describe("URL http(s) donde ya vive la página. Requerido con modo='url'."),
        accion: z.enum(['publicar', 'reemplazar', 'nueva_version']).optional().describe("Solo con modo='html' y solo después de que la respuesta pidió confirmación: 'reemplazar' sobreescribe el mismo link, 'nueva_version' crea uno nuevo. Pregúntale al usuario cuál."),
      },
    },
    async ({ nombre, proyectoSlug, tipo, modo, html, url, accion }) => {
      let proyecto = null
      if (proyectoSlug) {
        proyecto = await getProyecto(proyectoSlug)
        if (!proyecto) return fail(`No existe el proyecto "${proyectoSlug}".`)
      }
      try {
        if (modo === 'url') {
          if (!url) return fail("url es requerida cuando modo='url'.")
          const creado = await registrarPaginaExterna({ nombre, urlExterna: url, proyectoId: proyecto?.id })
          const link = `${baseProto}/p/${creado.slug}`
          if (proyecto) await logEntry(proyecto.id, usuario.nombre, 'Página web registrada', `${nombre} — ${link}`)
          return ok(`Página externa registrada. Link de revisión: ${link}`)
        }
        if (!html) return fail("html es requerido cuando modo='html'.")
        const resultado = await publicarPrototipo({ nombre, html, accion, tipo: tipo || 'prototipo', proyectoId: proyecto?.id })
        if (resultado.requiereConfirmacion) return ok(JSON.stringify(resultado, null, 2))
        const link = `${baseProto}/p/${resultado.slug}`
        if (proyecto) await logEntry(proyecto.id, usuario.nombre, 'Prototipo publicado', `${nombre} — ${link}`)
        return ok(`${resultado.mensaje.replace(`/p/${resultado.slug}`, link)}`)
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
    },
  )

  server.registerTool(
    'eliminar_prototipo',
    {
      title: 'Eliminar prototipo o página web',
      description: 'Elimina un prototipo/página web por su slug junto con todos sus comentarios. Es irreversible: el link deja de funcionar de inmediato. Confírmalo con el usuario antes de llamarla.',
      inputSchema: {
        prototipoSlug: z.string().describe("Slug del prototipo (no el del proyecto) — ver listar_prototipos. Ej: 'dr-garcia-propuesta-v2'"),
      },
    },
    async ({ prototipoSlug }) => {
      const prototipo = await obtenerPrototipoPorSlug(prototipoSlug)
      if (!prototipo) return fail(`No existe el prototipo "${prototipoSlug}".`)
      try {
        await eliminarPrototipo(prototipoSlug)
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
      if (prototipo.proyectoId) await logEntry(prototipo.proyectoId, usuario.nombre, 'Prototipo eliminado', prototipo.nombreOriginal)
      return ok(`Prototipo "${prototipoSlug}" eliminado.`)
    },
  )

  server.registerTool(
    'ver_comentarios_prototipo',
    {
      title: 'Ver comentarios de un prototipo',
      description: 'Lista los comentarios/anotaciones que el cliente o el equipo dejaron en el widget de revisión de un prototipo (ver_proyecto no los incluye — son de otro sistema). Cada uno trae quién lo dejó, su rol, el texto, y si es una sugerencia de cambio de texto trae texto_original/texto_sugerido, o si es una acción rápida trae "accion" (me_gusta/eliminar). Usa listar_prototipos primero para encontrar el slug del prototipo. Después de implementar un comentario, márcalo con resolver_comentario_prototipo.',
      inputSchema: {
        prototipoSlug: z.string().describe('Slug del prototipo (no el del proyecto) — ver listar_prototipos'),
        estado: z.enum(['pendiente', 'resuelto']).optional().describe('Filtra por estado; si se omite, trae todos'),
      },
    },
    async ({ prototipoSlug, estado }) => {
      const prototipo = await obtenerPrototipoPorSlug(prototipoSlug)
      if (!prototipo) return fail(`No existe el prototipo "${prototipoSlug}".`)
      const resumen = (await listarAnotaciones(prototipo.id, estado)).map((a) => ({
        id: a.id,
        numero: a.numero,
        autor: a.autor,
        rol: a.rol,
        tipo: a.tipo,
        estado: a.estado,
        fecha: a.creadaEn,
        pagina: a.pagina,
        texto: a.contenido?.texto || null,
        texto_original: a.contenido?.texto_original || null,
        texto_sugerido: a.contenido?.texto_sugerido || null,
        texto_citado: a.contenido?.texto_citado || null,
        accion: a.contenido?.accion || null,
      }))
      return ok(JSON.stringify(resumen, null, 2))
    },
  )

  server.registerTool(
    'resolver_comentario_prototipo',
    {
      title: 'Marcar comentario de prototipo como resuelto',
      description: 'Marca como resueltos uno o varios comentarios/anotaciones de un prototipo (ver_comentarios_prototipo) una vez que ya se implementó lo que pedían. Desaparecen de la lista de pendientes en el widget de revisión (los que tienen el prototipo abierto lo ven al momento). Pasa anotacionId para uno, o anotacionIds para varios de una vez.',
      inputSchema: {
        prototipoSlug: z.string().describe('Slug del prototipo (no el del proyecto)'),
        anotacionId: z.string().optional().describe('ID de un comentario a resolver (ver_comentarios_prototipo lista los IDs)'),
        anotacionIds: z.array(z.string()).optional().describe('IDs de varios comentarios a resolver de una vez'),
      },
    },
    async ({ prototipoSlug, anotacionId, anotacionIds }) => {
      const ids = [...new Set([...(anotacionIds || []), ...(anotacionId ? [anotacionId] : [])])]
      if (!ids.length) return fail('Pasa anotacionId o anotacionIds.')
      const prototipo = await obtenerPrototipoPorSlug(prototipoSlug)
      if (!prototipo) return fail(`No existe el prototipo "${prototipoSlug}".`)
      const resueltos = await resolverMultiplesAnotaciones(prototipo.id, ids)
      if (!resueltos) return fail(`Ninguno de esos comentarios estaba pendiente en "${prototipoSlug}" (no existen o ya estaban resueltos).`)
      emitirCambioAnotaciones(prototipoSlug)
      if (prototipo.proyectoId) await logEntry(prototipo.proyectoId, usuario.nombre, 'Comentario de prototipo resuelto', `${prototipo.nombreOriginal} — ${resueltos} comentario(s)`)
      return ok(`${resueltos} de ${ids.length} comentario(s) marcado(s) como resuelto(s).`)
    },
  )

  server.registerTool(
    'comentar_prototipo',
    {
      title: 'Comentar un prototipo',
      description: "Deja un comentario del equipo en el widget de revisión de un prototipo, firmado con tu identidad de este sistema (no se puede firmar a nombre de otro). Úsala para dejar notas de justificación de un cambio antes de mandárselo al cliente — el cliente sí las ve. tipo='sugerencia_texto' propone cambiar un texto concreto (pasa texto_original y texto_sugerido).",
      inputSchema: {
        prototipoSlug: z.string().describe('Slug del prototipo (no el del proyecto) — ver listar_prototipos'),
        texto: z.string().describe('Texto del comentario o justificación'),
        tipo: z.enum(['comentario', 'sugerencia_texto']).optional().describe("'comentario' (default) o 'sugerencia_texto'"),
        selector: z.string().optional().describe("Selector CSS del elemento al que se ancla el comentario (default 'body', o sea la página en general)"),
        texto_original: z.string().optional().describe("Texto actual en la página (solo con tipo='sugerencia_texto')"),
        texto_sugerido: z.string().optional().describe("Texto propuesto (solo con tipo='sugerencia_texto')"),
      },
    },
    async ({ prototipoSlug, texto, tipo, selector, texto_original, texto_sugerido }) => {
      const prototipo = await obtenerPrototipoPorSlug(prototipoSlug)
      if (!prototipo) return fail(`No existe el prototipo "${prototipoSlug}".`)
      const tipoFinal = tipo || 'comentario'
      if (tipoFinal === 'sugerencia_texto' && (!texto_original || !texto_sugerido)) {
        return fail("tipo='sugerencia_texto' requiere texto_original y texto_sugerido.")
      }
      const contenido = { texto }
      if (tipoFinal === 'sugerencia_texto') Object.assign(contenido, { texto_original, texto_sugerido })
      const ann = await crearAnotacion(prototipo.id, {
        tipo: tipoFinal,
        rol: 'equipo',
        autor: usuario.nombre,
        selector: selector || 'body',
        contenido,
      })
      emitirCambioAnotaciones(prototipoSlug)
      if (prototipo.proyectoId) await logEntry(prototipo.proyectoId, usuario.nombre, 'Comentario en prototipo', `${prototipo.nombreOriginal} — ${texto.slice(0, 80)}`)
      return ok(`Comentario #${ann.numero} creado en "${prototipoSlug}" (id: ${ann.id}).`)
    },
  )

  server.registerTool(
    'comentar_actividad',
    {
      title: 'Comentar una actividad',
      description: 'Deja un comentario interno sobre una tarea de este proyecto (nunca visible para el cliente, ni siquiera en tareas que él sí ve en su portal) — para dar contexto de qué se está haciendo, dejar una nota para el equipo, o avisar de un problema. Úsala mientras trabajas una actividad para que quede transparencia de tu avance sin que dependa de que alguien te pregunte (un agente de IA debería dejar una nota breve en cada avance relevante y al cerrar su sesión: qué hizo, qué sigue y qué lo bloquea). Si el comentario es para alguien en particular, usa "mencionar" con su nombre — le llega un correo.',
      inputSchema: {
        slug: z.string().describe('Slug o ID del proyecto'),
        tareaId: z.string().describe('ID de la tarea a comentar'),
        mensaje: z.string().describe('Contenido del comentario'),
        mencionar: z.array(z.string()).optional().describe('Nombres de compañeros a notificar por correo (no IDs) — se busca coincidencia contra los usuarios activos del sistema.'),
      },
    },
    async ({ slug, tareaId, mensaje, mencionar }) => {
      const p = await getProyecto(slug)
      if (!p) return fail(`No se encontró un proyecto con slug "${slug}".`)

      const tarea = p.tareas.find((t) => t.id === tareaId)
      if (!tarea) return fail(`No se encontró la tarea "${tareaId}" en el proyecto "${slug}".`)

      const activos = await prisma.user.findMany({ where: { activo: true }, select: { id: true, nombre: true, email: true, rol: true } })
      let usuariosMencionados = []
      if (mencionar?.length) {
        usuariosMencionados = activos.filter((u) =>
          mencionar.some((nombre) => u.nombre.toLowerCase().includes(nombre.toLowerCase()))
        )
      }

      const comentario = await prisma.comentario.create({
        data: {
          tareaId,
          autor: usuario.nombre,
          autorId: usuario.id,
          texto: mensaje,
          mencionados: usuariosMencionados.map((u) => u.id),
        },
      })

      if (usuariosMencionados.length) {
        notificarMencion(p, tarea, usuario.nombre, mensaje, usuariosMencionados).catch((err) => {
          process.stderr.write(`[mcp] Error notificando mención: ${String(err)}\n`)
        })
        await crearNotificacion({
          destinatarioIds: usuariosMencionados.map((u) => u.id),
          tipo: 'tarea_mencion',
          mensaje: `${usuario.nombre} te mencionó en "${tarea.titulo}"`,
          actor: usuario,
          proyecto: p,
          tarea,
          comentarioId: comentario.id,
        })
      }
      const destinatariosComentario = (await destinatariosDeTarea(tarea, p.equipo))
        .filter((id) => !usuariosMencionados.some((u) => u.id === id))
      await crearNotificacion({
        destinatarioIds: destinatariosComentario,
        tipo: 'tarea_comentario',
        mensaje: `${usuario.nombre} comentó en "${tarea.titulo}"`,
        actor: usuario,
        proyecto: p,
        tarea,
        comentarioId: comentario.id,
      })
      emitirCambio(p.id)

      const aviso = mencionar?.length && !usuariosMencionados.length
        ? ` (no se encontró a nadie activo que coincida con: ${mencionar.join(', ')})`
        : usuariosMencionados.length
          ? ` — se avisó por correo a ${usuariosMencionados.map((u) => u.nombre).join(', ')}`
          : ''
      return ok(`Comentario agregado a "${tarea.titulo}"${aviso}.`)
    },
  )

  // ─── Mantenimiento web (tickets) ──────────────────────────────────────────
  // Mismo modelo y flujo que la interfaz /admin/mantenimiento: el CRM es la
  // fuente de verdad de clientes (se importa/vincula automáticamente si hace
  // falta) y cada ticket pertenece a un cliente y a un sitio concretos.

  const INCLUDE_TICKET = {
    cliente: { select: { id: true, crmId: true, nombreComercial: true, contactoNombre: true, correo: true, whatsapp: true } },
    sitio: true,
  }

  function ticketResumen(t) {
    return {
      folio: `WEB-${String(t.folio).padStart(4, '0')}`,
      id: t.id,
      titulo: t.titulo,
      estado: t.estado,
      prioridad: t.prioridad,
      cliente: t.cliente?.nombreComercial,
      sitio: t.sitio?.dominio,
      responsable: t.responsableId || null,
      creadoEn: t.creadoEn,
      ...(t.estado !== 'done' ? {} : { resueltoEn: t.resueltoEn }),
    }
  }

  // Resolución de cliente (id/crmId/nombre/contacto/correo/teléfono, con
  // importación on-demand del CRM) vive en lib/resolverCliente.js — compartida
  // con la ingesta de correos de soporte.

  server.registerTool(
    'listar_tickets',
    {
      title: 'Listar tickets de mantenimiento',
      description: 'Lista los tickets de la mesa de mantenimiento web (no archivados) con folio, problema, estado, prioridad, cliente, sitio y antigüedad. Filtra opcionalmente por estado (todo/doing/revision/done), prioridad (urgente/normal/cuando_se_pueda) o texto libre (folio, problema, cliente o dominio). "todo" en estado devuelve TODOS incluyendo resueltos; por defecto devuelve solo los abiertos (no done).',
      inputSchema: {
        estado: z.enum(['todo', 'doing', 'revision', 'done']).optional().describe('Filtrar por estado. OJO: "todo" significa literalmente estado Por hacer; usa incluirResueltos para ver todo.'),
        prioridad: z.enum(['urgente', 'normal', 'cuando_se_pueda']).optional(),
        texto: z.string().optional().describe('Busca en folio, problema, cliente y dominio'),
        incluirResueltos: z.boolean().optional().describe('true para incluir también los resueltos (done). Default: solo abiertos.'),
      },
    },
    async ({ estado, prioridad, texto, incluirResueltos }) => {
      const norm = (s) => String(s || '').toLowerCase()
      const nTexto = norm(texto)
      const tickets = await prisma.incidencia.findMany({
        where: { archivada: false, ...(estado ? { estado } : incluirResueltos ? {} : { estado: { not: 'done' } }), ...(prioridad ? { prioridad } : {}) },
        include: INCLUDE_TICKET,
        orderBy: { creadoEn: 'asc' },
      })
      const filtrados = nTexto ? tickets.filter((t) =>
        [t.titulo, `WEB-${String(t.folio).padStart(4, '0')}`, t.cliente?.nombreComercial, t.sitio?.dominio]
          .some((v) => norm(v).includes(nTexto))) : tickets
      const ORDEN = { urgente: 0, normal: 1, cuando_se_pueda: 2 }
      filtrados.sort((a, b) => (ORDEN[a.prioridad] ?? 9) - (ORDEN[b.prioridad] ?? 9))
      return ok(JSON.stringify(filtrados.map(ticketResumen), null, 2))
    },
  )

  server.registerTool(
    'crear_ticket',
    {
      title: 'Crear ticket de mantenimiento',
      description: 'Registra un ticket en la mesa de mantenimiento web. El cliente se resuelve automáticamente desde lo que mandes — id de Foco, crmId del CRM, nombre de la empresa, nombre de contacto, correo o teléfono (si no está en Foco, se importa del CRM y queda vinculado; el CRM es la fuente obligatoria de clientes). El sitio también se resuelve solo: si el cliente tiene un único sitio se usa; si mandas un dominio que no existe, se registra como sitio nuevo. Título del problema es el único dato realmente obligatorio.',
      inputSchema: {
        titulo: z.string().describe('Problema reportado, breve y claro (ej. "El sitio muestra un error crítico al entrar")'),
        cliente: z.string().describe('Cliente: id de Foco, crmId del CRM, empresa, contacto, correo o teléfono'),
        sitio: z.string().optional().describe('Dominio del sitio afectado (ej. "banhomerealestate.com") o id del sitio en Foco. Si se omite y el cliente tiene un solo sitio, se usa ese.'),
        descripcion: z.string().optional().describe('Qué reportaron, desde cuándo ocurre, contexto útil'),
        prioridad: z.enum(['urgente', 'normal', 'cuando_se_pueda']).optional().describe('Default: normal'),
        origen: z.enum(['whatsapp', 'telefono', 'interno', 'monitoreo', 'correo']).optional().describe('Canal por donde llegó. Default: interno'),
        tipo: z.enum(['falla', 'actualizacion', 'preventivo', 'consulta']).optional().describe('Default: falla'),
        cobertura: z.enum(['incluido', 'cortesia', 'adicional', 'por_valorar']).optional().describe('Default: la del sitio o por_valorar'),
        responsable: z.string().optional().describe('userId o nombre de la persona del equipo responsable'),
        telefonoOrigen: z.string().optional().describe('Teléfono de donde llegó el reporte (típico de WhatsApp)'),
        fechaLimite: z.string().optional().describe('Fecha límite YYYY-MM-DD'),
        correoEntranteId: z.string().optional().describe('Id de un correo de la bandeja (ver listar_correos_pendientes) del que nace este ticket — al crearlo, el correo queda marcado como asignado.'),
      },
    },
    async ({ titulo, cliente: clienteParam, sitio: sitioParam, descripcion, prioridad, origen, tipo, cobertura, responsable, telefonoOrigen, fechaLimite, correoEntranteId }) => {
      if (!titulo?.trim()) return fail('El título del problema es obligatorio.')

      const { cliente, aviso } = await resolverClienteTicket(String(clienteParam).trim())
      if (!cliente) {
        return fail(`No encontré ese cliente en Foco ni en el CRM ("${clienteParam}"). Si es un cliente nuevo, hay que registrarlo primero en el CRM (en Foco: Nuevo ticket → buscar → registrar en el CRM) y volver a intentar.`)
      }

      // Sitio: por id/dominio dentro del cliente; único sitio; o registro nuevo.
      let sitio
      if (sitioParam) {
        const dom = dominioDesde(sitioParam) || sitioParam.trim().toLowerCase()
        sitio = await prisma.sitio.findFirst({ where: { clienteId: cliente.id, OR: [{ id: sitioParam }, { dominio: dom }] } })
        if (!sitio) {
          if (!dom.includes('.')) return fail(`No encontré el sitio "${sitioParam}" del cliente "${cliente.nombreComercial}" y no parece un dominio válido para registrarlo.`)
          sitio = await prisma.sitio.create({ data: { clienteId: cliente.id, nombre: 'Sitio principal', dominio: dom, url: `https://${dom}`, coberturaMantenimiento: cobertura || null } })
        }
      } else {
        const sitios = await prisma.sitio.findMany({ where: { clienteId: cliente.id } })
        if (sitios.length === 1) {
          sitio = sitios[0]
        } else if (sitios.length > 1) {
          return fail(`El cliente "${cliente.nombreComercial}" tiene ${sitios.length} sitios — dime cuál está afectado: ${sitios.map((s) => s.dominio || s.nombre).join(', ')}.`)
        } else {
          return fail(`El cliente "${cliente.nombreComercial}" no tiene sitios registrados. Manda el dominio del sitio afectado en "sitio" y lo registro con el ticket.`)
        }
      }

      let responsableId = null
      if (responsable) {
        const usuario = await prisma.user.findFirst({ where: { OR: [{ id: responsable }, { nombre: { contains: responsable } }], activo: true } })
        if (!usuario) return fail(`No encontré a nadie activo que coincida con "${responsable}".`)
        responsableId = usuario.id
      }

      const ticket = await prisma.incidencia.create({
        data: {
          clienteId: cliente.id,
          sitioId: sitio.id,
          titulo: titulo.trim(),
          descripcion: descripcion?.trim() || '',
          estado: 'todo',
          prioridad: prioridad || 'normal',
          cobertura: cobertura || sitio.coberturaMantenimiento || 'por_valorar',
          infraestructura: sitio.infraestructura || 'sin_localizar',
          origen: origen || 'interno',
          tipo: tipo || 'falla',
          responsableId,
          reportadoPor: usuario.nombre,
          telefonoOrigen: telefonoOrigen || null,
          fechaLimite: fechaLimite ? new Date(fechaLimite) : null,
        },
        include: INCLUDE_TICKET,
      })
      emitirCambio('incidencias')

      let avisoCorreo = ''
      if (correoEntranteId) {
        const correo = await prisma.correoEntrante.findUnique({ where: { id: correoEntranteId } })
        if (!correo) avisoCorreo = ' OJO: el correoEntranteId no existe (el ticket se creó igual).'
        else if (correo.estado === 'asignada') avisoCorreo = ' OJO: ese correo ya estaba asignado a otro ticket.'
        else await prisma.correoEntrante.update({ where: { id: correo.id }, data: { estado: 'asignada', incidenciaId: ticket.id } })
      }

      return ok(`Ticket WEB-${String(ticket.folio).padStart(4, '0')} creado para "${cliente.nombreComercial}" (${sitio.dominio || sitio.nombre}).${aviso ? ' ' + aviso : ''}${avisoCorreo}${responsableId ? ` Responsable asignado.` : ''} Estado: Por hacer.`)
    },
  )

  server.registerTool(
    'actualizar_ticket',
    {
      title: 'Actualizar ticket de mantenimiento',
      description: 'Actualiza un ticket de la mesa de mantenimiento: estado, prioridad, cobertura, responsable, diagnóstico, causa raíz, resolución, fecha límite o archivado. Se identifica por folio (ej. "WEB-0001" o "1") o por id. Al marcar estado "doing" se registra cuándo se empezó; al marcar "done", cuándo se resolvió.',
      inputSchema: {
        ticket: z.string().describe('Folio (WEB-0001 o 1) o id del ticket'),
        estado: z.enum(['todo', 'doing', 'revision', 'done']).optional(),
        prioridad: z.enum(['urgente', 'normal', 'cuando_se_pueda']).optional(),
        cobertura: z.enum(['incluido', 'cortesia', 'adicional', 'por_valorar']).optional(),
        infraestructura: z.enum(['esbrillante', 'externa', 'sin_localizar']).optional(),
        responsable: z.string().optional().describe('userId o nombre de la persona del equipo'),
        diagnostico: z.string().optional().describe('Qué se encontró durante la revisión'),
        causaRaiz: z.string().optional().describe('Qué originó el problema'),
        resolucion: z.string().optional().describe('Qué se hizo y cómo se verificó'),
        fechaLimite: z.string().optional().describe('Fecha límite YYYY-MM-DD (vacío para quitarla)'),
        archivada: z.boolean().optional().describe('true para archivar el ticket'),
      },
    },
    async ({ ticket: ticketParam, estado, prioridad, cobertura, infraestructura, responsable, diagnostico, causaRaiz, resolucion, fechaLimite, archivada }) => {
      const folio = /^WEB-?(\d+)$/i.exec(String(ticketParam).trim())
      const where = folio ? { folio: Number(folio[1]) } : { id: ticketParam }
      const actual = await prisma.incidencia.findUnique({ where })
      if (!actual) return fail(`No encontré el ticket "${ticketParam}".`)

      const data = {}
      if (estado) data.estado = estado
      if (prioridad) data.prioridad = prioridad
      if (cobertura) data.cobertura = cobertura
      if (infraestructura) data.infraestructura = infraestructura
      if (diagnostico !== undefined) data.diagnostico = diagnostico
      if (causaRaiz !== undefined) data.causaRaiz = causaRaiz
      if (resolucion !== undefined) data.resolucion = resolucion
      if (archivada !== undefined) data.archivada = archivada
      if (fechaLimite !== undefined) data.fechaLimite = fechaLimite ? new Date(fechaLimite) : null
      if (responsable !== undefined) {
        if (!responsable) data.responsableId = null
        else {
          const usuario = await prisma.user.findFirst({ where: { OR: [{ id: responsable }, { nombre: { contains: responsable } }], activo: true } })
          if (!usuario) return fail(`No encontré a nadie activo que coincida con "${responsable}".`)
          data.responsableId = usuario.id
        }
      }
      if (estado === 'doing' && !actual.iniciadoEn) data.iniciadoEn = new Date()
      if (estado === 'done') data.resueltoEn = actual.resueltoEn || new Date()
      if (estado && estado !== 'done') data.resueltoEn = null

      if (!Object.keys(data).length) return fail('No mandaste ningún cambio.')

      const actualizado = await prisma.incidencia.update({ where: { id: actual.id }, data, include: INCLUDE_TICKET })
      emitirCambio('incidencias')
      return ok(`Ticket WEB-${String(actualizado.folio).padStart(4, '0')} actualizado: ${JSON.stringify(ticketResumen(actualizado))}`)
    },
  )

  server.registerTool(
    'listar_correos_pendientes',
    {
      title: 'Listar correos de soporte sin asignar',
      description: 'Lista los correos que llegaron a soporte@esbrillante.mx y no se pudieron cruzar con un cliente/sitio (la bandeja "Correos sin asignar" de la mesa de mantenimiento). Cada uno trae remitente, asunto, texto y el motivo por el que quedó pendiente; se asignan con crear_ticket pasando correoEntranteId.',
      inputSchema: {},
    },
    async () => {
      const pendientes = await prisma.correoEntrante.findMany({
        where: { estado: 'pendiente' },
        orderBy: { creadoEn: 'asc' },
        include: { incidencia: { select: { folio: true } } },
      })
      if (!pendientes.length) return ok('No hay correos sin asignar — la bandeja está limpia.')
      return ok(JSON.stringify(pendientes.map((c) => ({
        id: c.id,
        de: c.de,
        nombreDe: c.nombreDe,
        asunto: c.asunto,
        texto: c.texto.slice(0, 500),
        notas: c.notas,
        recibido: c.creadoEn,
        fechaCorreo: c.fechaCorreo,
      })), null, 2))
    },
  )

  return server
}

// POST /mcp
router.post('/', requireMcpAuth, async (req, res) => {
  try {
    const server = buildServer(req.user, urlPublicaPrototipos(req))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })

    res.on('close', () => {
      transport.close()
      server.close()
    })

    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (err) {
    console.error(err)
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Error interno' }, id: null })
    }
  }
})

export default router
