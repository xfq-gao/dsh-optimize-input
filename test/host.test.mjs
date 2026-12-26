import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { apply, inject, __testing } from '../lib/index.js'
import { PromptStore } from '../lib/store.js'

const base = join(process.cwd(), '.test-host-tmp')
test.before(async () => { await mkdir(base, { recursive: true }) })
test.after(async () => { await rm(base, { recursive: true, force: true }).catch(() => {}) })

const RAMBLING = '嗯那个帮我写个贪吃蛇 能玩就行'
const EXPANDED = '帮我用 HTML + JavaScript 做一个可以直接在浏览器里玩的贪吃蛇小游戏。\n要求：\n- 方向键控制，吃到食物身体变长、速度逐级加快；撞墙或撞到自己就结束。\n- 显示当前得分与最高分，最高分保存在浏览器本地。\n- 提供暂停与重新开始按钮。\n- 单文件实现，双击即可运行，不依赖第三方库。'
const PUNCT_ONLY = '嗯那个帮我写个贪吃蛇，能玩就行。'

function replyWith(text) {
  return JSON.stringify({
    candidates: [{ id: 'A', label: '增强后', text }],
    scores: [
      { key: 'clarity', score: 5, reason: '交付物和操作方式都写明了' },
      { key: 'completeness', score: 4, reason: '补了运行方式与容错' },
      { key: 'organization', score: 4, reason: '要求按点列出' },
      { key: 'actionability', score: 5, reason: '可直接照着实现' },
      { key: 'tone', score: 5, reason: '简洁不啰嗦' },
    ],
    recommendedId: 'A', summary: '补全了交付形式、操作方式与结束条件。',
  })
}

function makeHarness(root, replies = [replyWith(EXPANDED)], options = {}) {
  const captured = { streams: [], prepares: [], sections: [], events: [], command: null, route: null, text: '' }
  let cursor = 0
  const llm = {
    async prepareCall(config, signal, configure) {
      captured.prepares.push(config)
      const configured = configure ? configure({ ...config }, options.modelInfo ?? {
        defaultMaxTokens: 16000,
        reasoning: { efforts: [{ id: 'high' }, { id: 'low' }, { id: 'minimal' }], defaultEffort: 'high' },
      }) : config
      return {
        config: { ...config, ...configured },
        async *stream(options) {
          captured.streams.push(options)
          captured.messages = options.messages
          const idx = Math.min(cursor++, replies.length - 1)
          const reply = replies[idx]
          const text = typeof reply === 'string' ? reply : (reply.text ?? '')
          const finish = typeof reply === 'string' ? { kind: 'stop' } : (reply.finish ?? { kind: 'stop' })
          yield { type: 'block-start', index: 0, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index: 0, text: 'internal reasoning ignored' }
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'internal reasoning ignored' } }
          if (text !== '') {
            yield { type: 'block-start', index: 1, blockType: 'text' }
            for (let i = 0; i < text.length; i += 37) yield { type: 'text-delta', index: 1, text: text.slice(i, i + 37) }
            yield { type: 'block-end', index: 1, block: { type: 'text', text } }
          }
          yield { type: 'finish', reason: finish }
        },
      }
    },
  }
  const agent = {
    id: 'sess-test-1',
    session: { id: 'sess-test-1' },
    model: { current: () => ({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }) },
    ctx: {
      systemPrompt: {
        section(definition) {
          captured.sections.push(definition)
          throw new Error('the optimizer must never register a session prompt section')
        },
      },
    },
  }
  const agents = new Map([[agent.id, agent]])
  const services = new Map([
    ['agents', { get: id => agents.get(id), list: () => [...agents.values()] }],
    ['llm', llm],
  ])
  const cleanups = []
  const ctx = {
    logger: { warn() {}, debug() {}, info() {}, error() {} },
    effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    on(event, listener) { captured.events.push({ event, listener }); return () => {} },
    get(name) { return services.get(name) },
    commands: { register(definition) { captured.command = definition; return () => {} } },
    webServer: { register(route) { captured.route = route; return () => {} } },
    llm,
    systemPrompt: { contractOnly: true },
  }
  return { ctx, captured, agent, cleanups }
}

test('host exports only draft-editing services and never registers session prompt sections', async () => {
  assert.deepEqual(inject, ['commands', 'llm', 'webServer'])
  const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.equal(source.includes('prompt:optimized'), false)
  assert.equal(source.includes('systemPrompt.section'), false)
  assert.equal('applyEntry' in __testing, false)
  assert.equal('revertSession' in __testing, false)
})

