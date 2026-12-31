/** Paseo-backed concrete DSH `Agent` driver honoring DSH Session, Inbox, ModelSelection, MCP tool, and UserQuestions contracts. */
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxTarget,
  ModelSelection,
  ModelSelectionProjectionState,
  PreStepDecision,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  createAssistantMessage,
  createToolResultMessage,
  errorChain,
  LlmError,
  type AssistantStreamRecord,
  type ContentBlock,
  type LlmAttemptId,
  type Message,
  type StreamChunk,
  type TokenUsage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from './scope-runtime.ts'
import type { EpochHeader, RequestContext, Session, SessionId, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { PaseoInbox, type InboxProjectionState } from './inbox.ts'
import type { PaseoLlmAdapter } from './llm-adapter.ts'
import type { DshToolMcpBridge, McpToolCallOutcome, McpToolDescriptor } from './mcp-bridge.ts'
import {
  defaultModeForProvider,
  formatPaseoProvider,
  inferContextWindow,
  parsePaseoProvider,
  supportsStrictMcpToolPolicy,
  type PaseoDaemonTransport,
  type PaseoPermissionRequest,
  type PaseoStreamEvent,
  type PaseoToolPolicy,
  type PaseoTurnUsage,
} from './protocol.ts'

/** Persisted DSH-Session-to-Paseo-Agent binding retained across DSH reloads/restarts. */
export interface PaseoSessionBinding {
  readonly paseoAgentId: string
  readonly provider: string
  readonly model: string
  readonly thinkingOptionId?: string | undefined
  readonly workspaceId?: string | undefined
  readonly supportsAppendSystemPrompt?: boolean | undefined
}

/** Minimal key-value store keeping DSH `SessionId` -> {@link PaseoSessionBinding} mappings. */
export interface PaseoBindingStore {
  get(sessionId: SessionId): PaseoSessionBinding | undefined
  set(sessionId: SessionId, binding: PaseoSessionBinding): void
  delete(sessionId: SessionId): void
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | { kind: 'maintenance'; abort: AbortController; lastTurn: number; wakeRequested: boolean }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

interface LoopProjections {
  readonly modelSelection: () => ModelSelectionProjectionState
  readonly inbox: () => InboxProjectionState
}

interface RecordedToolInvocation {
  readonly callId: ToolCallId
  readonly name: string
  readonly argumentsJson: string
  readonly content: readonly ContentBlock[]
  readonly isError: boolean
  readonly meta?: JsonValue | undefined
  readonly error?: { readonly name: string; readonly code: string; readonly reason?: string } | undefined
}

function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  const reason: unknown = signal.reason
  if (typeof reason === 'object' && reason !== null && 'kind' in reason) {
    const kind = Reflect.get(reason, 'kind')
    if (kind === 'user' || kind === 'disposed') {
      return { kind }
    }
  }
  return { kind: 'user' }
}

function extractUserText(messages: readonly UserMessage[]): string {
  const sections: string[] = []
  for (const message of messages) {
    const chunks: string[] = []
    for (const block of message.content) {
      if (block.type === 'text' && block.text.trim()) chunks.push(block.text)
      else if (block.type === 'image') chunks.push('[Attached image]')
      else if (block.type === 'file') chunks.push(`[Attached file]`)
    }
    if (chunks.length > 0) sections.push(chunks.join('\n'))
  }
  return sections.length > 0 ? sections.join('\n\n') : '请继续完成刚才中断的回复。'
}

interface AttachmentReader {
  readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<{ readonly ref: { readonly mediaType: string }; readonly data: Uint8Array }>
}

async function extractPaseoImages(ctx: Context, messages: readonly UserMessage[], signal: AbortSignal): Promise<readonly { readonly data: string; readonly mimeType: string }[]> {
  const attachments = ctx.get('attachments') as AttachmentReader | undefined
  if (!attachments) return []
  const images: Array<{ readonly data: string; readonly mimeType: string }> = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'image' || block.offloaded) continue
      const stored = await attachments.readImage(block.attachment, signal)
      images.push({
        data: Buffer.from(stored.data).toString('base64'),
        mimeType: stored.ref.mediaType,
      })
    }
  }
  return images
}

