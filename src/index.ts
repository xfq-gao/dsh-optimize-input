/**
 * @wangdd/dsh-optimize-input — Host half (rc.5).
 *
 * Edits the text the user typed in the composer (a message, request, question or note).
 * It is NOT a system-prompt or prompt-template optimizer and never touches systemPrompt.
 *
 * Adds:
 *   - `/optimize` human command (preview / history / iterate / mode flags)
 *   - a local authenticated HTTP surface used by the Client overlay and composer button
 *   - durable rewrite history and draft undo snapshots under $DSH_HOME/optimize-input
 *
 * No session event types are invented. `/optimize` runs through ctx.commands and therefore
 * records only the shipped command/run + command/done lifecycle; model calls use
 * ctx.llm.prepareCall / prepared.stream with purpose 'prompt-optimize' (an internal
 * telemetry key kept for compatibility) and never append assistant/user messages to the
 * session log. Writing a rewritten draft back is an explicit Client action that first
 * records a durable undo snapshot on this Host.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ChatMessage, OptimizationPayload } from './strategies.js'
import {
  SCORE_DIMENSIONS, STRATEGIES, STRATEGY_IDS,
  DEFAULT_STRATEGY, buildOptimizationMessages, buildRetryMessages, isSubstantiveChange,
  buildQuickMessages, cleanQuickReply,
  normalizePayload, parseJsonReply, requiresSubstantiveChange, resolveStrategy, type StrategyId,
} from './strategies.js'
import {
  candidateById, diffStats, renderEntryText, renderHistory, strategyLabel, unifiedDiff,
  type StoredEntry,
} from './diff.js'
import { PromptStore } from './store.js'

export const name = '@wangdd/dsh-optimize-input'
export const inject = ['commands', 'llm', 'webServer']

export const ROUTE_PATH = '/optimize-input/api'
export const PURPOSE = 'prompt-optimize'
export const PLUGIN_ID = '@wangdd/dsh-optimize-input'
const DEFINITION_ID = '@wangdd/dsh-optimize-input/optimize'
const MAX_INPUT_CHARS = 200_000
const MAX_BODY_BYTES = 4 * 1024 * 1024
// A hand-declared provider model may not expose reasoning.efforts, yet still think by
// default. Reasoning and the visible answer share the output cap, so a quick request
// needs a real reserve instead of only enough tokens for the rewritten sentence.
const QUICK_MIN_OUTPUT_TOKENS = 4096
const QUICK_MAX_OUTPUT_TOKENS = 8192
const QUICK_TRUNCATION_RETRY_TOKENS = 16_384

export interface Config {
  /** Set false to register nothing. */
  readonly enabled?: boolean
  /** Override the durable data directory (tests). */
  readonly storeDir?: string
  /** Reserve for future knobs; kept optional so the profile patch stays minimal. */
  readonly maxOutputTokens?: number
}

class OptimizerError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message)
    this.name = 'OptimizerError'
  }
}

interface RuntimeState {
  readonly ctx: any
  readonly config: Config
  readonly store: PromptStore
  readonly activeRequests: Set<AbortController>
}

// ---------------------------------------------------------------------------
// Stream assembly (same block-index algorithm as dsh-llm BlockAssembler; kept
// local so the linked workspace plugin carries no runtime dependency on asar).
// ---------------------------------------------------------------------------
interface PartialBlock {
  blockType: string
  text: string
  closed?: { type: string; text?: string }
}

class TextStreamAssembler {
  private readonly partials = new Map<number, PartialBlock>()
  private readonly order: number[] = []
  finish: { kind: string; failure?: { message?: string; code?: string } } | undefined

  push(chunk: any): void {
    if (chunk === null || typeof chunk !== 'object') return
    switch (chunk.type) {
      case 'block-start': {
        if (!this.partials.has(chunk.index)) {
          this.partials.set(chunk.index, { blockType: String(chunk.blockType ?? 'text'), text: '' })
          this.order.push(chunk.index)
        }
        return
      }
      case 'text-delta': {
        let partial = this.partials.get(chunk.index)
        if (partial === undefined) {
          partial = { blockType: 'text', text: '' }
          this.partials.set(chunk.index, partial)
          this.order.push(chunk.index)
        }
        if (partial.closed === undefined) partial.text += String(chunk.text ?? '')
        return
      }
      case 'block-end': {
        const block = chunk.block
        let partial = this.partials.get(chunk.index)
        if (partial === undefined) {
          partial = { blockType: String(block?.type ?? 'text'), text: '' }
          this.partials.set(chunk.index, partial)
          this.order.push(chunk.index)
        }
        if (partial.closed === undefined && block !== null && typeof block === 'object') {
          partial.closed = block
          if (block.type === 'text' && partial.text === '' && typeof block.text === 'string') partial.text = block.text
        }
        return
      }
      case 'finish': {
        this.finish = chunk.reason
        return
      }
      default:
        // reasoning / tool-call deltas never enter the optimizer candidate text
        return
    }
  }

