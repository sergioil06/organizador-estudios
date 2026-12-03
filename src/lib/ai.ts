/**
 * IA con Gemini (Google). La clave se guarda solo en tus dispositivos (y en tu copia de Drive).
 * Todas las llamadas salen directamente de tu navegador a Google: no hay servidores intermedios.
 */
import { db, type FileKind, type Subject } from '../db'
import type { Classification } from './classify'
import { today } from './dates'

export const DEFAULT_MODEL = 'gemini-flash-latest'
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models'

export async function getAiSettings(): Promise<{ key: string; model: string }> {
  const [k, m] = await Promise.all([db.settings.get('geminiKey'), db.settings.get('geminiModel')])
  return { key: (k?.value as string) ?? '', model: (m?.value as string) || DEFAULT_MODEL }
}

export async function aiAvailable(): Promise<boolean> {
  if (!navigator.onLine) return false
  return !!(await getAiSettings()).key
}

type Part = { text: string } | { inlineData: { mimeType: string; data: string } }
export interface ChatTurn {
  role: 'user' | 'model'
  text: string
}

export class AiError extends Error {}

type CallOpts = { system?: string; schema?: object; temperature?: number; deadline?: number; onWait?: (msg: string) => void }
/** Esperas entre vueltas completas a todos los modelos cuando Google está saturado. */
const ROUND_WAITS = [10_000, 30_000]

/**
 * Límites de tiempo. La respuesta llega en streaming, así que el límite importante es el de
 * "sin noticias de Google": mientras la IA vaya escribiendo, se espera.
 */
const IDLE_MS = 100_000
export const AI_DEADLINE_MS = 360_000
const TOO_LATE = 'Google no respondió a tiempo. Prueba con un tema concreto (menos apuntes de golpe) o en un rato.'
/** Modelos de reserva del plan gratuito, cada uno con su propia cuota. */
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite']

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Registro de las últimas llamadas a la IA (solo en este dispositivo), visible en Ajustes para diagnosticar. */
export interface AiLogEntry {
  at: number
  model: string
  status: number
  ms: number
  chars: number
  finish?: string
  note?: string
}
const LOG_KEY = 'ai-log'
export function aiLog(): AiLogEntry[] {
  try {
    return JSON.parse(localStorage.getItem(LOG_KEY) ?? '[]') as AiLogEntry[]
  } catch {
    return []
  }
}
function logAi(e: AiLogEntry) {
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify([e, ...aiLog()].slice(0, 8)))
  } catch {
    /* sin almacenamiento: no pasa nada */
  }
}

/** Mensaje de error de Google (si lo hay) para enseñarlo tal cual. */
function googleMessage(detail: string): string {
  try {
    return (JSON.parse(detail)?.error?.message as string) ?? ''
  } catch {
    return detail.slice(0, 200)
  }
}

type GeminiChunk = {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]
  promptFeedback?: { blockReason?: string }
  error?: { message?: string }
}

interface StreamResult {
  ok: boolean
  status: number
  detail: string
  text: string
  finishReason: string
  blockReason: string
}

/**
 * Una petición en streaming (SSE). Antes se esperaba la respuesta entera de golpe y, con muchos
 * apuntes, Google tardaba más que el límite y se perdía todo. Ahora el temporizador se reinicia con
 * cada trozo que llega, y "pensar" está limitado para que empiece a escribir antes.
 */
