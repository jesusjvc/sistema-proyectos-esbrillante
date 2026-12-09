import { Lightbulb } from 'lucide-react'

const AUTOR_IA = 'Foco (IA)'
const TITULOS = ['Dónde estamos', 'En qué se trabaja', 'Pendiente del cliente', 'Siguiente paso']

// El informe más reciente de la IA, arriba del Status, para saber en un
// vistazo dónde se quedó el proyecto. Sin informe no se muestra nada.
export default function InformeFoco({ notas }) {
  const informe = (notas || [])
    .filter((n) => n.autor === AUTOR_IA)
    .reduce((a, b) => (!a || new Date(b.creadoEn) > new Date(a.creadoEn) ? b : a), null)
  if (!informe) return null

  const bloques = informe.texto.split(/\n{2,}/).map((bloque) => {
    const [primera, ...resto] = bloque.split('\n')
    return TITULOS.includes(primera.trim()) ? { titulo: primera.trim(), cuerpo: resto.join('\n') } : { titulo: null, cuerpo: bloque }
  })
  const fecha = new Date(informe.creadoEn).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <div className="bg-white dark:bg-ink-800 rounded-xl border border-slate-200 dark:border-ink-500 p-5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-700 dark:text-ink-100">
          <Lightbulb size={15} className="text-brand-500" /> Informe de Foco
        </h3>
        <span className="text-xs text-slate-400 dark:text-ink-400">{fecha}</span>
      </div>
      {bloques.map((b, i) => (
        <div key={i}>
          {b.titulo && <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-ink-300 mb-0.5">{b.titulo}</p>}
          <p className="text-sm text-slate-700 dark:text-ink-200 whitespace-pre-line">{b.cuerpo}</p>
        </div>
      ))}
    </div>
  )
}
