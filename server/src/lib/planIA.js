import { randomUUID } from 'crypto'
import prisma from './prisma.js'
import { generarTexto } from './ia.js'
import { quitarPrecios } from './alcancePerfex.js'
import { ROLES_RESPONSABLE } from './permisos.js'
import { ordenAlFinal } from './orden.js'
import { activarTareasClienteDisponibles } from './tareaHelpers.js'
import { logEntry } from './logEntry.js'
import { emitirCambio } from './eventos.js'
import { urlDelSitio, revisarSitioActual } from './sitioActual.js'

// Borrador del plan de trabajo armado por la IA a partir del alcance
// contratado. Siempre es borrador: vive en proyecto.proyecto.borradorPlan
// hasta que un admin lo aplica (crea las tareas) o lo descarta.

const RESPONSABLES_PLAN = [...ROLES_RESPONSABLE, 'admin']
const MAX_TAREAS = 60
const MAX_FASES = 12
const MAX_TURNOS = 12
const MAX_MENSAJE = 2000
const AGENTE_LOCAL = 'agente local (Claude Code/OpenCode)'

function errorConStatus(mensaje, status) {
  const error = new Error(mensaje)
  error.status = status
  return error
}

const SISTEMA = `Eres el coordinador de proyectos de EsBrillante, una agencia de desarrollo web, diseño y marketing digital en Cuernavaca, México.
Tu trabajo es convertir lo que el cliente contrató en un plan de trabajo realista y ordenado: las actividades concretas que hay que hacer, en qué orden y quién las hace.

Reglas:
- Planea exactamente lo contratado (conceptos "incluido" o "confirmado"). Los conceptos "pendientes de confirmar" NO se planean todavía: si importan, menciónalos en "preguntas".
- Nunca escribas precios, montos ni condiciones de pago.
- Si una actividad de las plantillas de la agencia encaja, reutiliza su título tal cual en vez de inventar uno nuevo.
- Marca con esCliente=true lo que le toca hacer al cliente (enviar brief, contenido, accesos, logo, revisar y aprobar). Las revisiones del cliente van después de que exista lo que tiene que revisar (usa dependencias).
- Respeta las condiciones del texto del alcance. Por ejemplo, "los tiempos corren a partir de la entrega del brief y el contenido" significa que las tareas del cliente de brief y contenido van primero y bloquean la construcción; "3 rondas de revisión por módulo" significa una tarea de revisión del cliente por ronda y módulo, cada una después de la anterior.
- Para cada tarea del equipo decide "ejecutor": "agente" si un agente de código con IA (Claude Code, OpenCode) puede ejecutarla completa una vez que una persona la inicia (migrar código, marcado SEO, schema, sitemaps, extraer o migrar contenido, configuraciones repetitivas); "humano" en cualquier otro caso (diseño, decisiones, juntas, trato con el cliente). Si es "agente", puedes sugerir cuál en "agenteSugerido".
- "duracionDias": días hábiles realistas, número entero.
- "responsable": uno de copy, disenador, programador, redes, admin, equipo; o "cliente" para las tareas del cliente.
- "dependencias": lista de "ref" de tareas que deben terminar antes. Sin ciclos.
- Si el proyecto ya tiene fases, usa esos números de fase. Si no, propón fases cortas y claras. Si el proyecto es continuo, usa solo la fase 1.
- No repitas tareas que ya existen en el proyecto.
- Lista en "supuestos" lo que diste por hecho y en "preguntas" lo que hay que confirmar con el cliente o con el admin.
- La agencia ya construye los sitios con Astro y stacks modernos, no con WordPress: no propongas tareas de WordPress (plugins, temas, instalación) salvo que el alcance lo pida.
- El proyecto YA existe en Foco (el sistema de la agencia) con su cliente, equipo y canal de comunicación: nunca incluyas tareas de crear la ficha del cliente, dar de alta el proyecto o al cliente en el sistema, ni capturarlo en la plataforma.
- "Confirmar equipo" no es asignarlo: el equipo ya se eligió al crear el proyecto ("equipoElegidoEnElAlta"). Si incluyes esa tarea, es una sola tarea corta (1 día) del admin para validar que se mantienen las mismas personas.
- La comunicación con el cliente va por el canal del proyecto ("canalCliente"): con "whatsapp", el mensaje de bienvenida y las solicitudes se mandan en el grupo de WhatsApp del cliente; con "correo", por correo electrónico. Si "gruposWhatsapp" ya tiene un grupo, no incluyas abrir ni crear el grupo de WhatsApp.
- Los títulos no llevan numeración al inicio ("1.", "2)"): el orden lo dan las fases y las dependencias.
- "revisionSitioActual" es lo que se encontró al revisar el sitio actual del cliente (páginas, sitemap, tecnología): úsalo para planear la migración o el rediseño con las páginas reales. Si su estado es "bloqueado", la PRIMERA tarea debe ser "Revisar a fondo el sitio actual" con ejecutor "agente" y agenteSugerido "agente local (Claude Code/OpenCode)", porque el servidor no pudo entrar; las tareas que dependan de lo que tenga el sitio van después de ella, y anota en "preguntas" lo que queda incierto hasta revisarlo.
- "notasDelAdmin" son indicaciones del admin para este plan: tienen prioridad sobre las plantillas.

Contexto técnico ("contextoTecnico") en proyectos web:
- Siempre incluye dar de alta Google Analytics (GA4) y Search Console, aunque el alcance no lo mencione.
- hosting "nosotros": incluye configurar el sitio en nuestro hosting con Cloudflare (DNS, SSL).
- hosting "migra": incluye migrar el hosting y el dominio del cliente a nuestros servidores (con Cloudflare).
- hosting "propio": no incluyas tareas de hosting, pero sí una tarea para coordinar con el cliente el acceso a su DNS.
- yaEsCliente=true: su sitio actual (sitioActual) es el punto de partida — es migración o rediseño: incluye extraer y reutilizar su contenido.
- tieneDominio=false: incluye proponerle opciones de dominio y registrarlo; el cliente elige (tarea del cliente para elegir).

Responde SOLO con JSON válido, sin texto adicional, con esta forma:
{"fases":[{"numero":1,"nombre":"..."}],"tareas":[{"ref":"t1","titulo":"...","fase":1,"responsable":"programador","esCliente":false,"descripcion":"...","queEntregas":"...","instruccionesCliente":"","dependencias":[],"duracionDias":2,"ejecutor":"humano","agenteSugerido":""}],"supuestos":["..."],"preguntas":["..."]}`

