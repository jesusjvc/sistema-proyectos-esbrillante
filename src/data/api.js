const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001'

async function req(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    const error = new Error(err.error || `Error ${res.status}`)
    // Se copia el resto del payload (ej. `dependientes`) para que el llamador
    // pueda leerlo sin reparsear la respuesta; Object.assign no pisa `message`
    // porque `err` no tiene esa clave.
    Object.assign(error, err)
    error.status = res.status
    throw error
  }
  return res.json()
}

// ─── Auth ──────────────────────────────────────────────────────────────────
export const login = (email, password) => req('POST', '/api/auth/login', { email, password })
export const iniciarSesionGoogle = (credential) => req('POST', '/api/auth/google', { credential })
export const logout = () => req('POST', '/api/auth/logout')
export const getMe = () => req('GET', '/api/auth/me')
export const actualizarMiAvatar = (avatarUrl) => req('PUT', '/api/auth/me/avatar', { avatarUrl })
export const eliminarMiAvatar = () => req('DELETE', '/api/auth/me/avatar')
export const listarMisApiKeys = () => req('GET', '/api/auth/me/api-keys')
export const crearApiKey = (nombre) => req('POST', '/api/auth/me/api-keys', { nombre })
export const revocarApiKey = (id) => req('DELETE', `/api/auth/me/api-keys/${id}`)
export const actualizarMisHabilidades = (habilidades) => req('PUT', '/api/auth/me/habilidades', { habilidades })

// ─── Proyectos ─────────────────────────────────────────────────────────────
export const getProyectos = () => req('GET', '/api/proyectos')
export const getProyecto = (slug) => req('GET', `/api/proyectos/${slug}`)
export const crearProyecto = (data) => req('POST', '/api/proyectos', data)
export const eliminarProyecto = (slug) => req('DELETE', `/api/proyectos/${slug}`)
export const actualizarLinks = (slug, links) => req('PUT', `/api/proyectos/${slug}/links`, links)
export const crearCarpetaDriveProyecto = (slug) => req('POST', `/api/proyectos/${slug}/drive`)
export const actualizarDescripcion = (slug, descripcion) => req('PUT', `/api/proyectos/${slug}/descripcion`, { descripcion })
export const actualizarFechaEntrega = (slug, fechaEstimadaEntrega) => req('PUT', `/api/proyectos/${slug}/fecha-entrega`, { fechaEstimadaEntrega })
export const confirmarAnticipo = (slug) => req('POST', `/api/proyectos/${slug}/anticipo`)
export const vincularFactura = (slug, numero, destino, confirmarCompartida = false) => req('POST', `/api/proyectos/${slug}/pagos`, { numero, destino, confirmarCompartida })
export const desvincularFactura = (slug, facturaId) => req('DELETE', `/api/proyectos/${slug}/pagos/${facturaId}`)
export const sincronizarPagos = (slug) => req('POST', `/api/proyectos/${slug}/pagos/sincronizar`)
export const sugerenciasFacturas = (slug) => req('GET', `/api/proyectos/${slug}/pagos/sugerencias`)
export const marcarPagadoDesdeInicio = (slug) => req('POST', `/api/proyectos/${slug}/pagado-desde-inicio`)
export const importarAlcance = (slug, propuesta, confirmarCompartida = false) => req('POST', `/api/proyectos/${slug}/alcance`, { propuesta, confirmarCompartida })
export const actualizarConceptoAlcance = (slug, conceptoId, estado) => req('PUT', `/api/proyectos/${slug}/alcance/conceptos/${conceptoId}`, { estado })
export const generarBorradorPlan = (slug, notas) => req('POST', `/api/proyectos/${slug}/plan/borrador`, { notas })
export const ajustarBorradorPlan = (slug, mensaje) => req('POST', `/api/proyectos/${slug}/plan/ajustar`, { mensaje })
export const aplicarBorradorPlan = (slug, excluirRefs) => req('POST', `/api/proyectos/${slug}/plan/aplicar`, { excluirRefs })
export const descartarBorradorPlan = (slug) => req('DELETE', `/api/proyectos/${slug}/plan/borrador`)
export const verReprogramacionFechas = (slug) => req('GET', `/api/proyectos/${slug}/fechas/reprogramacion`)
export const reprogramarFechas = (slug) => req('POST', `/api/proyectos/${slug}/fechas/reprogramar`)
export const iniciarPausa = (slug, fase) => req('POST', `/api/proyectos/${slug}/pausa`, { fase })
export const terminarPausa = (slug) => req('DELETE', `/api/proyectos/${slug}/pausa`)
export const cerrarProyecto = (slug) => req('POST', `/api/proyectos/${slug}/cerrar`)
export const cambiarTipoProyecto = (slug, tipo) => req('PUT', `/api/proyectos/${slug}/tipo`, { tipo })
export const actualizarEquipoProyecto = (slug, equipo) => req('PUT', `/api/proyectos/${slug}/equipo`, { equipo })
export const marcarVisto = (slug) => req('POST', `/api/proyectos/${slug}/marcar-visto`)
export const regenerarPasswordCliente = (slug) => req('POST', `/api/proyectos/${slug}/regenerar-password`)
export const actualizarAreasProyecto = (slug, areas) => req('PUT', `/api/proyectos/${slug}/areas`, { areas })
export const actualizarEtiquetasProyecto = (slug, etiquetas) => req('PUT', `/api/proyectos/${slug}/etiquetas`, { etiquetas })

