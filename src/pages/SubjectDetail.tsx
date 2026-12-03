import { useLiveQuery } from 'dexie-react-hooks'
import { useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { CLASS_TYPE_LABEL, db, FILE_KIND_LABEL, uid, type CalEvent, type ClassSlot, type FileKind, type Note, type StoredFile, type Task } from '../db'
import { ClassSheet } from '../components/ClassSheet'
import { Countdown, EventSheet } from '../components/events'
import { FileItem } from '../components/files'
import { FileSheet } from '../components/FileSheet'
import { FolderGrid } from '../components/folders'
import { Icon } from '../components/Icon'
import { TaskItem, TaskSheet } from '../components/tasks'
import { Empty } from '../components/ui'
import { useSubjects, useToday } from '../hooks'
import { formatShort, WEEKDAYS } from '../lib/dates'
import { SubjectSheet } from './Subjects'
import { AttendanceView, BiblioView, GradesView } from '../features/grades'
import { ChatView, SummariesView } from '../features/chat'
import { FlashcardsView } from '../features/flashcards'
import { ExercisesView } from '../features/exercises'
import { sortTopics } from '../lib/exercises'

export async function createNote(subjectId?: string, topic?: string): Promise<string> {
  const id = uid()
  await db.notes.add({ id, title: '', subjectId, topic, body: '', tags: [], fileIds: [], createdAt: Date.now(), updatedAt: Date.now() })
  return id
}

interface Section {
  id: string
  label: string
  icon: string
  group: 'Material de estudio' | 'Organización' | 'Con IA'
}

const SECTIONS: Section[] = [
  { id: 'archivos', label: 'Archivos', icon: 'folder', group: 'Material de estudio' },
  { id: 'ejercicios', label: 'Ejercicios', icon: 'layers', group: 'Material de estudio' },
  { id: 'notas', label: 'Notas', icon: 'note', group: 'Material de estudio' },
  { id: 'resumenes', label: 'Resúmenes', icon: 'book', group: 'Material de estudio' },
  { id: 'flashcards', label: 'Flashcards', icon: 'cards', group: 'Material de estudio' },
  { id: 'bibliografia', label: 'Bibliografía', icon: 'book', group: 'Material de estudio' },
  { id: 'tareas', label: 'Tareas', icon: 'tasks', group: 'Organización' },
  { id: 'examenes', label: 'Exámenes', icon: 'flag', group: 'Organización' },
  { id: 'horario', label: 'Horario', icon: 'clock', group: 'Organización' },
  { id: 'asistencia', label: 'Asistencia', icon: 'check', group: 'Organización' },
  { id: 'calificacion', label: 'Calificación', icon: 'chart', group: 'Organización' },
  { id: 'chat', label: 'Chat de dudas', icon: 'chat', group: 'Con IA' },
]
const GROUPS = ['Material de estudio', 'Organización', 'Con IA'] as const

const NO_TOPIC = 'Sin tema'
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export default function SubjectDetail() {
  const { id = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab')
  // Subcarpeta abierta dentro de la sección (un tema en Archivos o Notas). Va en la URL para que "atrás" funcione.
  const folder = params.get('carpeta')
  const openFolder = (name: string | null) => setParams(name ? { tab: tab ?? '', carpeta: name } : { tab: tab ?? '' })
  const subjects = useSubjects()
  const subject = subjects.find((s) => s.id === id)
  const [editing, setEditing] = useState(false)
  const section = SECTIONS.find((s) => s.id === tab)

  if (!subject) return <div className="page"><Empty>Cargando…</Empty></div>

  // Dentro de una carpeta (sección): cabecera compacta con "volver" a la asignatura.
  if (section) {
    return (
      <div className="page">
        <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
          <button
            className="btn icon sm ghost"
            onClick={() => (folder ? openFolder(null) : setParams({}))}
            aria-label={folder ? `Volver a ${section.label}` : `Volver a ${subject.name}`}
            style={{ marginLeft: -6 }}
          >
            <Icon name="back" size={18} />
          </button>
          <span className="stack grow" style={{ gap: 2, minWidth: 0 }}>
            <span className="xs row" style={{ gap: 6, color: subject.color }}>
              <span className="dot" style={{ background: subject.color }} />
              {subject.name}
              {folder && <span className="muted">› {section.label}</span>}
            </span>
            <h1 style={{ fontSize: 24 }}>{folder ?? section.label}</h1>
          </span>
        </div>

        {tab === 'archivos' && <FilesTab subjectId={id} topic={folder} onTopic={openFolder} />}
        {tab === 'ejercicios' && <ExercisesView subjectId={id} />}
        {tab === 'notas' && <NotesTab subjectId={id} topic={folder} onTopic={openFolder} />}
        {tab === 'tareas' && <TasksTab subjectId={id} />}
        {tab === 'examenes' && <ExamsTab subjectId={id} />}
        {tab === 'horario' && <ScheduleTab subjectId={id} />}
        {tab === 'calificacion' && <GradesView subjectId={id} />}
        {tab === 'chat' && <ChatView subjectId={id} />}
        {tab === 'resumenes' && <SummariesView subjectId={id} />}
        {tab === 'flashcards' && <FlashcardsView only={id} />}
        {tab === 'asistencia' && <AttendanceView subjectId={id} />}
        {tab === 'bibliografia' && <BiblioView subjectId={id} />}
      </div>
    )
  }

  return (
    <div className="page">
      <div className="subject-hero stack" style={{ ['--c' as string]: subject.color, gap: 14 }}>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <Link to="/asignaturas" className="btn icon sm ghost" aria-label="Volver a asignaturas" style={{ marginLeft: -6 }}>
            <Icon name="back" size={18} />
          </Link>
          <span className="grow" />
          <button className="btn sm" onClick={() => setEditing(true)}>
            <Icon name="edit" size={16} /> Editar
          </button>
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <span className="label row" style={{ gap: 8, color: subject.color }}>
            <span className="dot" style={{ background: subject.color }} />
            {subject.short} · {subject.year}º curso · {subject.term}º cuatrimestre
          </span>
          <h1 style={{ fontSize: 32 }}>{subject.name}</h1>
          <span className="small muted">
            {subject.credits} ECTS · {subject.professor ? `Prof. ${subject.professor}` : 'Profesor sin añadir'}
          </span>
        </div>
      </div>

      <SectionFolders subjectId={id} onOpen={(t) => setParams({ tab: t })} />

      {editing && <SubjectSheet subject={subject} subjects={subjects} onClose={() => setEditing(false)} />}
    </div>
  )
}

/** Portada de la asignatura: cada sección es una carpeta con un resumen de lo que hay dentro. */
function SectionFolders({ subjectId, onOpen }: { subjectId: string; onOpen: (tab: string) => void }) {
  const day = useToday()
  const s = useLiveQuery(
    async () => {
      const q = { subjectId }
      const [files, exercises, notes, tasks, events, classes, grades, chats, summaries, cards, attendance, biblio] = await Promise.all([
        db.files.where(q).toArray(), db.exercises.where(q).toArray(), db.notes.where(q).toArray(), db.tasks.where(q).toArray(),
        db.events.where(q).toArray(), db.classes.where(q).toArray(), db.grades.where(q).toArray(), db.chats.where(q).toArray(),
        db.summaries.where(q).toArray(), db.cards.where(q).toArray(), db.attendance.where(q).toArray(), db.biblio.where(q).toArray(),
      ])
      return { files, exercises, notes, tasks, events, classes, grades, chats, summaries, cards, attendance, biblio }
    },
    [subjectId],
  )
  if (!s) return null

  const fileTopics = new Set(s.files.map((f) => f.topic || NO_TOPIC)).size
  const exDone = s.exercises.filter((e) => e.status === 'hecho').length
  const exTopics = new Set(s.exercises.map((e) => e.topic || NO_TOPIC)).size
  const pending = s.tasks.filter((t) => !t.done)
  const overdue = pending.filter((t) => t.due && t.due < day).length
  const next = s.events.filter((e) => e.date >= day).sort((a, b) => a.date.localeCompare(b.date))
  const dueCards = s.cards.filter((c) => c.due <= day).length
  const attended = s.attendance.filter((a) => a.present).length
  const days = next[0] ? Math.round((Date.parse(next[0].date) - Date.parse(day)) / 864e5) : 0

  const meta: Record<string, { meta: string; progress?: number; hot?: boolean }> = {
    archivos: { meta: s.files.length ? `${plural(s.files.length, 'archivo', 'archivos')} · ${plural(fileTopics, 'tema', 'temas')}` : 'Vacía' },
    ejercicios: s.exercises.length
      ? { meta: `${plural(s.exercises.length, 'ejercicio', 'ejercicios')} · ${plural(exTopics, 'tema', 'temas')} · ${exDone} hechos`, progress: exDone / s.exercises.length }
      : { meta: 'Vacía' },
    notas: { meta: s.notes.length ? plural(s.notes.length, 'nota', 'notas') : 'Vacía' },
    resumenes: { meta: s.summaries.length ? plural(s.summaries.length, 'resumen', 'resúmenes') : 'Vacía' },
    flashcards: { meta: s.cards.length ? `${plural(s.cards.length, 'tarjeta', 'tarjetas')}${dueCards ? ` · ${dueCards} para hoy` : ''}` : 'Vacía', hot: dueCards > 0 },
    bibliografia: { meta: s.biblio.length ? plural(s.biblio.length, 'libro', 'libros') : 'Vacía' },
    tareas: { meta: pending.length ? `${plural(pending.length, 'pendiente', 'pendientes')}${overdue ? ` · ${overdue} atrasadas` : ''}` : 'Nada pendiente', hot: overdue > 0 },
    examenes: next[0]
      ? { meta: `${next[0].title} · ${days === 0 ? 'hoy' : days === 1 ? 'mañana' : `en ${days} días`}`, hot: days <= 7 }
      : { meta: 'Nada apuntado' },
    horario: { meta: s.classes.length ? `${plural(s.classes.length, 'clase', 'clases')} a la semana` : 'Sin clases' },
    asistencia: { meta: s.attendance.length ? `${attended} de ${s.attendance.length} clases` : 'Sin registros', progress: s.attendance.length ? attended / s.attendance.length : undefined },
    calificacion: { meta: s.grades.length ? plural(s.grades.length, 'apartado', 'apartados') : 'Sin configurar' },
    chat: { meta: s.chats.length ? plural(s.chats.length, 'mensaje', 'mensajes') : 'Pregunta sobre tus apuntes' },
  }

  return (
    <div className="stack" style={{ gap: 18 }}>
      {GROUPS.map((g) => (
        <div key={g} className="stack" style={{ gap: 8 }}>
          <span className="label">{g}</span>
          <FolderGrid min={170} items={SECTIONS.filter((x) => x.group === g).map((x) => ({ id: x.id, name: x.label, icon: x.icon, ...meta[x.id] }))} onOpen={onOpen} />
        </div>
      ))}
    </div>
  )
}

function FilesTab({ subjectId, topic, onTopic }: { subjectId: string; topic: string | null; onTopic: (t: string | null) => void }) {
  const subjects = useSubjects()
  const subject = subjects.find((s) => s.id === subjectId)
  const files = useLiveQuery(() => db.files.where('subjectId').equals(subjectId).toArray(), [subjectId], [] as StoredFile[])
  const [kind, setKind] = useState<FileKind | ''>('')
  const [editing, setEditing] = useState<StoredFile | null>(null)

  const topicOf = (f: StoredFile) => f.topic || NO_TOPIC
  const topics = sortTopics([...new Set(files.map(topicOf))].filter((t) => t !== NO_TOPIC), subject?.topics ?? [])
  if (files.some((f) => !f.topic)) topics.push(NO_TOPIC)
  const inTopic = topic ? files.filter((f) => topicOf(f) === topic) : []
  const sheet = editing && <FileSheet file={editing} subjects={subjects} onClose={() => setEditing(null)} />
  const upload = (
    <Link to={`/subir?asignatura=${subjectId}`} className="btn sm primary">
      <Icon name="upload" size={16} /> Subir
    </Link>
  )

  // Dentro de la carpeta de un tema: archivos agrupados por tipo.
  if (topic) {
    if (inTopic.length === 0) return <div className="card"><Empty>Esta carpeta está vacía.</Empty></div>
    const kinds = (Object.keys(FILE_KIND_LABEL) as FileKind[]).filter((k) => inTopic.some((f) => f.kind === k))
    const shown = inTopic.filter((f) => !kind || f.kind === kind)
    return (
      <div className="stack">
        {kinds.length > 1 && (
          <div className="chips" role="group" aria-label="Filtrar por tipo">
            <button className={`chip ${kind === '' ? 'on' : ''}`} onClick={() => setKind('')}>
              Todos <span className="tnum">{inTopic.length}</span>
            </button>
            {kinds.map((k) => (
              <button key={k} className={`chip ${kind === k ? 'on' : ''}`} onClick={() => setKind(k)}>
                {FILE_KIND_LABEL[k]} <span className="tnum">{inTopic.filter((f) => f.kind === k).length}</span>
              </button>
            ))}
          </div>
        )}
        {kinds
          .filter((k) => shown.some((f) => f.kind === k))
          .map((k) => (
            <div key={k} className="stack" style={{ gap: 6 }}>
              <span className="label">{FILE_KIND_LABEL[k]}</span>
              <div className="card list">
                {shown
                  .filter((f) => f.kind === k)
                  .sort((a, b) => b.date.localeCompare(a.date))
                  .map((f) => (
                    <FileItem key={f.id} file={f} onEdit={() => setEditing(f)} />
                  ))}
              </div>
            </div>
          ))}
        {sheet}
      </div>
    )
  }

  return (
    <div className="stack">
      <div className="row wrap">
        <span className="small muted grow" style={{ minWidth: 200 }}>Una carpeta por tema; dentro, los archivos separados por tipo.</span>
        {upload}
      </div>
      {files.length === 0 ? (
        <div className="card">
          <Empty>
            <span>Todavía no hay archivos aquí.</span>
            <Link to={`/subir?asignatura=${subjectId}`} className="btn sm">Subir el primero</Link>
          </Empty>
        </div>
      ) : (
        <FolderGrid
          items={topics.map((t) => {
            const list = files.filter((f) => topicOf(f) === t)
            const kinds = new Set(list.map((f) => f.kind)).size
            return { id: t, name: t, icon: 'folder', meta: `${plural(list.length, 'archivo', 'archivos')} · ${plural(kinds, 'tipo', 'tipos')}` }
          })}
          onOpen={(t) => {
            onTopic(t)
            setKind('')
          }}
        />
      )}
      {sheet}
    </div>
  )
}

function NotesTab({ subjectId, topic, onTopic }: { subjectId: string; topic: string | null; onTopic: (t: string | null) => void }) {
  const navigate = useNavigate()
  const subjects = useSubjects()
  const subject = subjects.find((s) => s.id === subjectId)
  const notes = useLiveQuery(() => db.notes.where('subjectId').equals(subjectId).reverse().sortBy('updatedAt'), [subjectId], [] as Note[])
  const topicOf = (n: Note) => n.topic || NO_TOPIC
  const topics = sortTopics([...new Set(notes.map(topicOf))].filter((t) => t !== NO_TOPIC), subject?.topics ?? [])
  if (notes.some((n) => !n.topic)) topics.push(NO_TOPIC)
  const inTopic = topic ? notes.filter((n) => topicOf(n) === topic) : []
  // Con todas las notas sin tema no hace falta carpeta: se ven directamente.
  const flat = topics.length <= 1 && !topic
  const newNote = (t?: string) => (
    <button className="btn sm primary" onClick={async () => navigate(`/notas/${await createNote(subjectId, t === NO_TOPIC ? undefined : t)}`)}>
      <Icon name="plus" size={16} /> Nueva nota
    </button>
  )

  if (topic) {
    return (
      <div className="stack">
        <div className="row">
          <span className="grow" />
          {newNote(topic)}
        </div>
        <NoteList notes={inTopic} />
      </div>
    )
  }

  return (
    <div className="stack">
      <div className="row">
        <span className="grow" />
        {newNote()}
      </div>
      {flat ? (
        <NoteList notes={notes} />
      ) : (
        <FolderGrid
          items={topics.map((t) => {
            const list = notes.filter((n) => topicOf(n) === t)
            return { id: t, name: t, icon: 'folder', meta: plural(list.length, 'nota', 'notas') }
          })}
          onOpen={onTopic}
        />
      )}
    </div>
  )
}

function NoteList({ notes }: { notes: Note[] }) {
  return (
    <div className="card list">
      {notes.length === 0 ? (
        <Empty>Sin notas todavía.</Empty>
      ) : (
        notes.map((n) => (
          <Link key={n.id} to={`/notas/${n.id}`} className="list-item">
            <Icon name="note" size={20} />
            <span className="stack grow" style={{ gap: 2, minWidth: 0 }}>
              <span style={{ fontWeight: 600 }}>{n.title || 'Sin título'}</span>
              <span className="xs muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {[n.topic, ...n.tags.map((t) => `#${t}`)].filter(Boolean).join(' · ') || n.body.slice(0, 80)}
              </span>
            </span>
            <span className="xs muted">{new Date(n.updatedAt).toLocaleDateString('es')}</span>
          </Link>
        ))
      )}
    </div>
  )
}

function TasksTab({ subjectId }: { subjectId: string }) {
  const subjects = useSubjects()
  const subject = subjects.find((s) => s.id === subjectId)
  const tasks = useLiveQuery(() => db.tasks.where('subjectId').equals(subjectId).toArray(), [subjectId], [] as Task[])
  const [open, setOpen] = useState<Task | 'new' | null>(null)
  const pending = tasks.filter((t) => !t.done).sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999'))
  const done = tasks.filter((t) => t.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)).slice(0, 10)
  return (
    <div className="stack">
      <div className="row">
        <span className="grow" />
        <button className="btn sm primary" onClick={() => setOpen('new')}>
          <Icon name="plus" size={16} /> Nueva tarea
        </button>
      </div>
      <div className="card list">
        {pending.length === 0 ? <Empty>No hay tareas pendientes.</Empty> : pending.map((t) => <TaskItem key={t.id} task={t} subject={subject} onOpen={() => setOpen(t)} />)}
      </div>
      {done.length > 0 && (
        <>
          <span className="label">Hechas</span>
          <div className="card list">
            {done.map((t) => (
              <TaskItem key={t.id} task={t} subject={subject} onOpen={() => setOpen(t)} />
            ))}
          </div>
        </>
      )}
      {open && <TaskSheet task={open === 'new' ? undefined : open} defaultSubjectId={subjectId} subjects={subjects} onClose={() => setOpen(null)} />}
    </div>
  )
}

function ExamsTab({ subjectId }: { subjectId: string }) {
  const subjects = useSubjects()
  const day = useToday()
  const subject = subjects.find((s) => s.id === subjectId)
  const events = useLiveQuery(() => db.events.where('subjectId').equals(subjectId).sortBy('date'), [subjectId], [] as CalEvent[])
  const [open, setOpen] = useState<CalEvent | 'new' | null>(null)
  const next = events.filter((e) => e.date >= day)
  const past = events.filter((e) => e.date < day).reverse()
  return (
    <div className="stack">
      <div className="row">
        <span className="grow" />
        <button className="btn sm primary" onClick={() => setOpen('new')}>
          <Icon name="plus" size={16} /> Examen o entrega
        </button>
      </div>
      {next.length === 0 ? (
        <div className="card">
          <Empty>No hay exámenes ni entregas apuntados.</Empty>
        </div>
      ) : (
        <div className="grid-auto" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))' }}>
          {next.map((e) => (
            <Countdown key={e.id} event={e} subject={subject} onOpen={() => setOpen(e)} />
          ))}
        </div>
      )}
      {past.length > 0 && (
        <>
          <span className="label">Pasados</span>
          <div className="card list">
            {past.map((e) => (
              <button key={e.id} className="list-item" onClick={() => setOpen(e)}>
                <span className="grow">{e.title}</span>
                <span className="xs muted">{formatShort(e.date)}</span>
              </button>
            ))}
          </div>
        </>
      )}
      <p className="xs muted" style={{ margin: 0 }}>
        Los exámenes antiguos (PDF) se guardan en Archivos con el tipo “Examen antiguo”.
      </p>
      {open && <EventSheet event={open === 'new' ? undefined : open} defaultSubjectId={subjectId} subjects={subjects} onClose={() => setOpen(null)} />}
    </div>
  )
}