test('enhance by default really rewrites the drafted text and previews it', async () => {
  const root = await mkdtemp(join(base, 'enhance-'))
  try {
    const { ctx, captured, agent, cleanups } = makeHarness(root, [replyWith(EXPANDED)])
    apply(ctx, { enabled: true, storeDir: root })
    assert.equal(captured.command.name, 'optimize')
    assert.equal(captured.command.description.includes('增强补全'), true)
    assert.equal(captured.events.length, 0)

    const invocation = { agent, rawInput: RAMBLING, attachments: [], signal: new AbortController().signal, commandId: 'cmd-1' }
    const result = await captured.command.handler(invocation)
    assert.equal(result.kind, 'success', result.text)
    assert.ok(result.text.includes('方式：增强补全'), 'defaults to enhance')
    assert.ok(result.text.includes('【改写结果 A · 增强后】'))
    assert.ok(result.text.includes('完整性'))
    assert.ok(result.text.includes('只做了预览') || result.text.includes('仅预览'))
    assert.equal(captured.streams.length, 1, 'a substantive reply needs no retry')

    const sent = captured.streams[0].messages
    assert.ok(sent[0].content[0].text.includes('增强补全（enhance）'))
    assert.ok(sent[0].content[0].text.includes('示例一'), 'few-shot examples reach the model')
    assert.ok(sent[1].content[0].text.includes(RAMBLING))
    assert.equal(captured.sections.length, 0)

    const history = await captured.command.handler({ ...invocation, rawInput: 'history' })
    assert.ok(history.text.includes('当前会话优化记录（1 条）'))
    assert.ok(history.text.includes('增强补全'))
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a punctuation-only reply is retried once, then reported instead of shown as a 5/5 no-op', async () => {
  const root = await mkdtemp(join(base, 'noop-'))
  try {
    const { ctx, captured, agent, cleanups } = makeHarness(root, [replyWith(PUNCT_ONLY), replyWith(PUNCT_ONLY)])
    apply(ctx, { enabled: true, storeDir: root })
    const result = await captured.command.handler({ agent, rawInput: RAMBLING, attachments: [], signal: new AbortController().signal })
    assert.equal(result.kind, 'error')
    assert.ok(result.text.includes('只改了标点'), result.text)
    assert.equal(captured.streams.length, 2, 'exactly one retry')
    assert.equal(captured.streams[1].messages.length, 3, 'retry adds a nudge message')
    assert.ok(captured.streams[1].messages[2].content[0].text.includes('几乎完全一致'))
    const record = await new PromptStore(root).getRecord('sess-test-1')
    assert.equal(record.entries.length, 0, 'a no-op is never stored')
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the retry saves the run when the second reply is a real rewrite', async () => {
  const root = await mkdtemp(join(base, 'retry-'))
  try {
    const { ctx, captured, agent, cleanups } = makeHarness(root, [replyWith(PUNCT_ONLY), replyWith(EXPANDED)])
    apply(ctx, { enabled: true, storeDir: root })
    const result = await captured.command.handler({ agent, rawInput: RAMBLING, attachments: [], signal: new AbortController().signal })
    assert.equal(result.kind, 'success', result.text)
    assert.equal(captured.streams.length, 2)
    assert.ok(result.text.includes('【改写结果 A · 增强后】'))
    assert.ok(result.text.includes('单文件实现'))
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('polish accepts a clean text but flags the marginal change instead of pretending', async () => {
  const root = await mkdtemp(join(base, 'polish-'))
  try {
    const { ctx, captured, agent, cleanups } = makeHarness(root, [replyWith(PUNCT_ONLY)])
    apply(ctx, { enabled: true, storeDir: root })
    const result = await captured.command.handler({ agent, attachments: [], signal: new AbortController().signal, rawInput: `-s polish ${RAMBLING}` })
    assert.equal(result.kind, 'success', result.text)
    assert.equal(captured.streams.length, 1, 'polish is not forced to rewrite')
    assert.ok(result.text.includes('【提示】'), result.text)
    assert.ok(result.text.includes('增强补全'), 'suggests the stronger mode')
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('old prompt-application commands fail with an actionable message and never call the model', async () => {
  const root = await mkdtemp(join(base, 'removed-'))
  try {
    const { ctx, captured, agent, cleanups } = makeHarness(root, [replyWith(EXPANDED)])
    apply(ctx, { enabled: true, storeDir: root })
    const invocation = { agent, attachments: [], signal: new AbortController().signal }
    for (const raw of ['apply po-1', 'revert', 'undo']) {
      const out = await captured.command.handler({ ...invocation, rawInput: raw })
      assert.equal(out.kind, 'error', raw)
      assert.ok(out.text.includes('不再写入或撤销会话系统提示词'), raw)
      assert.ok(out.text.includes('写入输入框'), raw)
    }
    const bad = await captured.command.handler({ ...invocation, rawInput: '-s nope 测试' })
    assert.equal(bad.kind, 'error')
    assert.ok(bad.text.includes('未知方式'))
    const help = await captured.command.handler({ ...invocation, rawInput: '' })
    assert.ok(help.text.includes('enhance'))
    assert.ok(help.text.includes('写入输入框'))
    assert.equal(captured.streams.length, 0)
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('one-click quick-optimize uses a compact prompt, plain-text output and lowest reasoning effort', async () => {
  const root = await mkdtemp(join(base, 'quick-'))
  try {
    const { ctx, captured, cleanups } = makeHarness(root, [EXPANDED])
    const state = { ctx, config: {}, store: new PromptStore(root), activeRequests: new Set() }
    const res = await postJson(state, { action: 'quick-optimize', sessionId: 'sess-test-1', input: RAMBLING })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const entry = res.body.value.entry
    assert.equal(entry.mode, 'quick')
    assert.equal(entry.strategy, 'enhance')
    assert.equal(entry.candidates[0].text, EXPANDED)
    assert.deepEqual(entry.scores, [])
    assert.equal(entry.attempts, 1)
    assert.equal(typeof entry.durationMs, 'number')
    assert.ok(entry.durationMs >= 0)
    assert.equal(res.body.value.draftUndoCount, 0)
    assert.equal(captured.streams.length, 1)
    const options = captured.streams[0]
    assert.equal(options.purpose, 'prompt-optimize')
    assert.equal(options.reasoningEffort, 'minimal', 'does not inherit the conversation thinking mode')
    assert.equal(options.maxTokens, 4096)
    assert.equal(options.messages.length, 2)
    const system = options.messages[0].content[0].text
    assert.ok(system.length < 700, `quick system prompt is compact: ${system.length}`)
    assert.ok(system.includes('只输出改写后的正文'))
    assert.ok(!system.includes('"candidates"') && !system.includes('"scores"'))
    assert.ok(!system.includes('示例一'))
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('one-click quick-optimize retries a punctuation-only reply once and never stores it', async () => {
  const root = await mkdtemp(join(base, 'quick-noop-'))
  try {
    const { ctx, captured, cleanups } = makeHarness(root, [PUNCT_ONLY, PUNCT_ONLY])
    const state = { ctx, config: {}, store: new PromptStore(root), activeRequests: new Set() }
    const res = await postJson(state, { action: 'quick-optimize', sessionId: 'sess-test-1', input: RAMBLING })
    assert.equal(res.status, 502)
    assert.equal(res.body.ok, false)
    assert.equal(res.body.error.code, 'NO_SUBSTANTIVE_CHANGE')
    assert.equal(captured.streams.length, 2)
    assert.equal(captured.streams[1].messages.length, 3)
    const record = await new PromptStore(root).getRecord('sess-test-1')
    assert.equal(record.entries.length, 0)
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('one-click quick-optimize reserves 4096 output tokens when a reasoning model exposes no efforts', async () => {
  const root = await mkdtemp(join(base, 'quick-hand-declared-'))
  try {
    // Resolved shape of the hand-declared volcengine-agent-plan/deepseek-v4.1-flash-economy:
    // no configured defaultMaxTokens, no reasoning metadata, yet the provider still thinks.
    const { ctx, captured, cleanups } = makeHarness(root, [EXPANDED], {
      modelInfo: { name: 'DeepSeek V4.1 Flash Economy（方舟）', inputModalities: ['text'], context: { contextWindow: 1_048_576 } },
    })
    const state = { ctx, config: {}, store: new PromptStore(root), activeRequests: new Set() }
    const res = await postJson(state, { action: 'quick-optimize', sessionId: 'sess-test-1', input: '帮我写个贪吃蛇' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(captured.streams.length, 1)
    const options = captured.streams[0]
    assert.equal(options.reasoningEffort, undefined, 'no fabricated effort for a model without a capability map')
    assert.equal(options.maxTokens, 4096, 'short input still reserves room for hidden reasoning')
    assert.equal(res.body.value.entry.candidates[0].text, EXPANDED)
    assert.equal(res.body.value.entry.attempts, 1)
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('one-click quick-optimize raises the budget once after max-tokens and stores only the complete rewrite', async () => {
  const root = await mkdtemp(join(base, 'quick-truncated-'))
  try {
    const { ctx, captured, cleanups } = makeHarness(root, [
      { text: '', finish: { kind: 'max-tokens' } },
      EXPANDED,
    ], {
      modelInfo: { context: { contextWindow: 1_048_576 } },
    })
    const state = { ctx, config: {}, store: new PromptStore(root), activeRequests: new Set() }
    const res = await postJson(state, { action: 'quick-optimize', sessionId: 'sess-test-1', input: '帮我写个贪吃蛇' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(captured.streams.length, 2, 'one escalation retry after a truncated reasoning-only reply')
    assert.equal(captured.streams[0].maxTokens, 4096)
    assert.equal(captured.streams[1].maxTokens, 16384)
    assert.equal(captured.streams[1].messages.length, 2, 'budget retry asks the same quick rewrite again')
    assert.equal(res.body.value.entry.candidates[0].text, EXPANDED)
    assert.equal(res.body.value.entry.attempts, 2, 'one initial call plus one escalated retry')
    const record = await new PromptStore(root).getRecord('sess-test-1')
    assert.equal(record.entries.length, 1, 'the truncated attempt is never stored')
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('one-click quick-optimize reports an exhausted budget honestly after one escalation retry', async () => {
  const root = await mkdtemp(join(base, 'quick-still-truncated-'))
  try {
    const truncated = { text: '', finish: { kind: 'max-tokens' } }
    const { ctx, captured, cleanups } = makeHarness(root, [truncated, truncated], {
      modelInfo: { context: { contextWindow: 1_048_576 } },
    })
    const state = { ctx, config: {}, store: new PromptStore(root), activeRequests: new Set() }
    const res = await postJson(state, { action: 'quick-optimize', sessionId: 'sess-test-1', input: '帮我写个贪吃蛇' })
    assert.equal(res.status, 502)
    assert.equal(res.body.error.code, 'OUTPUT_TRUNCATED')
    assert.ok(res.body.error.message.includes('思考'), res.body.error.message)
    assert.ok(!res.body.error.message.includes('精简输入文字'), 'a seven-character request is not blamed')
    assert.equal(captured.streams.length, 2, 'sent the larger budget exactly once')
    assert.equal(captured.streams[1].maxTokens, 16384)
    const record = await new PromptStore(root).getRecord('sess-test-1')
    assert.equal(record.entries.length, 0)
    for (const cleanup of cleanups) cleanup()
  } finally { await rm(root, { recursive: true, force: true }) }
})

function makeHttpState(root) {
  return {
    ctx: { logger: { debug() {}, warn() {} } },
    config: {},
    store: new PromptStore(root),
    activeRequests: new Set(),
  }
}

async function postJson(state, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  let raw = ''
  const res = new Writable({
    write(chunk, _encoding, callback) { raw += chunk.toString(); callback() },
  })
  Object.assign(res, {
    headersSent: false,
    setHeader() {},
    writeHead(status, headers) { this.statusCode = status; this.headersSent = true; this.responseHeaders = headers; return this },
  })
  const done = new Promise((resolve, reject) => {
    res.on('finish', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }))
    res.on('error', reject)
  })
  await __testing.handleHttp(state, req, res)
  return done
}

test('draft write snapshots and undo work through HTTP; prompt-application actions are gone', async () => {
  const root = await mkdtemp(join(base, 'http-'))
  try {
    const state = makeHttpState(root)
    const sid = 's-draft-undo'
    const before = '嗯那个明天开会我晚点到，资料你帮我带一下'
    const after = '明天开会我会晚点到，麻烦你帮我带一下资料。'

    let res = await postJson(state, { action: 'record-draft', sessionId: sid, before, after, entryId: 'po-x' })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.recorded, true)
    assert.equal(res.body.value.draftUndoCount, 1)
    assert.equal('applications' in res.body.value, false)

    res = await postJson(state, { action: 'peek-draft', sessionId: sid })
    assert.equal(res.body.value.undo.before, before)
    const undoAt = res.body.value.undo.at

    res = await postJson(state, { action: 'undo-draft', sessionId: sid, expectedAt: undoAt - 1 })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'UNDO_STALE')
    res = await postJson(state, { action: 'peek-draft', sessionId: sid })
    assert.equal(res.body.value.draftUndoCount, 1, 'a stale undo must not pop the snapshot')

    res = await postJson(state, { action: 'undo-draft', sessionId: sid, expectedAt: undoAt })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.undo.before, before)
    assert.equal(res.body.value.draftUndoCount, 0)

    for (const action of ['apply', 'revert', 'undo']) {
      res = await postJson(state, { action, sessionId: sid, entryId: 'po-x' })
      assert.equal(res.status, 410, action)
      assert.equal(res.body.error.code, 'ACTION_REMOVED', action)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
