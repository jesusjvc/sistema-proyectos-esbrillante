import { useEffect, useState } from 'react'
import { Check, Loader2, Plus, Search, Users, X } from 'lucide-react'
import { crearGrupoWhatsapp, getGruposDisponiblesWhatsapp, getSugerenciaGrupoWhatsapp } from '../data/api'

const inputCls = 'w-full border border-slate-200 dark:border-ink-500 rounded-lg px-3 py-2 text-sm text-slate-800 dark:text-ink-100 bg-white dark:bg-ink-900 outline-none focus:ring-2 focus:ring-brand-400 focus:border-transparent placeholder:text-slate-400 dark:placeholder:text-ink-400'

const plano = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

// Misma regla que el servidor (openwa.js telefonoWhatsapp): 10 dígitos = México.
function telefonoWhatsapp(valor) {
  let d = String(valor ?? '').replace(/\D/g, '')
  if (d.length === 10) d = `52${d}`
  if (d.length === 13 && d.startsWith('521')) d = `52${d.slice(3)}`
  return d.length >= 11 && d.length <= 15 ? d : null
}

const ORIGEN = {
  cliente: { texto: 'Cliente', cls: 'bg-brand-50 text-brand-800 dark:bg-brand-900/40 dark:text-brand-200' },
  participante: { texto: 'Participante', cls: 'bg-slate-100 text-slate-600 dark:bg-ink-700 dark:text-ink-200' },
  equipo: { texto: 'Equipo', cls: 'bg-slate-100 text-slate-600 dark:bg-ink-700 dark:text-ink-200' },
  manual: { texto: 'Agregado', cls: 'bg-slate-100 text-slate-600 dark:bg-ink-700 dark:text-ink-200' },
}

// Lista buscable de los grupos de la sesión de WhatsApp. Sin OpenWA (o sin
// permiso para consultarlo) muestra `fallback`, el campo de texto de siempre.
export default function SelectorGrupoWhatsapp({ valor, onElegir, slug, onCrearNuevo, fallback }) {
  const [estado, setEstado] = useState('cargando')
  const [grupos, setGrupos] = useState([])
  const [busqueda, setBusqueda] = useState('')
  const [manual, setManual] = useState(false)

  useEffect(() => {
    let vivo = true
    getGruposDisponiblesWhatsapp()
      .then((r) => { if (vivo) { setGrupos(r.grupos || []); setEstado('listo') } })
      .catch((err) => { if (vivo) setEstado(err.status === 503 || err.status === 403 ? 'sin-openwa' : 'error') })
    return () => { vivo = false }
  }, [])

  if (estado === 'cargando') {
    return <p className="flex items-center gap-1.5 text-xs text-slate-400 dark:text-ink-400"><Loader2 size={13} className="animate-spin" /> Cargando grupos de WhatsApp…</p>
  }
  if (estado === 'sin-openwa') return fallback
  if (estado === 'error' || manual) {
    return (
      <div className="space-y-1">
        {fallback}
        {estado === 'error' && <p className="text-xs text-slate-400 dark:text-ink-400">No se pudo cargar la lista de grupos de WhatsApp.</p>}
        {manual && (
          <button type="button" onClick={() => setManual(false)} className="text-xs text-brand-700 dark:text-brand-400 hover:underline">Elegir de la lista</button>
        )}
      </div>
    )
  }

  if (valor?.nombre) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-slate-200 dark:border-ink-500 px-3 py-2 text-sm">
        <Users size={14} className="text-slate-400 dark:text-ink-400 shrink-0" />
        <span className="flex-1 min-w-0 truncate font-medium text-slate-800 dark:text-ink-100">{valor.nombre}</span>
        <button type="button" onClick={() => onElegir(null)} className="text-xs text-brand-700 dark:text-brand-400 hover:underline shrink-0">Cambiar</button>
      </div>
    )
  }

  const filtrados = grupos.filter((g) => plano(g.nombre).includes(plano(busqueda.trim())))
  return (
    <div className="rounded-lg border border-slate-200 dark:border-ink-500">
      <div className="relative border-b border-slate-200 dark:border-ink-500">
        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-ink-400" />
        <input
          value={busqueda}
          onChange={(e) => setBusqueda(e.target.value)}
          placeholder="Buscar grupo de WhatsApp"
          className="w-full bg-transparent pl-8 pr-3 py-2 text-sm text-slate-800 dark:text-ink-100 outline-none placeholder:text-slate-400 dark:placeholder:text-ink-400"
        />
      </div>
      <ul className="max-h-56 overflow-y-auto py-1">
        {filtrados.map((g) => {
          const enOtro = g.vinculadoA && g.vinculadoA.slug !== slug
          const enEste = g.vinculadoA && g.vinculadoA.slug === slug
          return (
            <li key={g.id}>
              <button
                type="button"
                disabled={enEste}
                onClick={() => onElegir({ nombre: g.nombre, idWhatsapp: g.id })}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-slate-50 dark:hover:bg-ink-600 disabled:opacity-50 disabled:hover:bg-transparent"
              >
                <span className="flex-1 min-w-0 truncate text-slate-800 dark:text-ink-100">{g.nombre}</span>
                {enOtro && <span className="text-xs text-slate-400 dark:text-ink-400 truncate max-w-[45%]">en {g.vinculadoA.nombre}</span>}
                {enEste && <span className="text-xs text-slate-400 dark:text-ink-400">ya vinculado</span>}
              </button>
            </li>
          )
        })}
        {!filtrados.length && <li className="px-3 py-1.5 text-xs text-slate-400 dark:text-ink-400">Ningún grupo coincide.</li>}
      </ul>
      <div className="flex items-center gap-3 border-t border-slate-200 dark:border-ink-500 px-3 py-2">
        {onCrearNuevo && (
          <button type="button" onClick={onCrearNuevo} className="flex items-center gap-1 text-xs font-medium text-brand-700 dark:text-brand-400 hover:underline">
            <Plus size={13} /> Crear grupo nuevo
          </button>
        )}
        <button type="button" onClick={() => setManual(true)} className="ml-auto text-xs text-slate-500 dark:text-ink-300 hover:underline">Escribir el nombre</button>
      </div>
    </div>
  )
}

