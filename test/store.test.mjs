import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PromptStore, encodeSessionFile, normalizeSessionRecord } from '../lib/store.js'

const base = join(process.cwd(), '.test-tmp')
test.before(async () => { await mkdir(base, { recursive: true }) })
const entryOf = (id) => ({
  id, sessionId: 's:with/slash?', at: Date.now(), strategy: 'polish', original: `草稿 ${id}`,
  candidates: [{ id: 'A', label: '润色后', text: `改写 ${id}` }], scores: [], summary: 's', recommendedId: 'A',
})

test('history roundtrip and newest-last ordering survive a new instance', async () => {
  const dir = await mkdtemp(join(base, 'roundtrip-'))
  try {
    const s1 = new PromptStore(dir)
    await s1.addEntry('s:with/slash?', entryOf('e1'))
    await s1.addEntry('s:with/slash?', entryOf('e2'))
    let record = await s1.getRecord('s:with/slash?')
    assert.deepEqual(record.entries.map(e => e.id), ['e1', 'e2'])
    assert.equal(record.entries[0].original, '草稿 e1')
    const onDisk = JSON.parse(await readFile(join(dir, 'sessions', encodeSessionFile('s:with/slash?')), 'utf8'))
    assert.equal(onDisk.entries.length, 2)

    const s2 = new PromptStore(dir)
    record = await s2.getRecord('s:with/slash?')
    assert.equal(record.entries.length, 2)
    assert.equal((await s2.getEntry('s:with/slash?', 'e2')).original, '草稿 e2')
    assert.equal('applications' in record, false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('draft undo snapshots are LIFO and preserve exact original text', async () => {
  const dir = await mkdtemp(join(base, 'undo-'))
  try {
    const store = new PromptStore(dir)
    const original = '帮我写一个代码审查机器人\n{{cwd}} 保留'
    await store.pushDraftUndo('s1', { before: original, after: '改写一', at: 10, entryId: 'e1' })
    await store.pushDraftUndo('s1', { before: '改写一', after: '改写二', at: 20, entryId: 'e2' })
    assert.equal((await store.popDraftUndo('s1')).before, '改写一')
    assert.equal((await store.popDraftUndo('s1')).before, original)
    assert.equal(await store.popDraftUndo('s1'), undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('history cap trims oldest entries', async () => {
  const dir = await mkdtemp(join(base, 'cap-'))
  try {
    const store = new PromptStore(dir)
    for (let i = 0; i < 8; i++) await store.addEntry('s', entryOf(`e${i}`), 5)
    const record = await store.getRecord('s')
    assert.deepEqual(record.entries.map(e => e.id), ['e3', 'e4', 'e5', 'e6', 'e7'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('corrupt history is moved aside and normalized, not allowed to crash', async () => {
  const dir = await mkdtemp(join(base, 'corrupt-'))
  try {
    await mkdir(join(dir, 'sessions'), { recursive: true })
    const file = join(dir, 'sessions', encodeSessionFile('bad'))
    await writeFile(file, '{not valid json', 'utf8')
    const store = new PromptStore(dir)
    const record = await store.getRecord('bad')
    assert.equal(record.entries.length, 0)
    const recovered = await readFile(file, 'utf8').catch(() => null)
    assert.equal(recovered, null)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('legacy applied-prompt records are ignored and dropped on normalization', () => {
  const normalized = normalizeSessionRecord('x', {
    entries: [null, { id: 'ok' }],
    applications: [{ entryId: 'ok', afterText: 'old system prompt text' }],
    draftUndos: [1, { before: '原始', after: '改写', at: 1, entryId: 'ok' }],
  })
  assert.equal(normalized.entries.length, 1)
  assert.equal('applications' in normalized, false)
  assert.equal(normalized.draftUndos.length, 1)
  assert.equal(normalized.draftUndos[0].before, '原始')
})

test.after(async () => { await rm(base, { recursive: true, force: true }).catch(() => {}) })
