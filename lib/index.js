//#region lib/index.js
/**
 * Context compressor plugin, node half. Serves the one-shot "compress and
 * continue in a fresh session" flow that small-context models need:
 *
 *   POST /api/dsh-context-compressor/compress  { sessionId }
 *
 * The host reads the session's own event log, replays its surface through the
 * conversation's system prompt and tools (reusing the provider's warm prefix
 * cache — the same discipline as dsh-compaction-basic), asks the model for a
 * compact few-sentence summary, then creates a NEW session in the same
 * workspace with the summary injected as the first user message. The browser
 * half navigates to the returned session id; this half never mutates the
 * source session, which stays in the sidebar as full history.
 *
 * The summary call is a bare provider request that carries only the replayed
 * conversation plus the condensation instruction; it never enters any session
 * transcript, and the API key never leaves the harness (the call goes through
 * ctx.llm, which resolves the routed provider/model and credentials itself).
 *
 * Config note: 0.1.7+/0.2.0 removed `settings.register()`; the `Config` export
 * validated by the loader and handed to `apply(ctx, config)` is the sanctioned
 * config channel, and the route reads the resolved config the loader applied.
 */
import z from '@deepseek-ai/schemastery'
import { BlockAssembler, createUserMessage, contentHasImage } from '@deepseek-ai/dsh-llm'

const name = 'dsh-context-compressor-host'
const inject = ['webServer', 'sessions', 'llm']

/**
 * Schema: the feature switch, the replay character cap (oldest messages are
 * dropped first), the summarization token budget, and the optional
 * summarization provider/model override (both empty = follow the source
 * conversation's own routed model).
 */
const SCHEMA = z.object({
  enabled: z.boolean().default(true),
  maxInputChars: z.number().default(20000),
  maxTokens: z.number().default(2048),
  summarizationProvider: z.string().default(''),
  summarizationModel: z.string().default(''),
})
/**
 * The plugin's config schema, read from the profile entry by the loader and
 * handed to `apply(ctx, config)` (the 0.1.7+/0.2.0 config channel).
 */
const Config = SCHEMA
/** Composition defaults when the profile entry carries no config. */
const DEFAULTS = {
  enabled: true,
  maxInputChars: 20000,
  maxTokens: 2048,
  summarizationProvider: '',
  summarizationModel: '',
}

/** Reject bodies over 256 KiB before buffering. */
const MAX_BODY_BYTES = 256 * 1024

/**
 * The condensation directive, delivered as the FINAL user message after the
 * replayed conversation rather than as a distinct system prompt: keeping the
 * conversation's own system prompt, tools, and message prefix in front of it
 * makes the auxiliary call a genuine prefix of the last routed request, so the
 * provider's KV cache is reused instead of invalidated.
 */
const SUMMARY_INSTRUCTION = [
  '你正在为一个小上下文窗口的模型压缩对话。请把上面这段对话压缩成一段精简的中文上下文摘要，供新会话无缝继续，要求：',
  '- 用紧凑的要点列表输出（建议 3~10 条，每条一句话），整体尽量简短；',
  '- 必须覆盖：用户的目标与最新需求、已完成的工作与结论、当前进度、下一步要做的事；',
  '- 关键信息必须原样保留：文件路径、命令、函数/工具名、错误信息、数字、已做出的决定、用户的偏好与纠正；',
  '- 如果对话中已存在 <compacted-summary> 块，说明此前压缩过：把它当作旧 checkpoint，保留仍成立的事实、丢弃过期的、合并新信息成一份摘要；',
  '- 不要提"压缩"或"摘要"本身，不要输出任何解释、前后缀或代码块标记，只输出摘要。',
].join('\n')

/** Framing that makes the injected summary established background, not a new prompt. */
const CHECKPOINT_PREAMBLE = '以下是一条自动生成的上下文压缩摘要，用于在清空对话后延续之前的背景。请把它当作已经建立的上下文，直接继续后续任务，不要复述它，也不要提及压缩这件事。'
/** Tags wrapping the summary inside the landed checkpoint message. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * Buffer the request body as UTF-8 text.
 * @param req - the incoming request stream.
 * @returns the decoded body.
 */
async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Write a JSON response the handler fully owns.
 * @param res - the response.
 * @param status - HTTP status.
 * @param payload - JSON-serializable payload.
 */
