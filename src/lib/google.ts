/**
 * Conexión con tu cuenta de Google (inicio de sesión, Drive y Calendar).
 * Usa Google Identity Services. El permiso (token) dura una hora; se guarda en este
 * dispositivo para que la app siga sincronizando aunque la cierres y la vuelvas a abrir.
 * Cuando caduca, la sincronización automática NO abre la ventana de Google (el navegador
 * la bloquearía): la app muestra «Reconectar» y se renueva con un toque.
 */
import { db } from '../db'

const SCOPE_DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file' // solo los archivos que crea esta app
const SCOPE_DRIVE_APPDATA = 'https://www.googleapis.com/auth/drive.appdata' // carpeta oculta para la sincronización
const SCOPE_CALENDAR = 'https://www.googleapis.com/auth/calendar.events' // crear y leer eventos
const SCOPES = ['openid', 'email', 'profile', SCOPE_DRIVE_FILE, SCOPE_DRIVE_APPDATA, SCOPE_CALENDAR].join(' ')
const NEEDED = [SCOPE_DRIVE_FILE, SCOPE_DRIVE_APPDATA, SCOPE_CALENDAR]

interface TokenResponse {
  access_token?: string
  expires_in?: number
  scope?: string
  error?: string
  error_description?: string
}
interface TokenClient {
  requestAccessToken: (o?: { prompt?: string; hint?: string; login_hint?: string }) => void
}
declare global {
  interface Window {
    google?: { accounts: { oauth2: { initTokenClient: (c: object) => TokenClient; revoke: (t: string, cb?: () => void) => void } } }
  }
}

/** La sincronización necesita que toques «Reconectar» (el permiso de Google caducó). */
export class NeedsAuthError extends Error {
  constructor() {
    super('El permiso de Google caducó. Toca «Reconectar» para seguir sincronizando.')
    this.name = 'NeedsAuthError'
  }
}

const TOKEN_KEY = 'organizador:googleToken'
const HINT_KEY = 'organizador:googleEmail'

let token: string | null = null
let tokenExp = 0
let client: TokenClient | null = null
let onTokenResponse: ((r: TokenResponse) => void) | null = null
let onTokenError: ((e: { type?: string }) => void) | null = null