function ScheduleTab({ subjectId }: { subjectId: string }) {
  const classes = useLiveQuery(() => db.classes.where('subjectId').equals(subjectId).toArray(), [subjectId], [] as ClassSlot[])
  const [open, setOpen] = useState<ClassSlot | 'new' | null>(null)
  const sorted = [...classes].sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start))
  return (
    <div className="stack">
      <div className="card list">
        {sorted.length === 0 ? (
          <Empty>Sin clases en el horario.</Empty>
        ) : (
          sorted.map((c) => (
            <button key={c.id} className="list-item" onClick={() => setOpen(c)}>
              <span className="tnum" style={{ width: 96, flex: 'none', textTransform: 'capitalize' }}>
                {WEEKDAYS[c.weekday - 1]}
              </span>
              <span className="stack grow" style={{ gap: 2 }}>
                <span style={{ fontWeight: 600 }}>
                  {c.start}–{c.end} · {c.type}
                </span>
                <span className="xs muted">
                  {CLASS_TYPE_LABEL[c.type]} · {c.room || 'Sin aula'} · del {formatShort(c.from)} al {formatShort(c.until)}
                </span>
              </span>
            </button>
          ))
        )}
      </div>
      <div className="row">
        <button className="btn sm" onClick={() => setOpen('new')}>
          <Icon name="plus" size={16} /> Añadir clase
        </button>
      </div>
      {open && <ClassSheet slot={open === 'new' ? undefined : open} subjectId={subjectId} defaults={classes[0]} onClose={() => setOpen(null)} />}
    </div>
  )
}
