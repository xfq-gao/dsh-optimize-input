/**
 * Durable draft-editing history for one profile.
 *
 * Data lives under <DSH_HOME>/optimize-input (or an explicit root for tests):
 *   sessions/<encoded session id>.json  — last 50 edit results and a draft undo stack
 * Writes are serialized per store instance and committed through a same-directory
 * temp file + rename, so a crash never leaves a half-written history file.
 *
 * Records written by the earlier prompt-engineering version may still contain an
 * `applications` array. It is ignored on load: this version never edits session prompts.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { StoredEntry } from './diff.js'

export interface DraftUndoRecord {
  readonly before: string
  readonly after: string
  readonly at: number
  readonly entryId: string | null
}

export interface SessionRecord {
  version: 1
  sessionId: string
  updatedAt: number
  entries: StoredEntry[]
  draftUndos: DraftUndoRecord[]
}

export function emptySessionRecord(sessionId: string): SessionRecord {
  return { version: 1, sessionId, updatedAt: 0, entries: [], draftUndos: [] }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Be tolerant of older fields but never let malformed data crash the host plugin. */
export function normalizeSessionRecord(sessionId: string, input: unknown): SessionRecord {
  if (!isObject(input)) return emptySessionRecord(sessionId)
  const entries = Array.isArray(input.entries) ? input.entries.filter(isObject) as unknown as StoredEntry[] : []
  const draftUndos = Array.isArray(input.draftUndos) ? input.draftUndos.filter(isObject) as unknown as DraftUndoRecord[] : []
  return {
    version: 1,
    sessionId,
    updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : 0,
    entries,
    draftUndos,
  }
}

export function encodeSessionFile(sessionId: string): string {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
  return `${safe || 'session'}.json`
}

export class PromptStore {
  private readonly cache = new Map<string, SessionRecord>()
  private tail: Promise<unknown> = Promise.resolve()

  constructor(readonly rootDir: string) {}

  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  private fileOf(sessionId: string): string {
    return join(this.rootDir, 'sessions', encodeSessionFile(sessionId))
  }

  private async load(sessionId: string): Promise<SessionRecord> {
    const cached = this.cache.get(sessionId)
    if (cached !== undefined) return cached
    const file = this.fileOf(sessionId)
    let text: string | undefined
    try {
      text = await readFile(file, 'utf8')
    } catch {
      const fresh = emptySessionRecord(sessionId)
      this.cache.set(sessionId, fresh)
      return fresh
    }
    let record: SessionRecord
    try {
      record = normalizeSessionRecord(sessionId, JSON.parse(text))
    } catch {
      // Preserve the unreadable file for diagnosis instead of overwriting it silently.
      await rename(file, `${file}.corrupt-${Date.now()}`).catch(() => {})
      record = emptySessionRecord(sessionId)
    }
    this.cache.set(sessionId, record)
    return record
  }

  private async write(sessionId: string, record: SessionRecord): Promise<void> {
    await mkdir(join(this.rootDir, 'sessions'), { recursive: true })
    const file = this.fileOf(sessionId)
    const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
      await rename(temp, file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  /** Return a detached snapshot of one session's record. */
  getRecord(sessionId: string): Promise<SessionRecord> {
    return this.run(async () => structuredClone(await this.load(sessionId)))
  }

  /** Serialize one read-modify-write over the session record. */
  mutate<T>(sessionId: string, mutator: (draft: SessionRecord) => T | Promise<T>): Promise<T> {
    return this.run(async () => {
      const current = await this.load(sessionId)
      const draft = structuredClone(current)
      const result = await mutator(draft)
      draft.updatedAt = Date.now()
      await this.write(sessionId, draft)
      this.cache.set(sessionId, draft)
      return result
    })
  }

  addEntry(sessionId: string, entry: StoredEntry, keep = 50): Promise<void> {
    return this.mutate(sessionId, draft => {
      draft.entries.push(entry)
      if (draft.entries.length > keep) draft.entries.splice(0, draft.entries.length - keep)
    })
  }

  getEntry(sessionId: string, id: string): Promise<StoredEntry | undefined> {
    return this.run(async () => {
      const record = await this.load(sessionId)
      return structuredClone(record.entries.find(entry => entry.id === id))
    })
  }

  pushDraftUndo(sessionId: string, undo: DraftUndoRecord, keep = 20): Promise<void> {
    return this.mutate(sessionId, draft => {
      draft.draftUndos.push(undo)
      if (draft.draftUndos.length > keep) draft.draftUndos.splice(0, draft.draftUndos.length - keep)
    })
  }

  popDraftUndo(sessionId: string): Promise<DraftUndoRecord | undefined> {
    return this.mutate(sessionId, draft => draft.draftUndos.pop())
  }

}