async function streamOnce(model: string, key: string, body: Record<string, unknown>, deadline: number): Promise<StreamResult> {
  const ctrl = new AbortController()
  let idle: ReturnType<typeof setTimeout> | undefined
  const kick = () => {
    clearTimeout(idle)
    idle = setTimeout(() => ctrl.abort(), Math.max(1_000, Math.min(IDLE_MS, deadline - Date.now())))
  }
  kick()
  try {
    const res = await fetch(`${ENDPOINT}/${model}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok || !res.body) {
      return { ok: false, status: res.status, detail: await res.text().catch(() => ''), text: '', finishReason: '', blockReason: '' }
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let text = ''
    let finishReason = ''
    let blockReason = ''
    const handle = (line: string) => {
      if (!line.startsWith('data:')) return
      const data = line.slice(5).trim()
      if (!data) return
      let c: GeminiChunk
      try {
        c = JSON.parse(data)
      } catch {
        return
      }
      if (c.error?.message) throw new AiError(`La IA falló a mitad de la respuesta (Google: ${c.error.message})`)
      const cand = c.candidates?.[0]
      text += cand?.content?.parts?.filter((p) => !p.thought).map((p) => p.text ?? '').join('') ?? ''
      if (cand?.finishReason) finishReason = cand.finishReason
      if (c.promptFeedback?.blockReason) blockReason = c.promptFeedback.blockReason
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      kick()
      buf += dec.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        handle(buf.slice(0, nl).replace(/\r$/, ''))
        buf = buf.slice(nl + 1)
      }
    }
    handle(buf.trim())
    return { ok: true, status: res.status, detail: '', text, finishReason, blockReason }
  } catch (err) {
    if (err instanceof AiError) throw err
    if (ctrl.signal.aborted) throw new AiError(TOO_LATE)
    throw new AiError(`No se pudo contactar con la IA (${err instanceof Error ? err.message : 'error de red'}).`)
  } finally {
    clearTimeout(idle)
  }
}

async function call(contents: { role: string; parts: Part[] }[], opts: CallOpts = {}): Promise<string> {
  const { key, model } = await getAiSettings()
  if (!key) throw new AiError('Falta la clave de la IA. Añádela en Ajustes.')
  if (!navigator.onLine) throw new AiError('Sin conexión: la IA necesita internet.')
  const generationConfig: Record<string, unknown> = {
    temperature: opts.temperature ?? 0.4,
    maxOutputTokens: 16_384,
    // Sin esto, el modelo puede "pensar" minutos sobre todos los apuntes antes de escribir nada.
    thinkingConfig: { thinkingBudget: 512 },
    ...(opts.schema ? { responseMimeType: 'application/json', responseSchema: opts.schema } : {}),
  }
  const body: Record<string, unknown> = { contents, generationConfig }
  if (opts.system) body.systemInstruction = { parts: [{ text: opts.system }] }

  // Si el modelo elegido está saturado (5xx, "high demand") o sin cuota (429, que en el plan gratis es
  // por modelo), se prueba con los siguientes, que tienen su propia cuota gratuita. Si TODOS están
  // saturados, se espera un poco y se da otra vuelta: los picos de demanda de Google suelen durar poco.
  let models = [...new Set([model, ...FALLBACK_MODELS])]
  const deadline = opts.deadline ?? Date.now() + AI_DEADLINE_MS
  let r: StreamResult | null = null
  let lastModel = model
  const seen: number[] = []
  outer: for (let round = 0; round < ROUND_WAITS.length + 1; round++) {
    if (round > 0) {
      const pause = ROUND_WAITS[round - 1]
      if (deadline - Date.now() < pause + 20_000) break
      opts.onWait?.(`Google está saturado; reintento en ${Math.round(pause / 1000)} s (intento ${round + 1} de ${ROUND_WAITS.length + 1})…`)
      await wait(pause)
      opts.onWait?.('')
    }
    const gone: string[] = []
    for (const m of models) {
      lastModel = m
      for (let attempt = 0; attempt < 2; attempt++) {
        if (deadline - Date.now() < 5_000) throw new AiError(TOO_LATE)
        const started = Date.now()
        try {
          r = await streamOnce(m, key, body, deadline)
        } catch (err) {
          logAi({ at: started, model: m, status: 0, ms: Date.now() - started, chars: 0, note: err instanceof Error ? err.message : String(err) })
          throw err
        }
        logAi({ at: started, model: m, status: r.status, ms: Date.now() - started, chars: r.text.length, finish: r.finishReason || r.blockReason || undefined, note: r.ok ? undefined : googleMessage(r.detail).slice(0, 200) })
        if (r.ok) break outer
        seen.push(r.status)
        console.warn(`Gemini ${m} respondió ${r.status}`, r.detail)
        // Modelos que no admiten limitar el pensamiento: se repite sin esa opción.
        if (r.status === 400 && /thinking/i.test(r.detail) && 'thinkingConfig' in generationConfig) {
          delete generationConfig.thinkingConfig
          continue
        }
        if (r.status === 404) {
          gone.push(m) // este modelo ya no existe: no se vuelve a probar
          break
        }
        if (r.status === 429) break // siguiente modelo
        if (![500, 502, 503, 504].includes(r.status)) break outer // error de la petición: no sirve cambiar de modelo
        if (Date.now() - started > 25_000) break outer // un error lento no se arregla repitiendo
        if (attempt === 0) await wait(1500)
      }
    }
    models = models.filter((m) => !gone.includes(m))
    if (models.length === 0) break
  }
  if (!r || !r.ok) {
    const status = r?.status ?? 0
    const detail = r?.detail ?? ''
    const msg = googleMessage(detail)
    const why = ` (${lastModel}, error ${status}${msg ? `: ${msg.slice(0, 160)}` : ''})`
    if (status === 400 && /API key/i.test(detail)) throw new AiError('La clave de la IA no es válida. Revísala en Ajustes.')
    if (status === 400 && /token|too large|exceeds|size/i.test(msg)) throw new AiError(`Hay demasiado material de golpe para la IA. Elige un tema concreto.${why}`)
    if (seen.length && seen.every((x) => x === 429 || x === 404)) throw new AiError(`Has gastado el límite gratuito de la IA por ahora (se reinicia cada minuto y del todo a las 9:00). Prueba en un rato o con un tema concreto.${why}`)
    if (status === 504) throw new AiError(`Google ha tardado demasiado con tanto material. Prueba con un tema más pequeño.${why}`)
    if (status === 503 || status === 500 || status === 502 || (seen.some((x) => x >= 500) && seen.every((x) => x >= 500 || x === 429 || x === 404)))
      throw new AiError(`Los servidores gratuitos de Gemini están saturados ahora mismo (Google dice «high demand»). Suele pasarse en unos minutos: vuelve a intentarlo luego. (${lastModel}, error ${status})`)
    throw new AiError(`La IA respondió con un error${why}`)
  }
  const { text, finishReason: reason, blockReason } = r
  if (!text.trim()) {
    if (blockReason) throw new AiError('La IA bloqueó la petición por sus filtros. Prueba con otro tema.')
    if (reason === 'RECITATION') throw new AiError('RECITATION')
    if (reason === 'SAFETY' || reason === 'PROHIBITED_CONTENT') throw new AiError('La IA bloqueó la respuesta por sus filtros. Prueba con otro tema.')
    if (reason === 'MAX_TOKENS') throw new AiError('La respuesta de la IA se cortó. Prueba con un tema concreto en vez de toda la asignatura.')
    throw new AiError(`La IA no devolvió respuesta (${lastModel}${reason ? `, ${reason}` : ''}). Prueba otra vez.`)
  }
  // En un resumen, un corte por RECITATION a mitad deja texto útil: se devuelve lo que haya.
  if (reason === 'RECITATION' && opts.schema) throw new AiError('RECITATION')
  if (reason === 'MAX_TOKENS' && opts.schema) throw new AiError('La respuesta de la IA se cortó. Prueba con un tema concreto en vez de toda la asignatura.')
  return text
}

/**
 * Gemini corta la respuesta ("RECITATION") cuando copia trozos literales del material,
 * algo frecuente con definiciones y teoremas. Se reintenta pidiéndole que lo redacte con sus palabras.
 */
async function ask(parts: Part[], opts: CallOpts = {}) {
  opts = { ...opts, deadline: opts.deadline ?? Date.now() + AI_DEADLINE_MS }
  try {
    return await call([{ role: 'user', parts }], opts)
  } catch (err) {
    if (!(err instanceof AiError) || err.message !== 'RECITATION') throw err
  }
  try {
    const reword: Part = { text: 'IMPORTANTE: no copies frases literales del material; redacta todo con tus propias palabras (las fórmulas sí pueden ser iguales).' }
    return await call([{ role: 'user', parts: [...parts, reword] }], { ...opts, temperature: Math.max(opts.temperature ?? 0.4, 0.9) })
  } catch (err) {
    if (err instanceof AiError && err.message === 'RECITATION') throw new AiError('La IA se negó porque copiaba texto literal del material. Prueba con un tema concreto.')
    throw err
  }
}

/** Lee el JSON de la respuesta aunque venga con ```json o con texto alrededor. */
export function parseJSON<T>(raw: string): T {
  const clean = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  try {
    return JSON.parse(clean) as T
  } catch {
    const start = clean.search(/[[{]/)
    const end = Math.max(clean.lastIndexOf(']'), clean.lastIndexOf('}'))
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(clean.slice(start, end + 1)) as T
      } catch {
        /* sigue abajo */
      }
    }
    console.warn('JSON de la IA no válido', raw)
    throw new AiError('La IA devolvió una respuesta incompleta. Prueba otra vez o con un tema concreto.')
  }
}

async function askJSON<T>(parts: Part[], schema: object, system?: string, temperature?: number, onWait?: (msg: string) => void): Promise<T> {
  const raw = await ask(parts, { schema, system, temperature, onWait })
  return parseJSON<T>(raw)
}

/** Algunas respuestas llegan envueltas en un objeto ({ cards: [...] }); devuelve siempre la lista. */
function asList<T>(v: unknown, key: string): T[] {
  if (Array.isArray(v)) return v as T[]
  const inner = (v as Record<string, unknown>)?.[key]
  if (Array.isArray(inner)) return inner as T[]
  const any = v && typeof v === 'object' ? Object.values(v).find(Array.isArray) : undefined
  return (any as T[]) ?? []
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
    r.onerror = () => reject(r.error)
    r.readAsDataURL(blob)
  })
}

const INLINE_TYPES = /^(image\/(png|jpe?g|webp|heic|heif)|application\/pdf|audio\/|video\/)/
const MAX_INLINE = 18 * 1024 * 1024
/** Lo que cabe en una petición a Gemini (20 MB en total, y base64 ocupa un 33 % más). */
const INLINE_BUDGET = 4 * 1024 * 1024

/** Convierte un archivo en partes que la IA puede leer (el propio archivo si es imagen/PDF/audio, o su texto). */
/** Texto real (sin las marcas "[pág. N]" que salen de los PDF escaneados o escritos a mano). */
export function usefulText(text?: string): string {
  return (text ?? '').replace(/\[pág\. \d+\]/g, '').trim()
}

export async function fileParts(blob: Blob, mime: string, text: string, limit = 60_000): Promise<Part[]> {
  const real = usefulText(text)
  if (INLINE_TYPES.test(mime) && blob.size <= MAX_INLINE && (!real || mime !== 'application/pdf' || real.length < 200)) {
    return [{ inlineData: { mimeType: mime, data: await blobToBase64(blob) } }]
  }
  return text ? [{ text: text.slice(0, limit) }] : []
}

const SYSTEM =
  'Eres el asistente de estudio de Sergio, estudiante de 1º de Ingeniería Informática en Tecnologías de la Información (Universidad de Oviedo). Responde siempre en español de España, claro y conciso.'

const KINDS: FileKind[] = ['apuntes', 'diapositivas', 'ejercicios', 'examen', 'solucion', 'bibliografia', 'otro']

export async function aiClassify(file: File, text: string, subjects: Subject[]): Promise<Classification | null> {
  const active = subjects.filter((s) => s.status === 'active' || s.status === 'upcoming')
  const parts = await fileParts(file, file.type, text, 20_000)
  if (parts.length === 0) return null
  const list = active.map((s) => `- id=${s.id} · ${s.name}${s.topics.length ? ` (temas: ${s.topics.join('; ')})` : ''}`).join('\n')
  const prompt = `Clasifica este material de estudio. Archivo: "${file.name}". Hoy es ${today()}.
Asignaturas posibles:
${list}

Devuelve:
- subjectId: el id de la asignatura (o vacío si no encaja con ninguna)
- topic: el tema, con formato "Tema N · nombre corto" si se puede deducir
- kind: uno de ${KINDS.join(', ')}
- date: fecha del material (YYYY-MM-DD) si aparece; si no, vacío
- tags: 2-4 etiquetas cortas en minúscula
- summary: una frase de qué es
- text: si es una imagen o apuntes a mano, transcribe TODO el texto legible (las fórmulas en LaTeX); si ya es texto, déjalo vacío
- confident: true si estás seguro de asignatura y tipo
- question: si NO estás seguro, una pregunta corta para Sergio (ej. "¿Esto es de Cálculo, tema 3? ¿Son apuntes o ejercicios?")
- options: 2-4 respuestas rápidas a esa pregunta, cada una con label y los campos que fija (subjectId, kind, topic)`
  const schema = {
    type: 'OBJECT',
    properties: {
      subjectId: { type: 'STRING' },
      topic: { type: 'STRING' },
      kind: { type: 'STRING', enum: KINDS },
      date: { type: 'STRING' },
      tags: { type: 'ARRAY', items: { type: 'STRING' } },
      summary: { type: 'STRING' },
      text: { type: 'STRING' },
      confident: { type: 'BOOLEAN' },
      question: { type: 'STRING' },
      options: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { label: { type: 'STRING' }, subjectId: { type: 'STRING' }, kind: { type: 'STRING', enum: KINDS }, topic: { type: 'STRING' } },
          required: ['label'],
        },
      },
    },
    required: ['kind', 'confident'],
  }
  const r = await askJSON<Classification & { confident: boolean }>([...parts, { text: prompt }], schema, SYSTEM, 0.2)
  const valid = (id?: string) => (id && subjects.some((s) => s.id === id) ? id : undefined)
  return {
    subjectId: valid(r.subjectId),
    topic: r.topic || undefined,
    kind: KINDS.includes(r.kind) ? r.kind : 'otro',
    date: /^\d{4}-\d{2}-\d{2}$/.test(r.date ?? '') ? r.date : undefined,
    tags: r.tags,
    summary: r.summary,
    text: r.text ? `${text ? `${text}\n` : ''}${r.text}` : undefined,
    question: r.confident ? undefined : r.question,
    options: r.confident ? undefined : r.options?.map((o) => ({ ...o, subjectId: valid(o.subjectId) })),
  }
}

