/** DSH `ctx.llm` adapter exposing live Paseo providers/models with context windows, reasoning options, and single-turn `stream()`. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type RequestMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  defaultModeForProvider,
  formatPaseoProvider,
  inferContextWindow,
  parsePaseoProvider,
  type PaseoDaemonTransport,
  type PaseoModelInfo,
  type PaseoProviderInfo,
  type PaseoStreamEvent,
} from './protocol.ts'

/** Options configuring {@link PaseoLlmAdapter}. */
export interface PaseoLlmAdapterOptions {
  /** Cache TTL in milliseconds for provider/model discovery (defaults to 30,000). */
  readonly cacheTtlMs?: number | undefined
  /** Optional fallback Paseo provider/model used when auxiliary callers invoke `stream()` with a non-responsive route. */
  readonly auxiliaryRoute?: { readonly provider: string; readonly model: string } | undefined
}

function flattenMessagesForSingleTurn(options: GenerateOptions): string {
  const parts: string[] = []
  if (options.system) parts.push(`System instructions:\n${options.system}`)
  const formatMessage = (msg: RequestMessage): string => {
    const texts: string[] = []
    for (const block of msg.content) {
      if (block.type === 'text') texts.push(block.text)
      else if (block.type === 'reasoning') continue
      else texts.push(JSON.stringify(block))
    }
    return `${msg.role}: ${texts.join('\n')}`.trim()
  }
  for (const message of options.messages) {
    const rendered = formatMessage(message)
    if (rendered) parts.push(rendered)
  }
  parts.push('Respond directly with plain text only. Do not call any tools or modify any files.')
  return parts.join('\n\n')
}

function toReasoningInfo(model: PaseoModelInfo): LlmResolvedModelInfo['reasoning'] {
  if (model.thinkingOptionIds.length === 0) return undefined
  const efforts = model.thinkingOptionIds.map(id => ({
    id: brandString<ReasoningEffortId>(id),
    name: id,
  }))
  return {
    efforts,
    ...(model.defaultThinkingOptionId
      ? { defaultEffort: brandString<ReasoningEffortId>(model.defaultThinkingOptionId) }
      : {}),
  }
}

/**
 * Registers live Paseo providers under `paseo:<provider>` on `ctx.llm`.
 * Supplies model picker metadata, `contextWindow`, `reasoning` levels, and real single-turn `stream()`
 * so DSH's `session-title-llm` and `compaction-basic` continue to operate seamlessly.
 */
export class PaseoLlmAdapter extends LlmAdapter {
  private readonly cacheTtlMs: number
  private readonly providerByRoute = new Map<string, PaseoProviderInfo>()
  private readonly modelsCache = new Map<string, { expiresAt: number; models: readonly PaseoModelInfo[] }>()

  constructor(
    private readonly daemon: PaseoDaemonTransport,
    private readonly options: PaseoLlmAdapterOptions = {},
  ) {
    super()
    this.cacheTtlMs = options.cacheTtlMs ?? 30_000
  }

  /** Discover available Paseo providers and refresh internal route metadata.
   * @param signal - optional cancellation signal for provider discovery.
   * @returns the refreshed `paseo:<provider>` routes.
   */
  async refreshProviders(signal?: AbortSignal): Promise<readonly string[]> {
    const providers = (await this.daemon.listProviders(signal)).filter(p => p.available)
    this.providerByRoute.clear()
    const routes: string[] = []
    for (const provider of providers) {
      const route = formatPaseoProvider(provider.id)
      this.providerByRoute.set(route, provider)
      routes.push(route)
    }
    return routes
  }

  /** Look up cached Paseo provider capabilities for one bare provider ID or `paseo:<provider>` route.
   * @param providerOrRoute - bare Paseo provider ID or formatted DSH route.
   * @returns the cached provider metadata, when it has been discovered.
   */
  getProviderInfo(providerOrRoute: string): PaseoProviderInfo | undefined {
    const route = formatPaseoProvider(providerOrRoute)
    return this.providerByRoute.get(route)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const info = this.providerByRoute.get(provider)
    const bare = parsePaseoProvider(provider) ?? provider
    return { id: provider, name: info ? `Paseo · ${info.label}` : `Paseo · ${bare}` }
  }

  private async fetchModels(route: string, signal?: AbortSignal): Promise<readonly PaseoModelInfo[]> {
    const bare = parsePaseoProvider(route)
    if (!bare) return []
    const cached = this.modelsCache.get(bare)
    if (cached && Date.now() < cached.expiresAt) return cached.models
    const models = await this.daemon.listModels(bare, undefined, signal)
    this.modelsCache.set(bare, { expiresAt: Date.now() + this.cacheTtlMs, models })
    return models
  }