// ─── Mantenimiento ─────────────────────────────────────────────────────────
export const getIncidencias = () => req('GET', '/api/incidencias')
export const crearIncidencia = (data) => req('POST', '/api/incidencias', data)
export const actualizarIncidencia = (id, data) => req('PUT', `/api/incidencias/${id}`, data)
export const actualizarIncidenciasMasivo = (data) => req('POST', '/api/incidencias/masivo', data)
// Correos de soporte sin cliente identificado (bandeja de la mesa).
export const getCorreosPendientes = () => req('GET', '/api/integraciones/correo/pendientes')
export const asignarCorreo = (id, data) => req('POST', `/api/integraciones/correo/${id}/asignar`, data)
export const descartarCorreo = (id) => req('POST', `/api/integraciones/correo/${id}/descartar`)
export const getClientes = () => req('GET', '/api/clientes')
export const getCliente = (id) => req('GET', `/api/clientes/${id}`)
export const getPropuestasCliente = (id) => req('GET', `/api/clientes/${id}/propuestas`)
// El CRM es la fuente obligatoria de clientes: buscar en el CRM,
// importar de ahí, o dar de alta primero en el CRM y luego vincular.
export const buscarClientesCrm = (q) => req('GET', `/api/clientes/crm/buscar?q=${encodeURIComponent(q)}`)
export const vincularClienteCrm = (crmId, contactoId) => req('POST', '/api/clientes/crm/vincular', { crmId, contactoId })
export const registrarClienteCrm = (data) => req('POST', '/api/clientes/crm', data)
export const crearCliente = (crmId, contactoId) => req('POST', '/api/clientes', { crmId, contactoId })
export const crearSitio = (clienteId, data) => req('POST', `/api/clientes/${clienteId}/sitios`, data)

