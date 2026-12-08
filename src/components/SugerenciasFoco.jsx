import { useEffect, useRef, useState } from 'react'
import { RefreshCw, Send, Check, X } from 'lucide-react'
import { actualizarStatusIA, getSugerencias, aplicarSugerencia, descartarSugerencia } from '../data/api'
import { FocoPensando } from './PanelPlanIA'

const CAMPO = 'w-full text-sm rounded-lg border border-slate-200 bg-white text-slate-800 placeholder:text-slate-400 px-3 py-2 dark:border-ink-500 dark:bg-ink-900 dark:text-ink-100 dark:placeholder:text-ink-400 focus:outline-none focus:border-brand-500'
const BOTON = 'inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg disabled:opacity-50'
const PRIMARIO = `${BOTON} bg-brand-500 hover:bg-brand-600 text-slate-900`
const SECUNDARIO = `${BOTON} border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-ink-500 dark:text-ink-200 dark:hover:bg-ink-700`
const DISCRETO = `${BOTON} text-slate-400 hover:text-slate-600 dark:text-ink-400 dark:hover:text-ink-200`

const ETIQUETA_TIPO = {
  confirmar_completada: '¿Ya está terminada?',
  crear_tarea_cliente: 'Tarea para el cliente',
  crear_tarea_equipo: 'Tarea para el equipo',
  mensaje_grupo: 'Mensaje al grupo',
}

const VIGENCIA_TRABAJO_MS = 10 * 60_000
const POLL_MS = 10_000

function generandoStatus(statusIA) {
  return statusIA?.estado === 'generando' && Date.now() - (Date.parse(statusIA.iniciadoEn) || 0) < VIGENCIA_TRABAJO_MS
}

function Sugerencia({ s, puedeResolver, ocupado, onAplicar, onDescartar }) {
  const [titulo, setTitulo] = useState(s.titulo)
  const [texto, setTexto] = useState(s.texto || '')
  const esTarea = s.tipo === 'crear_tarea_cliente' || s.tipo === 'crear_tarea_equipo'
  const responsables = s.tarea?.responsables?.join(', ') || 'responsable'

  return (
    <li className="py-3 space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[11px] px-1.5 py-0.5 rounded font-medium bg-brand-500/15 text-brand-700 dark:text-brand-400">{ETIQUETA_TIPO[s.tipo]}</span>
        {s.tipo === 'mensaje_grupo' && s.grupo && <span className="text-xs text-slate-400 dark:text-ink-400">{s.grupo}</span>}
      </div>
      {esTarea && puedeResolver ? (
        <input className={CAMPO} value={titulo} maxLength={160} onChange={(e) => setTitulo(e.target.value)} aria-label="Título de la tarea" />
      ) : (
        <p className="text-sm font-medium text-slate-800 dark:text-ink-100">{s.titulo}</p>
      )}
      {s.detalle && <p className="text-sm text-slate-600 dark:text-ink-300">{s.detalle}</p>}
      {s.tipo === 'mensaje_grupo' && (puedeResolver ? (
        <textarea className={CAMPO} rows={3} value={texto} maxLength={1500} onChange={(e) => setTexto(e.target.value)} aria-label="Mensaje para el grupo" />
      ) : (
        <p className="text-sm text-slate-600 dark:text-ink-300 whitespace-pre-line">{s.texto}</p>
      ))}
      {s.motivo && <p className="text-xs text-slate-400 dark:text-ink-400">Por qué: {s.motivo}</p>}
      {puedeResolver && (
        <div className="flex items-center gap-2 flex-wrap">
          {s.tipo === 'confirmar_completada' && (
            <>
              <button className={SECUNDARIO} disabled={!!ocupado} onClick={() => onAplicar(s, { accion: 'preguntar' })}>
                {ocupado === 'preguntar' ? 'Enviando…' : `Preguntar a ${responsables}`}
              </button>
              <button className={PRIMARIO} disabled={!!ocupado} onClick={() => onAplicar(s, { accion: 'completar' })}>
                <Check size={14} /> {ocupado === 'completar' ? 'Marcando…' : 'Marcar completada'}
              </button>
            </>
          )}
          {esTarea && (
            <button className={PRIMARIO} disabled={!!ocupado || !titulo.trim()} onClick={() => onAplicar(s, { titulo: titulo.trim() })}>
              <Check size={14} /> {ocupado === 'aplicar' ? 'Creando…' : 'Crear tarea'}
            </button>
          )}
          {s.tipo === 'mensaje_grupo' && (
            <button className={PRIMARIO} disabled={!!ocupado || !texto.trim()} onClick={() => onAplicar(s, { texto: texto.trim() })}>
              <Send size={14} /> {ocupado === 'aplicar' ? 'Enviando…' : 'Enviar al grupo'}
            </button>
          )}
          <button className={DISCRETO} disabled={!!ocupado} onClick={() => onDescartar(s)}>
            <X size={14} /> Descartar
          </button>
        </div>
      )}
    </li>
  )
}