async function resumenPlantillas() {
  const plantillas = await prisma.plantilla.findMany({
    select: { nombre: true, area: true, fases: true, tareas: { select: { titulo: true, fase: true, esCliente: true }, orderBy: [{ fase: 'asc' }, { orden: 'asc' }] } },
  })
  return plantillas.map((pl) => ({
    nombre: pl.nombre,
    area: pl.area,
    fases: (Array.isArray(pl.fases) ? pl.fases : []).map((f) => f?.nombre).filter(Boolean),
    // Sin "1. " delante: el modelo copiaba el número de fase como parte del título.
    tareas: pl.tareas.slice(0, 50).map((t) => `${t.titulo} [fase ${t.fase}${t.esCliente ? ', cliente' : ''}]`),
  }))
}

function nombresDelEquipo(equipo) {
  const nombres = {}
  for (const [rol, valor] of Object.entries(equipo && typeof equipo === 'object' ? equipo : {})) {
    const nombre = typeof valor === 'string' ? valor : valor?.nombre || valor?.name
    if (nombre) nombres[rol] = String(nombre).slice(0, 80)
  }
  return nombres
}

function gruposDelProyecto(proyecto) {
  const info = proyecto.proyecto?.infoClave || {}
  const grupos = (Array.isArray(info.grupos) ? info.grupos : []).map((g) => g?.nombre).filter(Boolean)
  if (!grupos.length && info.grupoWhatsapp) grupos.push(info.grupoWhatsapp)
  return grupos
}

function revisionParaElModelo(revision) {
  if (!revision || revision.estado === 'sin_sitio') return null
  if (revision.estado === 'bloqueado') {
    return { estado: 'bloqueado', url: revision.url, motivo: revision.motivo, nota: 'El servidor no pudo revisar el sitio: la primera tarea es que un agente local lo revise a fondo.' }
  }
  return { estado: 'revisado', url: revision.url, ...(revision.resumen ? { resumen: revision.resumen } : { resumenCorto: revision.resumenCorto }) }
}

function contextoDelProyecto(proyecto, tareasExistentes, plantillas, { revision, notas } = {}) {
  const conceptos = proyecto.proyecto.alcance.conceptos || []
  const texto = (c) => [c.descripcion, c.detalle].filter(Boolean).join(' — ')
  const esContinuo = proyecto.tipo === 'continuo'
  return {
    cliente: proyecto.cliente?.nombreComercial || '',
    tipo: esContinuo ? 'continuo (servicio recurrente, sin fases)' : 'finito (por fases)',
    descripcion: proyecto.proyecto?.descripcion || '',
    propuesta: proyecto.proyecto.alcance.titulo,
    contratado: conceptos.filter((c) => c.estado === 'incluido' || c.estado === 'confirmado').map(texto),
    pendientesDeConfirmar_noPlanearTodavia: conceptos.filter((c) => c.estado === 'por_confirmar').map(texto),
    fasesExistentes: esContinuo ? [] : (proyecto.proyecto?.fases || []).map(({ numero, nombre }) => ({ numero, nombre })),
    tareasQueYaExisten: tareasExistentes.slice(0, 80).map((t) => t.titulo),
    contextoTecnico: proyecto.proyecto?.contextoTecnico || null,
    canalCliente: proyecto.proyecto?.canalCliente || 'whatsapp',
    gruposWhatsapp: gruposDelProyecto(proyecto),
    equipoElegidoEnElAlta: nombresDelEquipo(proyecto.equipo),
    ...(revisionParaElModelo(revision) ? { revisionSitioActual: revisionParaElModelo(revision) } : {}),
    ...(notas ? { notasDelAdmin: notas } : {}),
    plantillasDeLaAgencia: plantillas,
  }
}