// ─── Tareas ────────────────────────────────────────────────────────────────
export const iniciarTarea = (slug, tareaId) => req('POST', `/api/proyectos/${slug}/tareas/${tareaId}/iniciar`)
export const completarTarea = (slug, tareaId) => req('POST', `/api/proyectos/${slug}/tareas/${tareaId}/completar`)
export const reabrirTarea = (slug, tareaId) => req('POST', `/api/proyectos/${slug}/tareas/${tareaId}/reabrir`)
export const omitirTarea = (slug, tareaId) => req('POST', `/api/proyectos/${slug}/tareas/${tareaId}/omitir`)
export const editarTarea = (slug, tareaId, data) => req('PUT', `/api/proyectos/${slug}/tareas/${tareaId}`, data)
export const moverTarea = (slug, tareaId, data) => req('POST', `/api/proyectos/${slug}/tareas/${tareaId}/mover`, data)
export const actualizarTareasMasivo = (slug, data) => req('POST', `/api/proyectos/${slug}/tareas/masivo`, data)
export const reordenarTarea = (slug, tareaId, data) => req('POST', `/api/proyectos/${slug}/tareas/${tareaId}/reordenar`, data)
export const agregarTarea = (slug, data) => req('POST', `/api/proyectos/${slug}/tareas`, data)
export const getNotas = (slug) => req('GET', `/api/proyectos/${slug}/notas`)
export const agregarNota = (slug, data) => req('POST', `/api/proyectos/${slug}/notas`, data)
export const actualizarStatusIA = (slug) => req('POST', `/api/proyectos/${slug}/status-ia`)
export const getSugerencias = (slug) => req('GET', `/api/proyectos/${slug}/sugerencias`)
export const aplicarSugerencia = (slug, id, data) => req('POST', `/api/proyectos/${slug}/sugerencias/${id}/aplicar`, data)
export const descartarSugerencia = (slug, id) => req('POST', `/api/proyectos/${slug}/sugerencias/${id}/descartar`)
export const actualizarInfoClave = (slug, infoClave) => req('PUT', `/api/proyectos/${slug}/info-clave`, infoClave)
export const agregarFase = (slug, nombre) => req('POST', `/api/proyectos/${slug}/fases`, { nombre })
export const eliminarFase = (slug, numero) => req('DELETE', `/api/proyectos/${slug}/fases/${numero}`)
export const eliminarTarea = (slug, tareaId, { cascada } = {}) =>
  req('DELETE', `/api/proyectos/${slug}/tareas/${tareaId}`, cascada ? { cascada: true } : undefined)
export const adjuntarArchivoTarea = (slug, tareaId, archivo) => {
  const form = new FormData()
  form.append('archivo', archivo)
  return fetch(`${BASE}/api/proyectos/${slug}/tareas/${tareaId}/adjuntos`, {
    method: 'POST',
    credentials: 'include',
    body: form,
  }).then(async (res) => {
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new Error(err.error || `Error ${res.status}`)
    }
    return res.json()
  })
}
export const quitarAdjuntoTarea = (slug, tareaId, url) => req('DELETE', `/api/proyectos/${slug}/tareas/${tareaId}/adjuntos`, { url })
export const listarComentarios = (slug, tareaId) => req('GET', `/api/proyectos/${slug}/tareas/${tareaId}/comentarios`)
export const crearComentario = (slug, tareaId, data) => req('POST', `/api/proyectos/${slug}/tareas/${tareaId}/comentarios`, data)

// ─── Notificaciones ────────────────────────────────────────────────────────
export const listarNotificaciones = (params = {}) => req('GET', `/api/notificaciones?${new URLSearchParams(params)}`)
export const contarNoLeidas = () => req('GET', '/api/notificaciones/no-leidas')
export const marcarNotificacionLeida = (id) => req('POST', `/api/notificaciones/${id}/leida`)
export const marcarTodasLeidas = () => req('POST', '/api/notificaciones/marcar-todas-leidas')

// ─── Solicitudes ───────────────────────────────────────────────────────────
export const aprobarSolicitud = (slug, id, data) => req('POST', `/api/proyectos/${slug}/solicitudes/${id}/aprobar`, data)
export const rechazarSolicitud = (slug, id, motivo) => req('POST', `/api/proyectos/${slug}/solicitudes/${id}/rechazar`, { motivo })
export const crearSolicitudInterna = (slug, data) => req('POST', `/api/proyectos/${slug}/solicitudes`, data)

// ─── Prototipos ───────────────────────────────────────────────────────────
export const getPrototipos = () => req('GET', '/api/prototipos')
export const crearPrototipo = (data) => req('POST', '/api/prototipos', data)
export const actualizarPrototipo = (slug, data) => req('PATCH', `/api/prototipos/${slug}`, data)
export const eliminarPrototipo = (slug) => req('DELETE', `/api/prototipos/${slug}`)