  /** List the live models advertised by one Paseo provider.
   * @param provider - DSH `paseo:<provider>` route.
   * @param signal - optional cancellation signal for catalog discovery.
   * @returns DSH model metadata for the provider.
   */
  override async listModels(provider: string, signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    const models = await this.fetchModels(provider, signal)
    return models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: ['text', 'image'] as const,
    }))
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const models = await this.fetchModels(provider, signal).catch(() => [] as const)
    const matched = models.find(item => item.id === model)
    const contextWindow = matched?.contextWindow ?? inferContextWindow(model)
    const reasoning = matched ? toReasoningInfo(matched) : undefined
    return {
      provider,
      id: model,
      name: matched?.name ?? model,
      inputModalities: ['text', 'image'] as const,
      context: { contextWindow },
      ...(reasoning ? { reasoning } : {}),
    }
  }

  /**
   * Execute a single-turn, no-tool completion through an ephemeral Paseo agent so DSH auxiliary consumers
   * (`session-title-llm`, `compaction-basic`) work on `paseo:<provider>` routes.
   */
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const bare = parsePaseoProvider(options.provider) ?? this.options.auxiliaryRoute?.provider
    if (!bare) throw new Error(`PaseoLlmAdapter cannot stream non-Paseo route "${options.provider}"`)
    const model = parsePaseoProvider(options.provider) ? options.model : (this.options.auxiliaryRoute?.model ?? options.model)
    const signal = options.signal
    signal?.throwIfAborted()

    const scratch = mkdtempSync(join(tmpdir(), 'dsh-paseo-aux-'))
    let agentId: string | undefined
    let unsubscribe: (() => void) | undefined

    const queue: PaseoStreamEvent[] = []
    let wake: (() => void) | undefined
    let done = false
    let failure: Error | undefined

    const push = (event: PaseoStreamEvent) => {
      queue.push(event)
      if (event.type === 'turn_completed' || event.type === 'turn_failed' || event.type === 'turn_canceled') {
        done = true
      }
      wake?.()
      wake = undefined
    }

    const onAbort = () => {
      failure = new Error('Paseo auxiliary stream aborted')
      done = true
      if (agentId) void this.daemon.cancelAgent(agentId).catch(() => undefined)
      wake?.()
      wake = undefined
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const info = this.getProviderInfo(bare)
      const created = await this.daemon.createAgent({
        provider: bare,
        cwd: scratch,
        model,
        ...(options.reasoningEffort ? { thinkingOptionId: String(options.reasoningEffort) } : {}),
        modeId: defaultModeForProvider(bare, info?.modes),
        title: 'dsh-auxiliary',
        toolPolicy: { preapproved: [], unmatched: 'deny', denyMessage: 'Auxiliary completion only.' },
      }, signal)
      agentId = created.id
      unsubscribe = await this.daemon.subscribeAgent(agentId, push)
      // Creation must not carry a prompt: Paseo may start emitting the first
      // turn before the subscription is installed. Send only after the live
      // listener is attached so title/compaction streams cannot lose output.
      await this.daemon.sendMessage(agentId, flattenMessagesForSingleTurn(options), 'queue', signal)

      let startedBlock = false
      let accumulatedText = ''
      let lastUsage: PaseoStreamEvent & { type: 'turn_completed' } | undefined

      while (!done || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>(resolve => { wake = resolve })
        }
        while (queue.length > 0) {
          const event = queue.shift()!
          if (event.type === 'assistant_delta') {
            if (!startedBlock) {
              startedBlock = true
              yield { type: 'block-start', index: 0, blockType: 'text' }
            }
            accumulatedText += event.text
            yield { type: 'text-delta', index: 0, text: event.text }
          } else if (event.type === 'turn_completed') {
            lastUsage = event
          } else if (event.type === 'turn_failed') {
            throw new Error(event.error)
          } else if (event.type === 'turn_canceled') {
            throw new Error(event.reason ?? 'Paseo auxiliary turn canceled')
          } else if (event.type === 'connection_lost') {
            throw new Error(event.error)
          }
        }
      }

      if (failure) throw failure
      if (!startedBlock) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: accumulatedText } }
      if (lastUsage?.usage) {
        yield {
          type: 'usage',
          usage: {
            inputTokens: lastUsage.usage.inputTokens ?? 0,
            outputTokens: lastUsage.usage.outputTokens ?? 0,
            ...(lastUsage.usage.cachedInputTokens !== undefined ? { cacheReadTokens: lastUsage.usage.cachedInputTokens } : {}),
          },
        }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      unsubscribe?.()
      if (agentId) await this.daemon.archiveAgent(agentId).catch(() => undefined)
      rmSync(scratch, { recursive: true, force: true })
    }
  }
}
