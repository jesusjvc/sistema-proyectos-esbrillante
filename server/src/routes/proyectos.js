import { Router } from 'express'
import prisma from '../lib/prisma.js'
import { requireAuth, requireAdmin, requireAdminOrApiKey, requireAuthOrApiKey } from '../middleware/auth.js'
import { generarSlug } from '../lib/slug.js'
import { generarPasswordSimple, generarAccessToken } from '../lib/passwords.js'
import { emitirCambio } from '../lib/eventos.js'
import { validarYNormalizarEquipo, ROLES_EQUIPO, EQUIPO_NO_APLICA, idsDeRol, usuarioCoordinaProyecto } from '../lib/permisos.js'
import { obtenerOCrearCarpetaProyecto, driveConfigurado } from '../lib/drive.js'
import { calcularSalud } from '../lib/salud.js'
import { activarTareasClienteDisponibles } from '../lib/tareaHelpers.js'
import { confirmarAnticipo, vincularFactura, desvincularFactura, marcarPagadoDesdeInicio, sincronizarPagosProyecto, sugerirFacturas, ligarFacturaDePropuesta } from '../lib/pagosPerfex.js'
import { crmConfigurado } from '../lib/perfexClient.js'
import { importarAlcance, cambiarEstadoConcepto } from '../lib/alcancePerfex.js'
import { iaConfigurada } from '../lib/ia.js'
import { iniciarGeneracionPlan, aplicarBorradorPlan, descartarBorradorPlan, iniciarAjustePlan } from '../lib/planIA.js'
import { calcularReprogramacion, aplicarReprogramacion } from '../lib/fechasPlan.js'
import tareasRouter from './tareas.js'
import solicitudesRouter from './solicitudes.js'
import notasRouter from './notas.js'
import sugerenciasRouter from './sugerencias.js'
import { iniciarStatusIA } from '../lib/coordinadorIA.js'

const router = Router()

// Lista fija por ahora — duplicada (no importada) de src/lib/areas.js porque
// frontend y backend se despliegan como apps separadas en Coolify.
const AREAS_VALIDAS = ['web', 'diseno_grafico', 'redes_sociales']
function areasValidas(areas) {
  return Array.isArray(areas) && areas.every((a) => AREAS_VALIDAS.includes(a))
}

router.use('/:slug/tareas', tareasRouter)
router.use('/:slug/solicitudes', solicitudesRouter)
router.use('/:slug/notas', notasRouter)
router.use('/:slug/sugerencias', sugerenciasRouter)

const INCLUDE = {
  tareas: { include: { comentarios: { orderBy: { creadoEn: 'asc' } } } },
  log: { orderBy: { fecha: 'desc' }, take: 100 },
  solicitudes: { orderBy: { creadaEn: 'desc' } },
}

async function getProyecto(slug) {
  return prisma.proyecto.findFirst({
    where: { OR: [{ slug }, { id: slug }] },
    include: INCLUDE,
  })
}

async function logEntry(proyectoId, usuario, accion, detalle = '') {
  return prisma.logEntry.create({ data: { proyectoId, usuario, accion, detalle } })
}

