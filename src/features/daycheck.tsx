import { useLiveQuery } from 'dexie-react-hooks'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { db, uid, type DayCheck, type DayCheckQuestion, type ExerciseStatus, type PlanDayData, type StudyPlan, type Subject } from '../db'
import { Icon } from '../components/Icon'
import { openFile } from '../components/files'
import { ErrorNote, Sheet, useToast } from '../components/ui'
import { aiAvailable, aiDayCheck, subjectContext } from '../lib/ai'
import { addDays, formatShort } from '../lib/dates'
import { renderMarkdown } from '../lib/markdown'

const KIND_LABEL: Record<DayCheckQuestion['kind'], string> = { teoria: 'Teoría', test: 'Test', ejercicio: 'Ejercicio' }
const STATUS_LABEL: Record<ExerciseStatus, string> = { pendiente: 'Pendiente', hecho: 'Hecho', repasar: 'Repasar' }

/** Aciertos de la prueba de un día (solo si está terminada). */
export function checkScore(check?: DayCheck): { right: number; total: number } | null {
  if (!check?.questions.length || check.questions.some((q) => !q.result)) return null
  return { right: check.questions.filter((q) => q.result === 'bien').length, total: check.questions.length }
}

/** Cambia un día del plan leyendo la versión más reciente (para no pisar lo marcado en otra pantalla). */
async function updateDay(planId: string, date: string, fn: (d: PlanDayData) => PlanDayData) {
  const p = await db.plans.get(planId)
  if (!p) return
  await db.plans.update(planId, { days: p.days.map((d) => (d.date === date ? fn(d) : d)), updatedAt: Date.now() })
}

/** La prueba en markdown, para guardarla como nota o descargarla. */
function checkMarkdown(subject: Subject | undefined, d: PlanDayData): string {
  const qs = d.check?.questions ?? []
  const out = [`# Prueba del día · ${subject?.name ?? ''} · ${formatShort(d.date)}`, '']
  if (d.goals?.length) out.push('**Al final del día tienes que ser capaz de:**', ...d.goals.map((g) => `- ${g}`), '')
  qs.forEach((q, i) => {
    out.push(`## ${i + 1}. ${KIND_LABEL[q.kind]}${q.result ? (q.result === 'bien' ? ' ✅' : ' ❌') : ''}`, '', q.question, '')
    if (q.options) out.push(...q.options.map((o, j) => `${'ABCD'[j] ?? j + 1}) ${o}`), '')
  })
  out.push('---', '', '# Soluciones', '')
  qs.forEach((q, i) => {
    out.push(`**${i + 1}.** ${q.options && q.correct != null ? `Correcta: ${'ABCD'[q.correct]}. ` : ''}${q.answer}`, '')
  })
  return out.join('\n')
}