export function extraerJson(texto) {
  const sinCercas = String(texto || '').replace(/```(?:json)?/gi, '')
  const inicio = sinCercas.indexOf('{')
  const fin = sinCercas.lastIndexOf('}')
  if (inicio === -1 || fin <= inicio) return null
  const candidato = sinCercas.slice(inicio, fin + 1)
  try {
    return JSON.parse(candidato)
  } catch {
    // Los modelos a veces dejan comas colgando antes de } o ].
    try {
      return JSON.parse(candidato.replace(/,\s*([}\]])/g, '$1'))
    } catch {
      return null
    }
  }
}

// El ajuste pide {respuesta, plan}; si el modelo devuelve el plan directo
// (con "tareas" arriba) también se acepta.
export function planDeAjuste(crudo) {
  if (crudo?.plan && typeof crudo.plan === 'object') return { plan: crudo.plan, respuesta: crudo.respuesta }
  if (Array.isArray(crudo?.tareas)) return { plan: crudo, respuesta: crudo.respuesta }
  return null
}

function textoLimpio(valor, max) {
  return quitarPrecios(typeof valor === 'string' ? valor : '').slice(0, max)
}

// "1. ", "2) ", "10.- " al inicio; "3 rondas" o "1.2 Algo" no se tocan.
export function sinNumeracion(titulo) {
  const limpio = titulo.replace(/^\s*\d{1,3}\s*(?:\.-|[.)]|-)\s+/, '').trim()
  return limpio || titulo
}

// Red de seguridad por si el modelo ignora las reglas del prompt.
const RE_ALTA_EN_SISTEMA = /ficha del cliente|\b(dar de alta|registrar|capturar|crear|abrir)\b.*\b(cliente|proyecto)\b.*\b(sistema|foco)\b/i
const RE_ABRIR_GRUPO = /\b(abrir|crear)\b.*\bgrupo\b.*whats\s*app/i

function enteroEntre(valor, min, max, porDefecto) {
  const n = Math.round(Number(valor))
  if (!Number.isFinite(n)) return porDefecto
  return Math.min(max, Math.max(min, n))
}

function creaCiclo(aristas, desde, hacia) {
  // ¿Se llega de `hacia` a `desde` siguiendo dependencias ya aceptadas?
  const pendientes = [hacia]
  const vistos = new Set()
  while (pendientes.length) {
    const actual = pendientes.pop()
    if (actual === desde) return true
    if (vistos.has(actual)) continue
    vistos.add(actual)
    pendientes.push(...(aristas.get(actual) || []))
  }
  return false
}

// Nunca se confía en la respuesta del modelo: todo se valida y se recorta.
export function sanitizarPlan(crudo, { esContinuo = false, fasesExistentes = [], tieneGrupo = false } = {}) {
  const plan = crudo && typeof crudo === 'object' ? crudo : {}

  let fases = []
  if (!esContinuo) {
    const vistas = new Set()
    for (const f of Array.isArray(plan.fases) ? plan.fases : []) {
      const numero = enteroEntre(f?.numero, 1, MAX_FASES, null)
      const nombre = textoLimpio(f?.nombre, 80)
      if (!numero || !nombre || vistas.has(numero)) continue
      vistas.add(numero)
      fases.push({ numero, nombre })
    }
    for (const f of fasesExistentes) {
      if (!vistas.has(f.numero)) { vistas.add(f.numero); fases.push({ numero: f.numero, nombre: f.nombre }) }
    }
    fases.sort((a, b) => a.numero - b.numero)
    if (!fases.length) fases = [{ numero: 1, nombre: 'Plan de trabajo' }]
  }
  const numerosFase = new Set(fases.map((f) => f.numero))

  const tareas = []
  const refs = new Set()
  for (const t of (Array.isArray(plan.tareas) ? plan.tareas : []).slice(0, MAX_TAREAS)) {
    const titulo = sinNumeracion(textoLimpio(t?.titulo, 200))
    if (!titulo || RE_ALTA_EN_SISTEMA.test(titulo) || (tieneGrupo && RE_ABRIR_GRUPO.test(titulo))) continue
    let ref = typeof t.ref === 'string' || typeof t.ref === 'number' ? String(t.ref).trim().slice(0, 40) : ''
    if (!ref || refs.has(ref)) ref = `t${tareas.length + 1}-${refs.size}`
    refs.add(ref)
    const esCliente = t.esCliente === true
    const responsable = esCliente ? 'cliente' : (RESPONSABLES_PLAN.includes(t.responsable) ? t.responsable : 'equipo')
    const fase = esContinuo ? 1 : (numerosFase.has(Number(t.fase)) ? Number(t.fase) : fases[0].numero)
    const ejecutor = esCliente ? null : (t.ejecutor === 'agente' ? 'agente' : 'humano')
    const agenteSugerido = ejecutor === 'agente' ? textoLimpio(t.agenteSugerido, 40) : ''
    tareas.push({
      ref,
      titulo,
      fase,
      responsable,
      esCliente,
      descripcion: textoLimpio(t.descripcion, 2000),
      queEntregas: textoLimpio(t.queEntregas, 1000),
      instruccionesCliente: esCliente ? textoLimpio(t.instruccionesCliente, 2000) : '',
      dependencias: Array.isArray(t.dependencias) ? t.dependencias.map((d) => String(d).trim()) : [],
      duracionDias: enteroEntre(t.duracionDias, 1, 60, 1),
      ejecutor,
      ...(agenteSugerido ? { agenteSugerido } : {}),
    })
  }

  const aristas = new Map()
  for (const t of tareas) {
    const aceptadas = []
    for (const d of new Set(t.dependencias)) {
      if (d === t.ref || !refs.has(d) || creaCiclo(aristas, t.ref, d)) continue
      aceptadas.push(d)
      aristas.set(t.ref, aceptadas)
    }
    t.dependencias = aceptadas
  }

  const lista = (valor) => (Array.isArray(valor) ? valor : []).map((s) => textoLimpio(s, 500)).filter(Boolean).slice(0, 20)
  return { fases, tareas, supuestos: lista(plan.supuestos), preguntas: lista(plan.preguntas) }
}

function asegurarRevisionLocal(plan, revision) {
  if (revision?.estado !== 'bloqueado') return plan
  if (plan.tareas.some((t) => /revis\w*\b.*\bsitio/i.test(t.titulo))) return plan
  const tarea = {
    ref: 'revisar-sitio-actual',
    titulo: 'Revisar a fondo el sitio actual',
    fase: plan.fases[0]?.numero || 1,
    responsable: 'programador',
    esCliente: false,
    descripcion: `El servidor no pudo revisar ${revision.url} (${revision.motivo}). Revisar páginas, contenido, sitemap y tecnología del sitio actual para completar el plan.`,
    queEntregas: 'Inventario de páginas y contenido del sitio actual',
    instruccionesCliente: '',
    dependencias: [],
    duracionDias: 1,
    ejecutor: 'agente',
    agenteSugerido: AGENTE_LOCAL,
  }
  return { ...plan, tareas: [tarea, ...plan.tareas] }
}

function opcionesDeSanitizado(proyecto, contexto) {
  return { esContinuo: proyecto.tipo === 'continuo', fasesExistentes: contexto.fasesExistentes, tieneGrupo: contexto.gruposWhatsapp.length > 0 }
}

async function datosParaElModelo(proyecto) {
  return Promise.all([
    prisma.tarea.findMany({ where: { proyectoId: proyecto.id }, select: { titulo: true }, orderBy: [{ fase: 'asc' }, { orden: 'asc' }] }),
    resumenPlantillas(),
  ])
}

function revisionGuardada(revision) {
  if (!revision || revision.estado === 'sin_sitio') return null
  return {
    estado: revision.estado,
    url: revision.url,
    ...(revision.motivo ? { motivo: revision.motivo } : {}),
    resumenCorto: revision.resumenCorto || '',
  }
}

const MAX_TOKENS_PLAN = 16000
// Un trabajo "generando"/"ajustando" más viejo que esto lo dejó colgado un
// reinicio del servidor: ningún proceso lo va a terminar.
const VIGENCIA_TRABAJO_MS = 15 * 60_000
// Antes de este tiempo el primer trabajo sigue vivo y no se arranca otro encima.
const ESPERA_REINTENTO_MS = 10 * 60_000
const INTERRUMPIDO = 'La generación se interrumpió (el servidor se reinició) — vuelve a intentarlo'
const SIN_CAMBIO = Symbol('sin cambio')

const edadMs = (iso) => Date.now() - (Date.parse(iso) || 0)
const quitarAjuste = ({ ajustando: _a, ajustandoDesde: _d, ajustandoMensaje: _m, trabajoAjuste: _t, ...resto }) => resto

// Corrige al leer los trabajos que un reinicio dejó colgados, sin escaneo al arrancar.
export function borradorPlanVigente(borrador) {
  if (!borrador) return borrador
  if (borrador.estado === 'generando' && edadMs(borrador.iniciadoEn) > VIGENCIA_TRABAJO_MS) {
    const { trabajo: _t, ...resto } = borrador
    return { ...resto, estado: 'error', mensaje: INTERRUMPIDO }
  }
  if (borrador.ajustando && edadMs(borrador.ajustandoDesde) > VIGENCIA_TRABAJO_MS) {
    return { ...quitarAjuste(borrador), ultimoError: { mensaje: INTERRUMPIDO, instruccion: borrador.ajustandoMensaje, fecha: borrador.ajustandoDesde } }
  }
  return borrador
}

// Escribe el borrador con la fila bloqueada y releyendo el proyecto: el panel
// y el MCP pueden pedir lo mismo a la vez, y la IA tarda minutos mientras
// otras cosas del proyecto (pagos, alcance) cambian.
async function escribirBorrador(proyectoId, decidir) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "proyectos" WHERE id = ${proyectoId} FOR UPDATE`
    const actual = await tx.proyecto.findUnique({ where: { id: proyectoId }, select: { proyecto: true } })
    const datos = actual?.proyecto || {}
    const borradorPlan = decidir(borradorPlanVigente(datos.borradorPlan))
    if (borradorPlan === SIN_CAMBIO) return null
    const proyecto = { ...datos, borradorPlan }
    await tx.proyecto.update({ where: { id: proyectoId }, data: { proyecto } })
    return proyecto
  })
}