function store(key: string, value: string | null) {
  try {
    if (value == null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    /* modo privado: no pasa nada, solo dura mientras la app esté abierta */
  }
}
function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

// Recupera el permiso guardado (si aún no ha caducado).
try {
  const saved = JSON.parse(read(TOKEN_KEY) ?? 'null') as { t: string; exp: number } | null
  if (saved && saved.exp > Date.now() + 60_000) {
    token = saved.t
    tokenExp = saved.exp
  }
} catch {
  /* ignorar */
}

export function clientId(): string {
  return (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim() ?? ''
}

export function googleConfigured(): boolean {
  return !!clientId()
}

export function hasValidToken(): boolean {
  return !!token && Date.now() < tokenExp - 60_000
}

export async function isConnected(): Promise<boolean> {
  return !!(await db.settings.get('googleEmail'))?.value
}

let scriptPromise: Promise<void> | null = null
function loadScript(): Promise<void> {
  if (window.google?.accounts) return Promise.resolve()
  if (scriptPromise) return scriptPromise
  scriptPromise = new Promise<void>((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://accounts.google.com/gsi/client'
    s.async = true
    s.onload = () => resolve()
    s.onerror = () => {
      scriptPromise = null
      s.remove()
      reject(new Error('No se pudo cargar el inicio de sesión de Google. Revisa tu conexión (o un bloqueador de anuncios).'))
    }
    document.head.appendChild(s)
  })
  return scriptPromise
}

function ensureClient(): TokenClient {
  if (!client) {
    client = window.google!.accounts.oauth2.initTokenClient({
      client_id: clientId(),
      scope: SCOPES,
      // Los manejadores se cambian en cada petición; así ninguna se queda colgada para siempre.
      callback: (r: TokenResponse) => onTokenResponse?.(r),
      error_callback: (e: { type?: string }) => onTokenError?.(e),
    })
  }
  return client
}

/** Carga Google al abrir la app para que «Conectar»/«Reconectar» abra la ventana al instante. */
export function preloadGoogle(): void {
  if (!googleConfigured()) return
  void db.settings.get('googleEmail').then((s) => {
    if (s?.value) store(HINT_KEY, String(s.value))
  })
  loadScript()
    .then(() => ensureClient())
    .catch(() => {})
}

function popupError(type?: string): string {
  switch (type) {
    case 'popup_failed_to_open':
      return 'El navegador bloqueó la ventana de Google. Permite las ventanas emergentes para esta web y vuelve a intentarlo.'
    case 'popup_closed':
      return 'Se cerró la ventana de Google antes de terminar.'
    default:
      return `No se pudo abrir el inicio de sesión de Google (${type ?? 'error desconocido'}).`
  }
}

function grantError(r: TokenResponse): string {
  if (r.error === 'access_denied') return 'No diste permiso en la ventana de Google.'
  return `Google no dio permiso: ${r.error_description ?? r.error ?? 'error desconocido'}.`
}

let pending: { promise: Promise<string>; reject: (e: Error) => void } | null = null

/**
 * Devuelve un permiso de Google válido.
 * - Sin `interactive` nunca abre ventanas: si caducó lanza NeedsAuthError.
 * - Con `interactive` abre la ventana de Google. Llámalo directamente desde un toque/clic,
 *   sin esperas antes, o el navegador bloqueará la ventana.
 */
export function getToken(interactive: boolean | 'consent' = false): Promise<string> {
  if (hasValidToken() && interactive !== 'consent') return Promise.resolve(token!)
  if (!interactive) return Promise.reject(new NeedsAuthError())
  if (!googleConfigured()) return Promise.reject(new Error('Google no está configurado todavía (falta VITE_GOOGLE_CLIENT_ID en Vercel).'))
  // Si había una petición a medias (p. ej. cerraste la ventana sin que Google avisara), se descarta.
  pending?.reject(new Error('Se canceló la petición anterior.'))

  let rejectFn!: (e: Error) => void
  const promise = new Promise<string>((resolve, reject) => {
    rejectFn = reject
    const hint = read(HINT_KEY) ?? undefined
    onTokenResponse = (r) => {
      if (!r.access_token) return reject(new Error(grantError(r)))
      const granted = (r.scope ?? '').split(' ')
      if (!NEEDED.every((s) => granted.includes(s))) {
        return reject(new Error('Falta permiso: en la ventana de Google marca todas las casillas (Drive y Calendar) y vuelve a conectar.'))
      }
      token = r.access_token
      tokenExp = Date.now() + (r.expires_in ?? 3600) * 1000
      store(TOKEN_KEY, JSON.stringify({ t: token, exp: tokenExp }))
      resolve(token)
    }
    onTokenError = (e) => reject(new Error(popupError(e?.type)))
    const open = () => ensureClient().requestAccessToken({ prompt: !hint ? 'select_account consent' : interactive === 'consent' ? 'consent' : '', ...(hint ? { hint, login_hint: hint } : {}) })
    // Si Google ya está cargado, la ventana se abre en este mismo toque (si no, el navegador la bloquearía).
    if (window.google?.accounts) open()
    else loadScript().then(open, reject)
  })
  const entry = { promise, reject: rejectFn }
  pending = entry
  promise.then(
    () => pending === entry && (pending = null),
    () => pending === entry && (pending = null),
  )
  return promise
}

/** Conecta (o vuelve a conectar) tu cuenta. `consent` vuelve a enseñar todas las casillas de permisos. */
export async function connectGoogle(consent = false): Promise<string> {
  const t = await getToken(consent ? 'consent' : true)
  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${t}` } })
  if (!res.ok) throw new Error(`Google no devolvió tu cuenta (${res.status}).`)
  const me = await res.json()
  const prev = (await db.settings.get('driveAccount'))?.value as string | undefined
  if (prev && prev !== me.email) await switchedAccount()
  await db.settings.put({ key: 'driveAccount', value: me.email })
  await db.settings.put({ key: 'googleEmail', value: me.email })
  await db.settings.put({ key: 'googleName', value: me.given_name ?? me.name })
  store(HINT_KEY, me.email)
  return me.email as string
}

/**
 * Has conectado otra cuenta de Google: los archivos que ya se subieron al Drive de la cuenta
 * anterior se vuelven a subir al Drive nuevo (los que están en este dispositivo).
 * Los eventos de Calendar se vuelven a crear solos en el calendario nuevo.
 */
async function switchedAccount() {
  folderCache.clear()
  const files = await db.files.toArray()
  for (const f of files) {
    if (f.blob && f.driveId) await db.files.update(f.id, { driveId: undefined, _g: 0 } as never)
  }
  const events = await db.events.toArray()
  for (const e of events) if (e.gcalId) await db.events.update(e.id, { gcalId: undefined, _g: 0 } as never)
  const tasks = await db.tasks.toArray()
  for (const t of tasks) if (t.gcalId) await db.tasks.update(t.id, { gcalId: undefined, _g: 0 } as never)
}

export async function disconnectGoogle(): Promise<void> {
  if (token) window.google?.accounts.oauth2.revoke(token)
  token = null
  tokenExp = 0
  store(TOKEN_KEY, null)
  store(HINT_KEY, null)
  await db.settings.delete('googleEmail')
}

function forgetToken() {
  token = null
  tokenExp = 0
  store(TOKEN_KEY, null)
}

export async function gfetch(url: string, init: RequestInit = {}): Promise<Response> {
  const t = await getToken()
  const res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${t}` } })
  if (res.status === 401) {
    // Google revocó o caducó el permiso antes de tiempo: hay que reconectar con un toque.
    forgetToken()
    throw new NeedsAuthError()
  }
  return res
}

