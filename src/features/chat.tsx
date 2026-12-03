import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { db, uid, type ChatMessage, type Summary } from '../db'
import { Icon } from '../components/Icon'
import { ConfirmButton, Empty, ErrorNote, useToast } from '../components/ui'
import { useSubjects } from '../hooks'
import { aiAvailable, aiChat, aiSummary, subjectContext } from '../lib/ai'
import { renderMarkdown } from '../lib/markdown'
import { chatAutoNotesOn, saveChatAnswerAsNote, setChatAutoNotes } from '../lib/chatNotes'

export function ChatView({ subjectId }: { subjectId: string }) {
  const subjects = useSubjects()
  const subject = subjects.find((s) => s.id === subjectId)
  const toast = useToast()
  const msgs = useLiveQuery(() => db.chats.where('subjectId').equals(subjectId).sortBy('createdAt'), [subjectId], [] as ChatMessage[])
  const hasAi = useLiveQuery(() => aiAvailable(), [], false)
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  const autoNotes = useLiveQuery(() => chatAutoNotesOn(), [], true)
  const [noting, setNoting] = useState<Set<string>>(new Set())
  const end = useRef<HTMLDivElement>(null)
  // Algunos navegadores ya devuelven una promesa en scrollIntoView: no puede ser el valor del efecto (dejaba la pantalla en negro).
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [msgs.length, busy])

  const send = async () => {
    const question = q.trim()
    if (!question || !subject) return
    setQ('')
    setBusy(true)
    await db.chats.add({ id: uid(), subjectId, role: 'user', text: question, createdAt: Date.now() })
    try {
      const ctx = await subjectContext(subjectId)
      const history = msgs.slice(-12).map((m) => ({ role: m.role, text: m.text }))
      const answer = await aiChat(subject, ctx.text, history.filter((t) => typeof t.text === 'string' && t.text.trim()), question)
      if (typeof answer !== 'string' || !answer.trim()) throw new Error('La IA no devolvió respuesta. Prueba otra vez.')
      const answerId = uid()
      await db.chats.add({ id: answerId, subjectId, role: 'model', text: answer, createdAt: Date.now() })
      if (autoNotes) void toNote(question, answerId)
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Error de la IA')
    } finally {
      setBusy(false)
    }
  }

  /** Guarda la respuesta como nota en segundo plano (sin bloquear el chat). */
  const toNote = async (question: string, answerId: string, force = false) => {
    setNoting((s) => new Set(s).add(answerId))
    try {
      const r = await saveChatAnswerAsNote(subjectId, question, answerId, force)
      if (r.status === 'saved') toast(`Guardado en notas: «${r.title}»`)
    } finally {
      setNoting((s) => {
        const n = new Set(s)
        n.delete(answerId)
        return n
      })
    }
  }
  /** La pregunta del usuario justo antes de una respuesta. */
  const questionFor = (answerId: string) => {
    const i = msgs.findIndex((m) => m.id === answerId)
    for (let j = i - 1; j >= 0; j--) if (msgs[j].role === 'user') return msgs[j].text
    return ''
  }

  if (!subject) return null
  return (
    <div className="stack">
      {msgs.length === 0 && (
        <div className="card">
          <Empty>
            <span>Pregúntame dudas de {subject.short}. Respondo usando tus apuntes y te digo de dónde lo saco.</span>
            <span className="xs">Ej. “¿Qué condiciones tiene que cumplir un subespacio?” o “Explícame el ejercicio 3 de la hoja 2”.</span>
          </Empty>
        </div>
      )}
      {msgs.filter((m) => typeof m.text === 'string' && m.text.trim()).map((m) => (
        <div key={m.id} className={m.role === 'user' ? 'card pad' : 'card accent pad'} style={{ alignSelf: m.role === 'user' ? 'flex-end' : 'stretch', maxWidth: m.role === 'user' ? '85%' : undefined }}>
          {m.role === 'user' ? <span>{m.text}</span> : <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }} />}
          {m.role === 'model' && <NoteBadge msg={m} working={noting.has(m.id)} onSave={() => void toNote(questionFor(m.id), m.id, true)} />}
        </div>
      ))}
      {busy && <span className="small muted">Pensando con tus apuntes…</span>}
      <div ref={end} />
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        <label htmlFor="chat-q" className="sr-only">Tu pregunta</label>
        <input id="chat-q" className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={hasAi ? 'Escribe tu duda…' : 'Activa la IA en Ajustes'} disabled={!hasAi || busy} />
        <button className="btn icon primary" disabled={!hasAi || busy || !q.trim()} aria-label="Enviar">
          <Icon name="right" />
        </button>
      </form>
      <label className="row xs muted" style={{ gap: 8 }}>
        <input type="checkbox" className="check" checked={autoNotes} onChange={(e) => void setChatAutoNotes(e.target.checked)} />
        Guardar en Notas las dudas de teoría y de cómo se hacen los ejercicios (sin repetir las que ya tengas)
      </label>
      {msgs.length > 0 && (
        <div className="row">
          <ConfirmButton label="Borrar conversación" onConfirm={() => db.chats.where('subjectId').equals(subjectId).delete()} />
        </div>
      )}
    </div>
  )
}