  text(): string {
    const parts: string[] = []
    for (const index of this.order) {
      const partial = this.partials.get(index)
      if (partial === undefined) continue
      if (partial.blockType === 'text' && partial.text !== '') parts.push(partial.text)
    }
    return parts.join('')
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
}

function errorText(error: unknown): string {
  if (error instanceof OptimizerError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

function errorCode(error: unknown): string {
  if (error instanceof OptimizerError) return error.code
  if (error instanceof Error && typeof (error as any).code === 'string') return String((error as any).code)
  return 'INTERNAL_ERROR'
}

function abortMessage(signal?: AbortSignal): string {
  return signal?.aborted ? '优化已取消，原文与输入框草稿保持不变。' : ''
}

/** Reserve room for hidden reasoning plus the visible rewrite; never go below 4096. */
function quickOutputBudget(inputLength: number): number {
  const wanted = Math.round(inputLength * 1.5) + 1024
  return Math.min(QUICK_MAX_OUTPUT_TOKENS, Math.max(QUICK_MIN_OUTPUT_TOKENS, wanted))
}

/** Ensure every escaped rune lives in the BMP-safe JSON output; JSON.stringify handles pairs. */
function resolveStoreDir(config: Config): string {
  if (typeof config.storeDir === 'string' && config.storeDir.trim() !== '') return config.storeDir.trim()
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh')
  return join(home, 'optimize-input')
}

function selectionOf(ctx: any, agent: any): { provider: string; model: string; reasoningEffort?: string } {
  let selection: any
  try {
    selection = agent?.model?.current?.()
  } catch {
    selection = undefined
  }
  if (selection === undefined || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
    try {
      selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    } catch {
      selection = undefined
    }
  }
  if (selection === undefined || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
    throw new OptimizerError('NO_MODEL', '没有可用的模型选择：请先在当前会话选择 provider/model。', 409)
  }
  return {
    provider: selection.provider,
    model: selection.model,
    ...(typeof selection.reasoningEffort === 'string' ? { reasoningEffort: selection.reasoningEffort } : {}),
  }
}

async function callModel(
  ctx: any,
  selection: { provider: string; model: string; reasoningEffort?: string },
  messages: readonly ChatMessage[],
  signal: AbortSignal,
  desiredMaxTokens: number,
  fast = false,
): Promise<{ text: string; finish: string }> {
  const llm = ctx.get('llm') ?? ctx.llm
  if (llm === undefined || typeof llm.prepareCall !== 'function') {
    throw new OptimizerError('LLM_UNAVAILABLE', '当前运行环境没有提供 ctx.llm 服务。', 503)
  }
  if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
  let prepared: any
  try {
    prepared = await llm.prepareCall(
      {
        provider: selection.provider,
        model: selection.model,
        // Fast path never inherits the conversation's thinking mode; the cheapest
        // supported effort is chosen from the model's own capability list below.
        ...(fast || selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      },
      signal,
      (controls: any, model: any) => {
        const modelCap = Number.isFinite(model?.defaultMaxTokens) && model.defaultMaxTokens > 0 ? model.defaultMaxTokens : desiredMaxTokens
        const current = Number.isFinite(controls?.maxTokens) && controls.maxTokens > 0 ? controls.maxTokens : 0
        if (fast) {
          const efforts: readonly { id: string }[] = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
          const cheap = ['none', 'off', 'disabled', 'minimal', 'low', 'lite', 'fast']
            .map(id => efforts.find(e => e.id.toLowerCase() === id))
            .find((effort): effort is { id: string } => effort !== undefined)
            ?? efforts[0]
          const maxTokens = Math.max(64, Math.min(modelCap, desiredMaxTokens))
          return { ...controls, maxTokens, ...(cheap?.id === undefined ? {} : { reasoningEffort: cheap.id }) }
        }
        const maxTokens = Math.max(1024, Math.min(modelCap, 32_000, Math.max(desiredMaxTokens, current)))
        return { ...controls, maxTokens }
      },
    )
  } catch (error: unknown) {
    if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
    const message = error instanceof Error ? error.message : String(error)
    throw new OptimizerError('MODEL_PREPARE_FAILED', `准备模型调用失败：${message}`, 502)
  }
  if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
  // `purpose` is model-invisible routing/telemetry metadata. It is never serialized into messages.
  const options: any = { ...prepared.config, messages, purpose: PURPOSE, signal }
  const assembler = new TextStreamAssembler()
  try {
    for await (const chunk of prepared.stream(options)) {
      if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
      assembler.push(chunk)
    }
  } catch (error: unknown) {
    if (signal.aborted || error instanceof OptimizerError) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new OptimizerError('MODEL_REQUEST_FAILED', `模型请求失败：${message}`, 502)
  }
  if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
  const finish = assembler.finish
  if (finish?.kind === 'error') {
    const failure = finish.failure ?? {}
    throw new OptimizerError('MODEL_REQUEST_FAILED', `模型请求失败：${failure.message ?? '未知错误'}${failure.code ? `（${failure.code}）` : ''}`, 502)
  }
  if (finish?.kind === 'aborted') throw new OptimizerError('ABORTED', '优化已取消，原文与输入框草稿保持不变。', 499)
  if (finish?.kind === 'max-tokens') {
    throw new OptimizerError('OUTPUT_TRUNCATED', fast
      ? '模型的思考过程可能占满了本次输出额度，仍未生成完整改写。请重试；若持续失败，请换用非思考模型或减少输入。'
      : '模型的优化结果达到输出上限，JSON 可能不完整。请精简输入文字后重试。', 502)
  }
  const text = assembler.text().trim()
  if (text === '') throw new OptimizerError('EMPTY_MODEL_OUTPUT', '模型没有返回可用的优化结果，请重试。', 502)
  return { text, finish: finish?.kind ?? 'stop' }
}

// ---------------------------------------------------------------------------
// Optimization
// ---------------------------------------------------------------------------
interface OptimizeInput {
  readonly agent?: any
  readonly sessionId: string
  readonly input: string
  readonly strategy: StrategyId
  readonly parentId?: string
  readonly attachments?: readonly any[]
  readonly signal: AbortSignal
}

async function runOptimization(state: RuntimeState, request: OptimizeInput): Promise<StoredEntry> {
  const { ctx, store } = state
  const { signal } = request
  if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
  let input = String(request.input ?? '')
  if (input.trim() === '') throw new OptimizerError('EMPTY_INPUT', '请先输入要优化的文字。')
  if (input.length > MAX_INPUT_CHARS) throw new OptimizerError('INPUT_TOO_LONG', `输入文字过长（${input.length} 字符，上限 ${MAX_INPUT_CHARS}）。请分几次优化。`, 413)

  let parentId: string | undefined
  if (typeof request.parentId === 'string' && request.parentId.trim() !== '') {
    const parent = await store.getEntry(request.sessionId, request.parentId.trim())
    if (parent === undefined) throw new OptimizerError('ENTRY_NOT_FOUND', `找不到历史版本 ${request.parentId}。`, 404)
    if (typeof request.input !== 'string' || request.input.trim() === '') {
      input = candidateById(parent)?.text ?? parent.original
    }
    parentId = parent.id
  }

  const selection = selectionOf(ctx, request.agent)
  const attachments = Array.isArray(request.attachments) ? request.attachments : []
  const desiredMaxTokens = Math.min(32_000, Math.max(4096, input.length > 8000 ? 16_000 : 8192))

  const askModel = async (retry: boolean): Promise<OptimizationPayload> => {
    const messages = retry
      ? buildRetryMessages({ input, strategy: request.strategy })
      : buildOptimizationMessages({ input, strategy: request.strategy })
    const withAttachments: any[] = messages.map((message, index) => index === 0 ? message : {
      role: message.role,
      content: [
        ...message.content,
        ...(index === 1 ? attachments.map(attachment => ({ ...attachment })) : []),
      ],
    })
    const reply = await callModel(ctx, selection, withAttachments as ChatMessage[], signal, desiredMaxTokens)
    try {
      return normalizePayload(request.strategy, parseJsonReply(reply.text))
    } catch (error: unknown) {
      throw new OptimizerError('BAD_MODEL_REPLY', error instanceof Error ? error.message : String(error), 502)
    }
  }

  /**
   * A punctuation-only "rewrite" is the failure this plugin exists to avoid, so modes that
   * must change the text get one explicit retry before we report the miss to the user.
   */
  let payload = await askModel(false)
  let warning: string | undefined
  const primary = candidateById({ candidates: payload.candidates, recommendedId: payload.recommendedId })
  if (primary !== undefined && !isSubstantiveChange(input, primary.text)) {
    if (requiresSubstantiveChange(request.strategy)) {
      if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
      payload = await askModel(true)
      const retriedPrimary = candidateById({ candidates: payload.candidates, recommendedId: payload.recommendedId })
      if (retriedPrimary !== undefined && !isSubstantiveChange(input, retriedPrimary.text)) {
        throw new OptimizerError(
          'NO_SUBSTANTIVE_CHANGE',
          '模型这次只改了标点，没有真正改写。原文没有损坏，可以直接重试，或换一种优化方式（例如「增强补全」）。',
          502,
        )
      }
    } else {
      warning = '这段文字本身比较通顺，本次只做了很小的润色。想让它更完整可执行，可以换「增强补全」。'
    }
  }
  if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
  const entry: StoredEntry = {
    id: newId('po'),
    sessionId: request.sessionId,
    at: Date.now(),
    strategy: request.strategy,
    original: input,
    candidates: payload.candidates,
    scores: payload.scores,
    summary: payload.summary,
    recommendedId: payload.recommendedId,
    ...(parentId === undefined ? {} : { parentId }),
    ...(warning === undefined ? {} : { warning }),
    provider: selection.provider,
    model: selection.model,
  }
  await store.addEntry(request.sessionId, entry)
  return entry
}

/**
 * One-click fast path for the composer button: compact prompt, plain-text output,
 * cheapest reasoning effort, no score JSON, no diff/history HTTP round-trips.
 * The result is a normal StoredEntry so history, diff and panel details still work.
 */
async function runQuickOptimization(
  state: RuntimeState,
  request: { agent?: any; sessionId: string; input: string; signal: AbortSignal },
): Promise<StoredEntry> {
  const { ctx, store } = state
  const { signal } = request
  if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
  const input = String(request.input ?? '')
  if (input.trim() === '') throw new OptimizerError('EMPTY_INPUT', '请先输入要优化的文字。')
  if (input.length > MAX_INPUT_CHARS) {
    throw new OptimizerError('INPUT_TOO_LONG', `输入文字过长（${input.length} 字符，上限 ${MAX_INPUT_CHARS}）。请分几次优化。`, 413)
  }
  const startedAt = Date.now()
  let attempts = 0
  const selection = selectionOf(ctx, request.agent)
  let maxTokens = quickOutputBudget(input.length)
  const ask = async (retry: boolean): Promise<{ text: string; finish: string }> => {
    attempts += 1
    try {
      return await callModel(ctx, selection, buildQuickMessages(input, retry), signal, maxTokens, true)
    } catch (error: unknown) {
      // A reasoning-only provider can exhaust a generous first budget too. Escalate once
      // and keep the larger budget for a possible no-op retry, without changing the draft.
      if (error instanceof OptimizerError && error.code === 'OUTPUT_TRUNCATED'
        && !signal.aborted && maxTokens < QUICK_TRUNCATION_RETRY_TOKENS) {
        maxTokens = QUICK_TRUNCATION_RETRY_TOKENS
        attempts += 1
        return await callModel(ctx, selection, buildQuickMessages(input, retry), signal, maxTokens, true)
      }
      throw error
    }
  }

  let text = cleanQuickReply((await ask(false)).text)
  if (!isSubstantiveChange(input, text)) {
    if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
    text = cleanQuickReply((await ask(true)).text)
    if (!isSubstantiveChange(input, text)) {
      throw new OptimizerError('NO_SUBSTANTIVE_CHANGE', '模型这次只改了标点，没有真正改写。原文没有损坏，可以再点一次重试。', 502)
    }
  }
  if (signal.aborted) throw new OptimizerError('ABORTED', abortMessage(signal), 499)
  const completedAt = Date.now()
  const entry: StoredEntry = {
    id: newId('po'),
    sessionId: request.sessionId,
    at: completedAt,
    durationMs: Math.max(0, completedAt - startedAt),
    attempts,
    strategy: DEFAULT_STRATEGY,
    original: input,
    candidates: [{ id: 'A', label: '增强后', text }],
    scores: [],
    summary: '一键增强补全（快速模式）',
    recommendedId: 'A',
    mode: 'quick',
    provider: selection.provider,
    model: selection.model,
  }
  await store.addEntry(request.sessionId, entry)
  return entry
}

// ---------------------------------------------------------------------------
// Live agent lookup (model selection only; this plugin never edits agent prompts)
// ---------------------------------------------------------------------------
function liveAgent(ctx: any, sessionId: string): any | undefined {
  try {
    return ctx.get('agents')?.get?.(sessionId)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Command surface
// ---------------------------------------------------------------------------
const HELP = [
  '用法：',
  '  /optimize <文字>                     默认按 enhance（增强补全）真正改写这段文字，只预览',
  '  /optimize -s <方式> <文字>           指定 enhance / polish / structured / concise / formal / ab',
  '  /optimize history                    查看当前会话的优化记录',
  '  /optimize iterate <id> [方式]        基于某次改写结果继续优化',
  '  enhance 补全目标/范围/约束/输出要求；polish 只修错别字与语病。',
  '说明：优化对象是输入的文字本身，不写入系统提示词。',
  '      命令只返回预览；要替换输入框草稿，请在输入框点「优化输入」，再点「写入输入框」（可撤销写回）。',
].join('\n')

async function handleCommand(state: RuntimeState, invocation: any): Promise<{ kind: 'success' | 'error'; text: string }> {
  try {
    const agent = invocation.agent
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
    if (sessionId === '') throw new OptimizerError('NO_SESSION', '当前命令没有关联到会话。')
    const attachments = Array.isArray(invocation.attachments) ? invocation.attachments : []
    const raw = String(invocation.rawInput ?? '').trim()
    if (raw === '' || raw === 'help' || raw === '--help' || raw === '-h') return { kind: 'success', text: HELP }

    const first = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw)!
    const head = first[1]!.toLowerCase()
    const rest = (first[2] ?? '').trim()

    if (head === 'history' || head === 'list') {
      const record = await state.store.getRecord(sessionId)
      return { kind: 'success', text: renderHistory(record.entries) }
    }
    if (head === 'apply' || head === 'revert' || head === 'undo') {
      throw new OptimizerError('ACTION_REMOVED', '这个功能现在只改写输入框里的文字，不再写入或撤销会话系统提示词。请在输入框点「优化输入」，用「写入输入框」和「撤销写回」。')
    }
    if (head === 'iterate' || head === 'again' || head === 'refine') {
      const parts = rest.split(/\s+/).filter(Boolean)
      if (parts.length === 0) throw new OptimizerError('USAGE', '用法：/optimize iterate <id> [方式]')
      const parent = await state.store.getEntry(sessionId, parts[0]!)
      if (parent === undefined) throw new OptimizerError('ENTRY_NOT_FOUND', `找不到历史记录 ${parts[0]}。`)
      const base = candidateById(parent)
      if (base === undefined) throw new OptimizerError('NO_CANDIDATE', '这条旧记录没有改写结果，无法在它基础上继续。')
      const strategy = parts[1] === undefined ? DEFAULT_STRATEGY : resolveStrategy(parts[1])
      if (strategy === undefined) throw new OptimizerError('BAD_STRATEGY', `未知方式 ${parts[1]}。可选：${STRATEGY_IDS.join(' / ')}`)
      const entry = await runOptimization(state, { agent, sessionId, input: base.text, strategy, parentId: parent.id, signal: invocation.signal })
      return { kind: 'success', text: renderEntryText(entry) }
    }

    // `/optimize <text>` or `/optimize -s <mode> <text>`
    let strategy: StrategyId = DEFAULT_STRATEGY
    let input = raw
    const flag = /^(?:-s|--strategy|strategy=)(?:\s+|=)?(\S+)\s+([\s\S]+)$/i.exec(raw)
    if (flag !== null) {
      const resolved = resolveStrategy(flag[1])
      if (resolved === undefined) throw new OptimizerError('BAD_STRATEGY', `未知方式 ${flag[1]}。可选：${STRATEGY_IDS.join(' / ')}`)
      strategy = resolved
      input = flag[2]!.trim()
    }
    if (input === '') throw new OptimizerError('EMPTY_INPUT', '请提供要优化的文字；优化对象是输入的文字本身，不会改写附件。输入 /optimize help 查看用法。')
    const entry = await runOptimization(state, {
      agent, sessionId, input, strategy, attachments, signal: invocation.signal,
    })
    return { kind: 'success', text: renderEntryText(entry) }
  } catch (error: unknown) {
    return { kind: 'error', text: errorText(error) }
  }
}

// ---------------------------------------------------------------------------
// Local HTTP surface for the Client overlay
// ---------------------------------------------------------------------------
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new OptimizerError('BODY_TOO_LARGE', '请求体过大，已拒绝。', 413)
    chunks.push(buffer)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new OptimizerError('BAD_JSON', '请求体不是合法 JSON。', 400)
  }
}

function requireSessionId(body: any): string {
  if (typeof body?.sessionId !== 'string' || body.sessionId.trim() === '') {
    throw new OptimizerError('SESSION_REQUIRED', '缺少 sessionId。', 400)
  }
  return body.sessionId
}

async function snapshot(state: RuntimeState, sessionId: string): Promise<any> {
  const record = await state.store.getRecord(sessionId)
  return {
    sessionId,
    entries: record.entries,
    draftUndoCount: record.draftUndos.length,
  }
}

async function handleHttp(state: RuntimeState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const started = Date.now()
  try {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST。' } })
      return
    }
    const body = await readJsonBody(req)
    const action = String(body?.action ?? '')
    if (action === 'optimize') {
      const sessionId = requireSessionId(body)
      const strategy = resolveStrategy(body.strategy ?? DEFAULT_STRATEGY)
      if (strategy === undefined) throw new OptimizerError('BAD_STRATEGY', `未知方式 ${String(body.strategy)}。`, 400)
      const controller = new AbortController()
      state.activeRequests.add(controller)
      res.on('close', () => { if (!res.writableEnded) controller.abort() })
      try {
        const entry = await runOptimization(state, {
          agent: liveAgent(state.ctx, sessionId),
          sessionId,
          input: typeof body.input === 'string' ? body.input : '',
          strategy,
          parentId: typeof body.parentId === 'string' ? body.parentId : undefined,
          attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
          signal: controller.signal,
        })
        sendJson(res, 200, { ok: true, value: { entry } })
      } catch (error: unknown) {
        const status = error instanceof OptimizerError ? error.status : 500
        sendJson(res, status, { ok: false, error: { code: errorCode(error), message: errorText(error) } })
      } finally {
        state.activeRequests.delete(controller)
      }
      return
    }
    if (action === 'quick-optimize') {
      const sessionId = requireSessionId(body)
      const controller = new AbortController()
      state.activeRequests.add(controller)
      res.on('close', () => { if (!res.writableEnded) controller.abort() })
      try {
        const entry = await runQuickOptimization(state, {
          agent: liveAgent(state.ctx, sessionId),
          sessionId,
          input: typeof body.input === 'string' ? body.input : '',
          signal: controller.signal,
        })
        const record = await state.store.getRecord(sessionId)
        sendJson(res, 200, { ok: true, value: { entry, draftUndoCount: record.draftUndos.length } })
      } catch (error: unknown) {
        const status = error instanceof OptimizerError ? error.status : 500
        sendJson(res, status, { ok: false, error: { code: errorCode(error), message: errorText(error) } })
      } finally {
        state.activeRequests.delete(controller)
      }
      return
    }
    if (action === 'history' || action === 'state') {
      const sessionId = requireSessionId(body)
      sendJson(res, 200, { ok: true, value: await snapshot(state, sessionId) })
      return
    }
    if (action === 'apply' || action === 'revert' || action === 'undo') {
      throw new OptimizerError('ACTION_REMOVED', '这个功能现在只改写输入框里的文字，不再写入或撤销会话系统提示词。请使用写入输入框与撤销写回。', 410)
    }
    if (action === 'diff') {
      const sessionId = requireSessionId(body)
      const record = await state.store.getRecord(sessionId)
      const entry = record.entries.find(item => item.id === String(body.entryId ?? ''))
      if (entry === undefined) throw new OptimizerError('ENTRY_NOT_FOUND', '找不到要显示对照的历史记录。', 404)
      const candidate = candidateById(entry, typeof body.candidateId === 'string' ? body.candidateId : undefined)
      if (candidate === undefined) throw new OptimizerError('NO_CANDIDATE', '这条记录没有可比较的改写文字。', 400)
      sendJson(res, 200, {
        ok: true,
        value: {
          entryId: entry.id,
          candidateId: candidate.id,
          diff: unifiedDiff(entry.original, candidate.text, { fromLabel: '输入原文', toLabel: `改写 ${candidate.id}` }),
          stats: diffStats(entry.original, candidate.text),
        },
      })
      return
    }
    if (action === 'record-draft') {
      const sessionId = requireSessionId(body)
      const before = typeof body.before === 'string' ? body.before : ''
      const after = typeof body.after === 'string' ? body.after : ''
      if (before === after) {
        sendJson(res, 200, { ok: true, value: { recorded: false, ...(await snapshot(state, sessionId)) } })
        return
      }
      if (before.length > MAX_INPUT_CHARS || after.length > MAX_INPUT_CHARS) {
        throw new OptimizerError('INPUT_TOO_LONG', '草稿过长，无法保存撤销快照。', 413)
      }
      await state.store.pushDraftUndo(sessionId, {
        before, after, at: Date.now(), entryId: typeof body.entryId === 'string' ? body.entryId : null,
      })
      sendJson(res, 200, { ok: true, value: { recorded: true, ...(await snapshot(state, sessionId)) } })
      return
    }
    if (action === 'undo-draft') {
      const sessionId = requireSessionId(body)
      const expectedAt = typeof body.expectedAt === 'number' ? body.expectedAt : undefined
      const undo = await state.store.mutate(sessionId, draft => {
        const top = draft.draftUndos[draft.draftUndos.length - 1]
        if (top === undefined) return undefined
        if (expectedAt !== undefined && top.at !== expectedAt) {
          throw new OptimizerError('UNDO_STALE', '撤销记录已变化，请重新查看后再试。', 409)
        }
        return draft.draftUndos.pop()
      })
      if (undo === undefined) {
        sendJson(res, 200, { ok: true, value: { undo: null, ...(await snapshot(state, sessionId)) } })
        return
      }
      sendJson(res, 200, { ok: true, value: { undo, ...(await snapshot(state, sessionId)) } })
      return
    }
    if (action === 'peek-draft') {
      const sessionId = requireSessionId(body)
      const record = await state.store.getRecord(sessionId)
      const undo = record.draftUndos[record.draftUndos.length - 1] ?? null
      sendJson(res, 200, { ok: true, value: { undo, ...(await snapshot(state, sessionId)) } })
      return
    }
    throw new OptimizerError('UNKNOWN_ACTION', `未知操作 ${action || '（空）'}。`, 404)
  } catch (error: unknown) {
    const status = error instanceof OptimizerError ? error.status : 500
    if (!res.headersSent) sendJson(res, status, { ok: false, error: { code: errorCode(error), message: errorText(error) } })
    else if (!res.writableEnded) res.end()
    state.ctx.logger?.debug?.('optimize-input: http action failed after %dms: %s', Date.now() - started, errorText(error))
  }
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------
export function apply(ctx: any, config: Config = {}): void {
  if (config.enabled === false) return
  const state: RuntimeState = {
    ctx,
    config,
    store: new PromptStore(resolveStoreDir(config)),
    activeRequests: new Set(),
  }

  ctx.effect(() => ctx.commands.register({
    definitionId: DEFINITION_ID,
    name: 'optimize',
    description: '优化输入的文字：默认增强补全为完整需求，也可润色、分点、精简、正式表达或两版对照；支持 history / iterate，只预览，不改系统提示词',
    input: {
      hint: '<文字> | -s <方式> <文字> | history | iterate <id> [方式]',
      attachments: true,
    },
    recordInput: true,
    handler: (invocation: any) => handleCommand(state, invocation),
  }), 'optimize-input: /optimize command')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    auth: 'required',
    handler: (req: IncomingMessage, res: ServerResponse) => handleHttp(state, req, res),
  }), 'optimize-input: local http route')

  ctx.effect(() => () => {
    for (const request of state.activeRequests) request.abort()
    state.activeRequests.clear()
  }, 'optimize-input: cancel in-flight optimization requests')
}

/** Exported for unit tests only; not part of the Cordis runtime surface. */
export const __testing = {
  OptimizerError,
  TextStreamAssembler,
  runOptimization,
  runQuickOptimization,
  handleCommand,
  handleHttp,
  resolveStoreDir,
  STRATEGIES,
  SCORE_DIMENSIONS,
  strategyLabel,
}