function isCatalogMessage(message: Message): boolean {
  return message.role === 'user' && 'form' in message.source && message.source.form === 'catalog'
}

function summarizeHistoryForHandoff(messages: readonly Message[], maxChars = 12_000): string {
  const lines: string[] = []
  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer' || isCatalogMessage(msg)) continue
    const texts: string[] = []
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.trim()) texts.push(block.text.trim())
      else if (block.type === 'tool-call') texts.push(`[tool:${block.name}]`)
    }
    if (texts.length > 0) lines.push(`${msg.role}: ${texts.join(' ')}`)
  }
  const joined = lines.join('\n')
  if (!joined) return ''
  return joined.length > maxChars ? `...\n${joined.slice(joined.length - maxChars)}` : joined
}

function toMcpDescriptor(def: ToolDefinition): McpToolDescriptor {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.parameters,
  }
}

function buildToolPolicy(provider: string, tools: readonly McpToolDescriptor[]): PaseoToolPolicy | undefined {
  if (!supportsStrictMcpToolPolicy(provider)) return undefined
  return {
    // DSH tools are safe to invoke without an additional Paseo permission
    // prompt. Provider-native tools remain reviewable through the DSH
    // userQuestions bridge instead of being silently canceled by Paseo.
    preapproved: tools.map(tool => ({ kind: 'mcp' as const, server: 'dsh', tool: tool.name })),
    unmatched: 'ask',
  }
}

/** Configuration defaults injected into every {@link PaseoAgent}. */
export interface PaseoAgentDefaults {
  readonly defaultProvider?: string | undefined
  readonly defaultModel?: string | undefined
  readonly enableMcpBridge: boolean
}

/**
 * Concrete DSH `Agent` driven by a Paseo daemon agent.
 * Owns DSH Session event invariants, durable Inbox queuing, live `agent/assistant-stream` framing,
 * in-process DSH MCP tool execution, permission-to-`userQuestions` bridging, and model switching.
 */
export class PaseoAgent implements Agent {
  /** Agent-scoped DSH context used by tools, prompts, and lifecycle hooks. */
  readonly scope: Scope
  readonly ctx: Context
  readonly model: AgentModel
  readonly inbox: PaseoInbox
  private readonly dispatch: AgentEventDispatch
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()
  private attemptCounter = 0
  private streamRevision = 0
  private mcpUnmount: (() => void) | undefined
  private mcpServerConfig: { readonly type: 'http'; readonly url: string; readonly headers?: Record<string, string>; readonly alwaysLoad?: boolean } | undefined
  private activeTurnTools: RecordedToolInvocation[] | undefined
  private activeTurnSignal: AbortSignal | undefined
  private activeTurnToolCallOccurred = false

  constructor(
    private readonly loopCtx: Context,
    readonly id: SessionId,
    readonly options: AgentOptions,
    readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
    private readonly daemon: PaseoDaemonTransport,
    private readonly mcpBridge: DshToolMcpBridge,
    private readonly llmAdapter: PaseoLlmAdapter,
    private readonly bindings: PaseoBindingStore,
    private readonly defaults: PaseoAgentDefaults,
  ) {
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.dispatch = agentEvents(loopCtx, this)
    this.model = new AgentModel(projections.modelSelection, session, this.options)
    this.inbox = new PaseoInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
  }

  get status(): AgentStatus {
    return this.phase.kind === 'running' ? 'running' : 'idle'
  }

  private setPhase(next: Phase): void {
    const prevStatus = this.status
    this.phase = next
    const nextStatus = this.status
    if (prevStatus !== nextStatus) {
      this.dispatch.emit('agent/status', { status: nextStatus })
    }
  }