// Vista previa para crear el grupo de un proyecto que ya existe: nombre
// editable y participantes sugeridos. Nada se manda a WhatsApp hasta el clic
// en "Crear grupo" — el cliente ve el grupo en cuanto se crea.
export function PanelCrearGrupo({ slug, nombreInicial = '', onCreado, onCancelar }) {
  const [cargando, setCargando] = useState(true)
  const [nombre, setNombre] = useState(nombreInicial)
  const [participantes, setParticipantes] = useState([])
  const [telefonoNuevo, setTelefonoNuevo] = useState('')
  const [creando, setCreando] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let vivo = true
    getSugerenciaGrupoWhatsapp(slug)
      .then((s) => {
        if (!vivo) return
        setNombre((prev) => prev.trim() || s.nombre || '')
        setParticipantes(s.participantes || [])
      })
      .catch((err) => { if (vivo) setError(err.message) })
      .finally(() => { if (vivo) setCargando(false) })
    return () => { vivo = false }
  }, [slug])

  function alternar(i) {
    setParticipantes((prev) => prev.map((p, j) => (j === i ? { ...p, seleccionado: !p.seleccionado } : p)))
  }

  function agregarTelefono() {
    const tel = telefonoWhatsapp(telefonoNuevo)
    if (!tel) {
      setError('Teléfono inválido — usa 10 dígitos o el número con lada de país')
      return
    }
    setError('')
    setTelefonoNuevo('')
    if (participantes.some((p) => p.telefono === tel)) return
    setParticipantes((prev) => [...prev, { nombre: `+${tel}`, telefono: tel, origen: 'manual', seleccionado: true }])
  }

  const elegidos = participantes.filter((p) => p.seleccionado && p.telefono)

  async function crear() {
    setCreando(true)
    setError('')
    try {
      const r = await crearGrupoWhatsapp(slug, nombre.trim(), elegidos.map((p) => p.telefono))
      onCreado?.(r)
    } catch (err) {
      setError(err.message || 'No se pudo crear el grupo')
    } finally {
      setCreando(false)
    }
  }

  if (cargando) {
    return <p className="flex items-center gap-1.5 text-xs text-slate-400 dark:text-ink-400"><Loader2 size={13} className="animate-spin" /> Preparando la vista previa…</p>
  }

  return (
    <div className="space-y-2.5 rounded-lg border border-slate-200 dark:border-ink-500 p-3">
      <div>
        <label className="text-xs font-medium text-slate-500 dark:text-ink-300">Nombre del grupo</label>
        <input value={nombre} onChange={(e) => setNombre(e.target.value)} maxLength={100} className={inputCls + ' mt-1'} />
      </div>
      <div>
        <p className="text-xs font-medium text-slate-500 dark:text-ink-300 mb-1">Participantes</p>
        <ul className="space-y-1">
          {participantes.map((p, i) => {
            const origen = ORIGEN[p.origen] || ORIGEN.manual
            return (
              <li key={`${p.telefono || p.nombre}-${i}`}>
                <label className={`flex items-center gap-2 text-sm ${p.telefono ? 'cursor-pointer' : 'opacity-60'}`}>
                  <input type="checkbox" checked={!!p.seleccionado && !!p.telefono} disabled={!p.telefono} onChange={() => alternar(i)} className="accent-brand-500" />
                  <span className="min-w-0 truncate text-slate-800 dark:text-ink-100">{p.nombre}</span>
                  <span className={`text-[11px] px-1.5 py-0.5 rounded ${origen.cls}`}>{origen.texto}</span>
                  <span className="ml-auto text-xs text-slate-400 dark:text-ink-400 shrink-0">{p.telefono ? `+${p.telefono}` : 'falta su WhatsApp'}</span>
                </label>
              </li>
            )
          })}
        </ul>
        <div className="flex gap-1.5 mt-2">
          <input
            value={telefonoNuevo}
            onChange={(e) => setTelefonoNuevo(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); agregarTelefono() } }}
            placeholder="Agregar teléfono"
            inputMode="tel"
            className={inputCls + ' flex-1 min-w-0'}
          />
          <button type="button" onClick={agregarTelefono} disabled={!telefonoNuevo.trim()} className="text-xs text-brand-700 dark:text-brand-400 px-2 disabled:opacity-40">Agregar</button>
        </div>
      </div>
      {error && <p className="text-xs text-red-500">{error}</p>}
      <p className="text-xs text-slate-400 dark:text-ink-400">Se crea en WhatsApp al dar clic y los participantes lo ven de inmediato.</p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={crear}
          disabled={creando || !nombre.trim() || !elegidos.length}
          className="flex items-center gap-1.5 text-xs font-medium bg-brand-500 hover:bg-brand-600 text-slate-900 px-3 py-1.5 rounded-md transition-colors disabled:opacity-50"
        >
          {creando ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />} Crear grupo ({elegidos.length})
        </button>
        {onCancelar && (
          <button type="button" onClick={onCancelar} className="flex items-center gap-1 text-xs text-slate-500 dark:text-ink-300 px-2 py-1.5">
            <X size={13} /> Cancelar
          </button>
        )}
      </div>
    </div>
  )
}