/** Material de una asignatura (o de un tema) para darle contexto a la IA. Nunca tarda más de 30 s. */
export async function subjectContext(subjectId: string, topic?: string, limit = 150_000): Promise<{ text: string; sources: string[]; files: Part[] }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AiError('No se pudieron leer tus apuntes de este tema (tardaba demasiado). Prueba otra vez o con otro tema.')), 30_000)
  })
  try {
    return await Promise.race([readSubjectContext(subjectId, topic, limit), late])
  } finally {
    clearTimeout(timer)
  }
}

async function readSubjectContext(subjectId: string, topic?: string, limit = 400_000): Promise<{ text: string; sources: string[]; files: Part[] }> {
  const [files, notes] = await Promise.all([db.files.where('subjectId').equals(subjectId).toArray(), db.notes.where('subjectId').equals(subjectId).toArray()])
  const match = (t?: string) => !topic || (t ?? '').toLowerCase() === topic.toLowerCase()
  const chunks: string[] = []
  const sources: string[] = []
  let size = 0
  for (const n of notes.filter((n) => match(n.topic))) {
    const c = `### Nota: ${n.title || 'Sin título'}${n.topic ? ` (${n.topic})` : ''}\n${n.body}`
    if (size + c.length > limit) break
    chunks.push(c)
    sources.push(`Nota «${n.title || 'Sin título'}»`)
    size += c.length
  }
  const mine = files.filter((f) => match(f.topic))
  for (const f of mine.filter((f) => usefulText(f.text).length >= 80)) {
    const c = `### Archivo: ${f.name}${f.topic ? ` (${f.topic})` : ''} [${f.kind}]\n${f.text}`
    if (size + c.length > limit) break
    chunks.push(c)
    sources.push(`Archivo «${f.name}»`)
    size += c.length
  }
  // Apuntes a mano o escaneados (sin texto legible): se le pasa el propio archivo a la IA para que lo lea.
  const inline: Part[] = []
  let bytes = 0
  for (const f of mine.filter((f) => usefulText(f.text).length < 80 && f.blob && INLINE_TYPES.test(f.mime) && !/^(audio|video)\//.test(f.mime))) {
    const b = f.blob as Blob
    if (bytes + b.size > INLINE_BUDGET) continue
    inline.push({ text: `### Archivo: ${f.name}${f.topic ? ` (${f.topic})` : ''} [${f.kind}]` }, { inlineData: { mimeType: f.mime, data: await blobToBase64(b) } })
    sources.push(`Archivo «${f.name}»`)
    bytes += b.size
  }
  return { text: chunks.join('\n\n'), sources, files: inline }
}

export async function aiSummary(subject: Subject, material: string, style: 'resumen' | 'esquema', files: Part[] = []): Promise<string> {
  const prompt =
    style === 'resumen'
      ? `Haz un resumen de estudio en markdown del siguiente material de ${subject.name}. Da MUCHA importancia a la teoría: definiciones, teoremas (con sus hipótesis) y propiedades, cada una destacada. Usa LaTeX entre $...$ para fórmulas. Termina con "Lo que no puede faltar en el examen" (5-8 puntos).`
      : `Haz un esquema jerárquico en markdown (listas anidadas, muy breve en cada punto) del siguiente material de ${subject.name}. Marca con **negrita** definiciones y teoremas. Usa LaTeX entre $...$ para fórmulas.`
  return ask([...files, { text: `${prompt} Redáctalo con tus propias palabras.\n\nMATERIAL:\n${material}` }], { system: SYSTEM })
}

export interface GenCard {
  front: string
  back: string
}

export async function aiFlashcards(subject: Subject, material: string, n = 15, files: Part[] = []): Promise<GenCard[]> {
  const prompt = `Crea ${n} flashcards de ${subject.name} a partir del material${files.length ? ' (incluidos los archivos adjuntos)' : ''}. Redáctalas con tus propias palabras, sin copiar frases literales. Prioriza la TEORÍA: definiciones enunciados de teoremas con sus hipótesis, propiedades y condiciones; incluye unas pocas de procedimiento ("¿cómo se calcula…?"). Anverso: pregunta corta. Reverso: respuesta precisa y breve. Fórmulas en LaTeX entre $...$.\n\nMATERIAL:\n${material}`
  const schema = {
    type: 'OBJECT',
    properties: { cards: { type: 'ARRAY', items: { type: 'OBJECT', properties: { front: { type: 'STRING' }, back: { type: 'STRING' } }, required: ['front', 'back'] } } },
    required: ['cards'],
  }
  const r = await askJSON<unknown>([...files, { text: prompt }], schema, SYSTEM, 0.5)
  const cards = asList<GenCard>(r, 'cards').filter((c) => c?.front?.trim() && c?.back?.trim())
  if (cards.length === 0) throw new AiError('La IA no sacó ninguna tarjeta de ese material. Prueba con otro tema o sube apuntes con más contenido.')
  return cards
}

export interface QuizQuestion {
  question: string
  options: string[]
  answer: number
  explanation: string
}

export async function aiQuiz(subject: Subject, material: string, n = 8, examStyle?: string, files: Part[] = []): Promise<QuizQuestion[]> {
  const prompt = `Crea un test tipo examen de ${n} preguntas de ${subject.name}, redactadas con tus propias palabras, con 4 opciones cada una (una sola correcta). Mezcla teoría (definiciones, teoremas, condiciones) y aplicación. "answer" es el índice (0-3) de la correcta; "explanation" explica por qué en 1-2 frases. Fórmulas en LaTeX entre $...$.${examStyle ? `\nImita el estilo de estos exámenes antiguos:\n${examStyle.slice(0, 30_000)}` : ''}\n\nMATERIAL:\n${material}`
  const schema = {
    type: 'OBJECT',
    properties: {
      questions: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { question: { type: 'STRING' }, options: { type: 'ARRAY', items: { type: 'STRING' } }, answer: { type: 'INTEGER' }, explanation: { type: 'STRING' } },
          required: ['question', 'options', 'answer', 'explanation'],
        },
      },
    },
    required: ['questions'],
  }
  const r = await askJSON<unknown>([...files, { text: prompt }], schema, SYSTEM, 0.6)
  const qs = asList<QuizQuestion>(r, 'questions').filter((q) => q?.question && Array.isArray(q.options) && q.options.length >= 2)
  if (qs.length === 0) throw new AiError('La IA no sacó preguntas de ese material. Prueba con otro tema.')
  return qs
}

