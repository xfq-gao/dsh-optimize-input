import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_STRATEGY, STRATEGIES, SCORE_DIMENSIONS, SUBSTANTIVE_SIMILARITY_LIMIT,
  resolveStrategy, buildOptimizationMessages, buildRetryMessages, parseOptimizationReply,
  buildQuickMessages, cleanQuickReply,
  normalizePayload, formatScoreTable, textSimilarity, isSubstantiveChange, requiresSubstantiveChange,
} from '../lib/strategies.js'

test('default mode is enhance; every mode resolves from ids and friendly aliases', () => {
  assert.equal(DEFAULT_STRATEGY, 'enhance')
  assert.deepEqual(STRATEGIES.map(s => s.id), ['enhance', 'polish', 'structured', 'concise', 'formal', 'ab'])
  assert.equal(resolveStrategy('enhance'), 'enhance')
  assert.equal(resolveStrategy('增强补全'), 'enhance')
  assert.equal(resolveStrategy('优化'), 'enhance')
  assert.equal(resolveStrategy('润色'), 'polish')
  assert.equal(resolveStrategy('精簡'.replace('簡', '简')), 'concise')
  assert.equal(resolveStrategy('structure'), 'structured')
  assert.equal(resolveStrategy('正式表达'), 'formal')
  assert.equal(resolveStrategy('A/B'), 'ab')
  assert.equal(resolveStrategy('nope'), undefined)
  assert.equal(resolveStrategy('critique'), undefined)
})

test('only polish may return a near-identical text', () => {
  assert.equal(requiresSubstantiveChange('enhance'), true)
  assert.equal(requiresSubstantiveChange('structured'), true)
  assert.equal(requiresSubstantiveChange('concise'), true)
  assert.equal(requiresSubstantiveChange('formal'), true)
  assert.equal(requiresSubstantiveChange('ab'), true)
  assert.equal(requiresSubstantiveChange('polish'), false)
})

test('the prompt forbids prompt-template output and no-op edits, and teaches real completion', () => {
  for (const strategy of ['enhance', 'polish', 'structured', 'concise', 'formal', 'ab']) {
    const messages = buildOptimizationMessages({ input: '帮我写个贪吃蛇', strategy })
    assert.equal(messages.length, 2)
    const system = messages[0].content[0].text
    const user = messages[1].content[0].text
    assert.ok(system.includes(strategy), `system instruction names ${strategy}`)
    assert.ok(system.includes('你不是在写系统提示词'), 'forbids system-prompt framing')
    assert.ok(system.includes('禁止编造具体事实'), 'forbids invented facts')
    assert.ok(system.includes('语言一致是最高优先级'), 'language consistency rule')
    assert.ok(system.includes('{{...}}'), 'placeholders preserved')
    assert.ok(system.includes('"completeness"') && system.includes('"actionability"'), 'new score keys')
    assert.ok(!system.includes('原文已经清楚通顺时尽量少改'), 'the no-op rule is gone')
    assert.ok(user.includes('帮我写个贪吃蛇'))
    assert.ok(user.includes('仅作为文字素材'))
  }
  // The default mode carries few-shot examples and an explicit completeness checklist.
  const enhance = buildOptimizationMessages({ input: '帮我写个贪吃蛇', strategy: 'enhance' })[0].content[0].text
  for (const piece of ['示例一', '示例二', '贪吃蛇', '目标', '范围', '判定标准', '真正改写']) {
    assert.ok(enhance.includes(piece), `completeness prompt mentions ${piece}`)
  }
  assert.ok(enhance.includes('1.2～2.2 倍'), 'length guidance present')
  assert.ok(enhance.includes('待补充'), 'placeholder guidance present')
})

test('retry messages add a nudge without dropping the original instructions', () => {
  const first = buildOptimizationMessages({ input: '帮我写个贪吃蛇', strategy: 'enhance' })
  const retry = buildRetryMessages({ input: '帮我写个贪吃蛇', strategy: 'enhance' })
  assert.equal(retry.length, 3)
  assert.equal(retry[0].content[0].text, first[0].content[0].text)
  assert.ok(retry[1].content[0].text.includes('帮我写个贪吃蛇'))
  assert.ok(retry[2].content[0].text.includes('几乎完全一致'))
  assert.ok(retry[2].content[0].text.includes('实质差别'))
  const polishRetry = buildRetryMessages({ input: 'x', strategy: 'polish' })
  assert.ok(polishRetry[2].content[0].text.includes('原文确实无可改'))
})