// Sugerencias del coordinador IA en el tab Status. Nada se aplica solo: cada
// una espera un clic. Sin pendientes, la tarjeta no se muestra (solo el botón
// para pedir una actualización a quien puede resolverlas).
export default function SugerenciasFoco({ proyecto, puedeResolver, onCambio, onNotasCambio }) {
  const [pendientes, setPendientes] = useState([])
  const [ocupado, setOcupado] = useState({ id: null, accion: '' })
  const [error, setError] = useState('')
  const statusIA = proyecto.proyecto?.statusIA
  const generando = generandoStatus(statusIA)

  useEffect(() => {
    getSugerencias(proyecto.slug).then((r) => setPendientes(r.pendientes || [])).catch(() => {})
  }, [proyecto])

  const refrescar = useRef(onCambio)
  refrescar.current = onCambio
  useEffect(() => {
    if (!generando) return
    const id = setInterval(() => { refrescar.current() }, POLL_MS)
    return () => clearInterval(id)
  }, [generando])

  // La nota con el resumen llega cuando termina la IA; el hilo de notas no
  // escucha los eventos del proyecto, así que se le avisa.
  const estabaGenerando = useRef(generando)
  useEffect(() => {
    if (estabaGenerando.current && !generando) onNotasCambio?.()
    estabaGenerando.current = generando
  }, [generando, onNotasCambio])

  async function ejecutar(id, accion, fn) {
    setOcupado({ id, accion })
    setError('')
    try {
      await fn()
      await onCambio()
    } catch (err) {
      setError(err.message)
    } finally {
      setOcupado({ id: null, accion: '' })
    }
  }

  const pedirActualizacion = () => ejecutar('status', 'generar', () => actualizarStatusIA(proyecto.slug))
  const aplicar = (s, datos) => ejecutar(s.id, datos.accion || 'aplicar', () => aplicarSugerencia(proyecto.slug, s.id, datos))
  const descartar = (s) => ejecutar(s.id, 'descartar', () => descartarSugerencia(proyecto.slug, s.id))

  const boton = puedeResolver && !generando && (
    <button className={SECUNDARIO} disabled={ocupado.id === 'status'} onClick={pedirActualizacion}>
      <RefreshCw size={14} /> Actualizar status con IA
    </button>
  )
  const avisos = (
    <>
      {generando && (
        <p className="flex items-center gap-2 text-sm text-slate-600 dark:text-ink-300">
          <FocoPensando tamano={14} /> Foco está leyendo el grupo y las tareas…
        </p>
      )}
      {!generando && statusIA?.estado === 'error' && puedeResolver && (
        <p className="text-sm text-red-600 dark:text-red-400">No se pudo actualizar el status: {statusIA.mensaje}</p>
      )}
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    </>
  )

  if (!pendientes.length) {
    if (!puedeResolver) return null
    return (
      <div className="space-y-2">
        <div className="flex justify-end">{boton}</div>
        {avisos}
      </div>
    )
  }

  return (
    <div className="bg-white dark:bg-ink-800 rounded-xl border border-slate-200 dark:border-ink-500 p-5 space-y-2">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h3 className="text-sm font-semibold text-slate-500 dark:text-ink-300 uppercase tracking-wide">Sugerencias de Foco</h3>
        {boton}
      </div>
      {avisos}
      <ul className="divide-y divide-slate-100 dark:divide-ink-600">
        {pendientes.map((s) => (
          <Sugerencia
            key={s.id}
            s={s}
            puedeResolver={puedeResolver}
            ocupado={ocupado.id === s.id ? ocupado.accion : (ocupado.id ? 'otro' : '')}
            onAplicar={aplicar}
            onDescartar={descartar}
          />
        ))}
      </ul>
    </div>
  )
}