function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/**
 * The session's committed events in log order. 0.2.0 removed the synchronous
 * `session.events` accessor; `snapshotEvents()` is its frozen replacement —
 * deprecated in favour of asynchronous reads, but still the only synchronous
 * log view a route handler has. Older harnesses keep the plain array.
 * @param session - the session to read.
 * @returns the session's events in log order.
 */
function sessionEvents(session) {
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return Array.isArray(session.events) ? session.events : []
}

/** Whether the session currently has an open (in-flight) turn. */
function hasOpenTurn(session) {
  const events = sessionEvents(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/start') return true
    if (event.type === 'turn/end') return false
  }
  return false
}

/** Whether the session has an unmatched `compaction/start` marker (a compaction in progress). */
function hasActiveCompaction(session) {
  const events = sessionEvents(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'compaction/start') return true
    if (event.type === 'compaction/end') return false
  }
  return false
}

/**
 * Resolve the provider/model for the summarization call: the settings override
 * pair wins, then the source conversation's own last routed request header.
 * @param session - the source session.
 * @param config - resolved compressor configuration.
 * @param header - the session's folded request header, if any.
 * @returns the provider/model route.
 */
function resolveTarget(session, config, header) {
  if (config.summarizationProvider !== '' && config.summarizationModel !== '') {
    return { provider: config.summarizationProvider, model: config.summarizationModel }
  }
  const routed = header?.config
  if (routed !== undefined && routed.provider !== '' && routed.model !== '') {
    return { provider: routed.provider, model: routed.model }
  }
  throw new Error('no provider/model for summarization: set summarizationProvider/summarizationModel in this plugin\'s profile entry config, or route one request in the conversation first')
}

/** Crude character budget of one derived message (text parts only). */
function messageCharLength(message) {
  const content = message?.content
  if (typeof content === 'string') return content.length
  if (Array.isArray(content)) {
    let total = 0
    for (const part of content) {
      if (part !== null && typeof part === 'object' && typeof part.text === 'string') total += part.text.length
    }
    return total
  }
  return 0
}

/**
 * Replay the session's surface as the summarization input: the conversation's
 * own system prompt and tool schemas, then the surface's derived messages,
 * newest-first, until the character cap is reached. The newest tail is kept
 * because it carries the current task state the fresh session must continue
 * from.
 * @param session - the source session.
 * @param header - the session's folded request header, if any.
 * @param config - resolved compressor configuration.
 * @returns the replay envelope (system, tools, messages) or empty messages when the surface is blank.
 */
function buildSummarizationInput(session, header, config) {
  const events = sessionEvents(session)
  const surface = session.surface?.nodes ?? []
  const messages = []
  let budget = config.maxInputChars
  for (let index = surface.length - 1; index >= 0 && budget > 0; index -= 1) {
    const message = session.deriveEventMessage(events[surface[index]])
    if (message === null) continue
    messages.unshift(message)
    budget -= messageCharLength(message)
  }
  return {
    ...(header?.system === undefined ? {} : { system: header.system }),
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages,
  }
}

/**
 * Wrap raw summary blocks in the durable checkpoint framing so the injected
 * message reads as established background, not as a new instruction.
 * @param summary - safe text-only model output blocks.
 * @returns content for the synthesized replacement user message.
 */
function frameSummary(summary) {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/** Map a terminal summarization finish to its fail-closed error. */
function finishError(finish) {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message)
      error.code = finish.failure.code
      return error
    }
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete summary)')
      error.code = 'MAX_TOKENS'
      return error
    }
    default: return undefined
  }
}

/**
 * Run the one-shot summarization call through the harness LLM service, reusing
 * the conversation's own system prompt, tools, and message prefix so the
 * provider's warm prefix cache is hit.
 * @param ctx - host context carrying the llm service.
 * @param session - the source session.
 * @param config - resolved compressor configuration.
 * @param header - the session's folded request header, if any.
 * @returns the summary blocks and the exact call envelope, or null when the surface has no messages.
 */
