import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import Layout from '../../components/Layout'
import { getMonitorWhatsapp, sincronizarWhatsapp, registrarWebhookWhatsapp } from '../../data/api'
import { RefreshCw, WifiOff } from 'lucide-react'

const INTERVALO_MS = 60_000

// L3 no fija los valores de `estado`; se aceptan los que usan OpenWA y el servidor.
const ESTADOS_CONECTADOS = new Set(['conectado', 'connected', 'ready', 'open', 'working'])

export function duracion(horas) {
  if (horas < 1) return `${Math.max(1, Math.round(horas * 60))} min`
  if (horas < 48) return `${Math.floor(horas)} h`
  return `${Math.floor(horas / 24)} días`
}

export function hace(fecha, ahora = Date.now()) {
  if (!fecha) return null
  return duracion(Math.max(0, ahora - new Date(fecha).getTime()) / 3_600_000)
}

export function ordenarGrupos(grupos) {
  const prioridad = (g) => (g.esperando === 'equipo' ? 0 : g.esperando === 'cliente' ? 1 : 2)
  return [...grupos].sort((a, b) =>
    prioridad(a) - prioridad(b)
    || (a.esperando === 'equipo' ? (b.horasEsperando ?? 0) - (a.horasEsperando ?? 0) : 0)
    || new Date(b.ultimoMensajeEn ?? 0) - new Date(a.ultimoMensajeEn ?? 0))
}

export const FILTROS = [
  { id: 'todos', etiqueta: 'Todos', aplica: () => true },
  { id: 'equipo', etiqueta: 'Esperan respuesta', aplica: (g) => g.esperando === 'equipo' },
  { id: 'cliente', etiqueta: 'Esperando cliente', aplica: (g) => g.esperando === 'cliente' },
]

const ETIQUETA_LADO = { cliente: 'Cliente', equipo: 'Equipo', desconocido: '?' }

function EstadoSesion({ sesion }) {
  if (!sesion) return null
  if (!sesion.configurada) {
    return <p className="text-sm text-slate-400 dark:text-ink-400">OpenWA en línea aún no está configurado — la sincronización sigue por el bridge local</p>
  }
  const conectado = ESTADOS_CONECTADOS.has(String(sesion.estado ?? '').toLowerCase())
  if (conectado) {
    const revisado = hace(sesion.ultimaRevision)
    return (
      <p className="text-xs text-slate-500 dark:text-ink-300">
        WhatsApp conectado{revisado && ` · revisado hace ${revisado}`}
      </p>
    )
  }
  const desde = hace(sesion.desde)
  return (
    <div className="flex items-start gap-3 rounded-xl border border-brand-300 bg-brand-50 p-4 dark:border-brand-700 dark:bg-brand-900/30">
      <WifiOff size={18} className="mt-0.5 shrink-0 text-brand-600 dark:text-brand-400" />
      <div className="min-w-0">
        <p className="text-sm font-semibold text-brand-700 dark:text-brand-300">
          WhatsApp desconectado{desde && ` desde hace ${desde}`}
        </p>
        {sesion.mensaje && <p className="mt-1 text-sm text-brand-700/80 dark:text-brand-200/80">{sesion.mensaje}</p>}
      </div>
    </div>
  )
}

function SenalGrupo({ grupo: g }) {
  if (g.esperando === 'equipo') {
    return <p className="text-sm font-medium text-brand-600 dark:text-brand-400">El cliente espera respuesta hace {duracion(g.horasEsperando ?? 0)}</p>
  }
  if (g.esperando === 'cliente') {
    return <p className="text-sm text-slate-400 dark:text-ink-400">Esperando al cliente hace {duracion(g.horasEsperando ?? 0)}</p>
  }
  if (g.sincronizacion === 'revisar') {
    return <p className="text-xs text-slate-500 dark:text-ink-300">Sin mensajes hace +48 h — revisar</p>
  }
  if (g.sincronizacion === 'sin_dato') {
    return <p className="text-xs text-slate-400 dark:text-ink-400">Sin mensajes registrados</p>
  }
  return null
}

function FilaGrupo({ grupo: g }) {
  const atiende = g.esperando === 'equipo'
  const ultimo = hace(g.ultimoMensajeEn)
  return (
    <li className={`rounded-xl border bg-white p-4 dark:bg-ink-800 ${atiende ? 'border-brand-300 dark:border-brand-700' : 'border-slate-200 dark:border-ink-500'}`}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <Link to={`/admin/proyecto/${g.proyectoSlug}`} className="block truncate text-sm font-medium text-slate-800 hover:text-brand-600 dark:text-ink-100">
            {g.proyectoNombre}
          </Link>
          <p className="truncate text-xs text-slate-400 dark:text-ink-400">{g.grupo}</p>
        </div>
        {ultimo && (
          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-ink-300">
            <span>hace {ultimo}{g.ultimoAutor && ` · ${g.ultimoAutor}`}</span>
            {g.ultimoLado && (
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600 dark:bg-ink-700 dark:text-ink-200">
                {ETIQUETA_LADO[g.ultimoLado] ?? '?'}
              </span>
            )}
          </div>
        )}
      </div>
      <div className="mt-2"><SenalGrupo grupo={g} /></div>
    </li>
  )
}