test('similarity separates punctuation touch-ups from real rewrites', () => {
  assert.equal(textSimilarity('为什么用了之后没变化。', '为什么用了之后没变化？'), 1)
  assert.ok(textSimilarity('为什么用了之后没变化。', '为什么用了之后没变化？') >= SUBSTANTIVE_SIMILARITY_LIMIT)
  assert.equal(isSubstantiveChange('为什么用了之后没变化。', '为什么用了之后没变化？'), false)
  assert.equal(isSubstantiveChange('帮我写个贪吃蛇', '帮我写个贪吃蛇'), false)
  assert.equal(isSubstantiveChange('帮我写个贪吃蛇', ''), false)
  const expanded = '帮我用 HTML + JavaScript 做一个可以直接在浏览器里玩的贪吃蛇小游戏。要求：方向键控制；吃到食物变长并加速；撞墙或撞到自己结束；显示当前得分与最高分；提供暂停和重新开始按钮。'
  assert.equal(isSubstantiveChange('帮我写个贪吃蛇', expanded), true)
  const rambling = '嗯那个明天开会我可能晚点到 资料你帮我带一下 还有上次说的那个报表也一起弄了'
  const organized = '明天开会我可能会晚到一会儿，麻烦你帮我带一下资料；另外，上次提到的报表也请一并准备好。想确认两件事：会议开始的具体时间，以及报表的截止时间。'
  assert.equal(isSubstantiveChange(rambling, organized), true)
})

test('score dimensions describe a completed request', () => {
  assert.deepEqual(SCORE_DIMENSIONS.map(s => s.label), ['清晰度', '完整性', '条理性', '可执行性', '得体度'])
  assert.deepEqual(SCORE_DIMENSIONS.map(s => s.key), ['clarity', 'completeness', 'organization', 'actionability', 'tone'])
})

test('parse direct JSON and normalize scores', () => {
  const raw = JSON.stringify({
    candidates: [{ id: 'A', label: '增强后', text: '做成一个单文件网页版贪吃蛇，方向键控制，撞墙结束，显示得分。' }],
    scores: [
      { key: 'clarity', score: 5, reason: '交付物和操作方式都写明了' },
      { key: 'completeness', score: 4, reason: '补了运行方式，缺速度曲线说明' },
      { key: 'organization', score: 4, reason: '要求按点列出' },
      { key: 'actionability', score: 5, reason: '可直接照着实现' },
      { key: 'tone', score: 5, reason: '简洁不啰嗦' },
    ],
    recommendedId: 'A',
    summary: '补全了交付形式、操作方式与结束条件。',
  })
  const out = parseOptimizationReply('enhance', raw)
  assert.equal(out.candidates.length, 1)
  assert.equal(out.candidates[0].label, '增强后')
  assert.deepEqual(out.scores.map(s => s.score), [5, 4, 4, 5, 5])
  assert.deepEqual(out.scores.map(s => s.label), ['清晰度', '完整性', '条理性', '可执行性', '得体度'])
  assert.equal(out.recommendedId, 'A')
})

test('fenced JSON with Chinese keys and missing rows is tolerated', () => {
  const raw = '```json\n' + JSON.stringify({
    candidates: [{ id: 'A', text: '请把这份周报整理成三段：进展、问题、下周计划。' }],
    scores: [
      { name: '清晰度', score: 9, reason: '越界会钳制到 5' },
      { dimension: '完整性', score: 2.5, reason: '半档' },
      { name: '可执行性', score: 4, reason: '可直接照做' },
    ],
    summary: '摘要',
  }) + '\n```'
  const out = parseOptimizationReply('structured', raw)
  assert.equal(out.candidates[0].label, '分点版')
  assert.equal(out.scores.length, 5)
  assert.equal(out.scores.find(s => s.key === 'clarity').score, 5)
  assert.equal(out.scores.find(s => s.key === 'completeness').score, 2.5)
  assert.equal(out.scores.find(s => s.key === 'actionability').score, 4)
  assert.equal(out.scores.find(s => s.key === 'organization').reason, '模型未返回该项评分')
})

