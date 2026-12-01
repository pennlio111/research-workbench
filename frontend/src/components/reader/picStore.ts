/**
 * Where the pictures themselves are kept.
 *
 * A screenshot pasted into a question is most of the question, and a transcript
 * that keeps the words and throws the picture away is one you cannot read back:
 * "what number is reported for the named method in this figure?" means nothing
 * a week later without the figure. But a picture is megabytes and
 * `localStorage` is a five-megabyte drawer shared with everything else the
 * reader stores — so the transcript keeps a thumbnail and an id, and the
 * picture itself comes here. IndexedDB stores a Blob as a Blob rather than as
 * base64 text, and is measured in hundreds of megabytes.
 *
 * What is kept is the *original*, at whatever size it arrived. The copy that
 * went to the model was cut to 1600px on the long edge because that is all a
 * vision model reads, and undoing that cut is exactly what you want when you
 * come back to check a number off an axis.
 *
 * Every failure in here is survivable and none of them is worth a dialog:
 * private browsing refuses to open a database at all, a quota can be full, and
 * a browser under storage pressure may evict the whole thing. In each case the
 * thumbnail is still in the transcript, and the enlarged view says plainly that
 * the full picture is no longer around.
 */

const DB_NAME = 'workbench.pictures'
const STORE = 'pictures'
const VERSION = 1

/** The thread a picture belongs to, so orphans can be swept without touching
 *  another paper's. The same string the transcript is stored under. */
export const threadOf = (paperId: string) => `workbench.ask.${paperId}`

export interface KeptPicture {
  id: string
  thread: string
  at: number
  name: string
  media_type: string
  /** Natural size of what is stored — not of the copy that was sent. */
  w: number
  h: number
  blob: Blob
}

/** Opened once and shared. A failed open is remembered as a failure, so a
 *  browser that cannot do this is not asked again on every thumbnail. */
let opening: Promise<IDBDatabase | null> | null = null

function open(): Promise<IDBDatabase | null> {
  if (opening) return opening
  opening = new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest
    try {
      req = indexedDB.open(DB_NAME, VERSION)
    } catch {
      resolve(null)
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' }).createIndex('thread', 'thread')
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => resolve(null)
    req.onblocked = () => resolve(null)
  })
  return opening
}

/** An id for a picture. `randomUUID` is only there in a secure context, and the
 *  workbench is sometimes opened over a plain LAN address. */
export function picId(): string {
  try {
    if (crypto?.randomUUID) return crypto.randomUUID()
  } catch {
    /* fall through */
  }
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

/** Put a picture away. Resolves either way — a full quota loses the original,
 *  not the question. */
export async function keep(rec: KeptPicture): Promise<boolean> {
  const db = await open()
  if (!db) return false
  return new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(rec)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

/** Fetch one back. Null covers all of: no database, never stored, evicted. */
export async function find(id: string): Promise<KeptPicture | null> {
  const db = await open()
  if (!db) return null
  return new Promise<KeptPicture | null>((resolve) => {
    try {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(id)
      req.onsuccess = () => resolve((req.result as KeptPicture) ?? null)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

/**
 * Drop this thread's pictures that nothing points at any more.
 *
 * The transcript is capped at forty exchanges; without this, the pictures from
 * the ones that fell off the end would stay on disk forever. Scoped to one
 * thread because the set of live ids is only known for one thread at a time —
 * sweeping globally against it would delete every other paper's.
 */
export async function sweep(thread: string, alive: Set<string>): Promise<void> {
  const db = await open()
  if (!db) return
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite')
      const cur = tx.objectStore(STORE).index('thread').openCursor(IDBKeyRange.only(thread))
      cur.onsuccess = () => {
        const c = cur.result
        if (!c) return
        if (!alive.has((c.value as KeptPicture).id)) c.delete()
        c.continue()
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}
