import { randomUUID } from 'crypto'

// Cliente del gateway de OpenCode (plan Go por defecto). Recorre la lista de
// modelos en orden: si uno falla, prueba el siguiente.

const BASE_POR_DEFECTO = 'https://opencode.ai/inference/go'
const MODELOS_POR_DEFECTO = 'glm-5.3,glm-5.3-flash,kimi-k3'
// Los modelos con razonamiento tardan varios minutos en planes grandes; la
// generación corre en segundo plano, así que el límite puede ser holgado.
const TIEMPO_LIMITE_MS = 180_000
// El plan Go rechaza (400 MissingSessionID) peticiones sin una sesión estable
// y pide que el cliente se identifique con su propio user agent.
const USER_AGENT = 'foco-coordinador/1.0'

function llave() {
  return process.env.OPENCODE_API_KEY || process.env.ANTHROPIC_API_KEY || ''
}

export function iaConfigurada() {
  return !!llave()
}

function modelos() {
  return (process.env.IA_MODELOS || MODELOS_POR_DEFECTO).split(',').map((m) => m.trim()).filter(Boolean)
}

function tiempoLimite() {
  return Number(process.env.IA_TIEMPO_LIMITE_MS) || TIEMPO_LIMITE_MS
}

// Un modelo con razonamiento puede gastar todos los tokens pensando y no
// escribir nada: el motivo de fin (length, stop…) explica el "vacío".
function motivoVacio(fin, soloRazonamiento) {
  const partes = [fin, soloRazonamiento ? 'solo razonamiento' : ''].filter(Boolean)
  return partes.length ? `vacío (${partes.join(', ')})` : 'vacío'
}

function base() {
  return (process.env.IA_BASE_URL || BASE_POR_DEFECTO).replace(/\/+$/, '')
}

// Claude y Qwen solo se sirven por la API de Anthropic en OpenCode.
function usaAnthropic(modelo) {
  return /^(claude|qwen)/i.test(modelo)
}

function pedido(modelo, { sistema, mensajes, maxTokens }) {
  if (usaAnthropic(modelo)) {
    return {
      ruta: '/anthropic/v1/messages',
      cuerpo: { model: modelo, max_tokens: maxTokens, ...(sistema ? { system: sistema } : {}), messages: mensajes },
      leer: (json) => (json.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(''),
      vacio: (json) => motivoVacio(json.stop_reason, (json.content || []).some((c) => c.type === 'thinking')),
    }
  }
  return {
    ruta: '/openai/v1/chat/completions',
    cuerpo: { model: modelo, max_tokens: maxTokens, messages: [...(sistema ? [{ role: 'system', content: sistema }] : []), ...mensajes] },
    leer: (json) => json.choices?.[0]?.message?.content || '',
    vacio: (json) => {
      const eleccion = json.choices?.[0]
      return motivoVacio(eleccion?.finish_reason, !!(eleccion?.message?.reasoning_content || eleccion?.message?.reasoning))
    },
  }
}

async function llamar(modelo, opciones, sesion) {
  const { ruta, cuerpo, leer, vacio } = pedido(modelo, opciones)
  const control = new AbortController()
  const temporizador = setTimeout(() => control.abort(), tiempoLimite())
  try {
    const res = await fetch(`${base()}${ruta}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${llave()}`,
        'User-Agent': USER_AGENT,
        'x-opencode-session': sesion,
      },
      body: JSON.stringify(cuerpo),
      signal: control.signal,
    })
    if (!res.ok) {
      // El mensaje del proveedor dice qué rechazó; nunca incluye la llave.
      const detalle = await res.json().then((j) => j?.error?.message || j?.message || '').catch(() => '')
      return { codigo: detalle ? `${res.status} ${String(detalle).slice(0, 120)}` : String(res.status) }
    }
    const json = await res.json().catch(() => ({}))
    const texto = String(leer(json) || '').trim()
    return texto ? { texto } : { codigo: vacio(json) }
  } catch (err) {
    return { codigo: err.name === 'AbortError' ? 'tiempo agotado' : 'sin conexión' }
  } finally {
    clearTimeout(temporizador)
  }
}

// `validar(texto)` permite descartar una respuesta que llegó pero no sirve
// (p. ej. JSON roto) y probar con el siguiente modelo en vez de rendirse.
export async function generarTexto({ sistema, mensajes, maxTokens = 8000, validar }) {
  if (!iaConfigurada()) {
    const error = new Error('La IA no está configurada en el servidor')
    error.status = 503
    throw error
  }
  const fallas = []
  const sesion = randomUUID()
  for (const modelo of modelos()) {
    const resultado = await llamar(modelo, { sistema, mensajes, maxTokens }, sesion)
    if (resultado.texto && (!validar || validar(resultado.texto))) return { texto: resultado.texto, modelo }
    if (resultado.texto) {
      // Sin la llave ni datos sensibles: es el texto del plan que propuso el modelo.
      console.error(`IA ${modelo}: respuesta inválida (${resultado.texto.length} caracteres): ${resultado.texto.slice(0, 300).replace(/\s+/g, ' ')}`)
    }
    fallas.push(`${modelo}: ${resultado.texto ? 'respuesta inválida' : resultado.codigo}`)
  }
  const error = new Error(`La IA no respondió (${fallas.join(', ')})`)
  error.status = 502
  throw error
}