/** Debajo de cada respuesta: si se guardó como nota, si ya la tenías, o un botón para guardarla. */
function NoteBadge({ msg, working, onSave }: { msg: ChatMessage; working: boolean; onSave: () => void }) {
  const n = msg.note
  const style = { marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border)', gap: 6 }
  if (working) return <div className="row xs muted" style={style}>Guardando en notas…</div>
  if (n?.status === 'saved' && n.noteId)
    return (
      <div className="row xs muted" style={style}>
        <Icon name="note" size={14} />
        <span className="grow">
          Guardado en notas: <Link to={`/notas/${n.noteId}`}>«{n.title}»</Link>
        </span>
      </div>
    )
  if (n?.status === 'duplicate' && n.noteId)
    return (
      <div className="row xs muted" style={style}>
        <Icon name="note" size={14} />
        <span className="grow">
          Ya lo tenías en <Link to={`/notas/${n.noteId}`}>«{n.title}»</Link>, no se ha vuelto a guardar
        </span>
      </div>
    )
  return (
    <div className="row xs muted" style={style}>
      {n?.status === 'error' && <span>No se pudo guardar como nota.</span>}
      <button className="btn sm ghost" onClick={onSave}>
        <Icon name="note" size={14} /> {n?.status === 'error' ? 'Reintentar' : 'Guardar como nota'}
      </button>
    </div>
  )
}

export function SummariesView({ subjectId }: { subjectId: string }) {
  const subjects = useSubjects()
  const subject = subjects.find((s) => s.id === subjectId)
  const toast = useToast()
  const list = useLiveQuery(() => db.summaries.where('subjectId').equals(subjectId).reverse().sortBy('createdAt'), [subjectId], [] as Summary[])
  const hasAi = useLiveQuery(() => aiAvailable(), [], false)
  const topics = useLiveQuery(async () => {
    const f = await db.files.where('subjectId').equals(subjectId).toArray()
    const n = await db.notes.where('subjectId').equals(subjectId).toArray()
    return [...new Set([...(subject?.topics ?? []), ...f.map((x) => x.topic), ...n.map((x) => x.topic)].filter(Boolean) as string[])].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }))
  }, [subjectId, subject?.topics.join()], [] as string[])
  const [topic, setTopic] = useState('')
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const make = async (style: Summary['style']) => {
    if (!subject) return
    setBusy(true)
    setError(null)
    try {
      const ctx = await subjectContext(subjectId, topic || undefined, 80_000)
      if (!ctx.text.trim() && ctx.files.length === 0) throw new Error('No hay apuntes con texto para resumir. Sube material o escribe notas.')
      const body = await aiSummary(subject, ctx.text, style, ctx.files)
      if (!body.trim()) throw new Error('La IA devolvió un resumen vacío. Prueba otra vez.')
      const id = uid()
      await db.summaries.add({ id, subjectId, topic: topic || undefined, style, body, createdAt: Date.now() })
      setOpen(id)
      toast(style === 'resumen' ? 'Resumen creado' : 'Esquema creado')
    } catch (err) {
      console.error('Resumen', err)
      setError(err instanceof Error ? err.message : `No se pudo crear (${String(err)})`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="stack">
      <div className="card pad stack">
        <label className="field">
          Tema
          <select id="sum-topic" className="select" value={topic} onChange={(e) => setTopic(e.target.value)}>
            <option value="">Toda la asignatura</option>
            {topics.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <div className="row wrap">
          <button className="btn primary" disabled={busy || !hasAi} onClick={() => make('resumen')}>
            Resumen
          </button>
          <button className="btn" disabled={busy || !hasAi} onClick={() => make('esquema')}>
            Esquema
          </button>
          {busy && <span className="small muted">La IA está leyendo tus apuntes… (suele tardar 30 s - 2 min)</span>}
        </div>
        {!hasAi && <span className="xs muted">Activa la IA en Ajustes.</span>}
        <ErrorNote error={error} onClose={() => setError(null)} />
      </div>
      {list.map((s) => (
        <section key={s.id} className="card">
          <button className="list-item" onClick={() => setOpen(open === s.id ? null : s.id)}>
            <span className="grow" style={{ fontWeight: 600 }}>
              {s.style === 'resumen' ? 'Resumen' : 'Esquema'} · {s.topic ?? 'toda la asignatura'}
            </span>
            <span className="xs muted">{new Date(s.createdAt).toLocaleDateString('es')}</span>
          </button>
          {open === s.id && (
            <div className="pad stack" style={{ borderTop: '1px solid var(--border)', padding: 16 }}>
              <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(s.body) }} />
              <div className="row">
                <button
                  className="btn sm"
                  onClick={async () => {
                    const id = uid()
                    await db.notes.add({ id, title: `${s.style === 'resumen' ? 'Resumen' : 'Esquema'} ${s.topic ?? subject?.short ?? ''}`, subjectId, topic: s.topic, body: s.body, tags: [s.style], fileIds: [], createdAt: Date.now(), updatedAt: Date.now() })
                    toast('Guardado como nota')
                  }}
                >
                  Guardar como nota
                </button>
                <span className="grow" />
                <ConfirmButton onConfirm={() => db.summaries.delete(s.id)} />
              </div>
            </div>
          )}
        </section>
      ))}
    </div>
  )
}