export async function aiChat(subject: Subject, material: string, history: ChatTurn[], question: string): Promise<string> {
  const system = `${SYSTEM}
Respondes dudas de ${subject.name} usando SOBRE TODO los apuntes de Sergio que tienes abajo. Cuando uses algo de ellos, cita la fuente entre corchetes, por ejemplo [Archivo «Tema 3.pdf», pág. 4] o [Nota «Subespacios»]. Si los apuntes no cubren la duda, dilo y responde con tu conocimiento general avisándolo. Explica paso a paso, con LaTeX entre $...$ para fórmulas. No hagas los ejercicios evaluables por él: guía y explica.

APUNTES DE SERGIO:
${material || '(todavía no hay apuntes con texto en esta asignatura)'}`
  const contents = [...history.map((t) => ({ role: t.role, parts: [{ text: t.text }] as Part[] })), { role: 'user', parts: [{ text: question }] as Part[] }]
  return call(contents, { system, temperature: 0.4 })
}

export interface ChatNoteDecision {
  /** true si la duda es de teoría o de cómo se resuelve un tipo/caso de ejercicio. */
  save: boolean
  /** Id de una nota existente que ya cubre lo mismo (entonces no se guarda otra). */
  duplicateOf?: string
  title: string
  topic?: string
  body: string
}

