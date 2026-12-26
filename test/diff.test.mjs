import test from 'node:test'
import assert from 'node:assert/strict'
import { diffLines, diffStats, unifiedDiff, candidateById, renderEntryText, renderHistory } from '../lib/diff.js'

const scores = [
  { key: 'clarity', label: '清晰度', score: 5, reason: '一眼看懂' },
  { key: 'completeness', label: '完整性', score: 4, reason: '要素齐全' },
  { key: 'organization', label: '条理性', score: 4, reason: '顺序清楚' },
  { key: 'actionability', label: '可执行性', score: 4, reason: '可照做' },
  { key: 'tone', label: '得体度', score: 5, reason: '礼貌得体' },
]
const entry = (over = {}) => ({
  id: 'po-test-1', sessionId: 's1', at: 1766700000000, strategy: 'enhance',
  original: '明天开会我晚点到，资料你帮我带一下，还有那个报告你发我一下',
  candidates: [{
    id: 'A', label: '增强后',
    text: '明天开会我可能会晚到一会儿，麻烦你帮我带一下会议资料；另外，上次提到的报告也请发我一份。\n想确认：会议开始的具体时间，以及报告是否有截止要求。',
  }],
  scores, summary: '补全了参会请求、资料与报告的交付方式，并把待确认事项单独列出。', recommendedId: 'A', ...over,
})

test('identical text renders no-diff and zero stats', () => {
  assert.equal(unifiedDiff('a\nb\n', 'a\nb'), '（无差异）')
  assert.deepEqual(diffStats('a\nb', 'a\nb'), { additions: 0, deletions: 0, unchanged: 2, changed: false })
})

test('unified diff keeps original lines and shows adds/deletes with headers', () => {
  const original = '第一行\n第二行旧\n第三行'
  const candidate = '第一行\n第二行新\n第三行\n第四行'
  const text = unifiedDiff(original, candidate)
  assert.ok(text.startsWith('--- 原文\n+++ 候选\n@@ '))
  assert.ok(text.includes('\n 第一行\n-第二行旧\n+第二行新\n 第三行\n+第四行'))
  assert.deepEqual(diffStats(original, candidate), { additions: 2, deletions: 1, unchanged: 2, changed: true })
})

test('distant changes split into multiple hunks with context', () => {
  const a = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  const b = [...a]
  b[1] = 'line 2 changed'
  b[27] = 'line 28 changed'
  const text = unifiedDiff(a.join('\n'), b.join('\n'), { context: 2 })
  assert.equal((text.match(/^@@ /gm) ?? []).length, 2)
  assert.ok(text.includes('-line 2\n+line 2 changed'))
  assert.ok(text.includes('-line 28\n+line 28 changed'))
})

test('CRLF and trailing newline differences do not create false changes', () => {
  assert.equal(unifiedDiff('a\r\nb\r\n', 'a\nb'), '（无差异）')
  assert.equal(diffStats('a\r\nb\r\n', 'a\nb').changed, false)
})

test('insertion-only, deletion-only and empty-side patches have valid ranges', () => {
  assert.ok(unifiedDiff('', 'a\nb').includes('@@ -0,0 +1,2 @@'))
  assert.ok(unifiedDiff('a\nb', '').includes('@@ -1,2 +0,0 @@'))
  assert.ok(unifiedDiff('a\nb', 'a\nx\nb').includes('@@ -1,2 +1,3 @@'))
})

test('large unrelated middle blocks fall back to a valid delete+add block', () => {
  const a = Array.from({ length: 2100 }, (_, i) => `a${i}`)
  const b = Array.from({ length: 2100 }, (_, i) => `b${i}`)
  const stats = diffStats(a.join('\n'), b.join('\n'))
  assert.equal(stats.additions, 2100)
  assert.equal(stats.deletions, 2100)
})

test('candidate selection prefers explicit id, then recommendation, then first', () => {
  const two = entry({ candidates: [{ id: 'A', label: '自然顺畅', text: 'aa' }, { id: 'B', label: '简洁直接', text: 'bb' }], recommendedId: 'B' })
  assert.equal(candidateById(two).id, 'B')
  assert.equal(candidateById(two, 'a').id, 'A')
  assert.equal(candidateById(entry({ candidates: [], recommendedId: null })), undefined)
})

test('command result keeps original, rewritten text, expression scores and diff', () => {
  const text = renderEntryText(entry())
  for (const piece of ['输入优化结果', '【输入原文】', '明天开会我晚点到', '【改写结果 A · 增强后】', '麻烦你帮我带一下会议资料', '清晰度', '完整性', '可执行性', '5/5', '改动说明', '【对照', '仅预览']) assert.ok(text.includes(piece), piece)
  assert.ok(!text.includes('应用到当前会话'))
  assert.ok(!text.includes('只评测'))
})

test('a marginal rewrite is reported to the user instead of silently passing', () => {
  const text = renderEntryText(entry({ warning: '这段文字本身比较通顺，本次只做了很小的润色。' }))
  assert.ok(text.includes('【提示】'))
  assert.ok(text.includes('只做了很小的润色'))
})

test('history lists records without any applied-version concept', () => {
  const history = renderHistory([entry(), entry({ id: 'po-test-2', strategy: 'structure', candidates: [], recommendedId: null, original: '旧的记录' })])
  assert.ok(history.includes('2 条'))
  assert.ok(history.includes('po-test-1'))
  assert.ok(history.includes('po-test-2'))
  assert.ok(history.includes('增强补全'))
  assert.ok(history.includes('旧版·结构提示词'))
  assert.ok(!history.includes('当前生效'))
  assert.ok(!history.includes('apply'))
})
