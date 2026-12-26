import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function makeDom() {
  const byId = new Map()
  const makeEl = (tag) => {
    const el = {
      tag, id: '', className: '', textContent: '', children: [], listeners: {},
      setAttribute() {},
      appendChild(child) { this.children.push(child); if (child.id) byId.set(child.id, child); return child },
      replaceChildren() { this.children = [] },
      remove() { if (this.id) byId.delete(this.id) },
      addEventListener(type, fn) { this.listeners[type] = fn },
    }
    return el
  }
  const body = makeEl('body')
  const document = {
    getElementById(id) { return byId.get(id) ?? null },
    createElement(tag) { return makeEl(tag) },
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
    body,
  }
  return { document, byId, body }
}

function textOf(el) {
  if (!el) return ''
  return [el.textContent ?? '', ...(el.children ?? []).map(textOf)].join(' ')
}

function boot(options = {}) {
  let definition
  const dom = makeDom()
  const window = {
    __ModuleLoader__: { load(def) { definition = def } },
    setTimeout: options.setTimeout ?? setTimeout,
    clearTimeout: options.clearTimeout ?? clearTimeout,
    fetch: options.fetch,
    navigator: {},
  }
  const context = vm.createContext({ window, document: dom.document, globalThis: { window }, console, setTimeout, clearTimeout, AbortController, URL })
  vm.runInContext(source, context, { filename: 'client.js' })
  assert.ok(definition, 'client registered a loader definition')
  const req = (name) => {
    if (name === 'react') return { createElement: () => null, useState: () => [undefined, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) }
    if (name === 'react-dom') return { createPortal: (node) => node }
    throw new Error(`unexpected external ${name}`)
  }
  return { plugin: definition.factory(req), dom }
}

test('client bundle registers two slots and cleans style through ctx.effect', () => {
  const { plugin } = boot()
  assert.equal(plugin.name, '@wangdd/dsh-optimize-input')
  const calls = []
  const ctx = {
    effect(callback) { const cleanup = callback(); calls.push(typeof cleanup === 'function') },
    slots: {
      inject(key, cb) { calls.push(['inject', key]); cb() },
      register(options, component) { calls.push(['register', options.name, options.id, typeof component]); return () => {} },
    },
  }
  plugin.apply(ctx)
  assert.ok(calls.some(c => Array.isArray(c) && c[0] === 'inject' && c[1] === 'conversation.input.left'))
  assert.ok(calls.some(c => Array.isArray(c) && c[0] === 'inject' && c[1] === 'conversation.input.overlay'))
  assert.ok(calls.some(c => Array.isArray(c) && c[0] === 'register' && c[1] === 'conversation.input.left' && c[2] === 'optimize-input-button' && c[3] === 'function'))
  assert.ok(calls.some(c => Array.isArray(c) && c[0] === 'register' && c[1] === 'conversation.input.overlay' && c[2] === 'optimize-input-panel' && c[3] === 'function'))
})

test('client stays quiet when slots or loader are unavailable', () => {
  const { plugin } = boot()
  assert.doesNotThrow(() => plugin.apply({ effect() {} }))
  assert.doesNotThrow(() => plugin.__testing.OptimizeButton({ sessionId: 's1', useInput: () => 'hello' }))
})

test('client UI offers only preview, write-to-draft and undo-write actions', () => {
  for (const piece of ['优化输入', '写入输入框', '撤销写回', '增强补全', '自然润色', '分点梳理', '精简', '正式表达', '两版对照', '复制结果']) {
    assert.ok(source.includes(piece), `missing UI text: ${piece}`)
  }
  for (const forbidden of ['应用到当前会话', '撤销应用', 'prompt:optimized', 'confirmApply', 'handleRevertSession', 'applyMode', "api('apply'", "api('revert'"]) {
    assert.equal(source.includes(forbidden), false, `stale prompt-application code: ${forbidden}`)
  }
  assert.ok(source.includes('inputActions.setDraft'))
  assert.ok(source.includes('record-draft') && source.includes('undo-draft') && source.includes('peek-draft'))
  assert.ok(/strategy:\s*'enhance'/.test(source), 'defaults to enhance')
  assert.ok(!/strategy:\s*'polish'/.test(source), 'polish is no longer the default')
})

