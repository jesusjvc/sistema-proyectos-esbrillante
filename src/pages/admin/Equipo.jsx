import { useState, useEffect, useRef } from 'react'
import Layout from '../../components/Layout'
import Avatar from '../../components/Avatar'
import { getMiembros, crearMiembro, editarMiembro, eliminarMiembro } from '../../data/api'
import { archivoAAvatarDataUrl } from '../../lib/image'
import { AREAS, AREA_LABEL } from '../../lib/areas'
import { Plus, Pencil, Trash2, Check, X, Shield, Star, Camera, Loader2 } from 'lucide-react'

const FORM_VACIO = { nombre: '', email: '', password: '', rol: 'EQUIPO', esKarla: false, area: '', habilidadesTexto: '' }

// "copy, wordpress, elementor" <-> ['copy', 'wordpress', 'elementor']
function textoALista(texto) {
  return [...new Set(texto.split(',').map((h) => h.trim()).filter(Boolean))]
}

export default function Equipo() {
  const [miembros, setMiembros] = useState([])
  const [cargando, setCargando] = useState(true)
  const [editandoId, setEditandoId] = useState(null)
  const [borrandoId, setBorrandoId] = useState(null)
  const [editForm, setEditForm] = useState({})
  const [nuevoForm, setNuevoForm] = useState(FORM_VACIO)
  const [mostrarNuevo, setMostrarNuevo] = useState(false)
  const [error, setError] = useState('')
  const [filtroHabilidad, setFiltroHabilidad] = useState(null)
  const [verInactivos, setVerInactivos] = useState(false)

  const todasLasHabilidades = [...new Set(miembros.flatMap((m) => m.habilidades || []))].sort()
  const miembrosFiltrados = filtroHabilidad
    ? miembros.filter((m) => (m.habilidades || []).includes(filtroHabilidad))
    : miembros
  // Los inactivos (borrado lógico) no estorban en la lista del día a día —
  // se muestran solo bajo demanda con el toggle de abajo.
  const inactivos = miembrosFiltrados.filter((m) => !m.activo)
  const miembrosVisibles = verInactivos ? miembrosFiltrados : miembrosFiltrados.filter((m) => m.activo)

  async function cargar() {
    try {
      setMiembros(await getMiembros())
    } finally {
      setCargando(false)
    }
  }

  useEffect(() => { cargar() }, [])

  function iniciarEdicion(m) {
    setEditandoId(m.id)
    setEditForm({ nombre: m.nombre, email: m.email, rol: m.rol, esKarla: m.esKarla, area: m.area || '', password: '', habilidadesTexto: (m.habilidades || []).join(', '), emailsAlternosTexto: (m.emailsAlternos || []).join(', '), whatsapp: m.whatsapp || '' })
  }

  async function guardarEdicion(id) {
    if (!editForm.nombre.trim()) return
    const data = { nombre: editForm.nombre, email: editForm.email, rol: editForm.rol, esKarla: editForm.esKarla, area: editForm.area || null, habilidades: textoALista(editForm.habilidadesTexto), emailsAlternos: textoALista(editForm.emailsAlternosTexto) }
    if (editForm.password) data.password = editForm.password
    data.whatsapp = editForm.whatsapp.trim() || null
    try {
      await editarMiembro(id, data)
    } catch (err) {
      setError(err.message)
      return
    }
    setError('')
    setEditandoId(null)
    cargar()
  }

  async function handleEliminar(id) {
    await eliminarMiembro(id)
    setBorrandoId(null)
    cargar()
  }

  // Foto de perfil de cualquier miembro — igual flujo que la propia
  // (recorte cuadrado + compresión en el navegador) pero vía editarMiembro.
  async function handleAvatar(id, file) {
    if (!file) return
    try {
      const dataUrl = await archivoAAvatarDataUrl(file)
      await editarMiembro(id, { avatarUrl: dataUrl })
      cargar()
    } catch (err) {
      setError(err.message || 'No se pudo subir la foto')
    }
  }

  async function handleAgregar() {
    setError('')
    if (!nuevoForm.nombre.trim() || !nuevoForm.email.trim() || !nuevoForm.password.trim()) {
      setError('Nombre, email y contraseña son requeridos')
      return
    }
    try {
      await crearMiembro({ nombre: nuevoForm.nombre, email: nuevoForm.email, password: nuevoForm.password, rol: nuevoForm.rol, esKarla: nuevoForm.esKarla, area: nuevoForm.area || null, habilidades: textoALista(nuevoForm.habilidadesTexto) })
      setNuevoForm(FORM_VACIO)
      setMostrarNuevo(false)
      cargar()
    } catch (err) {
      setError(err.message)
    }
  }

  return (
    <Layout titulo="Equipo">
      <div className="max-w-xl">
        <p className="text-sm text-slate-500 mb-4">
          Los miembros del equipo acceden al sistema con su correo y contraseña.
        </p>

        {todasLasHabilidades.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap mb-4">
            <span className="text-xs text-slate-400 mr-1">Filtrar por habilidad:</span>
            {todasLasHabilidades.map((h) => (
              <button
                key={h}
                onClick={() => setFiltroHabilidad(filtroHabilidad === h ? null : h)}
                className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                  filtroHabilidad === h ? 'bg-brand-500 border-brand-500 text-slate-900 font-medium' : 'border-slate-200 text-slate-500 hover:bg-slate-50'
                }`}
              >
                {h}
              </button>
            ))}
          </div>
        )}

        {inactivos.length > 0 && (
          <div className="mb-3">
            <button onClick={() => setVerInactivos((v) => !v)} className="text-xs text-slate-400 hover:text-slate-600 dark:hover:text-ink-200 transition-colors">
              {verInactivos ? 'Ocultar miembros inactivos' : `Ver miembros inactivos (${inactivos.length})`}
            </button>
          </div>
        )}

        {cargando ? (
          <div className="flex justify-center py-8"><div className="w-5 h-5 border-2 border-brand-500 border-t-transparent rounded-full animate-spin" /></div>
        ) : (
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden mb-4">
            {miembrosVisibles.map((m, idx) => (
              <div key={m.id} className={`px-5 py-4 flex items-center gap-3 ${idx !== 0 ? 'border-t border-slate-100' : ''}`}>
                {editandoId === m.id ? (
                  <div className="flex-1 flex flex-col gap-2">
                    <div className="flex gap-2 flex-wrap">
                      <input
                        value={editForm.nombre}
                        onChange={(e) => setEditForm({ ...editForm, nombre: e.target.value })}
                        placeholder="Nombre"
                        className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 w-36"
                        autoFocus
                      />
                      <input
                        value={editForm.email}
                        onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                        placeholder="Email"
                        className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 w-48"
                      />
                      <input
                        type="password"
                        value={editForm.password}
                        onChange={(e) => setEditForm({ ...editForm, password: e.target.value })}
                        placeholder="Nueva contraseña (opcional)"
                        className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 w-48"
                      />
                      <input
                        value={editForm.habilidadesTexto}
                        onChange={(e) => setEditForm({ ...editForm, habilidadesTexto: e.target.value })}
                        placeholder="Habilidades separadas por coma (ej. copy, wordpress)"
                        className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 flex-1 min-w-[16rem]"
                      />
                      <input
                        value={editForm.emailsAlternosTexto}
                        onChange={(e) => setEditForm({ ...editForm, emailsAlternosTexto: e.target.value })}
                        placeholder="Correos alternos para Google (separados por coma)"
                        className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 flex-1 min-w-[16rem]"
                      />
                      <input
                        value={editForm.whatsapp}
                        onChange={(e) => setEditForm({ ...editForm, whatsapp: e.target.value })}
                        placeholder="WhatsApp (ej. 5512345678)"
                        inputMode="tel"
                        className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 w-48"
                      />
                    </div>
                    {error && <p className="text-xs text-red-500">{error}</p>}
                    <div className="flex items-center gap-4">
                      <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                        <input type="checkbox" checked={editForm.rol === 'ADMIN'} onChange={(e) => setEditForm({ ...editForm, rol: e.target.checked ? 'ADMIN' : 'EQUIPO' })} className="accent-brand-500" />
                        Admin
                      </label>
                      <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                        <input type="checkbox" checked={editForm.esKarla} onChange={(e) => setEditForm({ ...editForm, esKarla: e.target.checked })} className="accent-brand-500" />
                        Rol QA (Karla)
                      </label>
                      <select
                        value={editForm.area}
                        onChange={(e) => setEditForm({ ...editForm, area: e.target.value })}
                        className="border border-slate-200 rounded-lg px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-brand-400"
                      >
                        <option value="">Sin área</option>
                        {AREAS.map((a) => <option key={a.valor} value={a.valor}>{a.label}</option>)}
                      </select>
                      <div className="flex gap-1 ml-auto">
                        <button onClick={() => guardarEdicion(m.id)} className="flex items-center gap-1 bg-emerald-600 hover:bg-emerald-700 text-white text-xs px-3 py-1.5 rounded-lg transition-colors">
                          <Check size={13} /> Guardar
                        </button>
                        <button onClick={() => setEditandoId(null)} className="text-slate-400 hover:text-slate-700 px-2">
                          <X size={15} />
                        </button>
                      </div>
                    </div>
                  </div>
                ) : borrandoId === m.id ? (
                  <div className="flex-1 flex items-center gap-3">
                    <span className="text-sm text-slate-600">¿Eliminar a <strong>{m.nombre}</strong>?</span>
                    <div className="flex gap-2 ml-auto">
                      <button onClick={() => handleEliminar(m.id)} className="bg-red-600 hover:bg-red-700 text-white text-xs px-3 py-1.5 rounded-lg transition-colors">Eliminar</button>
                      <button onClick={() => setBorrandoId(null)} className="text-slate-400 hover:text-slate-700 text-xs px-2">Cancelar</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <AvatarMiembro
                      nombre={m.nombre}
                      avatarUrl={m.avatarUrl}
                      onArchivo={(file) => handleAvatar(m.id, file)}
                    />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-slate-800 text-sm">{m.nombre}</div>
                      <div className="text-xs text-slate-400">{m.email}</div>
                      {m.emailsAlternos?.length > 0 && <div className="text-xs text-slate-400">Google: {m.emailsAlternos.join(', ')}</div>}
                      {m.whatsapp && <div className="text-xs text-slate-400">WhatsApp: +{m.whatsapp}</div>}
                      <div className="flex items-center gap-2 mt-0.5">
                        {m.rol === 'ADMIN' && <span className="text-xs text-brand-700 flex items-center gap-0.5"><Shield size={11} /> Admin</span>}
                        {m.esKarla && <span className="text-xs text-amber-600 flex items-center gap-0.5"><Star size={11} /> QA</span>}
                        {m.rol !== 'ADMIN' && !m.esKarla && <span className="text-xs text-slate-400">Equipo</span>}
                        {m.area && <span className="text-xs text-slate-500">· {AREA_LABEL[m.area]}</span>}
                        {!m.activo && <span className="text-xs text-red-400">Inactivo</span>}
                      </div>
                      {m.habilidades?.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1.5">
                          {m.habilidades.map((h) => (
                            <span key={h} className="text-[11px] bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded-full">{h}</span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button onClick={() => iniciarEdicion(m)} className="p-1.5 text-slate-400 hover:text-brand-700 hover:bg-brand-50 rounded-lg transition-colors"><Pencil size={14} /></button>
                      <button onClick={() => setBorrandoId(m.id)} className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"><Trash2 size={14} /></button>
                    </div>
                  </>
                )}
              </div>
            ))}

            {mostrarNuevo && (
              <div className="px-5 py-4 border-t border-slate-100 bg-brand-50">
                <div className="flex flex-col gap-2">
                  <div className="flex gap-2 flex-wrap">
                    <input value={nuevoForm.nombre} onChange={(e) => setNuevoForm({ ...nuevoForm, nombre: e.target.value })} placeholder="Nombre" className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 w-36" autoFocus />
                    <input value={nuevoForm.email} onChange={(e) => setNuevoForm({ ...nuevoForm, email: e.target.value })} placeholder="Email" className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 w-48" />
                    <input type="password" value={nuevoForm.password} onChange={(e) => setNuevoForm({ ...nuevoForm, password: e.target.value })} placeholder="Contraseña" className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 w-40" />
                    <input value={nuevoForm.habilidadesTexto} onChange={(e) => setNuevoForm({ ...nuevoForm, habilidadesTexto: e.target.value })} placeholder="Habilidades separadas por coma" className="border border-brand-300 rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand-400 flex-1 min-w-[16rem]" />
                  </div>
                  <div className="flex items-center gap-4">
                    <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                      <input type="checkbox" checked={nuevoForm.rol === 'ADMIN'} onChange={(e) => setNuevoForm({ ...nuevoForm, rol: e.target.checked ? 'ADMIN' : 'EQUIPO' })} className="accent-brand-500" />
                      Admin
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                      <input type="checkbox" checked={nuevoForm.esKarla} onChange={(e) => setNuevoForm({ ...nuevoForm, esKarla: e.target.checked })} className="accent-brand-500" />
                      Rol QA (Karla)
                    </label>
                    <select
                      value={nuevoForm.area}
                      onChange={(e) => setNuevoForm({ ...nuevoForm, area: e.target.value })}
                      className="border border-slate-200 rounded-lg px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-brand-400"
                    >
                      <option value="">Sin área</option>
                      {AREAS.map((a) => <option key={a.valor} value={a.valor}>{a.label}</option>)}
                    </select>
                    <div className="flex gap-1 ml-auto">
                      <button onClick={handleAgregar} className="flex items-center gap-1 bg-brand-500 hover:bg-brand-600 text-slate-900 text-xs px-3 py-1.5 rounded-lg transition-colors">
                        <Check size={13} /> Agregar
                      </button>
                      <button onClick={() => { setMostrarNuevo(false); setNuevoForm(FORM_VACIO); setError('') }} className="text-slate-400 hover:text-slate-700 px-2"><X size={15} /></button>
                    </div>
                  </div>
                  {error && <p className="text-xs text-red-500">{error}</p>}
                </div>
              </div>
            )}
          </div>
        )}

        {!mostrarNuevo && (
          <button onClick={() => setMostrarNuevo(true)} className="flex items-center gap-2 text-sm text-brand-700 hover:text-brand-800 font-medium transition-colors">
            <Plus size={16} /> Agregar miembro
          </button>
        )}

        <div className="mt-6 bg-slate-50 border border-slate-200 rounded-xl p-4 text-xs text-slate-500 space-y-1">
          <p><strong>Admin:</strong> puede crear/editar proyectos y gestionar el equipo.</p>
          <p><strong>Rol QA (Karla):</strong> puede completar tareas de Fase 5 (Revisión Interna).</p>
          <p><strong>Equipo:</strong> ve sus tareas disponibles en todos los proyectos activos.</p>
        </div>
      </div>
    </Layout>
  )
}

// Avatar con botón de cámara para cambiar la foto del miembro (clic en la
// cámara o directamente sobre el avatar).
function AvatarMiembro({ nombre, avatarUrl, onArchivo }) {
  const inputRef = useRef(null)
  const [subiendo, setSubiendo] = useState(false)

  async function handleFile(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setSubiendo(true)
    try {
      await onArchivo(file)
    } finally {
      setSubiendo(false)
    }
  }

  return (
    <div className="relative inline-block shrink-0">
      <button onClick={() => inputRef.current?.click()} title="Cambiar foto de perfil" className="block rounded-full">
        <Avatar nombre={nombre} avatarUrl={avatarUrl} size={32} />
      </button>
      <button
        onClick={() => inputRef.current?.click()}
        disabled={subiendo}
        className="absolute -bottom-1 -right-1 w-5 h-5 bg-brand-500 hover:bg-brand-600 text-slate-900 rounded-full flex items-center justify-center border-2 border-white dark:border-ink-800 transition-colors"
      >
        {subiendo ? <Loader2 size={9} className="animate-spin" /> : <Camera size={9} />}
      </button>
      <input ref={inputRef} type="file" accept="image/*" className="hidden" onChange={handleFile} />
    </div>
  )
}
