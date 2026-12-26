/**
 * Pure diff, score rendering and history rendering for the draft optimizer.
 * No Cordis / Node imports so the functions can also be loaded by tests directly.
 */
import type { Candidate, OptimizationPayload, ScoreRow } from './strategies.js'
import { STRATEGIES, formatScoreTable } from './strategies.js'

export type DiffOpType = 'equal' | 'del' | 'add'

export interface DiffOp {
  readonly type: DiffOpType
  readonly line: string
  readonly oldNo: number | null
  readonly newNo: number | null
}

function splitText(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n')
  if (normalized === '') return []
  const lines = normalized.split('\n')
  // A trailing newline denotes the terminator of the last line, not an extra blank line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

const MAX_LCS_CELLS = 4_000_000

/**
 * Line-level diff with common prefix/suffix trimming and an LCS core.
 * Very large unrelated inputs fall back to a del-all/add-all middle block,
 * which is still a valid edit script.
 */
export function diffLines(original: string, candidate: string): DiffOp[] {
  const a = splitText(original)
  const b = splitText(candidate)
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  const middle: Array<{ type: DiffOpType; line: string }> = []
  const n = aMid.length
  const m = bMid.length
  if (n === 0) {
    for (const line of bMid) middle.push({ type: 'add', line })
  } else if (m === 0) {
    for (const line of aMid) middle.push({ type: 'del', line })
  } else if (n * m > MAX_LCS_CELLS) {
    for (const line of aMid) middle.push({ type: 'del', line })
    for (const line of bMid) middle.push({ type: 'add', line })
  } else {
    const width = m + 1
    const table = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = aMid[i] === bMid[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        middle.push({ type: 'equal', line: aMid[i]! })
        i++
        j++
      } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
        middle.push({ type: 'del', line: aMid[i]! })
        i++
      } else {
        middle.push({ type: 'add', line: bMid[j]! })
        j++
      }
    }
    while (i < n) middle.push({ type: 'del', line: aMid[i++]! })
    while (j < m) middle.push({ type: 'add', line: bMid[j++]! })
  }

  const raw: Array<{ type: DiffOpType; line: string }> = [
    ...a.slice(0, prefix).map(line => ({ type: 'equal' as const, line })),
    ...middle,
    ...a.slice(a.length - suffix).map(line => ({ type: 'equal' as const, line })),
  ]
  let oldNo = 1
  let newNo = 1
  return raw.map(op => {
    const item: DiffOp = {
      type: op.type,
      line: op.line,
      oldNo: op.type === 'add' ? null : oldNo,
      newNo: op.type === 'del' ? null : newNo,
    }
    if (op.type !== 'add') oldNo++
    if (op.type !== 'del') newNo++
    return item
  })
}

export interface DiffStats {
  readonly additions: number
  readonly deletions: number
  readonly unchanged: number
  readonly changed: boolean
}

export function diffStats(original: string, candidate: string): DiffStats {
  const ops = diffLines(original, candidate)
  let additions = 0
  let deletions = 0
  let unchanged = 0
  for (const op of ops) {
    if (op.type === 'add') additions++
    else if (op.type === 'del') deletions++
    else unchanged++
  }
  return { additions, deletions, unchanged, changed: additions > 0 || deletions > 0 }
}

/**
 * Render a standard unified diff with three context lines.
 * Returns `（无差异）` when both texts are identical; otherwise headers + hunks.
 */
export function unifiedDiff(original: string, candidate: string, options: { context?: number; fromLabel?: string; toLabel?: string } = {}): string {
  const context = Math.max(0, options.context ?? 3)
  const ops = diffLines(original, candidate)
  const changed = ops.map((op, index) => op.type === 'equal' ? -1 : index).filter(index => index >= 0)
  if (changed.length === 0) return '（无差异）'

  const ranges: Array<[number, number]> = []
  for (const index of changed) {
    const start = Math.max(0, index - context)
    const end = Math.min(ops.length - 1, index + context)
    const last = ranges[ranges.length - 1]
    if (last !== undefined && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else ranges.push([start, end])
  }

  const out: string[] = [`--- ${options.fromLabel ?? '原文'}`, `+++ ${options.toLabel ?? '候选'}`]
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1)
    const oldCount = slice.filter(op => op.type !== 'add').length
    const newCount = slice.filter(op => op.type !== 'del').length
    const oldBase = ops.slice(0, start).filter(op => op.type !== 'add').length
    const newBase = ops.slice(0, start).filter(op => op.type !== 'del').length
    const oldStart = oldCount === 0 ? oldBase : oldBase + 1
    const newStart = newCount === 0 ? newBase : newBase + 1
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of slice) {
      const marker = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' '
      out.push(`${marker}${op.line}`)
    }
  }
  return out.join('\n')
}

