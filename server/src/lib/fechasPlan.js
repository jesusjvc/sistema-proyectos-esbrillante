import prisma from './prisma.js'
import { logEntry } from './logEntry.js'
import { emitirCambio } from './eventos.js'

// Fechas del plan de trabajo: entrega estimada, fecha de cada fase y fecha
// límite de las tareas del equipo, encadenadas por dependencias y
// `duracionDias` en días hábiles. Una fecha que puso una persona nunca se
// pisa: `proyecto.fechasCalculadas` guarda lo último que calculó el sistema
// y solo se reemplaza lo que sigue igual a eso (o lo que está vacío).

const ESTADOS_FUERA = ['omitida', 'cancelada']

function errorConStatus(mensaje, status) {
  const error = new Error(mensaje)
  error.status = status
  return error
}

function esDiaHabil(fecha) {
  const dia = fecha.getUTCDay()
  return dia !== 0 && dia !== 6
}

function fechaEnMexico(fecha) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(fecha)
}

export function hoyEnMexico() {
  return fechaEnMexico(new Date())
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

function diaSiguiente(ymd) {
  const fecha = new Date(`${ymd}T00:00:00Z`)
  fecha.setUTCDate(fecha.getUTCDate() + 1)
  return fecha.toISOString().slice(0, 10)
}

// Días hábiles de `desde` a `hasta` (negativo si `hasta` es antes).
function diasHabilesEntre(desde, hasta) {
  if (!desde || !hasta) return null
  const signo = hasta > desde ? 1 : -1
  const [a, b] = signo > 0 ? [desde, hasta] : [hasta, desde]
  const fecha = new Date(`${a}T00:00:00Z`)
  let dias = 0
  while (fecha.toISOString().slice(0, 10) < b) {
    fecha.setUTCDate(fecha.getUTCDate() + 1)
    if (esDiaHabil(fecha)) dias++
  }
  return dias * signo
}

function duracion(tarea) {
  return Math.max(1, Math.round(Number(tarea.duracionDias) || 1))
}

// Se guarda a mediodía UTC, igual que las fechas límite que se ponen a mano:
// así el día no cambia al verlo en cualquier zona horaria de México.
export function fechaLimiteDeDia(ymd) {
  return new Date(`${ymd}T12:00:00.000Z`)
}

function diaDeFechaLimite(valor) {
  return valor ? new Date(valor).toISOString().slice(0, 10) : null
}

function previasDe(datos) {
  const previas = datos?.fechasCalculadas && typeof datos.fechasCalculadas === 'object' ? datos.fechasCalculadas : {}
  return { ...previas, fases: { ...(previas.fases || {}) }, tareas: { ...(previas.tareas || {}) } }
}

const libre = (actual, calculadaAntes) => !actual || actual === calculadaAntes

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
    const total = Math.max(0, ...previas) + duracion(t)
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

// Fechas al aplicar un plan nuevo: entrega, fases y la fecha límite de cada
// tarea del equipo que se va a crear (`fechasTareas`, por id).
export function fechasEstimadasDelPlan(datos, filas) {
  // Un plan aplicado días después del alta arranca hoy: si se contara desde la
  // fecha de inicio, sus tareas nacerían vencidas y el proyecto, atrasado.
  const hoy = hoyEnMexico()
  const inicio = datos.fechaInicio && datos.fechaInicio > hoy ? datos.fechaInicio : hoy
  const { porTarea, fin } = calcularFechasPlan(filas, inicio)
  if (!fin) return { datos, fechasTareas: {} }
  const calculadas = previasDe(datos)
  const resultado = { ...datos }

  if (libre(datos.fechaEstimadaEntrega, calculadas.entrega)) {
    resultado.fechaEstimadaEntrega = fin
    calculadas.entrega = fin
  }
  const finPorFase = new Map()
  const fechasTareas = {}
  for (const f of filas) {
    const fecha = porTarea[String(f.id)]
    if (!fecha) continue
    if (!finPorFase.has(f.fase) || fecha > finPorFase.get(f.fase)) finPorFase.set(f.fase, fecha)
    if (!f.esCliente) {
      fechasTareas[f.id] = fecha
      calculadas.tareas[f.id] = fecha
    }
  }
  resultado.fases = (datos.fases || []).map((fase) => {
    const fecha = finPorFase.get(fase.numero)
    if (!fecha || !libre(fase.fechaEstimada, calculadas.fases[fase.numero])) return fase
    calculadas.fases[fase.numero] = fecha
    return { ...fase, fechaEstimada: fecha }
  })
  resultado.fechasCalculadas = calculadas
  return { datos: resultado, fechasTareas }
}

// Recalcula con el avance real: las completadas terminan el día en que se
// completaron; las pendientes o en curso empiezan hoy (o al terminar su última
// dependencia pendiente) y duran `duracionDias` hábiles. No escribe nada.
// `proyecto` debe traer sus `tareas`.
export function calcularReprogramacion(proyecto, { hoy } = {}) {
  if (proyecto.tipo === 'continuo') {
    throw errorConStatus('Un proyecto continuo no tiene fechas de entrega ni etapas que reprogramar', 400)
  }
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(hoy || '') ? hoy : hoyEnMexico()
  const datos = proyecto.proyecto || {}
  const previas = previasDe(datos)
  const tareas = (proyecto.tareas || []).filter((t) => !ESTADOS_FUERA.includes(t.estado))
  const porId = new Map(tareas.map((t) => [t.id, t]))

  const fin = new Map()
  const enCurso = new Set()
  function finDe(id) {
    if (fin.has(id)) return fin.get(id)
    const t = porId.get(id)
    if (t.estado === 'completada') {
      const real = t.completadaEn ? fechaEnMexico(new Date(t.completadaEn)) : null
      fin.set(id, real)
      return real
    }
    if (enCurso.has(id)) return null
    enCurso.add(id)
    let inicio = dia
    for (const dep of t.dependencias || []) {
      const d = porId.get(dep)
      // Una dependencia ya completada terminó antes de hoy: no recorre nada.
      if (!d || d.estado === 'completada') continue
      const finDep = finDe(dep)
      if (finDep && diaSiguiente(finDep) > inicio) inicio = diaSiguiente(finDep)
    }
    enCurso.delete(id)
    const resultado = diaHabil(inicio, duracion(t))
    fin.set(id, resultado)
    return resultado
  }

  const pendientes = tareas.filter((t) => t.estado !== 'completada')
  for (const t of tareas) finDe(t.id)

  const entregaAntes = datos.fechaEstimadaEntrega || null
  // Sin nada pendiente el proyecto ya terminó: la entrega se queda como está.
  const entregaNueva = pendientes.length
    ? pendientes.map((t) => fin.get(t.id)).reduce((a, b) => (b > a ? b : a))
    : entregaAntes

  let fechasManuales = 0
  const entregaManual = entregaNueva !== entregaAntes && !libre(entregaAntes, previas.entrega)
  if (entregaManual) fechasManuales++

  // Una fase sin tareas pendientes conserva su fecha: ya terminó.
  const finPorFase = new Map()
  for (const t of pendientes) {
    const f = fin.get(t.id)
    if (!finPorFase.has(t.fase) || f > finPorFase.get(t.fase)) finPorFase.set(t.fase, f)
  }
  const fases = []
  for (const fase of datos.fases || []) {
    const nueva = finPorFase.get(fase.numero)
    const antes = fase.fechaEstimada || null
    if (!nueva || nueva === antes) continue
    if (!libre(antes, previas.fases[fase.numero])) { fechasManuales++; continue }
    fases.push({ numero: fase.numero, nombre: fase.nombre || '', antes, nueva })
  }

  const cambiosTareas = []
  for (const t of pendientes) {
    if (t.esCliente) continue
    const nueva = fin.get(t.id)
    const antes = diaDeFechaLimite(t.fechaLimite)
    if (!nueva || nueva === antes) continue
    if (!libre(antes, previas.tareas[t.id])) { fechasManuales++; continue }
    cambiosTareas.push({ id: t.id, titulo: t.titulo, antes, nueva })
  }

  const cambiaEntrega = !!entregaNueva && entregaNueva !== entregaAntes && !entregaManual
  return {
    hoy: dia,
    entregaAntes,
    entregaNueva,
    entregaManual,
    diasDesfase: diasHabilesEntre(entregaAntes, entregaNueva),
    fases,
    tareas: cambiosTareas,
    fechasManuales,
    hayCambios: cambiaEntrega || fases.length > 0 || cambiosTareas.length > 0,
  }
}

export async function aplicarReprogramacion(proyecto, usuario, { hoy } = {}) {
  const resultado = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "proyectos" WHERE id = ${proyecto.id} FOR UPDATE`
    const actual = await tx.proyecto.findUnique({ where: { id: proyecto.id }, include: { tareas: true } })
    const calculo = calcularReprogramacion(actual, { hoy })
    if (!calculo.hayCambios) return { calculo, datos: actual.proyecto }

    const datos = { ...(actual.proyecto || {}) }
    const calculadas = previasDe(datos)
    if (calculo.entregaNueva !== calculo.entregaAntes && !calculo.entregaManual) {
      datos.fechaEstimadaEntrega = calculo.entregaNueva
      calculadas.entrega = calculo.entregaNueva
    }
    const nuevaPorFase = new Map(calculo.fases.map((f) => [f.numero, f.nueva]))
    datos.fases = (datos.fases || []).map((fase) => {
      if (!nuevaPorFase.has(fase.numero)) return fase
      calculadas.fases[fase.numero] = nuevaPorFase.get(fase.numero)
      return { ...fase, fechaEstimada: nuevaPorFase.get(fase.numero) }
    })
    for (const t of calculo.tareas) {
      calculadas.tareas[t.id] = t.nueva
      await tx.tarea.update({ where: { id: t.id }, data: { fechaLimite: fechaLimiteDeDia(t.nueva) } })
    }
    datos.fechasCalculadas = calculadas
    await tx.proyecto.update({ where: { id: actual.id }, data: { proyecto: datos } })
    return { calculo, datos }
  })

  const { calculo, datos } = resultado
  proyecto.proyecto = datos
  if (calculo.hayCambios) {
    const partes = [
      calculo.entregaNueva !== calculo.entregaAntes && !calculo.entregaManual
        ? `entrega ${calculo.entregaAntes || 'sin fecha'} → ${calculo.entregaNueva}`
        : 'la entrega no cambia',
    ]
    if (calculo.fases.length) partes.push(`${calculo.fases.length} etapa${calculo.fases.length === 1 ? '' : 's'}`)
    if (calculo.tareas.length) partes.push(`${calculo.tareas.length} tarea${calculo.tareas.length === 1 ? '' : 's'}`)
    await logEntry(proyecto.id, usuario, 'Fechas reprogramadas', partes.join(' · '))
    emitirCambio(proyecto.id)
  }
  return { ...calculo, aplicado: calculo.hayCambios }
}