function mensajeDeFalla(err, generico) {
  if (err?.status) return err.message
  console.error(err)
  return generico
}

function validarParaGenerar(proyecto) {
  const alcance = proyecto.proyecto?.alcance
  if (!alcance) throw errorConStatus('Primero importa el alcance de la propuesta', 400)
  if (!(alcance.conceptos || []).some((c) => c.estado === 'incluido' || c.estado === 'confirmado')) {
    throw errorConStatus('El alcance no tiene conceptos incluidos o confirmados que planear', 400)
  }
}

async function armarBorradorPlan(proyecto, usuario, notasAdmin) {
  const url = urlDelSitio(proyecto)
  const [[tareasExistentes, plantillas], revision] = await Promise.all([
    datosParaElModelo(proyecto),
    url ? revisarSitioActual(url) : null,
  ])
  const contexto = contextoDelProyecto(proyecto, tareasExistentes, plantillas, { revision, notas: notasAdmin })
  const { texto, modelo } = await generarTexto({
    sistema: SISTEMA,
    mensajes: [{ role: 'user', content: `Arma el plan de trabajo de este proyecto:\n${JSON.stringify(contexto, null, 2)}` }],
    maxTokens: MAX_TOKENS_PLAN,
    validar: (t) => Array.isArray(extraerJson(t)?.tareas),
  })

  const crudo = extraerJson(texto)
  if (!crudo) throw errorConStatus('La IA respondió algo que no es un plan válido — intenta de nuevo', 502)
  const plan = asegurarRevisionLocal(sanitizarPlan(crudo, opcionesDeSanitizado(proyecto, contexto)), revision)
  if (!plan.tareas.length) throw errorConStatus('La IA no propuso ninguna tarea — intenta de nuevo', 502)

  const revisionSitio = revisionGuardada(revision)
  return {
    generadoEn: new Date().toISOString(),
    generadoPor: usuario,
    modelo,
    ...plan,
    ...(revisionSitio ? { revisionSitio } : {}),
    conversacion: notasAdmin ? [{ rol: 'usuario', texto: notasAdmin, fecha: new Date().toISOString() }] : [],
  }
}