/**
 * Decide si una duda del chat merece quedarse como nota y, si ya hay una nota que dice lo mismo,
 * cuál es. Así preguntar dos veces lo mismo no llena las notas de copias.
 */
export async function aiChatNote(args: {
  subject: Subject
  question: string
  answer: string
  existing: { id: string; title: string; topic?: string; questions: string[]; preview: string }[]
}): Promise<ChatNoteDecision> {
  const list = args.existing.length
    ? args.existing
        .map((n) => `- id=${n.id} · «${n.title}»${n.topic ? ` (${n.topic})` : ''}\n  preguntas: ${n.questions.slice(-3).join(' | ') || '—'}\n  empieza: ${n.preview}`)
        .join('\n')
    : '(ninguna todavía)'
  const prompt = `Sergio ha hecho esta pregunta en el chat de dudas de ${args.subject.name} y la IA le ha respondido.

PREGUNTA:
${args.question}

RESPUESTA:
${args.answer}

Temas de la asignatura: ${args.subject.topics.join('; ') || '(sin temas definidos)'}

NOTAS DE DUDAS QUE YA TIENE GUARDADAS:
${list}

Decide:
1. save: true si la pregunta es sobre TEORÍA (concepto, definición, teorema, propiedad, demostración, por qué algo funciona) o sobre CÓMO SE RESUELVE un tipo de ejercicio o un caso concreto (método, pasos, "¿siempre se hace así?", truco, error típico). false si es un saludo, algo de organización/fechas/exámenes, una petición de hacer un ejercicio evaluable, una pregunta de seguimiento sin contenido propio ("vale", "¿y eso?", "gracias") o la respuesta no aporta nada que estudiar.
2. duplicateOf: si save es true y alguna de las notas guardadas YA explica lo mismo (mismo concepto o mismo método, aunque la pregunta esté escrita de otra forma), pon su id exacto. Si trata algo distinto (otro concepto u otro tipo de ejercicio), déjalo vacío. Ante la duda entre "igual" y "parecido pero distinto", es duplicado solo si leer la nota vieja ya resolvería la nueva pregunta.
3. title: título corto y buscable (máx. 60 caracteres), p. ej. "Subespacio vectorial: condiciones" o "Integrales impropias: criterio de comparación".
4. topic: el tema de la lista de temas al que pertenece, copiado EXACTAMENTE; vacío si no encaja en ninguno.
5. body: la nota en markdown, autocontenida, para estudiar después: explicación limpia y ordenada (pasos numerados si es un método, ejemplo breve si ayuda), fórmulas en LaTeX entre $...$, conserva las citas a apuntes [Archivo «…», pág. N]. Sin saludos ni frases de chat ("¡Buena pregunta!", "¿Quieres que…?"). No repitas la pregunta.`
  const schema = {
    type: 'OBJECT',
    properties: {
      save: { type: 'BOOLEAN' },
      duplicateOf: { type: 'STRING' },
      title: { type: 'STRING' },
      topic: { type: 'STRING' },
      body: { type: 'STRING' },
    },
    required: ['save', 'title', 'body'],
  }
  const r = await askJSON<Partial<ChatNoteDecision>>([{ text: prompt }], schema, SYSTEM, 0.2)
  const ids = new Set(args.existing.map((n) => n.id))
  const topic = args.subject.topics.find((t) => t === r?.topic?.trim())
  return {
    save: r?.save === true,
    duplicateOf: r?.duplicateOf && ids.has(r.duplicateOf.trim()) ? r.duplicateOf.trim() : undefined,
    title: (r?.title ?? '').trim().slice(0, 80),
    topic,
    body: (r?.body ?? '').trim(),
  }
}