// GET /api/proyectos
router.get('/', requireAuth, async (req, res) => {
  try {
    const proyectos = await prisma.proyecto.findMany({
      orderBy: { creadoEn: 'desc' },
      include: INCLUDE,
    })
    res.json(proyectos.map((p) => ({ ...p, salud: calcularSalud(p) })))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// GET /api/proyectos/:slug
router.get('/:slug', requireAuth, async (req, res) => {
  try {
    const p = await getProyecto(req.params.slug)
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    // Backfill perezoso: proyectos creados antes de clienteAccessToken no lo
    // tienen todavía — se genera y guarda la primera vez que se consulta.
    // Si la escritura falla, no tumba la lectura: se reintenta en la próxima consulta.
    if (!p.clienteAccessToken) {
      const nuevoToken = generarAccessToken()
      try {
        await prisma.proyecto.update({ where: { id: p.id }, data: { clienteAccessToken: nuevoToken } })
        p.clienteAccessToken = nuevoToken
      } catch (err) {
        console.error('No se pudo guardar clienteAccessToken en backfill:', err)
      }
    }

    res.json({ ...p, salud: calcularSalud(p) })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

const HOSTING_VALIDOS = ['nosotros', 'propio', 'migra']
const CANALES_CLIENTE = ['whatsapp', 'correo']

function contextoTecnicoValido(valor) {
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return null
  const texto = (v) => (typeof v === 'string' ? v.trim().slice(0, 200) : '')
  const yaEsCliente = valor.yaEsCliente === true
  const tieneDominio = valor.tieneDominio === true
  const hosting = valor.hosting === undefined ? 'nosotros' : valor.hosting
  if (!HOSTING_VALIDOS.includes(hosting)) return null
  return {
    yaEsCliente,
    sitioActual: yaEsCliente ? texto(valor.sitioActual) : '',
    tieneDominio,
    dominio: tieneDominio ? texto(valor.dominio) : '',
    hosting,
  }
}

// POST /api/proyectos
router.post('/',requireAuthOrApiKey, async (req, res) => {
  const { tipo, cliente, proyecto, condicionesTecnicas, equipo, passwordCliente, tareas, creadoPor, areas } = req.body
  if (areas !== undefined && !areasValidas(areas)) return res.status(400).json({ error: `areas inválido — valores permitidos: ${AREAS_VALIDAS.join(', ')}` })
  const { clienteId } = req.body
  if (clienteId !== undefined && clienteId !== null && typeof clienteId !== 'string') return res.status(400).json({ error: 'clienteId inválido' })
  if (proyecto && typeof proyecto.nombre === 'string') {
    const nombre = proyecto.nombre.trim().slice(0, 80)
    if (nombre) proyecto.nombre = nombre
    else delete proyecto.nombre
  } else if (proyecto) {
    delete proyecto.nombre
  }
  if (proyecto) {
    if (proyecto.contextoTecnico !== undefined) {
      const contexto = contextoTecnicoValido(proyecto.contextoTecnico)
      if (!contexto) return res.status(400).json({ error: 'contextoTecnico inválido' })
      proyecto.contextoTecnico = contexto
    }
    // canalCliente lo manda siempre el wizard; quien no lo mande (API/MCP)
    // sigue creando proyectos sin grupo, como antes.
    if (proyecto.canalCliente !== undefined) {
      if (!CANALES_CLIENTE.includes(proyecto.canalCliente)) {
        return res.status(400).json({ error: `canalCliente inválido — valores permitidos: ${CANALES_CLIENTE.join(', ')}` })
      }
      // crearGrupoWhatsapp: el grupo se crea (con vista previa) ya que exista
      // el proyecto, así que aquí todavía no hay nombre que vincular.
      const crearDespues = proyecto.crearGrupoWhatsapp === true
      if (proyecto.canalCliente === 'whatsapp' && !crearDespues) {
        const grupo = typeof proyecto.nombreGrupoWhatsapp === 'string' ? proyecto.nombreGrupoWhatsapp.trim().slice(0, 100) : ''
        if (!grupo) return res.status(400).json({ error: 'Falta el nombre del grupo de WhatsApp' })
        const idGrupo = typeof proyecto.idGrupoWhatsapp === 'string' && /^[\w.-]+@g\.us$/.test(proyecto.idGrupoWhatsapp.trim()) ? proyecto.idGrupoWhatsapp.trim() : null
        const infoClave = proyecto.infoClave && typeof proyecto.infoClave === 'object' && !Array.isArray(proyecto.infoClave) ? proyecto.infoClave : {}
        const otros = (Array.isArray(infoClave.grupos) ? infoClave.grupos : [])
          .filter((g) => g && typeof g.nombre === 'string' && g.nombre.trim().toLowerCase() !== grupo.toLowerCase())
        proyecto.infoClave = { ...infoClave, grupos: [{ nombre: grupo, etiqueta: '', nota: '', ...(idGrupo ? { idWhatsapp: idGrupo } : {}) }, ...otros] }
      }
    }
    delete proyecto.nombreGrupoWhatsapp
    delete proyecto.idGrupoWhatsapp
    delete proyecto.crearGrupoWhatsapp
    if (proyecto.propuestaId !== undefined && proyecto.propuestaId !== null && proyecto.propuestaId !== '') {
      if (typeof proyecto.propuestaId !== 'string' || !/^\d{1,12}$/.test(proyecto.propuestaId.trim())) {
        return res.status(400).json({ error: 'propuestaId inválido' })
      }
      proyecto.propuestaId = proyecto.propuestaId.trim()
    } else {
      delete proyecto.propuestaId
    }
  }
  const slug = generarSlug(cliente.nombreComercial)

  try {
    if (clienteId) {
      const existe = await prisma.cliente.findUnique({ where: { id: clienteId }, select: { id: true } })
      if (!existe) return res.status(400).json({ error: 'El cliente seleccionado no existe' })
    }
    const result = await prisma.$transaction(async (tx) => {
      const p = await tx.proyecto.create({
        data: {
          slug,
          tipo: tipo === 'continuo' ? 'continuo' : 'finito',
          status: proyecto.anticipoConfirmado ? 'activo' : 'pendiente_anticipo',
          cliente,
          clienteId: clienteId || null,
          proyecto,
          condicionesTecnicas,
          equipo,
          areas: areas || [],
          passwordCliente: passwordCliente || generarPasswordSimple(),
          clienteAccessToken: generarAccessToken(),
          linksCliente: { drive: '', brief: '', boceto: '', diseno: '' },
          tiempos: {
            inicio: proyecto.anticipoConfirmado ? new Date().toISOString() : null,
            cierre: null,
            pausas: [],
          },
        },
      })

      if (tareas?.length) {
        await tx.tarea.createMany({
          data: tareas.map((t, idx) => ({
            id: t.id,
            proyectoId: p.id,
            fase: t.fase,
            orden: idx,
            titulo: t.titulo,
            responsable: t.responsable || 'equipo',
            dependencias: t.dependencias || [],
            condicion: t.condicion || null,
            descripcion: t.descripcion || '',
            queHacer: t.queHacer || '',
            necesitasAntes: t.necesitasAntes || '',
            plantillaMensaje: t.plantillaMensaje || '',
            queEntregas: t.queEntregas || '',
            linkTipo: t.linkTipo || null,
            esCliente: t.esCliente || false,
            instruccionesCliente: t.instruccionesCliente || '',
            plazoHoras: t.plazoHoras || null,
            esRutaCritica: t.esRutaCritica || false,
            soloAdmin: t.soloAdmin || false,
            soloKarlaOAdmin: t.soloKarlaOAdmin || false,
            opcional: t.opcional || false,
            custom: false,
            estado: 'pendiente',
            completadaPor: null,
            completadaEn: null,
            asignadoA: null,
            disponibleDesde: t.esCliente && !(t.dependencias || []).length ? new Date() : null,
          })),
        })
      }

      await tx.logEntry.create({
        data: {
          proyectoId: p.id,
          usuario: creadoPor || 'Admin',
          accion: 'Proyecto creado',
          detalle: proyecto.paquete
            ? `Paquete: ${proyecto.paquete}`
            : proyecto.propuestaId ? `Desde la propuesta ${proyecto.propuestaId} del CRM` : (proyecto.nombre || ''),
        },
      })

      return tx.proyecto.findUnique({ where: { id: p.id }, include: INCLUDE })
    })

    if (driveConfigurado()) {
      try {
        const carpetaId = await obtenerOCrearCarpetaProyecto(result)
        result.driveRespuestasId = carpetaId
        await prisma.proyecto.update({ where: { id: result.id }, data: { driveRespuestasId: carpetaId } })
      } catch (err) {
        console.error('Error creando carpeta de Drive al crear proyecto:', err)
      }
    }

    await activarTareasClienteDisponibles(result.id)
    emitirCambio(result.id)
    res.status(201).json(result)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al crear el proyecto' })
  }
})

// DELETE /api/proyectos/:slug
router.delete('/:slug', requireAdminOrApiKey, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    await prisma.proyecto.delete({ where: { id: p.id } })
    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/marcar-visto
router.post('/:slug/marcar-visto', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    await prisma.proyecto.update({ where: { id: p.id }, data: { vistoAdminEn: new Date() } })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/drive
// Genera (o reutiliza, es idempotente) la carpeta de Drive del proyecto —
// para proyectos creados antes de que esto se hiciera automático al crear.
router.post('/:slug/drive', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (!driveConfigurado()) return res.status(503).json({ error: 'Drive no está configurado en el servidor' })

    const carpetaId = await obtenerOCrearCarpetaProyecto(p)
    if (!p.driveRespuestasId) await prisma.proyecto.update({ where: { id: p.id }, data: { driveRespuestasId: carpetaId } })
    emitirCambio(p.id)
    res.json({ ok: true, driveRespuestasId: carpetaId })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error al crear la carpeta de Drive' })
  }
})

// PUT /api/proyectos/:slug/links
router.put('/:slug/links', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const linksCliente = { ...(p.linksCliente || {}), ...req.body }
    await prisma.proyecto.update({ where: { id: p.id }, data: { linksCliente } })
    emitirCambio(p.id)
    res.json({ ok: true, linksCliente })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// PUT /api/proyectos/:slug/descripcion
router.put('/:slug/descripcion', requireAuth, async (req, res) => {
  const { descripcion } = req.body
  if (typeof descripcion !== 'string') return res.status(400).json({ error: 'descripcion inválida' })

  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const proyecto = { ...p.proyecto, descripcion: descripcion.trim() }
    await prisma.proyecto.update({ where: { id: p.id }, data: { proyecto } })
    emitirCambio(p.id)
    res.json({ ok: true, descripcion: proyecto.descripcion })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// PUT /api/proyectos/:slug/fecha-entrega
router.put('/:slug/fecha-entrega', requireAuth, async (req, res) => {
  const { fechaEstimadaEntrega } = req.body
  if (fechaEstimadaEntrega !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(fechaEstimadaEntrega || '')) {
    return res.status(400).json({ error: 'fechaEstimadaEntrega inválida — usa formato YYYY-MM-DD' })
  }

  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (p.tipo === 'continuo') return res.status(400).json({ error: 'Un proyecto continuo no tiene fecha de entrega' })

    const proyecto = { ...p.proyecto, fechaEstimadaEntrega }
    await prisma.proyecto.update({ where: { id: p.id }, data: { proyecto } })
    emitirCambio(p.id)
    res.json({ ok: true, fechaEstimadaEntrega: proyecto.fechaEstimadaEntrega })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

const ETIQUETA_ROL_EQUIPO = {
  copy: 'Copy', disenador: 'Diseñador', programador: 'Programador', redes: 'Redes', adminProyecto: 'Coordinador', asistente: 'Asistente',
}

// "Rol: nombres" solo de los roles que cambiaron, para el Historial.
async function detalleCambioEquipo(anterior, nuevo) {
  const cambiados = ROLES_EQUIPO.filter((rol) => {
    const antes = anterior?.[rol] === EQUIPO_NO_APLICA ? EQUIPO_NO_APLICA : idsDeRol(anterior, rol).slice().sort().join(',')
    const despues = nuevo[rol] === EQUIPO_NO_APLICA ? EQUIPO_NO_APLICA : idsDeRol(nuevo, rol).slice().sort().join(',')
    return antes !== despues
  })
  if (!cambiados.length) return ''
  const ids = [...new Set(cambiados.flatMap((rol) => idsDeRol(nuevo, rol)))]
  const usuarios = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, nombre: true } }) : []
  const nombrePorId = Object.fromEntries(usuarios.map((u) => [u.id, u.nombre]))
  return cambiados.map((rol) => {
    if (nuevo[rol] === EQUIPO_NO_APLICA) return `${ETIQUETA_ROL_EQUIPO[rol]}: no aplica`
    const nombres = idsDeRol(nuevo, rol).map((id) => nombrePorId[id] || id)
    return `${ETIQUETA_ROL_EQUIPO[rol]}: ${nombres.length ? nombres.join(', ') : 'nadie'}`
  }).join(' · ')
}

// PUT /api/proyectos/:slug/equipo
router.put('/:slug/equipo', requireAuth, async (req, res) => {
  const { equipo } = req.body
  if (!equipo || typeof equipo !== 'object') return res.status(400).json({ error: 'equipo inválido' })

  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    // Coordinar da acceso a todas las tareas del proyecto: nadie puede
    // ponerse a sí mismo en el equipo si no lo coordina ya.
    if (req.user.rol !== 'ADMIN' && !usuarioCoordinaProyecto(p.equipo, req.user.id)) {
      return res.status(403).json({ error: 'Solo un admin o quien coordina el proyecto puede cambiar su equipo' })
    }

    // `miembros` no se edita en el panel: son quienes entraron al proyecto al
    // asignarles una tarea directa, y no deben perderse al guardar el equipo.
    const miembros = Array.isArray(p.equipo?.miembros) ? p.equipo.miembros : []
    const nuevoEquipo = { ...(await validarYNormalizarEquipo(prisma, equipo)), ...(miembros.length ? { miembros } : {}) }
    await prisma.proyecto.update({ where: { id: p.id }, data: { equipo: nuevoEquipo } })
    const detalle = await detalleCambioEquipo(p.equipo, nuevoEquipo)
    if (detalle) await logEntry(p.id, req.user.nombre, 'Equipo actualizado', detalle)
    emitirCambio(p.id)
    res.json({ ok: true, equipo: nuevoEquipo })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// PUT /api/proyectos/:slug/areas
router.put('/:slug/areas', requireAuth, async (req, res) => {
  const { areas } = req.body
  if (!areasValidas(areas)) return res.status(400).json({ error: `areas inválido — valores permitidos: ${AREAS_VALIDAS.join(', ')}` })

  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    await prisma.proyecto.update({ where: { id: p.id }, data: { areas } })
    emitirCambio(p.id)
    res.json({ ok: true, areas })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// PUT /api/proyectos/:slug/etiquetas
router.put('/:slug/etiquetas', requireAdmin, async (req, res) => {
  const { etiquetas } = req.body
  if (!Array.isArray(etiquetas) || !etiquetas.every((e) => typeof e === 'string')) {
    return res.status(400).json({ error: 'etiquetas debe ser un arreglo de textos' })
  }

  // Trim, sin vacíos, sin duplicados (comparando sin importar mayúsculas)
  // y con un tope razonable de longitud y cantidad.
  const normalizadas = []
  const vistas = new Set()
  for (const e of etiquetas) {
    const valor = e.trim().slice(0, 40)
    if (!valor) continue
    const clave = valor.toLowerCase()
    if (vistas.has(clave)) continue
    vistas.add(clave)
    normalizadas.push(valor)
  }

  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    await prisma.proyecto.update({ where: { id: p.id }, data: { etiquetas: normalizadas.slice(0, 10) } })
    emitirCambio(p.id)
    res.json({ ok: true, etiquetas: normalizadas.slice(0, 10) })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/fases — agrega una fase al final (solo finitos).
// La estructura de fases nace con la plantilla del proyecto; esto permite
// extenderla después (ej. agregar una fase de "Migración" que no estaba prevista).
router.post('/:slug/fases', requireAuth, async (req, res) => {
  const nombre = typeof req.body?.nombre === 'string' ? req.body.nombre.trim().slice(0, 80) : ''
  if (!nombre) return res.status(400).json({ error: 'Falta el nombre de la fase' })

  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (p.tipo === 'continuo') return res.status(400).json({ error: 'Los proyectos continuos no usan fases' })

    const fases = [...(p.proyecto?.fases || [])]
    const numero = fases.length ? Math.max(...fases.map((f) => f.numero)) + 1 : 1
    fases.push({ numero, nombre })

    await prisma.proyecto.update({ where: { id: p.id }, data: { proyecto: { ...p.proyecto, fases } } })
    await logEntry(p.id, req.user.nombre, 'Fase agregada', `Fase ${numero} — ${nombre}`)
    emitirCambio(p.id)
    res.json({ ok: true, fases, numero })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// DELETE /api/proyectos/:slug/fases/:numero — elimina una fase SOLO si no
// tiene tareas (ni completadas ni omitidas: ninguna tarea puede apuntar a un
// número de fase que deje de existir). Las fases posteriores se renumberan —
// y sus tareas con ellas — para que la secuencia 1..N se mantenga intacta
// (getFaseActual y el portal del cliente la asumen).
router.delete('/:slug/fases/:numero', requireAuth, async (req, res) => {
  const numero = Number(req.params.numero)
  if (!Number.isInteger(numero) || numero < 1) return res.status(400).json({ error: 'Número de fase inválido' })

  try {
    const p = await prisma.proyecto.findFirst({
      where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] },
      include: { tareas: { select: { id: true, fase: true } } },
    })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (p.tipo === 'continuo') return res.status(400).json({ error: 'Los proyectos continuos no usan fases' })

    const fases = p.proyecto?.fases || []
    const idx = fases.findIndex((f) => f.numero === numero)
    if (idx === -1) return res.status(404).json({ error: `El proyecto no tiene una fase número ${numero}` })
    if (fases.length <= 1) return res.status(400).json({ error: 'No se puede eliminar la única fase del proyecto' })

    const enLaFase = p.tareas.filter((t) => t.fase === numero)
    if (enLaFase.length) {
      return res.status(400).json({ error: `La fase "${fases[idx].nombre}" tiene ${enLaFase.length} tarea${enLaFase.length === 1 ? '' : 's'} — muévelas a otra fase o elimínalas antes de eliminar la fase` })
    }

    // Renumerar preservando todo lo demás (fechas estimadas, pagos) de cada
    // fase: las entradas posteriores bajan una posición junto con sus tareas.
    const fasesFinal = fases.filter((_, i) => i !== idx).map((f, i) => ({ ...f, numero: i + 1 }))

    await prisma.$transaction(async (tx) => {
      for (let fs = numero + 1; fs <= fases.length; fs++) {
        await tx.tarea.updateMany({ where: { proyectoId: p.id, fase: fs }, data: { fase: fs - 1 } })
      }
      await tx.proyecto.update({ where: { id: p.id }, data: { proyecto: { ...p.proyecto, fases: fasesFinal } } })
    })

    await logEntry(p.id, req.user.nombre, 'Fase eliminada', `Fase ${numero} — ${fases[idx].nombre} (fases posteriores renumeradas)`)
    emitirCambio(p.id)
    res.json({ ok: true, fases: fasesFinal })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// PUT /api/proyectos/:slug/info-clave
// Información estructurada del proyecto: dominio, grupo de WhatsApp y extras
// libres [{etiqueta, valor}] (redes del cliente, hosting, etc.). Vive dentro
// del Json `proyecto.proyecto` — sin migración, merge de solo estas claves.
router.put('/:slug/info-clave', requireAuth, async (req, res) => {
  const { dominio, grupoWhatsapp, grupos, extras } = req.body
  if (extras !== undefined && (!Array.isArray(extras) || !extras.every((e) => e && typeof e.etiqueta === 'string' && typeof e.valor === 'string'))) {
    return res.status(400).json({ error: 'extras debe ser una lista de {etiqueta, valor}' })
  }
  if (grupos !== undefined && (!Array.isArray(grupos) || !grupos.every((g) => g && typeof g.nombre === 'string'))) {
    return res.status(400).json({ error: 'grupos debe ser una lista de {nombre, etiqueta?, nota?}' })
  }

  try {
    const encontrado = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] }, select: { id: true } })
    if (!encontrado) return res.status(404).json({ error: 'Proyecto no encontrado' })

    // Fila bloqueada y releída: la ingesta de WhatsApp escribe la actividad de
    // los grupos en este mismo Json en cualquier momento.
    const infoClave = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "proyectos" WHERE id = ${encontrado.id} FOR UPDATE`
      const p = await tx.proyecto.findUnique({ where: { id: encontrado.id } })
      const infoClave = { ...(p.proyecto?.infoClave || {}) }
      if (dominio !== undefined) infoClave.dominio = (dominio || '').trim().slice(0, 200) || null
      if (grupoWhatsapp !== undefined) infoClave.grupoWhatsapp = (grupoWhatsapp || '').trim().slice(0, 200) || null
      if (grupos !== undefined) {
        // La última actividad de cada grupo la escribe la sincronización, no el
        // panel: se conserva la del grupo con el mismo nombre al reescribir.
        // El id de WhatsApp también se conserva salvo que llegue otro (o null).
        const actividadPrevia = new Map((p.proyecto?.infoClave?.grupos || [])
          .filter((g) => g?.nombre)
          .map((g) => {
            const { nombre, etiqueta, nota, canal, ...actividad } = g
            return [nombre.trim().toLowerCase(), actividad]
          }))
        infoClave.grupos = grupos
          .map((g) => {
            const entrada = {
              ...(actividadPrevia.get(g.nombre.trim().toLowerCase()) || {}),
              nombre: g.nombre.trim().slice(0, 200),
              etiqueta: (g.etiqueta || '').trim().slice(0, 80),
              nota: (g.nota || '').trim().slice(0, 500),
              canal: g.canal === 'google-chat' ? 'google-chat' : 'whatsapp',
            }
            if (g.idWhatsapp !== undefined) {
              const id = typeof g.idWhatsapp === 'string' && /^[\w.-]+@g\.us$/.test(g.idWhatsapp.trim()) ? g.idWhatsapp.trim() : null
              if (id) entrada.idWhatsapp = id
              else delete entrada.idWhatsapp
            }
            if (entrada.canal !== 'whatsapp') delete entrada.idWhatsapp
            return entrada
          })
          .filter((g) => g.nombre)
          .slice(0, 10)
        // El string legado se alinea con el primer grupo para no dejar dos
        // fuentes de verdad.
        infoClave.grupoWhatsapp = infoClave.grupos[0]?.nombre || null
      }
      if (extras !== undefined) {
        infoClave.extras = extras
          .map((e) => ({ etiqueta: e.etiqueta.trim().slice(0, 80), valor: e.valor.trim().slice(0, 500) }))
          .filter((e) => e.etiqueta && e.valor)
          .slice(0, 20)
      }
      await tx.proyecto.update({ where: { id: p.id }, data: { proyecto: { ...p.proyecto, infoClave } } })
      return infoClave
    })
    emitirCambio(encontrado.id)
    res.json({ ok: true, infoClave })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/regenerar-password
router.post('/:slug/regenerar-password', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const passwordCliente = generarPasswordSimple()
    await prisma.proyecto.update({ where: { id: p.id }, data: { passwordCliente } })
    await logEntry(p.id, req.user.nombre, 'Contraseña de cliente regenerada')
    emitirCambio(p.id)
    res.json({ ok: true, passwordCliente })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/regenerar-token-acceso — invalida el enlace de acceso
// directo anterior (si alguien más lo obtuvo, deja de servirle) y entrega uno nuevo.
router.post('/:slug/regenerar-token-acceso', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const clienteAccessToken = generarAccessToken()
    await prisma.proyecto.update({ where: { id: p.id }, data: { clienteAccessToken } })
    await logEntry(p.id, req.user.nombre, 'Enlace de acceso directo del cliente regenerado')
    emitirCambio(p.id)
    res.json({ ok: true, clienteAccessToken })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/anticipo
router.post('/:slug/anticipo', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    await confirmarAnticipo(p, req.user.nombre)
    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/pagos — liga una factura de Perfex (número
// EB-000123 o id) al anticipo o a una fase: { numero, destino }.
router.post('/:slug/pagos', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (!crmConfigurado()) return res.status(503).json({ error: 'El CRM no está configurado en el servidor' })
    const { numero, destino, confirmarCompartida } = req.body || {}
    const pago = await vincularFactura(p, { numero, destino, confirmarCompartida: confirmarCompartida === true }, req.user.nombre)
    res.json({ ok: true, pago, proyecto: p.proyecto, status: p.status })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error consultando la factura en el CRM' })
  }
})

// GET /api/proyectos/:slug/pagos/sugerencias — facturas recientes del
// cliente en Perfex que podrían ser el anticipo, ordenadas por coincidencia.
router.get('/:slug/pagos/sugerencias', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (!crmConfigurado()) return res.status(503).json({ error: 'El CRM no está configurado en el servidor' })
    res.json({ sugerencias: await sugerirFacturas(p) })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error consultando las facturas en el CRM' })
  }
})

// DELETE /api/proyectos/:slug/pagos/:facturaId
router.delete('/:slug/pagos/:facturaId', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const ok = await desvincularFactura(p, req.params.facturaId, req.user.nombre)
    if (!ok) return res.status(404).json({ error: 'Esa factura no está vinculada al proyecto' })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/pagos/sincronizar — revisa ya en Perfex en vez
// de esperar la revisión de cada hora.
router.post('/:slug/pagos/sincronizar', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    await sincronizarPagosProyecto(p, req.user.nombre)
    res.json({ ok: true, pagos: p.proyecto?.pagos || [] })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error consultando las facturas en el CRM' })
  }
})

// POST /api/proyectos/:slug/alcance — importa de Perfex lo contratado, sin
// precios: { propuesta } con su número (PROEB-000467), id o link.
router.post('/:slug/alcance', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (!crmConfigurado()) return res.status(503).json({ error: 'El CRM no está configurado en el servidor' })
    const alcance = await importarAlcance(p, req.body?.propuesta, req.user.nombre, { confirmarCompartida: req.body?.confirmarCompartida === true })
    // Si la propuesta ya se convirtió en factura, se liga como anticipo ahora
    // en vez de esperar a la revisión de cada hora. Mejor esfuerzo.
    try {
      await ligarFacturaDePropuesta(p, req.user.nombre)
    } catch (err) {
      console.error('No se pudo ligar la factura de la propuesta:', err.message)
    }
    res.json({ ok: true, alcance, status: p.status })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error consultando la propuesta en el CRM' })
  }
})

// PUT /api/proyectos/:slug/alcance/conceptos/:conceptoId — confirma o
// descarta un addon opcional: { estado }.
router.put('/:slug/alcance/conceptos/:conceptoId', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const concepto = await cambiarEstadoConcepto(p, req.params.conceptoId, req.body?.estado, req.user.nombre)
    res.json({ ok: true, concepto })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/plan/borrador — la IA propone el plan de trabajo
// a partir del alcance contratado. Queda como borrador hasta aplicarlo.
// Responde 202 de inmediato: la IA trabaja en segundo plano (puede tardar
// minutos y un proxy cortaría la petición) y el plan llega por eventos.
router.post('/:slug/plan/borrador', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (!iaConfigurada()) return res.status(503).json({ error: 'La IA no está configurada en el servidor' })
    const notas = typeof req.body?.notas === 'string' ? req.body.notas.slice(0, 4000) : ''
    await iniciarGeneracionPlan(p, req.user.nombre, { notas })
    res.status(202).json({ ok: true, estado: 'generando' })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error generando el borrador del plan' })
  }
})

// POST /api/proyectos/:slug/status-ia — la IA lee el grupo de WhatsApp, las
// tareas y las notas, deja un resumen como nota de status y propone
// sugerencias. En segundo plano (202): el avance llega en proyecto.statusIA.
router.post('/:slug/status-ia', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (req.user.rol !== 'ADMIN' && !usuarioCoordinaProyecto(p.equipo, req.user.id)) {
      return res.status(403).json({ error: 'Solo un admin o quien coordina el proyecto puede actualizar el status con IA' })
    }
    await iniciarStatusIA(p, req.user.nombre)
    res.status(202).json({ ok: true, estado: 'generando' })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error actualizando el status con IA' })
  }
})

// POST /api/proyectos/:slug/plan/ajustar — afina el borrador por chat:
// { mensaje } con lo que el admin quiere cambiar. También en segundo plano (202).
router.post('/:slug/plan/ajustar', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (!iaConfigurada()) return res.status(503).json({ error: 'La IA no está configurada en el servidor' })
    if (typeof req.body?.mensaje !== 'string' || !req.body.mensaje.trim()) {
      return res.status(400).json({ error: 'Falta el mensaje con el ajuste' })
    }
    await iniciarAjustePlan(p, req.body.mensaje.slice(0, 4000), req.user.nombre)
    res.status(202).json({ ok: true, estado: 'ajustando' })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error ajustando el plan' })
  }
})

// POST /api/proyectos/:slug/plan/aplicar — crea las tareas del borrador:
// { excluirRefs } con las refs de las tareas que no se quieren.
router.post('/:slug/plan/aplicar', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const resultado = await aplicarBorradorPlan(p, { excluirRefs: req.body?.excluirRefs }, req.user.nombre)
    res.json({ ok: true, ...resultado })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// DELETE /api/proyectos/:slug/plan/borrador
router.delete('/:slug/plan/borrador', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    await descartarBorradorPlan(p, req.user.nombre)
    res.json({ ok: true })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// GET /api/proyectos/:slug/fechas/reprogramacion — vista previa: cómo
// quedarían entrega, etapas y fechas límite con el avance real. No escribe.
router.get('/:slug/fechas/reprogramacion', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({
      where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] },
      include: { tareas: true },
    })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    res.json(calcularReprogramacion(p))
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error calculando las fechas' })
  }
})

// POST /api/proyectos/:slug/fechas/reprogramar — aplica la reprogramación,
// sin tocar fechas puestas a mano.
router.post('/:slug/fechas/reprogramar', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    const resultado = await aplicarReprogramacion(p, req.user.nombre)
    res.json({ ok: true, ...resultado })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message })
    console.error(err)
    res.status(500).json({ error: 'Error reprogramando las fechas' })
  }
})

// POST /api/proyectos/:slug/pagado-desde-inicio
router.post('/:slug/pagado-desde-inicio', requireAdmin, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    await marcarPagadoDesdeInicio(p, req.user.nombre)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/pausa
router.post('/:slug/pausa', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tiempos = p.tiempos || { pausas: [] }
    if (tiempos.pausas?.find((pa) => !pa.fin)) return res.status(400).json({ error: 'Ya hay una pausa activa' })

    tiempos.pausas = [...(tiempos.pausas || []), {
      id: crypto.randomUUID(),
      inicio: new Date().toISOString(),
      fin: null,
      fase: req.body.fase || 1,
      motivo: 'Esperando respuesta del cliente',
    }]

    await prisma.proyecto.update({ where: { id: p.id }, data: { status: 'en_pausa', tiempos } })
    await logEntry(p.id, req.user.nombre, 'Proyecto en pausa')
    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// DELETE /api/proyectos/:slug/pausa
router.delete('/:slug/pausa', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tiempos = p.tiempos || { pausas: [] }
    const pausaActiva = tiempos.pausas?.find((pa) => !pa.fin)
    if (pausaActiva) pausaActiva.fin = new Date().toISOString()

    await prisma.proyecto.update({ where: { id: p.id }, data: { status: 'activo', tiempos } })
    await logEntry(p.id, req.user.nombre, 'Pausa terminada')
    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// POST /api/proyectos/:slug/cerrar
router.post('/:slug/cerrar', requireAuth, async (req, res) => {
  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })

    const tiempos = { ...(p.tiempos || {}), cierre: new Date().toISOString() }
    await prisma.proyecto.update({ where: { id: p.id }, data: { status: 'completado', tiempos } })
    await logEntry(p.id, req.user.nombre, 'Proyecto cerrado')
    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

// PUT /api/proyectos/:slug/tipo
// Convierte un proyecto entre "finito" (fases) y "continuo" (tablero Kanban).
// Al pasar a continuo, las tareas conservan su `estado` (que es justo lo que
// define la columna del tablero) y solo se les resetea `fase` a 1. Al volver
// a finito, todas las tareas quedan en fase 1 (el admin las reorganiza a
// mano) y cualquier tarea en "revision" (estado exclusivo de Kanban) pasa a
// "en_proceso", que es lo más cercano que reconoce el flujo por fases.
router.put('/:slug/tipo', requireAuth, async (req, res) => {
  const { tipo } = req.body
  if (tipo !== 'finito' && tipo !== 'continuo') return res.status(400).json({ error: 'tipo inválido' })

  try {
    const p = await prisma.proyecto.findFirst({ where: { OR: [{ slug: req.params.slug }, { id: req.params.slug }] } })
    if (!p) return res.status(404).json({ error: 'Proyecto no encontrado' })
    if (p.tipo === tipo) return res.json({ ok: true })

    await prisma.$transaction(async (tx) => {
      if (tipo === 'continuo') {
        await tx.proyecto.update({
          where: { id: p.id },
          data: { tipo, proyecto: { ...p.proyecto, fases: [] } },
        })
        await tx.tarea.updateMany({ where: { proyectoId: p.id }, data: { fase: 1 } })
      } else {
        const fasesFinal = p.proyecto?.fases?.length ? p.proyecto.fases : [
          { numero: 1, nombre: 'Planeación' },
          { numero: 2, nombre: 'Desarrollo' },
          { numero: 3, nombre: 'Entrega' },
        ]
        await tx.proyecto.update({
          where: { id: p.id },
          data: { tipo, proyecto: { ...p.proyecto, fases: fasesFinal } },
        })
        await tx.tarea.updateMany({ where: { proyectoId: p.id }, data: { fase: 1 } })
        await tx.tarea.updateMany({ where: { proyectoId: p.id, estado: 'revision' }, data: { estado: 'en_proceso' } })
      }

      await tx.logEntry.create({
        data: { proyectoId: p.id, usuario: req.user.nombre, accion: 'Tipo de proyecto cambiado', detalle: `${p.tipo} → ${tipo}` },
      })
    })

    emitirCambio(p.id)
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Error interno' })
  }
})

export default router