export default function GruposWhatsapp() {
  const [datos, setDatos] = useState(null)
  const [error, setError] = useState(null)
  const [cargando, setCargando] = useState(true)
  const [actualizando, setActualizando] = useState(false)
  const [filtro, setFiltro] = useState('todos')
  const [accion, setAccion] = useState(null)
  const [avisoAccion, setAvisoAccion] = useState('')

  // Acciones de una sola vez tras configurar OpenWA en línea: registrar el
  // webhook y traer lo pendiente sin esperar la revisión de cada 15 min.
  async function ejecutarAccion(nombre, fn, ok) {
    setAccion(nombre)
    setAvisoAccion('')
    try {
      await fn()
      setAvisoAccion(ok)
      await cargar()
    } catch (e) {
      setAvisoAccion(e.message)
    } finally {
      setAccion(null)
    }
  }

  const cargar = useCallback(async () => {
    setActualizando(true)
    try {
      setDatos(await getMonitorWhatsapp())
      setError(null)
    } catch (e) {
      setError(e)
    } finally {
      setCargando(false)
      setActualizando(false)
    }
  }, [])

  useEffect(() => {
    cargar()
    const id = setInterval(cargar, INTERVALO_MS)
    return () => clearInterval(id)
  }, [cargar])

  const grupos = ordenarGrupos(datos?.grupos ?? [])
  const filtrosVisibles = FILTROS.filter((f) => f.id === 'todos' || grupos.some(f.aplica))
  // Si el filtro activo se quedó sin grupos tras refrescar, se vuelve a "Todos".
  const activo = filtrosVisibles.find((f) => f.id === filtro) ?? FILTROS[0]
  const visibles = grupos.filter(activo.aplica)

  return (
    <Layout titulo="Grupos de WhatsApp">
      {cargando ? (
        <div className="flex justify-center py-8"><div className="w-5 h-5 border-2 border-brand-500 border-t-transparent rounded-full animate-spin" /></div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              {error
                ? <p className="text-sm text-slate-400 dark:text-ink-400">No se pudo cargar el monitor de grupos{error.status === 404 ? ' — el servidor aún no lo tiene disponible' : ''}.</p>
                : <EstadoSesion sesion={datos?.sesion} />}
            </div>
            <button
              type="button"
              onClick={cargar}
              disabled={actualizando}
              title="Actualizar"
              className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50 dark:text-ink-400 dark:hover:bg-ink-700 dark:hover:text-ink-200"
            >
              <RefreshCw size={16} className={actualizando ? 'animate-spin' : ''} />
            </button>
          </div>

          {!error && datos?.sesion?.configurada && (
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <button type="button" disabled={!!accion} onClick={() => ejecutarAccion('sincronizar', sincronizarWhatsapp, 'Sincronización lista.')} className="text-brand-700 hover:underline disabled:opacity-50 dark:text-brand-300">
                {accion === 'sincronizar' ? 'Sincronizando…' : 'Sincronizar ahora'}
              </button>
              <button type="button" disabled={!!accion} onClick={() => ejecutarAccion('webhook', registrarWebhookWhatsapp, 'Webhook registrado en OpenWA.')} className="text-slate-500 hover:underline disabled:opacity-50 dark:text-ink-300">
                {accion === 'webhook' ? 'Registrando…' : 'Registrar webhook'}
              </button>
              {avisoAccion && <span className="text-slate-500 dark:text-ink-300">{avisoAccion}</span>}
            </div>
          )}

          {!error && grupos.length === 0 && (
            <p className="text-sm text-slate-400 dark:text-ink-400">No hay grupos de WhatsApp vinculados a proyectos.</p>
          )}

          {grupos.length > 0 && (
            <>
              {filtrosVisibles.length > 1 && (
                <div className="flex flex-wrap gap-2">
                  {filtrosVisibles.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setFiltro(f.id)}
                      className={`rounded-full px-3 py-1 text-xs font-medium ${activo.id === f.id
                        ? 'bg-brand-500 text-white'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-ink-700 dark:text-ink-200 dark:hover:bg-ink-600'}`}
                    >
                      {f.etiqueta} <span className="opacity-70">{grupos.filter(f.aplica).length}</span>
                    </button>
                  ))}
                </div>
              )}
              <ul className="space-y-2">
                {visibles.map((g) => <FilaGrupo key={`${g.proyectoSlug}-${g.grupo}`} grupo={g} />)}
              </ul>
            </>
          )}
        </div>
      )}
    </Layout>
  )
}