test('one-click trigger starts a background request, returns immediately, then auto-writes with undo available', async () => {
  const actions = []
  let resolveQuick
  const candidateText = '帮我用 HTML + JavaScript 做一个可以直接在浏览器里玩的贪吃蛇小游戏。\n要求：\n- 方向键控制；撞墙或撞到自己结束。\n- 显示当前得分与最高分。'
  const fetch = (url, init) => {
    const body = JSON.parse(init.body)
    actions.push(body.action)
    if (body.action === 'quick-optimize') {
      return new Promise((resolve) => {
        resolveQuick = () => resolve({
          ok: true, status: 200,
          json: async () => ({
            ok: true,
            value: {
              entry: {
                id: 'po-quick-1', sessionId: body.sessionId, at: Date.now(), strategy: 'enhance', mode: 'quick',
                original: body.input,
                candidates: [{ id: 'A', label: '增强后', text: candidateText }],
                scores: [], summary: '一键增强补全（快速模式）', recommendedId: 'A',
              },
              draftUndoCount: 0,
            },
          }),
        })
      })
    }
    if (body.action === 'record-draft') {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: { recorded: true, draftUndoCount: 1 } }) })
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: { entries: [], draftUndoCount: 0 } }) })
  }
  const { plugin, dom } = boot({ fetch })
  const written = []
  const props = {
    sessionId: 's1',
    inputActions: { setDraft(text) { written.push(text) } },
    useInput: () => '帮我写个贪吃蛇',
  }

  // Returns synchronously: no modal, no awaited blocking, draft untouched while pending.
  plugin.__testing.triggerQuickOptimize(props, '帮我写个贪吃蛇')
  assert.equal(written.length, 0, 'does not touch the draft before the result arrives')
  assert.deepEqual(actions, ['quick-optimize'])
  assert.equal(dom.byId.get('dpo-toast-root'), undefined, 'no running status bar while the request is in flight')
  assert.equal(source.includes('正在优化输入框文字'), false, 'the loading bar copy is removed')
  const runningButton = plugin.__testing.OptimizeButton({ ...props, useInput: () => '帮我写个贪吃蛇' })
  assert.equal(runningButton, null, 'stubbed React render still reads the running job state without a toast')

  resolveQuick()
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(actions, ['quick-optimize', 'record-draft'], 'only result then snapshot, no diff/history round-trips')
  assert.deepEqual(written, [candidateText], 'auto-writes once the draft is unchanged')
  const success = dom.byId.get('dpo-toast-root').children.find(c => c.className.includes('dpo-toast-success'))
  assert.ok(success, 'shows a success toast')
  const buttons = success.children.filter(c => c.tag === 'button')
  assert.ok(buttons.some(b => b.textContent === '撤销写回'), 'offers undo right in the toast')
  assert.ok(buttons.some(b => b.textContent === '查看详情'), 'offers details without being required')
  plugin.__testing.hideToast()
})

test('quick trigger keeps the new draft when the user edited during optimization', async () => {
  let resolveQuick
  const candidateText = '一份明显不同于输入的完整需求文本。'
  const actions = []
  const fetch = (url, init) => {
    const body = JSON.parse(init.body)
    actions.push(body.action)
    if (body.action === 'quick-optimize') return new Promise(r => { resolveQuick = () => r({ ok: true, status: 200, json: async () => ({ ok: true, value: { entry: { id: 'po-2', strategy: 'enhance', mode: 'quick', original: '原始话', candidates: [{ id: 'A', label: '增强后', text: candidateText }], scores: [], summary: '快速', recommendedId: 'A' }, draftUndoCount: 0 } }) }) })
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: { recorded: true, draftUndoCount: 1 } }) })
  }
  const { plugin, dom } = boot({ fetch })
  const written = []
  const props = { sessionId: 's1', inputActions: { setDraft(t) { written.push(t) } } }
  plugin.__testing.triggerQuickOptimize(props, '原始话')
  // user types more while the request is in flight
  plugin.__testing.OptimizeButton({ ...props, useInput: () => '原始话，但我又补了一句' })
  resolveQuick()
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(written, [], 'must not overwrite what the user typed meanwhile')
  assert.deepEqual(actions, ['quick-optimize'], 'does not record a draft snapshot until the user accepts')
  const toast = dom.byId.get('dpo-toast-root').children[0]
  assert.ok(textOf(toast).includes('未自动覆盖'))
  const buttons = toast.children.filter(c => c.tag === 'button')
  const applyBtn = buttons.find(b => b.textContent === '应用结果')
  assert.ok(applyBtn, 'offers an explicit apply action')
  applyBtn.listeners.click()
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(written, [candidateText], 'applies on explicit acceptance')
  assert.deepEqual(actions, ['quick-optimize', 'record-draft'])
  plugin.__testing.hideToast()
})