// Nunca rechaza: el resultado (o el error) queda guardado en el borrador.
async function generarEnSegundoPlano(proyecto, usuario, notasAdmin, trabajo) {
  let resultado
  try {
    resultado = { borradorPlan: await armarBorradorPlan(proyecto, usuario, notasAdmin) }
  } catch (err) {
    resultado = { mensaje: mensajeDeFalla(err, 'Error generando el borrador del plan') }
  }
  try {
    const escrito = await escribirBorrador(proyecto.id, (previo) => {
      // Lo descartaron o lo volvieron a generar mientras la IA trabajaba.
      if (previo?.trabajo !== trabajo) return SIN_CAMBIO
      if (resultado.borradorPlan) return resultado.borradorPlan
      const { trabajo: _t, estado: _e, ...resto } = previo
      return { ...resto, estado: 'error', mensaje: resultado.mensaje, terminadoEn: new Date().toISOString() }
    })
    if (!escrito) return { descartado: true }
    proyecto.proyecto = escrito
    if (resultado.borradorPlan) {
      await logEntry(proyecto.id, usuario, 'Borrador de plan generado con IA', `${resultado.borradorPlan.tareas.length} tareas propuestas (${resultado.borradorPlan.modelo})`).catch(() => {})
      return { ok: true, borradorPlan: resultado.borradorPlan }
    }
    return { ok: false, mensaje: resultado.mensaje }
  } catch (err) {
    return { ok: false, mensaje: mensajeDeFalla(err, 'No se pudo guardar el plan generado') }
  } finally {
    emitirCambio(proyecto.id)
  }
}