async function summarizeSession(ctx, session, config, header) {
  const input = buildSummarizationInput(session, header, config)
  if (input.messages.length === 0) return null
  const target = resolveTarget(session, config, header)
  const assembler = new BlockAssembler()
  const messages = [
    ...input.messages,
    createUserMessage({
      content: [{ type: 'text', text: SUMMARY_INSTRUCTION }],
      source: { kind: 'plugin', plugin: 'dsh-context-compressor' },
    }),
  ]
  const options = {
    provider: target.provider,
    model: target.model,
    messages,
    ...(input.system === undefined ? {} : { system: input.system }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    maxTokens: config.maxTokens,
    sessionId: session.id,
    purpose: 'compaction',
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error
  const blocks = assembler.blocks()
  if (contentHasImage(blocks)) throw new Error('compaction summary cannot contain image output')
  const summary = blocks.filter((block) => block.type === 'text')
  if (!summary.some((block) => block.text.trim().length > 0)) throw new Error('summarization produced no text summary content')
  return { summary, provider: options.provider, model: options.model }
}

/**
 * Handle `POST /api/dsh-context-compressor/compress`. The body carries the
 * source `sessionId`; the response carries the new session id and the summary
 * text — never the API key. The source session is only read; the new session
 * receives the summary as its first user message.
 * @param req - the incoming request.
 * @param res - the response.
 * @param ctx - host context carrying the sessions and llm services.
 * @param source - config resolver for the compressor configuration.
 */
async function handleCompress(req, res, ctx, source) {
  const config = source()
  if (config.enabled !== true) {
    send(res, 200, { ok: false, error: { code: 'disabled', message: 'compression is disabled in the dsh-context-compressor config' } })
    return
  }
  let body
  try {
    body = JSON.parse(await readBody(req))
  } catch {
    send(res, 400, { ok: false, error: { code: 'bad-request', message: 'request body is not valid JSON' } })
    return
  }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  if (sessionId === '') {
    send(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) {
    send(res, 404, { ok: false, error: { code: 'session-not-found', message: `session "${sessionId}" is not live` } })
    return
  }
  if (hasOpenTurn(session)) {
    send(res, 409, { ok: false, error: { code: 'busy', message: 'the session has an open turn; wait for it to settle before compressing' } })
    return
  }
  if (hasActiveCompaction(session)) {
    send(res, 409, { ok: false, error: { code: 'busy', message: 'a compaction is already in progress for this session' } })
    return
  }
  if ((session.surface?.nodes ?? []).length === 0) {
    send(res, 422, { ok: false, error: { code: 'empty', message: 'the conversation has no content to compress' } })
    return
  }
  const header = session.requestHeader?.() ?? undefined
  try {
    const result = await summarizeSession(ctx, session, config, header)
    if (result === null) {
      send(res, 422, { ok: false, error: { code: 'empty', message: 'no replayable messages in the conversation' } })
      return
    }
    const checkpoint = createUserMessage({
      content: frameSummary(result.summary),
      source: { kind: 'plugin', plugin: 'dsh-context-compressor' },
    })
    const meta = {
      ...(session.header?.cwd === undefined ? {} : { cwd: session.header.cwd }),
      ...(session.header?.agentPreset === undefined ? {} : { agentPreset: session.header.agentPreset }),
      parentSession: sessionId,
    }
    const fresh = ctx.sessions.create(undefined, { meta })
    fresh.append('user/message', checkpoint, { surfaceOp: 'append' })
    await ctx.sessions.flush(fresh)
    send(res, 200, {
      ok: true,
      newSessionId: fresh.id,
      sourceSessionId: sessionId,
      summary: result.summary.map((block) => block.text).join('\n'),
      provider: result.provider,
      model: result.model,
    })
  } catch (error) {
    send(res, 502, {
      ok: false,
      error: { code: 'provider-error', message: String(error instanceof Error ? error.message : error) },
    })
  }
}

/**
 * Register the compress route for the browser half. The route reads the
 * config the loader applied from the profile entry (`apply(ctx, config)`),
 * falling back to the composition defaults when the entry carries none.
 * @param ctx - host context carrying the webServer, sessions, and llm services.
 * @param config - the profile entry's validated config (absent when mounted bare).
 */
function apply(ctx, config) {
  const resolved = { ...DEFAULTS }
  if (config !== null && typeof config === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      if (config[key] !== undefined) resolved[key] = config[key]
    }
  }
  const source = () => resolved
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-context-compressor/compress',
      handler: (req, res) => handleCompress(req, res, ctx, source),
    }),
    'dsh-context-compressor: compress route',
  )
}
//#endregion
export { Config, DEFAULTS, apply, inject, name };