export function DayCheckSheet({ plan, date, subject, onClose }: { plan: StudyPlan; date: string; subject?: Subject; onClose: () => void }) {
  const toast = useToast()
  const navigate = useNavigate()
  const live = useLiveQuery(() => db.plans.get(plan.id), [plan.id]) ?? plan
  const d = live.days.find((x) => x.date === date)
  const hasAi = useLiveQuery(() => aiAvailable(), [], false)
  const [busy, setBusy] = useState(false)
  const [wait, setWait] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [shown, setShown] = useState<Set<number>>(new Set())

  if (!d) return null
  const qs = d.check?.questions ?? []

  const generate = async () => {
    if (!subject) return
    setBusy(true)
    setError(null)
    setShown(new Set())
    try {
      const topics = [...new Set(d.items.map((i) => i.topic).filter((t) => t && t !== 'Todo'))]
      const per = Math.floor(60_000 / Math.max(1, topics.length))
      let material = ''
      let files: Awaited<ReturnType<typeof subjectContext>>['files'] = []
      for (const t of topics) {
        const c = await subjectContext(subject.id, t, per).catch(() => null)
        if (c) {
          material += c.text ? `${c.text}\n\n` : ''
          if (files.length === 0) files = c.files
        }
      }
      if (!material.trim() && files.length === 0) {
        const c = await subjectContext(subject.id, undefined, 60_000).catch(() => null)
        if (c) {
          material = c.text
          files = c.files
        }
      }
      const exIds = [...new Set(d.items.flatMap((i) => i.exerciseIds ?? []))]
      const exercises = (await db.exercises.bulkGet(exIds)).filter(Boolean).map((e) => ({ title: e!.title, statement: e!.statement, solution: e!.solution }))
      const examStyle = (await db.files.where('subjectId').equals(subject.id).filter((f) => f.kind === 'examen').toArray()).map((f) => f.text).join('\n\n')
      const questions = await aiDayCheck({
        subject,
        goals: d.goals ?? [],
        concepts: d.concepts ?? [],
        blocks: d.items.map((i) => `${i.topic !== 'Todo' ? `${i.topic}: ` : ''}${i.activity}${i.steps?.length ? ` (${i.steps.join('; ')})` : ''}`),
        exercises,
        material: material.slice(0, 60_000),
        files,
        examStyle: examStyle || undefined,
        onWait: setWait,
      })
      await updateDay(plan.id, date, (x) => ({ ...x, check: { questions, createdAt: Date.now() } }))
    } catch (err) {
      console.error('Prueba del día', err)
      setError(err instanceof Error ? err.message : `No se pudo crear la prueba (${String(err)})`)
    } finally {
      setBusy(false)
      setWait('')
    }
  }

  const setQ = (k: number, patch: Partial<DayCheckQuestion>) =>
    updateDay(plan.id, date, (x) => (x.check ? { ...x, check: { ...x.check, questions: x.check.questions.map((q, i) => (i === k ? { ...q, ...patch } : q)) } } : x))

  const saveNote = async () => {
    const id = uid()
    const topic = d.items.find((i) => i.topic !== 'Todo')?.topic
    await db.notes.add({ id, title: `Prueba ${subject?.short ?? ''} · ${formatShort(date)}`, subjectId: subject?.id, topic, body: checkMarkdown(subject, d), tags: ['prueba'], fileIds: [], createdAt: Date.now(), updatedAt: Date.now() })
    toast('Guardada en tus notas')
    onClose()
    navigate(`/notas/${id}`)
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([checkMarkdown(subject, d)], { type: 'text/markdown' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `prueba-${subject?.short ?? 'dia'}-${date}.md`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5_000)
  }

  const score = checkScore(d.check)
  const failedGoals = [...new Set(qs.filter((q) => q.result === 'mal').map((q) => q.goal).filter(Boolean) as string[])]
  const failed = qs.filter((q) => q.result === 'mal')
  const reviewTomorrow = async () => {
    const p = await db.plans.get(plan.id)
    if (!p) return
    const next = p.days.find((x) => x.date > date && x.date < p.examDate) ?? null
    const item = {
      id: uid(),
      topic: 'Repaso',
      activity: 'Lo que fallaste en la prueba del día',
      minutes: 25,
      done: false,
      steps: failedGoals.length ? failedGoals : failed.map((q) => q.question.slice(0, 120)),
    }
    const target = next?.date ?? addDays(date, 1)
    if (target >= p.examDate) return toast('No quedan días antes del examen')
    const days = next ? p.days.map((x) => (x.date === target ? { ...x, items: [item, ...x.items] } : x)) : [...p.days, { date: target, items: [item] }].sort((a, b) => a.date.localeCompare(b.date))
    await db.plans.update(plan.id, { days, updatedAt: Date.now() })
    toast(`Añadido al ${formatShort(target)}`)
  }

  return (
    <Sheet title={`Prueba del día · ${formatShort(date)}`} onClose={busy ? () => {} : onClose}>
      {!!d.goals?.length && (
        <div className="plan-goals">
          <span className="label">Tienes que ser capaz de</span>
          <ul>
            {d.goals.map((g, k) => (
              <li key={k} className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(g) }} />
            ))}
          </ul>
        </div>
      )}

      {qs.length === 0 && (
        <div className="stack">
          <span className="small muted">Al terminar el día, hazte esta prueba sin mirar apuntes: teoría, test y ejercicios nuevos parecidos a los de hoy. Si fallas algo, te lo paso a repasar mañana.</span>
          <button className="btn primary" disabled={busy || !hasAi || !subject} onClick={generate}>
            {busy ? 'Preparando la prueba…' : 'Crear la prueba de hoy'}
          </button>
          {!hasAi && <span className="xs muted">Activa la IA en Ajustes para crear la prueba.</span>}
        </div>
      )}
      {wait && <span className="xs muted">{wait}</span>}
      <ErrorNote error={error} onClose={() => setError(null)} />

      {qs.map((q, i) => {
        const open = shown.has(i) || q.result != null || q.chosen != null
        return (
          <section key={i} className="card pad stack" style={{ gap: 10 }}>
            <span className="row xs muted" style={{ gap: 6 }}>
              <span className="pill accent">{KIND_LABEL[q.kind]}</span>
              {q.goal && <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{q.goal}</span>}
            </span>
            <div className="md" style={{ fontWeight: 500 }} dangerouslySetInnerHTML={{ __html: renderMarkdown(`${i + 1}. ${q.question}`) }} />
            {q.options ? (
              <div className="stack" style={{ gap: 6 }}>
                {q.options.map((o, j) => {
                  const answered = q.chosen != null
                  const color = answered && j === q.correct ? 'var(--ok)' : answered && j === q.chosen ? 'var(--danger)' : undefined
                  return (
                    <button
                      key={j}
                      className="btn"
                      style={{ justifyContent: 'flex-start', textAlign: 'left', whiteSpace: 'normal', height: 'auto', padding: '10px 14px', fontWeight: 400, borderColor: color, color }}
                      disabled={answered}
                      onClick={() => setQ(i, { chosen: j, result: j === q.correct ? 'bien' : 'mal' })}
                    >
                      <span className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(`${'ABCD'[j] ?? j + 1}) ${o}`) }} />
                    </button>
                  )
                })}
                {q.chosen != null && <div className="md small muted" dangerouslySetInnerHTML={{ __html: renderMarkdown(`${q.result === 'bien' ? '✅ ¡Bien!' : '❌ No.'} ${q.answer}`) }} />}
              </div>
            ) : open ? (
              <>
                <div className="ex-solution stack" style={{ gap: 6 }}>
                  <span className="label">{q.kind === 'ejercicio' ? 'Resolución' : 'Respuesta'}</span>
                  <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(q.answer) }} />
                </div>
                <div className="chips" role="group" aria-label="¿Te ha salido?">
                  <button className={`chip ${q.result === 'bien' ? 'on' : ''}`} onClick={() => setQ(i, { result: 'bien' })}>
                    Me ha salido
                  </button>
                  <button className={`chip ${q.result === 'mal' ? 'on' : ''}`} onClick={() => setQ(i, { result: 'mal' })}>
                    No me ha salido
                  </button>
                </div>
              </>
            ) : (
              <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setShown(new Set(shown).add(i))}>
                <Icon name="eye" size={16} /> Hazlo en papel y luego mira la {q.kind === 'ejercicio' ? 'resolución' : 'respuesta'}
              </button>
            )}
          </section>
        )
      })}

      {score && (
        <div className="card accent pad stack" style={{ alignItems: 'center', textAlign: 'center' }}>
          <span style={{ fontFamily: 'var(--display)', fontSize: 32, fontWeight: 600 }}>
            {score.right}/{score.total}
          </span>
          <span className="muted small">
            {score.right === score.total ? '¡Objetivos del día conseguidos!' : failedGoals.length ? `Te falta: ${failedGoals.join(' · ')}` : 'Repasa lo que has fallado.'}
          </span>
          {score.right < score.total && (
            <button className="btn sm primary" onClick={reviewTomorrow}>
              Repasar lo fallado mañana
            </button>
          )}
        </div>
      )}

      {qs.length > 0 && (
        <div className="row wrap" style={{ gap: 8 }}>
          <button className="btn sm" onClick={saveNote}>
            <Icon name="note" size={16} /> Guardar en notas
          </button>
          <button className="btn sm" onClick={download}>
            <Icon name="download" size={16} /> Descargar
          </button>
          <span className="grow" />
          <button className="btn sm ghost" disabled={busy || !hasAi} onClick={generate}>
            {busy ? 'Creando…' : 'Otra prueba'}
          </button>
        </div>
      )}
    </Sheet>
  )
}