// La IA puede tardar varios minutos: se marca el borrador como "generando",
// se responde de inmediato y el plan llega después por el aviso de cambios.
// `terminado` es la promesa del trabajo (nunca rechaza) por si alguien quiere esperarlo.
export async function iniciarGeneracionPlan(proyecto, usuario, { notas } = {}) {
  validarParaGenerar(proyecto)
  const notasAdmin = typeof notas === 'string' ? notas.trim().slice(0, MAX_MENSAJE) : ''
  const trabajo = randomUUID()
  const inicio = {
    estado: 'generando',
    trabajo,
    iniciadoEn: new Date().toISOString(),
    iniciadoPor: usuario,
    ...(notasAdmin ? { notas: notasAdmin } : {}),
  }
  proyecto.proyecto = await escribirBorrador(proyecto.id, (previo) => {
    if (previo?.estado === 'generando' && edadMs(previo.iniciadoEn) < ESPERA_REINTENTO_MS) {
      throw errorConStatus('La IA ya está armando el plan de este proyecto — espera a que termine', 409)
    }
    if (previo?.ajustando) throw errorConStatus('La IA está aplicando un ajuste al plan — espera a que termine', 409)
    return inicio
  })
  emitirCambio(proyecto.id)
  const terminado = generarEnSegundoPlano(proyecto, usuario, notasAdmin, trabajo)
  return { borradorPlan: inicio, trabajo, terminado }
}

async function calcularAjuste(proyecto, borrador, instruccion) {
  const [tareasExistentes, plantillas] = await datosParaElModelo(proyecto)
  const contexto = contextoDelProyecto(proyecto, tareasExistentes, plantillas, { revision: borrador.revisionSitio })
  const conversacion = Array.isArray(borrador.conversacion) ? borrador.conversacion.slice(-MAX_TURNOS) : []
  const planActual = { fases: borrador.fases, tareas: borrador.tareas, supuestos: borrador.supuestos, preguntas: borrador.preguntas }
  const pedido = [
    `Contexto del proyecto:\n${JSON.stringify(contexto, null, 2)}`,
    `Plan actual (borrador):\n${JSON.stringify(planActual)}`,
    conversacion.length ? `Conversación previa sobre este plan:\n${conversacion.map((t) => `${t.rol === 'ia' ? 'IA' : 'Admin'}: ${t.texto}`).join('\n')}` : '',
    `Ajuste que pide el admin ahora: ${instruccion}`,
    'Aplica el ajuste al plan actual sin rehacer lo que no se pidió cambiar (conserva los "ref" de las tareas que se quedan) y respeta las reglas. Responde SOLO con JSON válido de esta forma: {"respuesta":"una o dos frases en español de lo que cambiaste","plan":{"fases":[...],"tareas":[...],"supuestos":[...],"preguntas":[...]}}',
  ].filter(Boolean).join('\n\n')

  const { texto, modelo } = await generarTexto({
    sistema: SISTEMA,
    mensajes: [{ role: 'user', content: pedido }],
    maxTokens: MAX_TOKENS_PLAN,
    validar: (t) => !!planDeAjuste(extraerJson(t)),
  })
  const crudo = planDeAjuste(extraerJson(texto))
  const invalido = 'La IA respondió algo que no es un plan válido — el borrador anterior se conserva, intenta de nuevo'
  if (!crudo) throw errorConStatus(invalido, 502)
  const plan = asegurarRevisionLocal(sanitizarPlan(crudo.plan, opcionesDeSanitizado(proyecto, contexto)), borrador.revisionSitio)
  if (!plan.tareas.length) throw errorConStatus('La IA dejó el plan sin tareas — el borrador anterior se conserva', 502)
  const respuesta = textoLimpio(crudo.respuesta, 1000).trim() || 'Listo, ajusté el plan.'
  return { plan, modelo, respuesta }
}

async function ajustarEnSegundoPlano(proyecto, borrador, instruccion, usuario, trabajoAjuste) {
  let resultado
  try {
    resultado = await calcularAjuste(proyecto, borrador, instruccion)
  } catch (err) {
    resultado = { mensaje: mensajeDeFalla(err, 'Error ajustando el plan') }
  }
  try {
    const ahora = new Date().toISOString()
    let nuevo
    const escrito = await escribirBorrador(proyecto.id, (previo) => {
      if (previo?.trabajoAjuste !== trabajoAjuste) return SIN_CAMBIO
      const base = quitarAjuste(previo)
      if (!resultado.plan) {
        nuevo = { ...base, ultimoError: { mensaje: resultado.mensaje, instruccion, fecha: ahora } }
        return nuevo
      }
      const conversacion = Array.isArray(base.conversacion) ? base.conversacion.slice(-MAX_TURNOS) : []
      nuevo = {
        ...base,
        ...resultado.plan,
        modelo: resultado.modelo,
        ajustadoEn: ahora,
        conversacion: [...conversacion, { rol: 'usuario', texto: instruccion, fecha: ahora }, { rol: 'ia', texto: resultado.respuesta, fecha: ahora }].slice(-MAX_TURNOS),
      }
      return nuevo
    })
    if (!escrito) return { descartado: true }
    proyecto.proyecto = escrito
    if (!resultado.plan) return { ok: false, mensaje: resultado.mensaje }
    await logEntry(proyecto.id, usuario, 'Borrador de plan ajustado con IA', instruccion.slice(0, 300)).catch(() => {})
    return { ok: true, borradorPlan: nuevo }
  } catch (err) {
    return { ok: false, mensaje: mensajeDeFalla(err, 'No se pudo guardar el ajuste del plan') }
  } finally {
    emitirCambio(proyecto.id)
  }
}

