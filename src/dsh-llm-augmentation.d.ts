/**
 * Declaration for the installed DSH LLM vocabulary. At runtime this file is erased:
 * `purpose` is model-invisible request metadata on GenerateOptions, and the
 * augmentation below registers our auxiliary purpose in the same map as the
 * shipped purposes ('session-title', etc.).
 */
declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'prompt-optimize': true
  }

  interface GenerateOptions<Purpose extends string = keyof LlmRequestPurposeMap & string> {
    provider: string
    model: string
    reasoningEffort?: string
    messages: readonly unknown[]
    system?: string
    tools?: readonly unknown[]
    temperature?: number
    maxTokens?: number
    stop?: readonly string[]
    signal?: AbortSignal
    sessionId?: string
    purpose?: Purpose
  }

  interface ContentBlockMap {
    text: { type: 'text'; text: string }
    reasoning: { type: 'reasoning'; text: string }
    image: { type: 'image'; attachment: unknown }
    file: { type: 'file'; attachment: unknown }
    'tool-call': { type: 'tool-call'; id: string; name: string; arguments: string }
  }

  type ContentBlock = ContentBlockMap[keyof ContentBlockMap]

  interface StreamChunkMap {
    'block-start': { type: 'block-start'; index: number; blockType: string }
    'text-delta': { type: 'text-delta'; index: number; text: string }
    'reasoning-delta': { type: 'reasoning-delta'; index: number; text: string }
    'tool-call-delta': { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
    'block-end': { type: 'block-end'; index: number; block: ContentBlock }
    usage: { type: 'usage'; usage: unknown }
    finish: { type: 'finish'; reason: { kind: string; failure?: { message?: string; code?: string } } }
  }

  type StreamChunk = StreamChunkMap[keyof StreamChunkMap]

  interface PreparedLlmCall {
    readonly config: Record<string, unknown> & { provider: string; model: string; reasoningEffort?: string; maxTokens?: number }
    readonly context?: { contextWindow?: number; defaultMaxTokens?: number }
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  }
}