export interface PlanDay {
  date: string
  /** Conceptos que hay que entender ese día. */
  concepts?: string[]
  /** "Al final del día tienes que ser capaz de…" */
  goals?: string[]
  items: { topic: string; activity: string; minutes: number; steps?: string[]; exercises?: string[] }[]
}

/** Ejercicio de la app que la IA puede mandar hacer, con una referencia corta (E1, E2…) para no inventarse ids. */
export interface PlanExercise {
  ref: string
  topic?: string
  folder: string
  title: string
  status: string
}

export async function aiStudyPlan(args: {
  subject: Subject
  examDate: string
  topics: string[]
  startDate: string
  availability: { date: string; freeMinutes: number }[]
  notes?: string
  exercises: PlanExercise[]
  /** Extracto de los apuntes, para que los conceptos y objetivos sean los de verdad. */
  material?: string
}): Promise<PlanDay[]> {
  const exList = args.exercises.length
    ? args.exercises.map((e) => `${e.ref} · ${e.topic ?? 'Sin tema'} › ${e.folder} › ${e.title}${e.status !== 'pendiente' ? ` (${e.status === 'hecho' ? 'ya hecho' : 'marcado para repasar'})` : ''}`).join('\n')
    : '(no hay ejercicios guardados en la app)'
  const prompt = `Prepara a Sergio para el examen de ${args.subject.name} del ${args.examDate} con un plan MUY CONCRETO día a día.
Temas que entran: ${args.topics.join('; ')}.
Días disponibles y minutos libres de cada día (ya descontadas las clases):
${args.availability.map((a) => `${a.date}: ${a.freeMinutes} min`).join('\n')}
${args.notes ? `Preferencias / situación de Sergio: ${args.notes}` : ''}

EJERCICIOS QUE TIENE EN LA APP (referencia · tema › tipo › título):
${exList}

Reglas del reparto:
- Reparte los temas entre los días (más tiempo a los temas largos o difíciles); en cada tema PRIMERO teoría y DESPUÉS ejercicios. A Sergio le cuesta darle importancia a la teoría: no la recortes.
- Reserva los 2 últimos días para repaso general y un examen antiguo/simulacro cronometrado; deja algún hueco libre; no superes los minutos libres de cada día; bloques de 25-50 min.
Cada día debe decir exactamente QUÉ hacer, nada genérico:
- concepts: 2-5 conceptos concretos que tiene que ENTENDER ese día (ej. "Qué significa que un sistema sea compatible indeterminado y cómo se ve en el rango", "Por qué la integral impropia de 1/x^p converge solo si p>1"). Sácalos de los apuntes si están.
- goals: 2-4 objetivos comprobables que empiecen por un verbo, completando "Al final del día tienes que ser capaz de…" (ej. "Enunciar el teorema de Rouché-Frobenius con sus hipótesis", "Discutir un sistema 3x3 con un parámetro sin mirar apuntes", "Calcular el área entre dos curvas planteando bien los límites").
- items: los bloques del día. activity corta (ej. "Teoría: teorema de Rouché-Frobenius", "Ejercicios: sistemas con parámetro"). steps: 2-4 pasos concretos (qué leer, qué demostrar o escribir de memoria, qué apartados hacer, qué comprobar). exercises: en los bloques de ejercicios, las referencias (E1, E7…) de los ejercicios de la lista de arriba que tiene que hacer, priorizando los pendientes y los de "repasar", sin repetir uno en dos días salvo en el repaso final; no inventes referencias. Si no hay ejercicios de ese tema en la lista, di en steps qué tipo de ejercicio buscar (ej. "3 ejercicios de la hoja del tema 4 de discutir sistemas").
- Usa LaTeX entre $...$ si pones fórmulas. Sé breve en cada frase.
${args.material ? `\nEXTRACTO DE LOS APUNTES DE SERGIO (para sacar los conceptos y objetivos reales):\n${args.material}` : ''}`
  const str = { type: 'STRING' }
  const list = { type: 'ARRAY', items: str }
  const schema = {
    type: 'OBJECT',
    properties: {
      days: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            date: str,
            concepts: list,
            goals: list,
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: { topic: str, activity: str, minutes: { type: 'INTEGER' }, steps: list, exercises: list },
                required: ['topic', 'activity', 'minutes'],
              },
            },
          },
          required: ['date', 'goals', 'items'],
        },
      },
    },
    required: ['days'],
  }
  const r = await askJSON<unknown>([{ text: prompt }], schema, SYSTEM, 0.3)
  return asList<PlanDay>(r, 'days').filter((d) => d?.date && Array.isArray(d.items))
}