  /** Queue one user message at the requested DSH boundary.
   * @param input - message to queue.
   * @param target - inbox queue that receives the message.
   * @param wakeup - whether to start or wake the driver.
   */
  send(input: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const wakeAfterAbort = this.phase.kind === 'running' && this.phase.abort.signal.aborted
    this.inbox.append(target, input)
    if (wakeup) this.wakeDriver(wakeAfterAbort)
  }

  /** Queue a new turn after the current work completes.
   * @param input - user message for the next turn.
   */
  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  /** Queue a message for the next step boundary.
   * @param input - user message to apply at the next step.
   */
  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  /** Insert a message without waking an idle driver.
   * @param input - message to insert into the next-step queue.
   */
  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  /** Resume pending input after maintenance or cancellation without adding a message. */
  wake(): void {
    if (!this.inbox.hasPending || this.lifetimeSignal.aborted) return
    this.wakeDriver(this.phase.kind !== 'idle' && this.phase.abort.signal.aborted)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
      const bound = this.bindings.get(this.id)
      if (bound) void this.daemon.cancelAgent(bound.paseoAgentId).catch(() => undefined)
    }
  }

  /** Clean up local MCP route on agent disposal WITHOUT archiving the Paseo agent (preserving resume). */
  cleanupLocalResources(): void {
    this.mcpUnmount?.()
    this.mcpUnmount = undefined
    this.mcpServerConfig = undefined
  }

  /** Run an exclusive maintenance task while the agent remains idle to callers.
   * @param job - task receiving the maintenance cancellation signal.
   * @returns the task result.
   */
  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  private async kick(): Promise<void> {
    try {
      while (await this.runTurn()) { /* drain queued turns */ }
    } catch {
      // Failures are emitted via agent/error and turn/end inside runTurn.
    } finally {
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private resolveSelection(): Readonly<ModelSelection> {
    const current = this.model.current()
    if (current) return current
    if (this.defaults.defaultProvider && this.defaults.defaultModel) {
      return {
        provider: formatPaseoProvider(this.defaults.defaultProvider),
        model: this.defaults.defaultModel,
      }
    }
    throw new Error(`agent "${this.id}" has no provider/model configured for Paseo agent-loop`)
  }

  private async ensureMcpMounted(): Promise<void> {
    if (!this.defaults.enableMcpBridge || this.mcpServerConfig) return
    const mounted = await this.mcpBridge.registerAgent(this.id, {
      listTools: () => this.loopCtx.tools.getAll(this).map(toMcpDescriptor),
      callTool: (name, args, callId) => this.executeHostTool(name, args, callId),
    })
    this.mcpServerConfig = mounted.server
    this.mcpUnmount = mounted.dispose
  }

  private async executeHostTool(name: string, args: Record<string, unknown>, rawCallId: string): Promise<McpToolCallOutcome> {
    this.activeTurnToolCallOccurred = true
    const callId = brandString<ToolCallId>(rawCallId)
    const argumentsJson = JSON.stringify(args)
    const signal = this.activeTurnSignal ?? new AbortController().signal
    const batch = await this.loopCtx.tools.execute({
      agent: this,
      signal,
      calls: [{ type: 'tool-call', id: callId, name, arguments: argumentsJson }],
    })
    const outcome = batch.results[0]?.result
    if (!outcome) {
      throw new Error(`Tool "${name}" produced no execution result`)
    }
    const meta = outcome.meta !== undefined && isJsonValue(outcome.meta) ? outcome.meta : undefined
    const recorded: RecordedToolInvocation = {
      callId,
      name,
      argumentsJson,
      content: outcome.content,
      isError: Boolean(outcome.isError),
      ...(meta !== undefined ? { meta } : {}),
      ...(outcome.isError && outcome.error
        ? {
          error: {
            name: outcome.error.info?.name ?? 'ToolError',
            code: outcome.error.info?.code ?? 'TOOL_ERROR',
            ...(outcome.error.message ? { reason: outcome.error.message } : {}),
          },
        }
        : {}),
    }
    this.activeTurnTools?.push(recorded)
    return {
      content: recorded.content,
      isError: recorded.isError,
      ...(meta !== undefined ? { meta } : {}),
    }
  }

  private async handlePermissionRequest(paseoAgentId: string, request: PaseoPermissionRequest, signal: AbortSignal): Promise<void> {
    // Some profile compositions expose the service on the host context but do
    // not copy it into the agent scope. Prefer the scoped service and fall back
    // to the host so provider-native Paseo approvals remain answerable.
    const userQuestions = this.ctx.get('userQuestions') ?? this.loopCtx.get('userQuestions')
    if (!userQuestions) {
      await this.daemon.respondPermission(paseoAgentId, request.requestId, false, undefined, signal).catch(() => undefined)
      return
    }
    const allowOption = request.options?.find(o => o.behavior === 'allow')
    const denyOption = request.options?.find(o => o.behavior === 'deny')
    const approveLabel = allowOption?.label ?? '允许'
    const rejectLabel = denyOption?.label ?? '拒绝'
    try {
      const { answers } = await userQuestions.ask({
        agent: this,
        signal,
        questions: [{
          id: request.requestId,
          header: request.toolName ?? 'Paseo 权限确认',
          question: request.title ?? `是否允许 Paseo 执行 ${request.toolName ?? '此操作'}？`,
          detail: request.description ?? `请求编号：${request.requestId}`,
          options: [{ label: approveLabel }, { label: rejectLabel }],
        }],
      })
      const chosen = answers.find((answer: { readonly id: string; readonly selected: readonly string[] }) => answer.id === request.requestId)?.selected[0]
      const allow = chosen === approveLabel
      await this.daemon.respondPermission(paseoAgentId, request.requestId, allow, allow ? allowOption?.id : denyOption?.id, signal)
    } catch {
      await this.daemon.respondPermission(paseoAgentId, request.requestId, false, denyOption?.id).catch(() => undefined)
    }
  }

  private async runTurn(): Promise<boolean> {
    if (this.phase.kind !== 'running') return false
    if (!this.inbox.hasPending) return false

    const phase = this.phase
    const turn = phase.turn + 1
    let step = 1
    phase.turn = turn
    phase.step = step
    const signal = phase.abort.signal

    this.session.append('turn/start', { turn })
    let turnEndReason: TurnEndReason = { kind: 'completed' }
    let stepOpened = false
    let unsubscribe: (() => void) | undefined

    try {
      const claimed = this.inbox.claim('next-turn', turn)
      const selection = this.resolveSelection()
      const bareProvider = parsePaseoProvider(selection.provider)
      if (!bareProvider) {
        throw new Error(`PaseoAgentLoop requires a "paseo:<provider>" route; received "${selection.provider}/${selection.model}"`)
      }

      const assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection })
      signal.throwIfAborted()

      const decision = await this.dispatch.waterfall(
        'agent/pre-step',
        { messages: claimed, turn, step, signal, modelSelection: selection },
        (): Promise<PreStepDecision> => Promise.resolve<PreStepDecision>({ kind: 'enter', messages: claimed }),
      )
      signal.throwIfAborted()
      if (decision.kind === 'reject') {
        this.inbox.returnClaims()
        turnEndReason = { kind: 'completed' }
        return false
      }

      this.session.append('step/start', { turn, step })
      stepOpened = true

      for (const { message, intent } of assembly.systemUpdates(false)) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      for (const message of decision.messages) {
        this.session.append('user/message', message, { surfaceOp: 'append' })
      }

      const systemText = assembly.sections.map(s => s.text).filter(Boolean).join('\n\n')
      const visibleTools = this.loopCtx.tools.getAll(this)
      const header: EpochHeader = {
        config: {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        },
        ...(visibleTools.length > 0 ? {
          tools: visibleTools.map(tool => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        } : {}),
      }
      this.session.append('request/header', { header, reason: 'initial' })

      const modelInfo = await this.llmAdapter.resolveModel(selection.provider, selection.model, signal).catch(() => undefined)
      const contextWindow = modelInfo?.context?.contextWindow ?? inferContextWindow(selection.model)
      const requestContext: RequestContext = {
        provider: selection.provider,
        model: selection.model,
        contextWindow,
      }
      this.session.append('request/context', requestContext)

      await this.ensureMcpMounted()

      const userPrompt = extractUserText(decision.messages)
      const images = await extractPaseoImages(this.loopCtx, decision.messages, signal)
      const cwd = this.session.header.cwd ?? process.cwd()
      const targetThinking = selection.reasoningEffort ? String(selection.reasoningEffort) : undefined
      const priorBinding = this.bindings.get(this.id)
      const providerInfo = this.llmAdapter.getProviderInfo(bareProvider)

      const mcpDescriptors = visibleTools.map(toMcpDescriptor)
      const toolPolicy = this.mcpServerConfig ? buildToolPolicy(bareProvider, mcpDescriptors) : undefined
      const mcpServers = this.mcpServerConfig ? { dsh: this.mcpServerConfig } : undefined

      // Prepare live streaming collectors. A Paseo tool call can finish its
      // provider turn before the provider emits the user-facing follow-up.
      // Keep these mutable so the same DSH turn can open a fresh step and ask
      // the already-bound Paseo agent to continue from its tool result.
      let attemptId = brandString<LlmAttemptId>(`${this.id}:${++this.attemptCounter}`)
      let accumulator = new AssistantStreamAccumulator()
      let assembler = new BlockAssembler()
      let chunkIndex = 0
      let textBlockOpen = false
      let reasoningBlockOpen = false
      let nextBlockIndex = 0
      let textBlockIndex = -1
      let reasoningBlockIndex = -1
      let accumulatedText = ''
      let accumulatedReasoning = ''
      let turnUsage: PaseoTurnUsage | undefined
      let sawToolCall = false
      let textAfterToolCall = false

      this.activeTurnTools = []
      this.activeTurnSignal = signal

      const emitChunk = (chunk: StreamChunk) => {
        const timed = accumulator.push({ time: Date.now(), chunk })
        assembler.push(timed.chunk)
        this.dispatch.emit('agent/assistant-stream', {
          frame: {
            type: 'chunk',
            attemptId,
            revision: ++this.streamRevision,
            index: chunkIndex++,
            time: timed.time,
            chunk: timed.chunk,
          },
        })
      }

      const closeOpenBlocks = () => {
        if (reasoningBlockOpen) {
          emitChunk({ type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: accumulatedReasoning } })
          reasoningBlockOpen = false
        }
        if (textBlockOpen) {
          emitChunk({ type: 'block-end', index: textBlockIndex, block: { type: 'text', text: accumulatedText } })
          textBlockOpen = false
        }
      }

      let resolveTurn!: (ev: PaseoStreamEvent) => void
      let turnFinished!: Promise<PaseoStreamEvent>

      let activeBinding: PaseoSessionBinding
      let promptForSend = userPrompt

      const onStream = (event: PaseoStreamEvent) => {
        if (event.type === 'reasoning_delta') {
          if (textBlockOpen) {
            emitChunk({ type: 'block-end', index: textBlockIndex, block: { type: 'text', text: accumulatedText } })
            textBlockOpen = false
          }
          if (!reasoningBlockOpen) {
            reasoningBlockIndex = nextBlockIndex++
            accumulatedReasoning = ''
            reasoningBlockOpen = true
            emitChunk({ type: 'block-start', index: reasoningBlockIndex, blockType: 'reasoning' })
          }
          accumulatedReasoning += event.text
          emitChunk({ type: 'reasoning-delta', index: reasoningBlockIndex, text: event.text })
        } else if (event.type === 'assistant_delta') {
          if (sawToolCall || this.activeTurnToolCallOccurred) textAfterToolCall = true
          if (reasoningBlockOpen) {
            emitChunk({ type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: accumulatedReasoning } })
            reasoningBlockOpen = false
          }
          if (!textBlockOpen) {
            textBlockIndex = nextBlockIndex++
            accumulatedText = ''
            textBlockOpen = true
            emitChunk({ type: 'block-start', index: textBlockIndex, blockType: 'text' })
          }
          accumulatedText += event.text
          emitChunk({ type: 'text-delta', index: textBlockIndex, text: event.text })
        } else if (event.type === 'tool_call') {
          sawToolCall = true
        } else if (event.type === 'permission_requested') {
          void this.handlePermissionRequest(activeBinding.paseoAgentId, event.request, signal)
        } else if (event.type === 'turn_completed' || event.type === 'turn_failed' || event.type === 'turn_canceled') {
          if (event.type === 'turn_completed') turnUsage = event.usage
          resolveTurn?.(event)
        } else if (event.type === 'connection_lost') {
          resolveTurn?.({ type: 'turn_failed', error: event.error })
        }
      }

      const needsRecreate = !priorBinding || priorBinding.provider !== bareProvider
      if (needsRecreate) {
        // Cross-provider switch or first turn: build handoff context if DSH session already has prior turns.
        const priorMessages = this.session.deriveMessages().slice(0, -decision.messages.length)
        const handoff = priorMessages.length > 0 ? summarizeHistoryForHandoff(priorMessages) : ''
        const promptParts: string[] = []
        const inlineSystem = providerInfo?.supportsAppendSystemPrompt === false && systemText
        if (inlineSystem) promptParts.push(`[System Instructions]\n${systemText}`)
        // DSH publishes a catalog only when it changes. Give a new agent the latest copy outside the history limit.
        const catalog = decision.messages.some(isCatalogMessage) ? undefined : priorMessages.findLast(isCatalogMessage)
        if (catalog?.role === 'user') promptParts.push(extractUserText([catalog]))
        if (handoff) promptParts.push(`[Previous Conversation Context]\n${handoff}`)
        promptParts.push(userPrompt)
        promptForSend = promptParts.join('\n\n')

        if (priorBinding && priorBinding.provider !== bareProvider) {
          await this.daemon.archiveAgent(priorBinding.paseoAgentId).catch(() => undefined)
        }

        const created = await this.daemon.createAgent({
          provider: bareProvider,
          cwd,
          model: selection.model,
          ...(targetThinking ? { thinkingOptionId: targetThinking } : {}),
          modeId: defaultModeForProvider(bareProvider, providerInfo?.modes),
          title: `dsh:${this.id}`,
          ...(priorBinding?.workspaceId ? { workspaceId: priorBinding.workspaceId } : {}),
          ...(systemText && !inlineSystem ? { systemPrompt: systemText } : {}),
          ...(mcpServers ? { mcpServers } : {}),
          ...(toolPolicy ? { toolPolicy } : {}),
        }, signal)
        activeBinding = {
          paseoAgentId: created.id,
          provider: bareProvider,
          model: selection.model,
          thinkingOptionId: targetThinking,
          workspaceId: created.workspaceId,
          supportsAppendSystemPrompt: created.supportsAppendSystemPrompt,
        }
        this.bindings.set(this.id, activeBinding)
      } else {
        activeBinding = priorBinding
        // Same provider: apply in-place model / thinking switches before sending the next message.
        if (activeBinding.model !== selection.model) {
          await this.daemon.setModel(activeBinding.paseoAgentId, selection.model, signal)
          activeBinding = { ...activeBinding, model: selection.model }
          this.bindings.set(this.id, activeBinding)
        }
        if (activeBinding.thinkingOptionId !== targetThinking) {
          await this.daemon.setThinkingOption(activeBinding.paseoAgentId, targetThinking ?? null, signal)
          activeBinding = { ...activeBinding, thinkingOptionId: targetThinking }
          this.bindings.set(this.id, activeBinding)
        }
      }

      unsubscribe = await this.daemon.subscribeAgent(activeBinding.paseoAgentId, onStream)

      const resetStepState = () => {
        attemptId = brandString<LlmAttemptId>(`${this.id}:${++this.attemptCounter}`)
        accumulator = new AssistantStreamAccumulator()
        assembler = new BlockAssembler()
        chunkIndex = 0
        textBlockOpen = false
        reasoningBlockOpen = false
        nextBlockIndex = 0
        textBlockIndex = -1
        reasoningBlockIndex = -1
        accumulatedText = ''
        accumulatedReasoning = ''
        turnUsage = undefined
        sawToolCall = false
        textAfterToolCall = false
        this.activeTurnToolCallOccurred = false
        this.activeTurnTools = []
        turnFinished = new Promise<PaseoStreamEvent>(resolve => { resolveTurn = resolve })
        this.dispatch.emit('agent/assistant-stream', {
          frame: {
            type: 'start',
            attemptId,
            revision: ++this.streamRevision,
            turn,
            step,
          },
        })
      }

      const awaitPaseoTurn = async (prompt: string, promptImages?: readonly { readonly data: string; readonly mimeType: string }[]): Promise<PaseoStreamEvent> => {
        const onAbort = () => {
          void this.daemon.cancelAgent(activeBinding.paseoAgentId).catch(() => undefined)
          resolveTurn({ type: 'turn_canceled', reason: 'Canceled by DSH' })
        }
        resetStepState()
        if (signal.aborted) onAbort()
        else {
          signal.addEventListener('abort', onAbort, { once: true })
          // Never pass the first prompt to createAgent. The daemon can emit the
          // initial turn before the subscription RPC completes, which loses the
          // first assistant frames and makes the DSH turn wait forever.
          await this.daemon.sendMessage(activeBinding.paseoAgentId, prompt, 'queue', signal, promptImages)
        }
        try {
          return await turnFinished
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const settleStep = (terminal: PaseoStreamEvent): {
        readonly invokedTools: readonly RecordedToolInvocation[]
        readonly interrupted: boolean
        readonly textAfterTool: boolean
      } => {
        closeOpenBlocks()

        // Append MCP tool-call blocks into the assembled assistant message so
        // Session.deriveMessages() stays paired with the result events below.
        const invokedTools = [...(this.activeTurnTools ?? [])]
        for (const tool of invokedTools) {
          const idx = nextBlockIndex++
          emitChunk({ type: 'block-start', index: idx, blockType: 'tool-call' })
          emitChunk({ type: 'tool-call-delta', index: idx, id: tool.callId, name: tool.name, argumentsDelta: tool.argumentsJson })
          emitChunk({ type: 'block-end', index: idx, block: { type: 'tool-call', id: tool.callId, name: tool.name, arguments: tool.argumentsJson } })
        }

        const usage: TokenUsage | undefined = turnUsage ? {
          inputTokens: turnUsage.inputTokens ?? 0,
          outputTokens: turnUsage.outputTokens ?? 0,
          ...(turnUsage.cachedInputTokens !== undefined ? { cacheReadTokens: turnUsage.cachedInputTokens } : {}),
        } : undefined
        if (usage) emitChunk({ type: 'usage', usage })

        if (terminal.type === 'turn_failed') {
          emitChunk({ type: 'finish', reason: { kind: 'aborted', failure: { message: terminal.error, code: 'PASEO_TURN_FAILED' } } })
          const streamRecords: AssistantStreamRecord[] = [...accumulator.snapshot()]
          const seq = this.session.append('assistant/attempt', { turn, step, stream: streamRecords }).seq
          this.dispatch.emit('agent/assistant-stream', {
            frame: {
              type: 'end',
              attemptId,
              revision: ++this.streamRevision,
              index: chunkIndex,
              outcome: { kind: 'committed', eventType: 'assistant/attempt', seq },
            },
          })
          throw new Error(terminal.error)
        }

        const interrupted = terminal.type === 'turn_canceled' || signal.aborted
        emitChunk({
          type: 'finish',
          reason: interrupted
            ? { kind: 'aborted', failure: { message: 'Canceled by DSH', code: 'CANCELED' } }
            : invokedTools.length > 0
              ? { kind: 'tool-calls' }
              : { kind: 'stop' },
        })
        const streamRecords: AssistantStreamRecord[] = [...accumulator.snapshot()]
        const blocks = assembler.blocks()
        const message = createAssistantMessage({
          content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
          source: { provider: selection.provider, model: selection.model },
        })

        const seq = this.session.append('assistant/message', {
          turn,
          step,
          message,
          stream: streamRecords,
          ...(usage ? { usage } : {}),
          ...(interrupted ? { interrupted: true as const } : {}),
        }, { surfaceOp: 'append' }).seq

        this.dispatch.emit('agent/assistant-stream', {
          frame: {
            type: 'end',
            attemptId,
            revision: ++this.streamRevision,
            index: chunkIndex,
            outcome: { kind: 'committed', eventType: 'assistant/message', seq },
          },
        })

        for (const tool of invokedTools) {
          this.session.append('tool/call', {
            turn,
            step,
            callId: tool.callId,
            name: tool.name,
            arguments: tool.argumentsJson,
          })
          this.session.append('tool/result', {
            turn,
            step,
            message: createToolResultMessage({
              callId: tool.callId,
              content: [...tool.content],
              isError: tool.isError,
            }),
            ...(tool.error ? { error: tool.error } : {}),
            ...(tool.meta !== undefined ? { meta: tool.meta } : {}),
          }, { surfaceOp: 'append' })
        }
        return { invokedTools, interrupted, textAfterTool: textAfterToolCall }
      }

      let terminal = await awaitPaseoTurn(promptForSend, images)
      let continuationCount = 0
      while (true) {
        const result = settleStep(terminal)
        if (result.interrupted) {
          turnEndReason = { kind: 'aborted', reason: abortedCancelCause(signal) ?? { kind: 'user' } }
          break
        }

        // Some Paseo providers publish `turn_completed` immediately after an
        // MCP call and leave the textual follow-up to the next prompt. Mirror
        // DSH's native multi-step loop in that case without exposing an extra
        // user message. A hard cap prevents a misbehaving provider from
        // spinning forever on tools that never yield a final answer.
        if (result.invokedTools.length > 0 && !result.textAfterTool && continuationCount < 2) {
          this.session.append('step/end', { turn, step })
          stepOpened = false
          step += 1
          phase.step = step
          this.session.append('step/start', { turn, step })
          stepOpened = true
          this.session.append('request/context', requestContext)
          continuationCount += 1
          terminal = await awaitPaseoTurn(
            'Continue the current request using the completed tool result. If the task is done, reply with the concise result.',
          )
          continue
        }
        break
      }

      return this.inbox.hasPending
    } catch (error) {
      const cause = abortedCancelCause(signal)
      if (cause) {
        turnEndReason = { kind: 'aborted', reason: cause }
      } else {
        this.dispatch.emit('agent/error', { turn, step, error })
        turnEndReason = {
          kind: 'error',
          error: error instanceof LlmError
            ? error.failure
            : { message: errorChain(error), code: 'UNKNOWN' },
        }
      }
      return false
    } finally {
      unsubscribe?.()
      this.activeTurnTools = undefined
      this.activeTurnSignal = undefined
      if (stepOpened) {
        this.session.append('step/end', { turn, step })
      }
      this.session.append('turn/end', { turn, reason: turnEndReason })
    }
  }
}