/** Convierte una respuesta de error de Google en un mensaje que se entienda. */
async function googleError(res: Response, api: 'Drive' | 'Calendar'): Promise<Error> {
  let reason = ''
  let message = ''
  try {
    const j = await res.clone().json()
    reason = j?.error?.errors?.[0]?.reason ?? j?.error?.status ?? ''
    message = j?.error?.message ?? ''
  } catch {
    /* sin cuerpo */
  }
  if (reason === 'accessNotConfigured' || /has not been used|is disabled/i.test(message)) {
    return new Error(`La API de Google ${api} no está activada en tu proyecto de Google Cloud. Actívala en console.cloud.google.com › APIs y servicios › Biblioteca (busca "Google ${api} API") y espera un par de minutos.`)
  }
  if (reason === 'storageQuotaExceeded' || /storage quota/i.test(message)) {
    return new Error('Tu Google Drive está lleno, así que no se puede guardar nada (ni siquiera los datos de la app). Libera espacio en one.google.com/storage (Drive, Gmail y Fotos comparten los 15 GB) y vuelve a sincronizar.')
  }
  if (res.status === 403 && /insufficient|scope/i.test(`${reason} ${message}`)) {
    forgetToken()
    return new Error(`Falta el permiso de ${api}. Pulsa «Volver a dar permiso» en Ajustes y marca todas las casillas.`)
  }
  return new Error(`${api} respondió ${res.status}${message ? `: ${message}` : ''}`)
}

async function okJson(res: Response, api: 'Drive' | 'Calendar') {
  if (!res.ok) throw await googleError(res, api)
  return res.json()
}

/* ---------------- Drive ---------------- */

const DRIVE = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'

async function multipart(meta: object, body: Blob | string, mime: string, url: string, method: 'POST' | 'PATCH') {
  const form = new FormData()
  form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }))
  form.append('file', typeof body === 'string' ? new Blob([body], { type: mime }) : body)
  const res = await gfetch(`${url}${url.includes('?') ? '&' : '?'}uploadType=multipart&fields=id`, { method, body: form })
  return (await okJson(res, 'Drive')).id as string
}

/**
 * Lee el archivo de sincronización de la carpeta oculta de la app.
 * Si por un fallo antiguo hay varias copias, las devuelve todas (la más antigua primero)
 * para juntarlas en una sola: así todos tus dispositivos usan la misma.
 */
export async function readAppData(name: string): Promise<{ id: string; data: unknown }[]> {
  const q = encodeURIComponent(`name='${name}'`)
  const list = await okJson(await gfetch(`${DRIVE}/files?spaces=appDataFolder&q=${q}&orderBy=createdTime&fields=files(id)`), 'Drive')
  const out: { id: string; data: unknown }[] = []
  for (const f of (list.files ?? []) as { id: string }[]) {
    const res = await gfetch(`${DRIVE}/files/${f.id}?alt=media`)
    out.push({ id: f.id, data: await okJson(res, 'Drive') })
  }
  return out
}