export interface StoredEntry {
  readonly id: string
  readonly sessionId: string
  readonly at: number
  readonly strategy: string
  readonly original: string
  readonly candidates: readonly Candidate[]
  readonly scores: readonly ScoreRow[]
  readonly summary: string
  readonly recommendedId: string | null
  readonly parentId?: string
  /** Set when the rewrite came back only marginally different from the original. */
  readonly warning?: string
  /** 'quick' for the one-click button fast path; full panel runs omit it. */
  readonly mode?: 'quick'
  readonly provider?: string
  readonly model?: string
  /** Wall-clock duration of the quick request; observability for the five-second target. */
  readonly durationMs?: number
  /** Model calls made by the quick path (budget escalation and no-op retries included). */
  readonly attempts?: number
}

export function candidateById(entry: Pick<StoredEntry, 'candidates' | 'recommendedId'>, candidateId?: string | null): Candidate | undefined {
  if (entry.candidates.length === 0) return undefined
  if (typeof candidateId === 'string' && candidateId !== '') {
    const wanted = candidateId.trim().toUpperCase()
    return entry.candidates.find(c => c.id.toUpperCase() === wanted || c.label === candidateId)
  }
  return entry.candidates.find(c => c.id === entry.recommendedId) ?? entry.candidates[0]
}

const LEGACY_STRATEGY_LABELS: Record<string, string> = {
  structure: '旧版·结构提示词',
  roleplay: '旧版·角色强化',
  critique: '旧版·只评测',
}

export function strategyLabel(id: string): string {
  return STRATEGIES.find(s => s.id === id)?.label ?? LEGACY_STRATEGY_LABELS[id] ?? id
}

/** Plain-text result used by `/optimize` command rows and as the canonical text preview. */
export function renderEntryText(entry: StoredEntry, options: { includeDiff?: boolean } = {}): string {
  const includeDiff = options.includeDiff !== false
  const lines: string[] = [
    `输入优化结果 · ${entry.id}`,
    `方式：${strategyLabel(entry.strategy)}${entry.parentId ? ` · 基于 ${entry.parentId} 继续优化` : ''}${entry.model ? ` · 模型 ${entry.provider}/${entry.model}` : ''}`,
    '',
    '【输入原文】',
    entry.original,
    '',
  ]
  if (entry.candidates.length === 0) {
    lines.push('【改写结果】（这条旧记录只做了评测，没有改写文字）', '')
  } else {
    for (const candidate of entry.candidates) {
      const rec = candidate.id === entry.recommendedId ? '（推荐）' : ''
      lines.push(`【改写结果 ${candidate.id} · ${candidate.label}】${rec}`, candidate.text, '')
    }
  }
  if (entry.scores.length > 0) lines.push('【表达评分】', formatScoreTable(entry.scores), '')
  lines.push(`【改动说明】${entry.summary}`)
  if (entry.warning !== undefined && entry.warning !== '') lines.push('', `【提示】${entry.warning}`)
  if (includeDiff && entry.candidates.length > 0) {
    const primary = candidateById(entry)!
    lines.push('', '【对照（输入原文 → 推荐改写）】', unifiedDiff(entry.original, primary.text, { fromLabel: '输入原文', toLabel: `改写 ${primary.id}` }))
  }
  lines.push('', '仅预览，未改动输入框。在输入框的「优化输入」面板中可复制结果，或点「写入输入框」替换草稿；写入前会自动留快照，可随时「撤销写回」。')
  return lines.join('\n')
}

/** Plain-text history listing for `/optimize history`. */
export function renderHistory(entries: readonly StoredEntry[]): string {
  if (entries.length === 0) return '当前会话还没有优化记录。在输入框写下要优化的文字，点「优化输入」；或用 /optimize <文字> 预览。'
  const lines: string[] = [`当前会话优化记录（${entries.length} 条）`, '']
  for (const entry of entries) {
    const when = new Date(entry.at).toLocaleString('zh-CN', { hour12: false })
    const first = entry.original.replace(/\s+/g, ' ').slice(0, 42)
    const avg = entry.scores.length > 0 ? (entry.scores.reduce((sum, row) => sum + row.score, 0) / entry.scores.length).toFixed(1) : '-'
    lines.push(`${entry.id} [${strategyLabel(entry.strategy)}] ${when} · 均分 ${avg}/5 · ${entry.candidates.length} 个改写版本`)
    lines.push(`    原文：${first}${entry.original.length > 42 ? '…' : ''}`)
  }
  lines.push('', '用法：/optimize iterate <id> [方式]（基于某版改写继续优化）')
  return lines.join('\n')
}

export interface OptimizationResult extends OptimizationPayload {
  readonly id: string
}