// Afinar el borrador conversando: la IA recibe el plan actual, lo que se ha
// pedido antes y la instrucción nueva, y regresa el plan completo corregido.
// Corre en segundo plano; mientras tanto el borrador anterior sigue visible.
export async function iniciarAjustePlan(proyecto, mensaje, usuario) {
  const instruccion = typeof mensaje === 'string' ? mensaje.trim() : ''
  if (!instruccion) throw errorConStatus('Escribe qué ajuste quieres en el plan', 400)
  if (instruccion.length > MAX_MENSAJE) throw errorConStatus(`El mensaje es muy largo (máximo ${MAX_MENSAJE} caracteres)`, 400)
  if (!proyecto.proyecto?.alcance) throw errorConStatus('Primero importa el alcance de la propuesta', 400)

  const trabajoAjuste = randomUUID()
  let borrador
  proyecto.proyecto = await escribirBorrador(proyecto.id, (previo) => {
    if (!previo) throw errorConStatus('No hay un borrador de plan', 404)
    if (previo.estado === 'generando') throw errorConStatus('La IA todavía está armando el plan — espera a que termine', 409)
    if (previo.estado === 'error') throw errorConStatus('No hay un plan que ajustar — vuelve a generarlo', 400)
    if (previo.ajustando) throw errorConStatus('La IA ya está aplicando un ajuste — espera a que termine', 409)
    const { ultimoError: _e, ...resto } = previo
    borrador = resto
    return { ...resto, ajustando: true, ajustandoDesde: new Date().toISOString(), ajustandoMensaje: instruccion, trabajoAjuste }
  })
  emitirCambio(proyecto.id)
  const terminado = ajustarEnSegundoPlano(proyecto, borrador, instruccion, usuario, trabajoAjuste)
  return { borradorPlan: proyecto.proyecto.borradorPlan, trabajo: trabajoAjuste, terminado }
}

function esDiaHabil(fecha) {
  const dia = fecha.getUTCDay()
  return dia !== 0 && dia !== 6
}

function hoyEnMexico() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date())
}

// Fecha del n-ésimo día hábil contando `inicio` como el día 1 (si cae en fin
// de semana, el día 1 es el lunes siguiente).
function diaHabil(inicio, n) {
  const fecha = new Date(`${inicio}T00:00:00Z`)
  while (!esDiaHabil(fecha)) fecha.setUTCDate(fecha.getUTCDate() + 1)
  for (let restantes = n - 1; restantes > 0;) {
    fecha.setUTCDate(fecha.getUTCDate() + 1)
    if (esDiaHabil(fecha)) restantes--
  }
  return fecha.toISOString().slice(0, 10)
}

// Camino crítico: cada tarea termina `duracionDias` hábiles después de que
// termina la última de sus dependencias. Acepta tareas con `id` o `ref`.
export function calcularFechasPlan(tareas, inicio) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(inicio || '') ? inicio : hoyEnMexico()
  const porId = new Map((tareas || []).map((t) => [String(t.id ?? t.ref), t]))
  const dias = new Map()
  const enCurso = new Set()
  function diasHasta(id) {
    if (dias.has(id)) return dias.get(id)
    if (enCurso.has(id)) return 0
    enCurso.add(id)
    const t = porId.get(id)
    const previas = (t.dependencias || []).map(String).filter((d) => porId.has(d)).map(diasHasta)
    const total = Math.max(0, ...previas) + Math.max(1, Math.round(Number(t.duracionDias) || 1))
    enCurso.delete(id)
    dias.set(id, total)
    return total
  }
  const porTarea = {}
  let maximo = 0
  for (const id of porId.keys()) {
    const total = diasHasta(id)
    porTarea[id] = diaHabil(base, total)
    maximo = Math.max(maximo, total)
  }
  return { inicio: base, porTarea, fin: maximo ? diaHabil(base, maximo) : null }
}

// Solo se llenan fechas vacías o que siguen siendo las que se calcularon la
// vez anterior (`fechasCalculadas`); una fecha que puso una persona no se toca.
function fechasEstimadasDelPlan(datos, filas) {
  const { porTarea, fin } = calcularFechasPlan(filas, datos.fechaInicio)
  if (!fin) return datos
  const previas = datos.fechasCalculadas && typeof datos.fechasCalculadas === 'object' ? datos.fechasCalculadas : {}
  const libre = (actual, calculadaAntes) => !actual || actual === calculadaAntes
  const calculadas = { entrega: previas.entrega || null, fases: { ...(previas.fases || {}) } }
  const resultado = { ...datos }

  if (libre(datos.fechaEstimadaEntrega, previas.entrega)) {
    resultado.fechaEstimadaEntrega = fin
    calculadas.entrega = fin
  }
  const finPorFase = new Map()
  for (const f of filas) {
    const fecha = porTarea[String(f.id)]
    if (fecha && (!finPorFase.has(f.fase) || fecha > finPorFase.get(f.fase))) finPorFase.set(f.fase, fecha)
  }
  resultado.fases = (datos.fases || []).map((fase) => {
    const fecha = finPorFase.get(fase.numero)
    if (!fecha || !libre(fase.fechaEstimada, calculadas.fases[fase.numero])) return fase
    calculadas.fases[fase.numero] = fecha
    return { ...fase, fechaEstimada: fecha }
  })
  resultado.fechasCalculadas = calculadas
  return resultado
}

