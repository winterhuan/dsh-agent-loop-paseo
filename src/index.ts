/**
 * Paseo-backed concrete DSH agent-loop plugin replacing `@deepseek-ai/dsh-agent-loop` per profile.
 *
 * @module @winterhuan/dsh-agent-loop-paseo
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  modelSelectionProjectionDefinition,
  type Agent,
  type AgentFactory,
  type AgentHandle,
  type AgentOptions,
  type AgentSetup,
  type CreateAgentFromDataOptions,
  type CreateAgentOptions,
  type ModelSelectionProjectionState,
  type ResumeAgentOptions,
  type SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { PaseoDaemonClient } from './daemon-client.ts'
import { inboxProjectionDefinition, type InboxProjectionState } from './inbox.ts'
import { PaseoLlmAdapter } from './llm-adapter.ts'
import { DshToolMcpBridge } from './mcp-bridge.ts'
import { PaseoAgent, type PaseoBindingStore, type PaseoSessionBinding } from './paseo-agent.ts'
import { isRecord, readString, type PaseoDaemonTransport } from './protocol.ts'

export { PaseoDaemonClient, parsePaseoPermissionNotification, readPaseoWebSocketText, type PaseoDaemonClientOptions } from './daemon-client.ts'
export { DshToolMcpBridge, type AgentMcpBinding, type McpToolCallOutcome, type McpToolDescriptor } from './mcp-bridge.ts'
export { inboxProjectionDefinition, PaseoInbox, type InboxProjectionState } from './inbox.ts'
export { PaseoLlmAdapter, type PaseoLlmAdapterOptions } from './llm-adapter.ts'
export { PaseoAgent, type PaseoAgentDefaults, type PaseoBindingStore, type PaseoSessionBinding } from './paseo-agent.ts'
export * from './protocol.ts'

/** Configuration for {@link PaseoAgentLoop}. */
export interface Config {
  /** Optional explicit Paseo daemon WebSocket URL (`ws://127.0.0.1:6767/ws`). */
  daemonUrl?: string
  /** Optional Paseo home directory containing `paseo.pid` (defaults to `~/.paseo`). */
  paseoHome?: string
  /** Optional default bare Paseo provider ID when a Session has no explicit selection. */
  defaultProvider?: string
  /** Optional default Paseo model ID paired with `defaultProvider`. */
  defaultModel?: string
  /** Optional JSON file persisting `DSH SessionId -> Paseo AgentId` bindings across restarts. */
  bindingsFile?: string
  /** Expose scoped DSH tools to Paseo agents over a loopback HTTP MCP server (defaults to `true`). */
  enableMcpBridge?: boolean
  /** RPC timeout in milliseconds for Paseo daemon calls (defaults to `30000`). */
  rpcTimeoutMs?: number
  /** Optional injected transport for deterministic testing. */
  transport?: PaseoDaemonTransport
}

class FileBackedBindingStore implements PaseoBindingStore {
  private readonly entries = new Map<string, PaseoSessionBinding>()

  constructor(private readonly filePath?: string) {
    if (!filePath) return
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
      if (!isRecord(parsed)) return
      for (const [key, value] of Object.entries(parsed)) {
        if (!isRecord(value)) continue
        const paseoAgentId = readString(value, 'paseoAgentId')
        const provider = readString(value, 'provider')
        const model = readString(value, 'model')
        if (!paseoAgentId || !provider || !model) continue
        this.entries.set(key, {
          paseoAgentId,
          provider,
          model,
          thinkingOptionId: readString(value, 'thinkingOptionId'),
          workspaceId: readString(value, 'workspaceId'),
          supportsAppendSystemPrompt: typeof value.supportsAppendSystemPrompt === 'boolean' ? value.supportsAppendSystemPrompt : undefined,
        })
      }
    } catch {
      // Missing or unreadable binding file starts empty.
    }
  }

  get(sessionId: SessionId): PaseoSessionBinding | undefined {
    return this.entries.get(sessionId)
  }

  set(sessionId: SessionId, binding: PaseoSessionBinding): void {
    this.entries.set(sessionId, binding)
    this.flush()
  }

  delete(sessionId: SessionId): void {
    if (this.entries.delete(sessionId)) this.flush()
  }

  private flush(): void {
    if (!this.filePath) return
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      writeFileSync(this.filePath, JSON.stringify(Object.fromEntries(this.entries), null, 2) + '\n')
    } catch {
      // Best-effort persistence.
    }
  }
}