/** Un ejercicio del plan: enunciado, resolución y estado, sin salir del plan. */
export function ExerciseSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const e = useLiveQuery(() => db.exercises.get(id), [id])
  const [solution, setSolution] = useState(false)
  const toast = useToast()
  if (!e) return null
  const goToPage = async () => {
    const f = e.fileId ? await db.files.get(e.fileId) : undefined
    if (!f) return toast('El archivo original ya no está en la app.')
    openFile(f, e.page)
  }
  return (
    <Sheet title={e.title} onClose={onClose}>
      <span className="xs muted">
        {e.topic ? `${e.topic} › ` : ''}
        {e.folder}
        {e.fileName ? ` · ${e.fileName}${e.page ? `, pág. ${e.page}` : ''}` : ''}
      </span>
      <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(e.statement || '_Sin enunciado_') }} />
      {e.solution &&
        (solution ? (
          <div className="ex-solution stack" style={{ gap: 6 }}>
            <span className="label">Resolución</span>
            <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(e.solution) }} />
          </div>
        ) : (
          <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setSolution(true)}>
            <Icon name="eye" size={16} /> Ver resolución
          </button>
        ))}
      <div className="row wrap" style={{ gap: 8 }}>
        <div className="chips" role="group" aria-label="Estado">
          {(Object.keys(STATUS_LABEL) as ExerciseStatus[]).map((s) => (
            <button key={s} className={`chip ${e.status === s ? 'on' : ''}`} onClick={() => db.exercises.update(e.id, { status: s })}>
              {STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        <span className="grow" />
        {e.fileId && (
          <button className="btn sm" onClick={goToPage}>
            <Icon name="eye" size={16} /> Ver en el original
          </button>
        )}
      </div>
    </Sheet>
  )
}