export async function aplicarBorradorPlan(proyecto, { excluirRefs = [] } = {}, usuario) {
  // Todo dentro de una transacción con la fila bloqueada: dos "aplicar" al
  // mismo tiempo (panel y MCP) no deben crear las tareas dos veces.
  const { filas, datosProyecto } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "proyectos" WHERE id = ${proyecto.id} FOR UPDATE`
    const actual = await tx.proyecto.findUnique({ where: { id: proyecto.id }, include: { tareas: true } })
    const borrador = borradorPlanVigente(actual?.proyecto?.borradorPlan)
    if (!borrador) throw errorConStatus('No hay un borrador de plan para aplicar', 400)
    if (borrador.estado === 'generando') throw errorConStatus('La IA todavía está armando el plan — espera a que termine', 409)
    if (borrador.ajustando) throw errorConStatus('La IA está aplicando un ajuste al plan — espera a que termine', 409)
    if (borrador.estado === 'error' || !Array.isArray(borrador.tareas)) {
      throw errorConStatus('No se pudo generar el plan, no hay tareas que crear — vuelve a intentarlo', 409)
    }

    const excluidas = new Set((Array.isArray(excluirRefs) ? excluirRefs : []).map(String))
    const elegidas = borrador.tareas.filter((t) => !excluidas.has(t.ref))
    if (!elegidas.length) throw errorConStatus('No quedan tareas por crear — quitaste todas del borrador', 400)

    const esContinuo = actual.tipo === 'continuo'
    const idPorRef = new Map(elegidas.map((t) => [t.ref, randomUUID()]))

    let fases = actual.proyecto?.fases || []
    if (!esContinuo) {
      const existentes = new Set(fases.map((f) => f.numero))
      const nuevas = borrador.fases.filter((f) => !existentes.has(f.numero))
      if (nuevas.length) fases = [...fases, ...nuevas].sort((a, b) => a.numero - b.numero)
    }

    const siguienteOrden = new Map()
    const filas = elegidas.map((t) => {
      const fase = esContinuo ? 1 : t.fase
      const orden = siguienteOrden.has(fase)
        ? siguienteOrden.get(fase)
        : ordenAlFinal(actual.tareas.filter((x) => x.fase === fase))
      siguienteOrden.set(fase, orden + 1)
      return {
        id: idPorRef.get(t.ref),
        proyectoId: actual.id,
        fase,
        orden,
        titulo: t.titulo,
        responsable: t.esCliente ? 'cliente' : t.responsable,
        esCliente: t.esCliente,
        descripcion: t.descripcion || '',
        queEntregas: t.queEntregas || '',
        queHacer: t.agenteSugerido ? `Agente sugerido: ${t.agenteSugerido}` : '',
        instruccionesCliente: t.instruccionesCliente || '',
        dependencias: t.dependencias.filter((d) => idPorRef.has(d)).map((d) => idPorRef.get(d)),
        ejecutor: t.ejecutor,
        duracionDias: t.duracionDias,
        // Sin plantilla detrás: se pueden borrar a mano si sobran.
        custom: true,
        estado: 'pendiente',
      }
    })

    const { borradorPlan: _descartado, ...resto } = actual.proyecto
    const datosProyecto = esContinuo ? resto : fechasEstimadasDelPlan({ ...resto, fases }, filas)
    await tx.tarea.createMany({ data: filas })
    await tx.proyecto.update({ where: { id: actual.id }, data: { proyecto: datosProyecto } })
    return { filas, datosProyecto }
  })
  proyecto.proyecto = datosProyecto
  await activarTareasClienteDisponibles(proyecto.id)
  await logEntry(proyecto.id, usuario, 'Plan aplicado desde borrador IA', `${filas.length} tareas`)
  emitirCambio(proyecto.id)
  return { creadas: filas.length }
}

export async function descartarBorradorPlan(proyecto, usuario) {
  if (!proyecto.proyecto?.borradorPlan) throw errorConStatus('No hay un borrador de plan', 404)
  const { borradorPlan: _descartado, ...resto } = proyecto.proyecto
  proyecto.proyecto = resto
  await prisma.proyecto.update({ where: { id: proyecto.id }, data: { proyecto: resto } })
  await logEntry(proyecto.id, usuario, 'Borrador de plan descartado')
  emitirCambio(proyecto.id)
}