export interface GenCheckQuestion {
  kind: 'teoria' | 'test' | 'ejercicio'
  question: string
  options?: string[]
  correct?: number
  answer: string
  goal?: string
}

/**
 * Prueba de autoevaluación de un día del plan: comprueba si Sergio ha conseguido los objetivos de ese día.
 * Mezcla preguntas de teoría (respuesta abierta), de test y ejercicios nuevos parecidos a los del día.
 */
export async function aiDayCheck(args: {
  subject: Subject
  goals: string[]
  concepts: string[]
  blocks: string[]
  /** Ejercicios que hizo ese día (enunciado y, si hay, resolución), para poner otros parecidos. */
  exercises: { title: string; statement: string; solution?: string }[]
  material: string
  files?: Part[]
  examStyle?: string
  onWait?: (msg: string) => void
}): Promise<GenCheckQuestion[]> {
  const prompt = `Haz la PRUEBA DE FINAL DEL DÍA de ${args.subject.name} para que Sergio compruebe si ha conseguido lo de hoy. Redáctala con tus propias palabras.
Objetivos de hoy ("tienes que ser capaz de…"):
${args.goals.map((g) => `- ${g}`).join('\n') || '- (sin objetivos explícitos: usa los bloques)'}
Conceptos que tenía que entender:
${args.concepts.map((c) => `- ${c}`).join('\n') || '- (ninguno explícito)'}
Lo que ha trabajado hoy:
${args.blocks.map((b) => `- ${b}`).join('\n')}
${args.exercises.length ? `\nEjercicios que ha hecho hoy (pon otros PARECIDOS, no los mismos):\n${args.exercises.map((e) => `### ${e.title}\n${e.statement.slice(0, 1500)}${e.solution ? `\nResolución: ${e.solution.slice(0, 1500)}` : ''}`).join('\n\n')}` : ''}

Formato: 6-9 preguntas que cubran TODOS los objetivos, en este orden:
- 2-3 "teoria": pedir enunciar una definición o teorema con sus hipótesis, explicar un concepto o justificar por qué algo se cumple. answer = la respuesta modelo completa y breve.
- 2-3 "test": una pregunta con 4 opciones (options) y "correct" = índice 0-3 de la buena; trampas típicas en las incorrectas. answer = por qué es la correcta.
- 2-3 "ejercicio": ejercicios NUEVOS del estilo de los de hoy y del examen, resolubles en 5-15 min. answer = la resolución paso a paso.
En cada pregunta, goal = el objetivo de la lista que comprueba (copiado igual). Fórmulas en LaTeX entre $...$ (o $$...$$).${args.examStyle ? `\n\nEstilo de sus exámenes antiguos:\n${args.examStyle.slice(0, 15_000)}` : ''}

APUNTES DE ESTOS TEMAS:
${args.material || '(no hay apuntes con texto: usa tu conocimiento de la asignatura de 1º de carrera)'}`
  const str = { type: 'STRING' }
  const schema = {
    type: 'OBJECT',
    properties: {
      questions: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { kind: { type: 'STRING', enum: ['teoria', 'test', 'ejercicio'] }, question: str, options: { type: 'ARRAY', items: str }, correct: { type: 'INTEGER' }, answer: str, goal: str },
          required: ['kind', 'question', 'answer'],
        },
      },
    },
    required: ['questions'],
  }
  const r = await askJSON<unknown>([...(args.files ?? []), { text: prompt }], schema, SYSTEM, 0.5, args.onWait)
  const qs = asList<GenCheckQuestion>(r, 'questions')
    .filter((q) => q?.question?.trim() && q.answer?.trim())
    .map((q) => {
      const isTest = q.kind === 'test' && Array.isArray(q.options) && q.options.length >= 2 && typeof q.correct === 'number' && q.correct >= 0 && q.correct < q.options.length
      return { ...q, kind: isTest ? 'test' : q.kind === 'test' ? 'teoria' : q.kind, options: isTest ? q.options : undefined, correct: isTest ? q.correct : undefined } as GenCheckQuestion
    })
  if (qs.length === 0) throw new AiError('La IA no sacó preguntas para la prueba. Prueba otra vez.')
  return qs
}