class FactoryOwnership {
  private accepting = true
  private readonly teardown = new AbortController()
  private readonly liveAgents = new Set<() => Promise<void>>()

  constructor(private readonly fiber: Context['fiber']) {}

  get signal(): AbortSignal { return this.teardown.signal }

  isActive(): boolean { return this.accepting && this.fiber.state < 3 }

  track(dispose: () => Promise<void>): () => void {
    this.liveAgents.add(dispose)
    return () => { this.liveAgents.delete(dispose) }
  }

  async dispose(): Promise<void> {
    if (!this.accepting) return
    this.accepting = false
    this.teardown.abort(new Error('paseo agent loop is not active'))
    await Promise.allSettled([...this.liveAgents].map(fn => fn()))
  }
}

interface AgentInitOptions {
  readonly session: Session
  readonly data: SessionData
  readonly agentOptions: AgentOptions
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
  readonly source: SessionStartSource
}

/**
 * Drop-in DSH agent-loop service backed by the local Paseo daemon.
 * Registers `modelSelection` and `inbox` projections, `ctx.agents.setFactory`, `paseo:<provider>` on `ctx.llm`,
 * and a shared loopback HTTP MCP server bridging scoped DSH tools into Paseo agents.
 */
export class PaseoAgentLoop extends Service {
  static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections', 'sessionData']

  static Config = z.object({
    daemonUrl: z.union([z.string(), z.const(undefined)]),
    paseoHome: z.union([z.string(), z.const(undefined)]),
    defaultProvider: z.union([z.string(), z.const(undefined)]),
    defaultModel: z.union([z.string(), z.const(undefined)]),
    bindingsFile: z.union([z.string(), z.const(undefined)]),
    enableMcpBridge: z.boolean().default(true),
    rpcTimeoutMs: z.number().step(1).min(1000).max(600_000).default(30_000),
  })

  private readonly runtime: { ctx: Context }
  private readonly ownership: FactoryOwnership
  private readonly daemon: PaseoDaemonTransport
  private readonly mcpBridge = new DshToolMcpBridge()
  private readonly llmAdapter: PaseoLlmAdapter
  private readonly bindings: PaseoBindingStore
  private modelProjectionHandle!: ProjectionHandle<ModelSelectionProjectionState>
  private inboxProjectionHandle!: ProjectionHandle<InboxProjectionState>
  private adapterHandle: AdapterRegistrationHandle | undefined

  private readonly factory: AgentFactory = {
    createAgent: (ownerCtx, options) => this.createAgent(ownerCtx, options),
    resume: (ownerCtx, options) => this.resume(ownerCtx, options),
    createFromData: (ownerCtx, data, options) => this.createFromData(ownerCtx, data, options),
  }