// ─── Plantillas ────────────────────────────────────────────────────────────
export const getPlantillasApi = () => req('GET', '/api/plantillas')
export const getPlantillaApi = (id) => req('GET', `/api/plantillas/${id}`)
export const crearPlantillaApi = (data) => req('POST', '/api/plantillas', data)
export const actualizarPlantillaApi = (id, data) => req('PUT', `/api/plantillas/${id}`, data)
export const eliminarPlantillaApi = (id) => req('DELETE', `/api/plantillas/${id}`)
export const agregarTareaPlantillaApi = (plantillaId, data) => req('POST', `/api/plantillas/${plantillaId}/tareas`, data)
export const editarTareaPlantillaApi = (plantillaId, tareaId, data) => req('PUT', `/api/plantillas/${plantillaId}/tareas/${tareaId}`, data)
export const eliminarTareaPlantillaApi = (plantillaId, tareaId) => req('DELETE', `/api/plantillas/${plantillaId}/tareas/${tareaId}`)
export const materializarPlantilla = (plantillaId, condicionesTecnicas, extras) => req('POST', `/api/plantillas/${plantillaId}/materializar`, { condicionesTecnicas, extras })

// ─── Miembros ──────────────────────────────────────────────────────────────
export const getMiembros = () => req('GET', '/api/miembros')
export const crearMiembro = (data) => req('POST', '/api/miembros', data)
export const editarMiembro = (id, data) => req('PUT', `/api/miembros/${id}`, data)
export const eliminarMiembro = (id) => req('DELETE', `/api/miembros/${id}`)

// ─── Cliente ───────────────────────────────────────────────────────────────
export const loginCliente = (slug, password) => req('POST', '/api/cliente/login', { slug, password })
export const accesoDirectoCliente = (slug, token) => req('POST', `/api/cliente/${slug}/acceso-directo`, { token })
export const getProyectoCliente = (slug) => req('GET', `/api/cliente/${slug}`)
export const logoutCliente = () => req('POST', '/api/cliente/logout')
// titulo es obligatorio; descripcion y archivo son opcionales
export async function crearSolicitudCliente(slug, { titulo, descripcion, archivo } = {}) {
  const form = new FormData()
  form.append('titulo', titulo)
  if (descripcion) form.append('descripcion', descripcion)
  if (archivo) form.append('archivo', archivo)

  const res = await fetch(`${BASE}/api/cliente/${slug}/solicitudes`, {
    method: 'POST',
    credentials: 'include',
    body: form,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    const error = new Error(err.error || `Error ${res.status}`)
    error.status = res.status
    throw error
  }
  return res.json()
}

// texto y/o archivo son opcionales — completar sin ninguno equivale al "Ya lo hice" simple.
// datos es el objeto del formulario de un módulo estructurado (ej. registrante_dominio).
export async function completarTareaCliente(slug, tareaId, { texto, archivo, datos } = {}) {
  const form = new FormData()
  if (texto) form.append('respuestaTexto', texto)
  if (archivo) form.append('archivo', archivo)
  if (datos) form.append('respuestaDatos', JSON.stringify(datos))

  const res = await fetch(`${BASE}/api/cliente/${slug}/tareas/${tareaId}/completar`, {
    method: 'POST',
    credentials: 'include',
    body: form,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    const error = new Error(err.error || `Error ${res.status}`)
    error.status = res.status
    throw error
  }
  return res.json()
}

// ─── WhatsApp ──────────────────────────────────────────────────────────────
export const getMonitorWhatsapp = () => req('GET', '/api/whatsapp/monitor')
export const sincronizarWhatsapp = () => req('POST', '/api/whatsapp/sincronizar')
export const registrarWebhookWhatsapp = () => req('POST', '/api/whatsapp/webhook/registrar')
export const getGruposDisponiblesWhatsapp = () => req('GET', '/api/whatsapp/grupos-disponibles')
export const getSugerenciaGrupoWhatsapp = (slug) => req('GET', `/api/whatsapp/crear-grupo/sugerencia?slug=${encodeURIComponent(slug)}`)
export const crearGrupoWhatsapp = (slug, nombre, participantes) => req('POST', '/api/whatsapp/crear-grupo', { slug, nombre, participantes })