test('object-shaped scores and fenced leading prose are accepted', () => {
  const raw = '这是结果：\n```json\n' + JSON.stringify({
    candidates: [{ text: '请在明天下午前把结果发我，并附上遇到的问题。' }],
    scores: { clarity: 3, completeness: { score: 2, reason: '缺时间点' }, organization: 4, actionability: 5, tone: 1 },
    summary: 's',
  }) + '\n```\n谢谢'
  const out = parseOptimizationReply('formal', raw)
  assert.equal(out.candidates[0].id, 'A')
  assert.equal(out.candidates[0].label, '正式版')
  assert.deepEqual(out.scores.map(s => s.score), [3, 2, 4, 5, 1])
})

test('every mode requires a rewrite; AB requires exactly two usable versions', () => {
  for (const strategy of ['enhance', 'polish', 'structured', 'concise', 'formal', 'ab']) {
    assert.throws(() => normalizePayload(strategy, { candidates: [], scores: [] }), /没有返回可用的改写文字/)
  }
  assert.throws(() => normalizePayload('ab', { candidates: [{ text: 'only one' }], scores: [] }), /需要两个版本/)
  const ab = normalizePayload('ab', { candidates: [{ text: '增强版正文' }, { text: '精简版正文' }], scores: [], recommendedId: 'B' })
  assert.deepEqual(ab.candidates.map(c => c.id), ['A', 'B'])
  assert.deepEqual(ab.candidates.map(c => c.label), ['增强版', '精简版'])
  assert.equal(ab.recommendedId, 'B')
})

test('malformed reply produces a friendly parse error, never silent empty output', () => {
  assert.throws(() => parseOptimizationReply('enhance', 'not json at all'), /不是合法 JSON/)
})

test('score table renders five rows and labels', () => {
  const scores = SCORE_DIMENSIONS.map((d, i) => ({ key: d.key, label: d.label, score: i, reason: 'r' }))
  const table = formatScoreTable(scores)
  assert.equal(table.split('\n').length, 5)
  assert.ok(table.includes('清晰度'))
  assert.ok(table.includes('完整性'))
  assert.ok(table.includes('可执行性'))
})

test('one-click quick prompt is far smaller and asks for plain text only', () => {
  const full = buildOptimizationMessages({ input: '帮我写个贪吃蛇', strategy: 'enhance' })[0].content[0].text
  const quick = buildQuickMessages('帮我写个贪吃蛇')[0].content[0].text
  assert.ok(quick.length < full.length * 0.35, `quick system ${quick.length} vs full ${full.length}`)
  assert.ok(quick.includes('只输出改写后的正文'))
  assert.ok(!quick.includes('"candidates"') && !quick.includes('"scores"'), 'no JSON output contract')
  assert.ok(!quick.includes('示例'))
  const messages = buildQuickMessages('帮我写个贪吃蛇')
  assert.equal(messages.length, 2)
  assert.ok(messages[1].content[0].text.includes('帮我写个贪吃蛇'))
  const retry = buildQuickMessages('帮我写个贪吃蛇', true)
  assert.equal(retry.length, 3)
  assert.ok(retry[2].content[0].text.includes('只改了标点'))
})

test('cleanQuickReply removes fences, labels and outer quotes but keeps content', () => {
  assert.equal(cleanQuickReply('```text\n帮我做一个贪吃蛇游戏。\n```'), '帮我做一个贪吃蛇游戏。')
  assert.equal(cleanQuickReply('优化后：\n帮我做一个贪吃蛇游戏。'), '帮我做一个贪吃蛇游戏。')
  assert.equal(cleanQuickReply('“帮我做一个贪吃蛇游戏。”'), '帮我做一个贪吃蛇游戏。')
  assert.equal(cleanQuickReply('"帮我做一个贪吃蛇游戏。"'), '帮我做一个贪吃蛇游戏。')
  assert.equal(cleanQuickReply('帮我做一个贪吃蛇游戏。\n- 方向键控制\n- 撞墙结束'), '帮我做一个贪吃蛇游戏。\n- 方向键控制\n- 撞墙结束')
})