  constructor(ctx: Context, private readonly config: Config = {}) {
    super(ctx, 'paseoAgentLoop')
    this.runtime = { ctx }
    this.ownership = new FactoryOwnership(ctx.fiber)
    this.daemon = config.transport ?? new PaseoDaemonClient({
      url: config.daemonUrl,
      paseoHome: config.paseoHome,
      rpcTimeoutMs: config.rpcTimeoutMs,
    })
    this.llmAdapter = new PaseoLlmAdapter(this.daemon, {
      ...(config.defaultProvider && config.defaultModel
        ? { auxiliaryRoute: { provider: config.defaultProvider, model: config.defaultModel } }
        : {}),
    })
    this.bindings = new FileBackedBindingStore(config.bindingsFile)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.runtime.ctx
    ctx.effect(() => async () => {
      await this.ownership.dispose()
      await this.mcpBridge.dispose()
      if (!this.config.transport) await this.daemon.dispose()
    }, 'paseoAgentLoop.teardown()')

    this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition)
    ctx.effect(() => ctx.agents.setFactory(this.factory), 'paseoAgentLoop.setFactory()')
    ctx.systemPrompt.variable('provider', context => context.modelSelection?.provider ?? context.agent?.options.provider)
    ctx.systemPrompt.variable('model', context => context.modelSelection?.model ?? context.agent?.options.model)