export async function deleteAppData(id: string): Promise<void> {
  await gfetch(`${DRIVE}/files/${id}`, { method: 'DELETE' })
}

export async function writeAppData(name: string, data: unknown, id?: string): Promise<string> {
  const body = JSON.stringify(data)
  if (id) return multipart({}, body, 'application/json', `${UPLOAD}/files/${id}`, 'PATCH')
  return multipart({ name, parents: ['appDataFolder'] }, body, 'application/json', `${UPLOAD}/files`, 'POST')
}

const folderCache = new Map<string, string>()

/** Busca o crea una carpeta visible en tu Drive (dentro de su carpeta padre). */
export async function ensureFolder(name: string, parent?: string): Promise<string> {
  const ck = `${parent ?? 'root'}/${name}`
  if (folderCache.has(ck)) return folderCache.get(ck)!
  const safe = name.replace(/'/g, "\\'")
  const q = encodeURIComponent(`name='${safe}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parent ? ` and '${parent}' in parents` : ''}`)
  const list = await okJson(await gfetch(`${DRIVE}/files?q=${q}&fields=files(id)`), 'Drive')
  let id = list.files?.[0]?.id as string | undefined
  if (!id) {
    const res = await gfetch(`${DRIVE}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(parent ? { parents: [parent] } : {}) }),
    })
    id = (await okJson(res, 'Drive')).id as string
  }
  folderCache.set(ck, id)
  return id
}

export async function uploadToDrive(blob: Blob, name: string, path: string[]): Promise<string> {
  let parent: string | undefined
  for (const p of ['Organizador de estudios', ...path]) parent = await ensureFolder(p, parent)
  return multipart({ name, parents: parent ? [parent] : [] }, blob, blob.type || 'application/octet-stream', `${UPLOAD}/files`, 'POST')
}

export async function moveInDrive(id: string, name: string, path: string[]): Promise<void> {
  let parent: string | undefined
  for (const p of ['Organizador de estudios', ...path]) parent = await ensureFolder(p, parent)
  const meta = await (await gfetch(`${DRIVE}/files/${id}?fields=parents`)).json()
  const remove = (meta.parents ?? []).join(',')
  await gfetch(`${DRIVE}/files/${id}?addParents=${parent}&removeParents=${remove}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  })
}

export async function downloadFromDrive(id: string): Promise<Blob> {
  const res = await gfetch(`${DRIVE}/files/${id}?alt=media`)
  if (!res.ok) throw new Error('No se pudo descargar el archivo de Drive.')
  return res.blob()
}

export async function trashInDrive(id: string): Promise<void> {
  await gfetch(`${DRIVE}/files/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) })
}

/* ---------------- Calendar ---------------- */

const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'

export interface GEvent {
  id?: string
  summary: string
  description?: string
  location?: string
  start: { date?: string; dateTime?: string; timeZone?: string }
  end: { date?: string; dateTime?: string; timeZone?: string }
  reminders?: { useDefault: boolean; overrides?: { method: 'popup'; minutes: number }[] }
  colorId?: string
  extendedProperties?: { private: Record<string, string> }
}

export async function upsertCalendarEvent(ev: GEvent, id?: string): Promise<string> {
  const res = await gfetch(id ? `${CAL}/${id}` : CAL, {
    method: id ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ev),
  })
  if (res.status === 404 || res.status === 410) return upsertCalendarEvent(ev) // lo borraron en Google: lo volvemos a crear
  return (await okJson(res, 'Calendar')).id as string
}

export async function deleteCalendarEvent(id: string): Promise<void> {
  const res = await gfetch(`${CAL}/${id}`, { method: 'DELETE' })
  if (!res.ok && res.status !== 404 && res.status !== 410) throw await googleError(res, 'Calendar')
}

export async function listCalendarEvents(timeMin: string, timeMax: string): Promise<GEvent[]> {
  const out: GEvent[] = []
  let pageToken = ''
  do {
    const url = `${CAL}?singleEvents=true&orderBy=startTime&maxResults=2500&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}${pageToken ? `&pageToken=${pageToken}` : ''}`
    const json = await okJson(await gfetch(url), 'Calendar')
    out.push(...(json.items ?? []))
    pageToken = json.nextPageToken ?? ''
  } while (pageToken)
  return out
}