export interface FoundExercise {
  page: number
  topic?: string
  folder: string
  title: string
  statement: string
  solution?: string
  /** true si es la continuación de un ejercicio que empezaba antes de estas páginas. */
  continues?: boolean
}

/**
 * Lee unas páginas de ejercicios (fotos de las páginas, que suelen estar escritas a mano en Samsung Notes)
 * y devuelve cada ejercicio con su carpeta (tipo de ejercicio). Reutiliza las carpetas que ya existen.
 */
export async function aiExercises(args: {
  subject: Subject
  fileName: string
  folders: string[]
  /** Temas de la asignatura; si se pasa `fixedTopic`, todo va a ese tema y la IA no lo elige. */
  topics: string[]
  fixedTopic?: string
  pages: { page: number; image?: string; text?: string }[]
  totalPages: number
  onWait?: (msg: string) => void
}): Promise<FoundExercise[]> {
  const parts: Part[] = []
  for (const p of args.pages) {
    parts.push({ text: `--- Página ${p.page} de ${args.totalPages} ---${p.text && usefulText(p.text).length > 40 ? `\nTexto de la página (puede estar incompleto):\n${usefulText(p.text).slice(0, 6000)}` : ''}` })
    if (p.image) parts.push({ inlineData: { mimeType: 'image/jpeg', data: p.image } })
  }
  const first = args.pages[0]?.page ?? 1
  const prompt = `Estas son las páginas ${first}-${args.pages[args.pages.length - 1]?.page ?? first} del archivo "${args.fileName}" de ${args.subject.name}: ejercicios hechos en clase, muchas veces escritos a mano.
Separa CADA ejercicio (o apartado claramente independiente), di a qué TEMA de la asignatura pertenece y clasifícalo por TIPO de ejercicio en una carpeta dentro de ese tema.
${args.fixedTopic ? `- topic: todos son del tema "${args.fixedTopic}" (ponlo así).` : `- topic: el tema de la asignatura al que pertenece.${args.topics.length ? ` Elige EXACTAMENTE uno de estos (escrito igual): ${args.topics.map((t) => `"${t}"`).join(', ')}. Solo si claramente no encaja en ninguno, propón uno nuevo con un nombre corto.` : ' Pon un nombre corto de tema (ej. "Integrales", "Límites y continuidad", "Matrices").'}`}
- folder: tipo de ejercicio dentro del tema, corto y concreto, en español y con mayúscula inicial (ej. en Cálculo: "Integrales definidas", "Integrales impropias", "Áreas entre curvas", "Límites", "Series"; en Álgebra: "Determinantes", "Sistemas de ecuaciones", "Subespacios vectoriales"). No uses carpetas genéricas como "Ejercicios" o "Varios" salvo que no haya otra opción.${args.folders.length ? `\n  Carpetas que ya existen (REUTILÍZALAS si encaja, escritas exactamente igual): ${args.folders.map((f) => `"${f}"`).join(', ')}.` : ''}
- title: nombre corto (ej. "Ej. 3 · ∫ x·e^x dx" o "Área entre y=x² e y=x").
- statement: el enunciado transcrito fielmente en markdown, con las fórmulas en LaTeX entre $...$ (o $$...$$ si van aparte). Si no hay enunciado escrito, describe qué se pide a partir de lo resuelto.
- solution: la resolución que haya en las páginas, transcrita paso a paso en markdown con LaTeX; vacío si no está resuelto.
- page: número de página donde empieza el ejercicio.
- continues: true SOLO si la primera página empieza con la continuación de un ejercicio de páginas anteriores (entonces folder/title pueden ir vacíos y solution lleva lo que falta).
Ignora tachones, garabatos y cabeceras. Si no hay ningún ejercicio, devuelve la lista vacía.`
  const schema = {
    type: 'OBJECT',
    properties: {
      exercises: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            page: { type: 'INTEGER' },
            topic: { type: 'STRING' },
            folder: { type: 'STRING' },
            title: { type: 'STRING' },
            statement: { type: 'STRING' },
            solution: { type: 'STRING' },
            continues: { type: 'BOOLEAN' },
          },
          required: ['page', 'folder', 'title', 'statement'],
        },
      },
    },
    required: ['exercises'],
  }
  const r = await askJSON<unknown>([...parts, { text: prompt }], schema, SYSTEM, 0.2, args.onWait)
  return asList<FoundExercise>(r, 'exercises').filter((e) => e && (e.continues ? e.solution?.trim() || e.statement?.trim() : e.statement?.trim() || e.solution?.trim()))
}

/** Comprueba que la clave funciona. */
export async function aiTest(): Promise<string> {
  return ask([{ text: 'Responde solo con: "IA conectada ✓"' }], { temperature: 0 })
}