    const routes = await this.llmAdapter.refreshProviders().catch(() => [] as readonly string[])
    if (routes.length > 0) {
      const handle = ctx.llm.registerAdapter([...routes], this.llmAdapter)
      this.adapterHandle = handle
      ctx.effect(() => () => { handle() }, 'paseoAgentLoop.llmAdapter()')
    }
  }

  /** Re-query live Paseo providers and atomically update the `paseo:<provider>` routes on `ctx.llm`.
   * @param signal - optional cancellation signal for provider discovery.
   * @returns the refreshed DSH provider routes.
   */
  async refreshCatalog(signal?: AbortSignal): Promise<readonly string[]> {
    const routes = await this.llmAdapter.refreshProviders(signal)
    if (this.adapterHandle) {
      this.adapterHandle.replace([...routes])
    } else if (routes.length > 0) {
      const handle = this.runtime.ctx.llm.registerAdapter([...routes], this.llmAdapter)
      this.adapterHandle = handle
      this.runtime.ctx.effect(() => () => { handle() }, 'paseoAgentLoop.llmAdapter()')
    }
    return routes
  }

  /** Explicitly archive the Paseo agent bound to a deleted DSH session.
   * @param sessionId - DSH session whose remote binding should be removed.
   * @param signal - optional cancellation signal for the archive request.
   */
  async archiveSessionBinding(sessionId: SessionId, signal?: AbortSignal): Promise<void> {
    const binding = this.bindings.get(sessionId)
    if (!binding) return
    this.bindings.delete(sessionId)
    await this.daemon.archiveAgent(binding.paseoAgentId, signal)
  }

  private async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const data = await this.runtime.ctx.sessionData.create(
      options.sessionId,
      options.meta ? { ...options.meta } : undefined,
      {
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        ...(options.inheritedEventCount !== undefined ? { inheritedEventCount: options.inheritedEventCount } : {}),
        ...(options.parentSource !== undefined ? { parentSource: options.parentSource } : {}),
      },
    )
    let session: Session
    try {
      session = this.runtime.ctx.sessions.prepare(data, { mode: 'create' })
    } catch (error) {
      await data.close().catch(() => undefined)
      throw error
    }
    using preparation = SessionPreparation.create(session)
    return this.initializeAgent(ownerCtx, {
      session: preparation.session,
      data,
      agentOptions: options.agentOptions ?? {},
      setup: options.setup,
      signal: options.signal,
      source: 'startup',
    })
  }

  private async createFromData(ownerCtx: Context, data: SessionData, options: CreateAgentFromDataOptions): Promise<AgentHandle> {
    let session: Session
    try {
      session = this.runtime.ctx.sessions.prepare(data, { mode: options.mode })
      if (options.mode === 'restore' && options.signal?.aborted !== true) await data.flush()
    } catch (error) {
      await data.close().catch(() => undefined)
      throw error
    }
    using preparation = SessionPreparation.create(session)
    return this.initializeAgent(ownerCtx, {
      session: preparation.session,
      data,
      agentOptions: options.agentOptions ?? {},
      setup: options.setup,
      signal: options.signal,
      source: options.mode === 'create' ? 'startup' : 'resume',
    })
  }

  private async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    if (this.runtime.ctx.get('sessionPersistence') === undefined) {
      throw new Error('cannot resume: session persistence is not configured')
    }
    const data = await this.runtime.ctx.sessionData.open(options.resumeSessionId, {
      mode: 'write',
      ...(options.signal ? { signal: options.signal } : {}),
    })
    let session: Session
    try {
      session = this.runtime.ctx.sessions.prepare(data, { mode: 'restore' })
      if (options.signal?.aborted !== true) await data.flush()
    } catch (error) {
      await data.close().catch(() => undefined)
      throw error
    }
    using preparation = SessionPreparation.create(session)
    return this.initializeAgent(ownerCtx, {
      session: preparation.session,
      data,
      agentOptions: options.agentOptions ?? {},
      setup: options.setup,
      signal: options.signal,
      source: 'resume',
    })
  }

  private async initializeAgent(ownerCtx: Context, options: AgentInitOptions): Promise<AgentHandle> {
    const { session, data, agentOptions, setup, signal: callerSignal, source } = options
    const id = session.id
    const loopCtx = this.runtime.ctx
    const abort = new AbortController()
    const onCallerAbort = () => abort.abort(callerSignal?.reason ?? new Error(`agent "${id}" creation aborted`))
    const onFactoryTeardown = () => abort.abort(this.ownership.signal.reason)
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true })

    let machine: PaseoAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    let ready = false

    const teardown = (): Promise<void> => (disposing ??= (async () => {
      abort.abort(new Error(`agent "${id}" lifecycle disposed`))
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      try {
        if (machine) {
          machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })
          await machine.whenIdle()
          machine.cleanupLocalResources()
          await machine.scope.dispose()
        }
      } finally {
        await data.close().catch(() => undefined)
        detachAgent?.()
        detachSession?.()
        untrack()
      }
    })())

    let unfollowOwner: (() => Promise<void> | void) | undefined
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await unfollowOwner?.()
      }
    }
    const untrack = this.ownership.track(dispose)

    try {
      ownerCtx.fiber.assertActive()
      if (!this.ownership.isActive()) throw new Error('paseo agent loop is not active')
      callerSignal?.throwIfAborted()

      const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn
      const projections = {
        modelSelection: this.modelProjectionHandle.readerFor(session),
        inbox: this.inboxProjectionHandle.readerFor(session),
      }
      const daemon = this.daemon
      const mcpBridge = this.mcpBridge
      const llmAdapter = this.llmAdapter
      const bindings = this.bindings
      const defaults = {
        defaultProvider: this.config.defaultProvider,
        defaultModel: this.config.defaultModel,
        enableMcpBridge: this.config.enableMcpBridge !== false,
      }
      unfollowOwner = ownerCtx.effect(function* () {
        machine = new PaseoAgent(
          loopCtx,
          id,
          agentOptions,
          session,
          projections,
          lastTurn,
          abort.signal,
          daemon,
          mcpBridge,
          llmAdapter,
          bindings,
          defaults,
        )
        yield () => teardown()
      }, `paseoAgentLoop.lifecycle(${id})`)

      if (!machine) throw new Error(`agent "${id}" failed to initialize`)
      const agent: Agent = machine
      const liveMachine = machine

      return await liveMachine.runMaintenance(async () => {
        await data.flush()
        detachSession = liveMachine.ctx.sessions.enter(session)
        liveMachine.ctx.sessions.announce(session)
        liveMachine.inbox.restoreInterrupted()
        const setupCommit = await setup?.(liveMachine.ctx, agent)
        setupCommit?.commit()
        detachAgent = loopCtx.agents.enter(agent)
        await loopCtx.agents.announce(agent, source, abort.signal)
        ready = true
        callerSignal?.removeEventListener('abort', onCallerAbort)
        return { agent, dispose }
      })
    } catch (error) {
      await dispose().catch(() => undefined)
      throw error
    }
  }
}

export default PaseoAgentLoop
