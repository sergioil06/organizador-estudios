/**
 * Dudas del chat → notas. Cuando Sergio pregunta teoría o cómo se resuelve un tipo de ejercicio,
 * la respuesta se guarda como nota en su asignatura (y en su tema). Si vuelve a preguntar lo mismo,
 * no se crea otra: se enlaza la nota que ya tenía.
 */
import { db, uid, type ChatNoteLink, type Note } from '../db'
import { aiChatNote } from './ai'

export const CHAT_NOTE_TAG = 'duda'
const SETTING = 'chatAutoNotes'

export async function chatAutoNotesOn(): Promise<boolean> {
  const s = await db.settings.get(SETTING)
  return s?.value !== false
}

export async function setChatAutoNotes(on: boolean): Promise<void> {
  await db.settings.put({ key: SETTING, value: on })
}

/** Texto comparable: sin tildes, mayúsculas, signos ni espacios de más. */
export function normalizeQuestion(q: string): string {
  return q
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ñ$^=+\-*/() ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Una sola a la vez: si llegan dos preguntas iguales seguidas, la segunda ya ve la nota de la primera.
let queue: Promise<unknown> = Promise.resolve()

/**
 * Intenta guardar como nota la respuesta `answerId` a la pregunta `question`. Devuelve qué pasó.
 * Con `force` (botón «Guardar como nota») se guarda aunque la IA no la vea como duda de estudio, pero nunca duplicada.
 */
export function saveChatAnswerAsNote(subjectId: string, question: string, answerId: string, force = false): Promise<ChatNoteLink> {
  const run = queue.then(() => doSave(subjectId, question, answerId, force))
  queue = run.catch(() => undefined)
  return run
}

async function doSave(subjectId: string, question: string, answerId: string, force: boolean): Promise<ChatNoteLink> {
  let link: ChatNoteLink
  try {
    link = await decide(subjectId, question, answerId, force)
  } catch (err) {
    console.error('Nota desde el chat', err)
    link = { status: 'error' }
  }
  await db.chats.update(answerId, { note: link })
  return link
}

async function decide(subjectId: string, question: string, answerId: string, force: boolean): Promise<ChatNoteLink> {
  const [subject, answer] = await Promise.all([db.subjects.get(subjectId), db.chats.get(answerId)])
  if (!subject || !answer?.text.trim()) return { status: 'skipped' }

  const notes = (await db.notes.where('subjectId').equals(subjectId).toArray()).filter((n) => n.tags.includes(CHAT_NOTE_TAG))
  const norm = normalizeQuestion(question)

  // Misma pregunta escrita igual (salvo tildes/mayúsculas): no hace falta preguntar a la IA.
  const same = notes.find((n) => (n.questions ?? []).some((x) => normalizeQuestion(x) === norm))
  if (same) return { status: 'duplicate', noteId: same.id, title: same.title }

  const existing = notes
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 120)
    .map((n) => ({ id: n.id, title: n.title, topic: n.topic, questions: n.questions ?? [], preview: stripForPreview(n.body) }))
  const d = await aiChatNote({ subject, question, answer: answer.text, existing })
  if (!d.save && !force) return { status: 'skipped' }

  if (d.duplicateOf) {
    const old = await db.notes.get(d.duplicateOf)
    if (old) {
      // Se apunta la nueva forma de preguntarlo para reconocerla a la primera la próxima vez (sin tocar el texto ni la fecha).
      await db.notes.update(old.id, { questions: [...(old.questions ?? []), question].slice(-10) })
      return { status: 'duplicate', noteId: old.id, title: old.title }
    }
  }

  const body = d.body || answer.text.trim()
  const now = Date.now()
  const note: Note = {
    id: uid(),
    title: d.title || question.slice(0, 60),
    subjectId,
    topic: d.topic,
    body: `> **Duda:** ${question.replace(/\s*\n\s*/g, ' ')}\n\n${body}`,
    tags: [CHAT_NOTE_TAG],
    fileIds: [],
    questions: [question],
    createdAt: now,
    updatedAt: now,
  }
  await db.notes.add(note)
  return { status: 'saved', noteId: note.id, title: note.title }
}

function stripForPreview(body: string): string {
  return body
    .replace(/^> \*\*Duda:\*\*.*$/m, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}
