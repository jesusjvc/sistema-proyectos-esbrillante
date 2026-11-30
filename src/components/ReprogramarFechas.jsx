import { useState } from 'react'
import { CalendarClock } from 'lucide-react'
import { verReprogramacionFechas, reprogramarFechas } from '../data/api'
import { formatFecha } from '../data/storage'

function plural(n, uno, varios) {
  return `${n} ${n === 1 ? uno : varios}`
}

function resumenEntrega(r) {
  if (r.entregaNueva === r.entregaAntes) return null
  if (r.entregaManual) {
    return `La entrega calculada es el ${formatFecha(r.entregaNueva)}; se conserva la que se puso a mano (${formatFecha(r.entregaAntes)}).`
  }
  if (!r.entregaAntes) return `La entrega quedaría el ${formatFecha(r.entregaNueva)}.`
  const desfase = r.diasDesfase ? ` (${r.diasDesfase > 0 ? '+' : ''}${plural(r.diasDesfase, 'día hábil', 'días hábiles')})` : ''
  return `La entrega pasaría del ${formatFecha(r.entregaAntes)} al ${formatFecha(r.entregaNueva)}${desfase}.`
}

function resumenCambios(r) {
  const partes = []
  if (r.fases.length) partes.push(plural(r.fases.length, 'etapa', 'etapas'))
  if (r.tareas.length) partes.push(plural(r.tareas.length, 'tarea', 'tareas'))
  if (!partes.length) return null
  const total = r.fases.length + r.tareas.length
  return `${partes.join(' y ')} ${total === 1 ? 'cambia' : 'cambian'} de fecha.`
}

// Recalcula entrega, etapas y fechas límite con el avance real (solo admins):
// primero muestra la vista previa y nada se guarda hasta "Aplicar".
export default function ReprogramarFechas({ slug, onAplicado }) {
  const [vista, setVista] = useState(null)
  const [cargando, setCargando] = useState(false)
  const [error, setError] = useState('')

  async function abrir() {
    setCargando(true)
    setError('')
    try {
      setVista(await verReprogramacionFechas(slug))
    } catch (err) {
      setError(err.message || 'No se pudo calcular')
    } finally {
      setCargando(false)
    }
  }

  async function aplicar() {
    setCargando(true)
    setError('')
    try {
      await reprogramarFechas(slug)
      setVista(null)
      await onAplicado?.()
    } catch (err) {
      setError(err.message || 'No se pudo reprogramar')
    } finally {
      setCargando(false)
    }
  }

  function cerrar() {
    setVista(null)
    setError('')
  }

  const abierto = vista || error
  return (
    <div className="relative">
      <button
        onClick={abrir}
        disabled={cargando}
        className="flex items-center gap-1 text-[11px] text-slate-400 dark:text-ink-400 hover:text-brand-700 dark:hover:text-brand-400 disabled:opacity-60"
        title="Recalcular fechas con el avance real"
      >
        <CalendarClock size={11} />
        {cargando && !vista ? 'Calculando…' : 'Reprogramar fechas'}
      </button>
      {abierto && (
        <div className="absolute right-0 z-20 mt-1.5 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-slate-200 dark:border-ink-500 bg-white dark:bg-ink-800 shadow-lg p-3 text-sm">
          {error ? (
            <p className="text-slate-600 dark:text-ink-200">{error}</p>
          ) : !vista.hayCambios ? (
            <p className="text-slate-700 dark:text-ink-100">Las fechas ya están al día.</p>
          ) : (
            <div className="space-y-1 text-slate-700 dark:text-ink-100">
              {resumenEntrega(vista) && <p>{resumenEntrega(vista)}</p>}
              {resumenCambios(vista) && <p>{resumenCambios(vista)}</p>}
            </div>
          )}
          {vista?.fechasManuales > 0 && (
            <p className="mt-1 text-xs text-slate-500 dark:text-ink-300">
              Se respetan {plural(vista.fechasManuales, 'fecha puesta', 'fechas puestas')} a mano.
            </p>
          )}
          <div className="flex justify-end gap-2 mt-3">
            <button
              onClick={cerrar}
              className="px-2.5 py-1 rounded-md text-xs text-slate-500 dark:text-ink-300 hover:text-slate-700 dark:hover:text-ink-100"
            >
              {vista?.hayCambios ? 'Cancelar' : 'Cerrar'}
            </button>
            {vista?.hayCambios && (
              <button
                onClick={aplicar}
                disabled={cargando}
                className="px-2.5 py-1 rounded-md text-xs font-medium bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-60"
              >
                {cargando ? 'Aplicando…' : 'Aplicar'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
