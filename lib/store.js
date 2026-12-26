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
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
export function emptySessionRecord(sessionId) {
    return { version: 1, sessionId, updatedAt: 0, entries: [], draftUndos: [] };
}
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** Be tolerant of older fields but never let malformed data crash the host plugin. */
export function normalizeSessionRecord(sessionId, input) {
    if (!isObject(input))
        return emptySessionRecord(sessionId);
    const entries = Array.isArray(input.entries) ? input.entries.filter(isObject) : [];
    const draftUndos = Array.isArray(input.draftUndos) ? input.draftUndos.filter(isObject) : [];
    return {
        version: 1,
        sessionId,
        updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : 0,
        entries,
        draftUndos,
    };
}
export function encodeSessionFile(sessionId) {
    const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    return `${safe || 'session'}.json`;
}
export class PromptStore {
    rootDir;
    cache = new Map();
    tail = Promise.resolve();
    constructor(rootDir) {
        this.rootDir = rootDir;
    }
    run(task) {
        const result = this.tail.then(task, task);
        this.tail = result.then(() => undefined, () => undefined);
        return result;
    }
    fileOf(sessionId) {
        return join(this.rootDir, 'sessions', encodeSessionFile(sessionId));
    }
    async load(sessionId) {
        const cached = this.cache.get(sessionId);
        if (cached !== undefined)
            return cached;
        const file = this.fileOf(sessionId);
        let text;
        try {
            text = await readFile(file, 'utf8');
        }
        catch {
            const fresh = emptySessionRecord(sessionId);
            this.cache.set(sessionId, fresh);
            return fresh;
        }
        let record;
        try {
            record = normalizeSessionRecord(sessionId, JSON.parse(text));
        }
        catch {
            // Preserve the unreadable file for diagnosis instead of overwriting it silently.
            await rename(file, `${file}.corrupt-${Date.now()}`).catch(() => { });
            record = emptySessionRecord(sessionId);
        }
        this.cache.set(sessionId, record);
        return record;
    }
    async write(sessionId, record) {
        await mkdir(join(this.rootDir, 'sessions'), { recursive: true });
        const file = this.fileOf(sessionId);
        const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        try {
            await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
            await rename(temp, file);
        }
        catch (error) {
            await rm(temp, { force: true }).catch(() => { });
            throw error;
        }
    }
    /** Return a detached snapshot of one session's record. */
    getRecord(sessionId) {
        return this.run(async () => structuredClone(await this.load(sessionId)));
    }
    /** Serialize one read-modify-write over the session record. */
    mutate(sessionId, mutator) {
        return this.run(async () => {
            const current = await this.load(sessionId);
            const draft = structuredClone(current);
            const result = await mutator(draft);
            draft.updatedAt = Date.now();
            await this.write(sessionId, draft);
            this.cache.set(sessionId, draft);
            return result;
        });
    }
    addEntry(sessionId, entry, keep = 50) {
        return this.mutate(sessionId, draft => {
            draft.entries.push(entry);
            if (draft.entries.length > keep)
                draft.entries.splice(0, draft.entries.length - keep);
        });
    }
    getEntry(sessionId, id) {
        return this.run(async () => {
            const record = await this.load(sessionId);
            return structuredClone(record.entries.find(entry => entry.id === id));
        });
    }
    pushDraftUndo(sessionId, undo, keep = 20) {
        return this.mutate(sessionId, draft => {
            draft.draftUndos.push(undo);
            if (draft.draftUndos.length > keep)
                draft.draftUndos.splice(0, draft.draftUndos.length - keep);
        });
    }
    popDraftUndo(sessionId) {
        return this.mutate(sessionId, draft => draft.draftUndos.pop());
    }
}
