/** Wire shapes, route helpers, and model metadata defaults for the Paseo daemon bridge. */

/** Provider route prefix registered on DSH `ctx.llm` for Paseo-hosted providers. */
export const PASEO_PROVIDER_PREFIX = 'paseo:'

/** Strip the `paseo:` prefix from a DSH provider route, returning `undefined` for non-Paseo routes.
 * @param route - DSH provider route to parse.
 * @returns the bare Paseo provider ID, or `undefined` for another route.
 */
export function parsePaseoProvider(route: string): string | undefined {
  if (!route.startsWith(PASEO_PROVIDER_PREFIX)) return undefined
  const provider = route.slice(PASEO_PROVIDER_PREFIX.length).trim()
  return provider || undefined
}

/** Format a bare Paseo provider ID as a DSH provider route (`paseo:<provider>`).
 * @param provider - bare or already formatted provider ID.
 * @returns the normalized `paseo:<provider>` route.
 */
export function formatPaseoProvider(provider: string): string {
  return provider.startsWith(PASEO_PROVIDER_PREFIX) ? provider : `${PASEO_PROVIDER_PREFIX}${provider}`
}

/** One Paseo provider entry advertised by `list_available_providers_request`. */
export interface PaseoProviderInfo {
  /** Bare Paseo provider ID (e.g. `codex-dafeiyu`, `codebuddy-code`). */
  readonly id: string
  /** Display label reported by Paseo. */
  readonly label: string
  /** Whether the provider is currently available to launch agents. */
  readonly available: boolean
  /** Default operational mode advertised by Paseo, when any. */
  readonly defaultMode?: string | undefined
  /** Whether the provider accepts `systemPrompt` natively at creation time. */
  readonly supportsAppendSystemPrompt?: boolean | undefined
  /** Available mode IDs reported by Paseo. */
  readonly modes: readonly string[]
}

/** One Paseo model entry advertised by `list_provider_models_request`. */
export interface PaseoModelInfo {
  /** Model identifier passed to Paseo (`model` / `modelId`). */
  readonly id: string
  /** Human-readable model name for selectors. */
  readonly name: string
  /** Supported Paseo thinking option IDs (e.g. `low`, `medium`, `high`, `xhigh`, `max`). */
  readonly thinkingOptionIds: readonly string[]
  /** Default thinking option ID reported by Paseo, or `undefined` for provider default. */
  readonly defaultThinkingOptionId?: string | undefined
  /** Estimated context window in tokens for DSH token-meter and compaction compatibility. */
  readonly contextWindow: number
}

/** Image bytes admitted by DSH and forwarded to the selected Paseo provider. */
export interface PaseoImage {
  readonly data: string
  readonly mimeType: string
}

/** One HTTP MCP server entry passed to Paseo `create_agent_request`. */
export interface PaseoHttpMcpServer {
  readonly type: 'http'
  readonly url: string
  readonly headers?: Record<string, string>
  readonly alwaysLoad?: boolean
}

/** Tool approval policy passed to Paseo `create_agent_request`. */
export interface PaseoToolPolicy {
  readonly preapproved: readonly (
    | { readonly kind: 'mcp'; readonly server: string; readonly tool: string }
    | { readonly kind: 'tool'; readonly name: string }
  )[]
  readonly unmatched?: 'ask' | 'deny'
  readonly denyMessage?: string
}

/** Parameters for creating a Paseo agent over the local daemon WebSocket. */
export interface PaseoCreateAgentParams {
  readonly provider: string
  readonly cwd: string
  readonly model?: string | undefined
  readonly thinkingOptionId?: string | undefined
  readonly modeId?: string | undefined
  readonly title?: string | undefined
  /** Preferred workspace for this cwd. If Paseo reports it missing, retry once by cwd. */
  readonly workspaceId?: string | undefined
  readonly systemPrompt?: string | undefined
  readonly mcpServers?: Record<string, PaseoHttpMcpServer> | undefined
  readonly toolPolicy?: PaseoToolPolicy | undefined
  readonly initialPrompt?: string | undefined
  readonly images?: readonly PaseoImage[] | undefined
  readonly env?: Record<string, string> | undefined
}

/** Single-turn helpers have no caller-supplied directory, workspace, MCP servers or initial prompt. */
export type PaseoAuxiliaryAgentParams = Pick<PaseoCreateAgentParams,
  'provider' | 'model' | 'thinkingOptionId' | 'modeId' | 'title' | 'toolPolicy'>

/** Result returned by `create_agent_request`. */
export interface PaseoCreatedAgent {
  readonly id: string
  readonly provider: string
  readonly model?: string | undefined
  readonly workspaceId?: string | undefined
  readonly supportsAppendSystemPrompt?: boolean | undefined
}

/** Token usage reported by Paseo on `turn_completed`. */
export interface PaseoTurnUsage {
  readonly inputTokens?: number | undefined
  readonly cachedInputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly contextWindowMaxTokens?: number | undefined
  readonly contextWindowUsedTokens?: number | undefined
}

/** Pending permission request emitted by Paseo during an active turn. */
export interface PaseoPermissionRequest {
  readonly requestId: string
  readonly title?: string | undefined
  readonly description?: string | undefined
  readonly toolName?: string | undefined
  readonly options?: readonly { readonly id: string; readonly label: string; readonly behavior: 'allow' | 'deny' }[] | undefined
}

/**
 * Parse the permission request payload emitted by the Paseo daemon.
 * @param raw - Untrusted daemon permission payload.
 * @returns The normalized permission request, or `undefined` when required fields are absent.
 */
export function parsePaseoPermissionRequest(raw: unknown): PaseoPermissionRequest | undefined {
  if (!isRecord(raw)) return undefined
  const requestId = readString(raw, 'requestId') ?? readString(raw, 'id')
  if (!requestId) return undefined
  const rawOptions = Array.isArray(raw.actions) ? raw.actions : []
  const options: Array<{ readonly id: string; readonly label: string; readonly behavior: 'allow' | 'deny' }> = []
  for (const entry of rawOptions) {
    if (!isRecord(entry)) continue
    const id = readString(entry, 'id')
    const label = readString(entry, 'label')
    const behavior = entry.behavior
    if (!id || !label || (behavior !== 'allow' && behavior !== 'deny')) continue
    options.push({ id, label, behavior })
  }
  return {
    requestId,
    title: readString(raw, 'title'),
    description: readString(raw, 'description') ?? readString(raw, 'message'),
    toolName: readString(raw, 'toolName') ?? readString(raw, 'name'),
    ...(options.length > 0 ? { options } : {}),
  }
}

/** Normalized subset of Paseo `agent_stream` events consumed by {@link PaseoAgent}. */
export type PaseoStreamEvent =
  | { readonly type: 'turn_started'; readonly turnId?: string | undefined }
  | { readonly type: 'assistant_delta'; readonly text: string; readonly messageId?: string | undefined }
  | { readonly type: 'reasoning_delta'; readonly text: string }
  | {
    readonly type: 'tool_call'
    readonly callId: string
    readonly name: string
    readonly status?: string | undefined
    readonly detail?: Record<string, unknown> | undefined
    readonly error?: string | null | undefined
  }
  | { readonly type: 'permission_requested'; readonly request: PaseoPermissionRequest }
  | { readonly type: 'turn_completed'; readonly turnId?: string | undefined; readonly usage?: PaseoTurnUsage | undefined }
  | { readonly type: 'turn_failed'; readonly turnId?: string | undefined; readonly error: string }
  | { readonly type: 'turn_canceled'; readonly turnId?: string | undefined; readonly reason?: string | undefined }
  | { readonly type: 'connection_lost'; readonly error: string }

/** Daemon transport contract shared by the live WebSocket client and test doubles. */
export interface PaseoDaemonTransport {
  /** Discover currently available Paseo providers. */
  listProviders(signal?: AbortSignal): Promise<readonly PaseoProviderInfo[]>
  /** List advertised models for one bare Paseo provider ID. */
  listModels(provider: string, cwd?: string, signal?: AbortSignal): Promise<readonly PaseoModelInfo[]>
  /** Look up a workspace ID for the directory. An undefined result lets Paseo resolve it at creation. */
  ensureWorkspace(cwd: string, signal?: AbortSignal): Promise<string | undefined>
  /** Create a new Paseo agent and optionally start its first turn. */
  createAgent(params: PaseoCreateAgentParams, signal?: AbortSignal): Promise<PaseoCreatedAgent>
  /** Start a fresh helper in the daemon's shared, projectless background workspace. */
  createAuxiliaryAgent(params: PaseoAuxiliaryAgentParams, signal?: AbortSignal): Promise<PaseoCreatedAgent>
  /** Send a follow-up, steer, or interrupt message to an existing Paseo agent. */
  sendMessage(agentId: string, text: string, behavior: 'queue' | 'steer' | 'interrupt', signal?: AbortSignal, images?: readonly PaseoImage[]): Promise<void>
  /** Cancel an in-flight Paseo turn without archiving the agent. */
  cancelAgent(agentId: string, signal?: AbortSignal): Promise<void>
  /** Soft-delete a Paseo agent (only used on explicit replacement or cleanup, never on normal DSH dispose). */
  archiveAgent(agentId: string, signal?: AbortSignal): Promise<void>
  /** Update the model ID of an existing Paseo agent in place. */
  setModel(agentId: string, modelId: string | null, signal?: AbortSignal): Promise<void>
  /** Update the thinking option ID of an existing Paseo agent in place (`null` resets to provider default). */
  setThinkingOption(agentId: string, thinkingOptionId: string | null, signal?: AbortSignal): Promise<void>
  /** Respond to a pending Paseo permission prompt. */
  respondPermission(agentId: string, requestId: string, allow: boolean, optionId?: string, signal?: AbortSignal): Promise<void>
  /** Subscribe to live stream events for one Paseo agent; returns an unsubscribe callback. */
  subscribeAgent(agentId: string, listener: (event: PaseoStreamEvent) => void): Promise<() => void>
  /** Close underlying connections and release resources. */
  dispose(): Promise<void>
}

/** Estimate a conservative context window when Paseo's model catalog omits one.
 * @param modelId - Paseo model identifier.
 * @returns the estimated context window in tokens.
 */
export function inferContextWindow(modelId: string): number {
  const lower = modelId.toLowerCase()
  if (lower.includes('gemini')) return 1_000_000
  if (lower.includes('deepseek')) return 256_000
  if (lower.includes('gpt-6') || lower.includes('gpt-5')) return 258_400
  if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet')) return 200_000
  return 200_000
}

/** Choose a safe default operational mode for a Paseo provider so MCP tools can run without deadlocking.
 * @param provider - bare Paseo provider ID.
 * @param availableModes - modes advertised by the provider, when known.
 * @returns a compatible mode ID, or `undefined` when Paseo should choose.
 */
export function defaultModeForProvider(provider: string, availableModes?: readonly string[]): string | undefined {
  if (provider.startsWith('codebuddy') || provider === 'claude' || provider === 'anyrouter-claude') {
    if (availableModes?.includes('default')) return 'default'
    if (availableModes?.includes('auto')) return 'auto'
  }
  if (provider.startsWith('codex')) {
    if (!availableModes?.length || availableModes.includes('auto')) return 'auto'
  }
  return undefined
}

/** Determine whether Paseo should receive the DSH MCP approval policy for a provider.
 * @param provider - bare Paseo provider ID.
 * @returns whether the bridge should send its strict MCP policy.
 */
export function supportsStrictMcpToolPolicy(provider: string): boolean {
  return provider.length > 0
}

/** Return true when `value` is a non-null plain object record.
 * @param value - unknown value to inspect.
 * @returns whether the value is a record with string keys.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read a trimmed non-empty string property from an object record.
 * @param record - object whose property should be read.
 * @param key - property name.
 * @returns the trimmed string, or `undefined` when absent or blank.
 */
export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Read a finite numeric property from an object record.
 * @param record - object whose property should be read.
 * @param key - property name.
 * @returns the finite number, or `undefined` when absent or invalid.
 */
export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Parse one raw Paseo `agent_stream` event object into a typed {@link PaseoStreamEvent}.
 * @param raw - untyped daemon event payload.
 * @returns a normalized stream event, or `undefined` for unsupported payloads.
 */
export function parsePaseoStreamEvent(raw: unknown): PaseoStreamEvent | undefined {
  if (!isRecord(raw)) return undefined
  const type = readString(raw, 'type')
  if (!type) return undefined

  if (type === 'turn_started') {
    return { type: 'turn_started', turnId: readString(raw, 'turnId') }
  }
  if (type === 'turn_completed') {
    const rawUsage = isRecord(raw.usage) ? raw.usage : undefined
    const usage: PaseoTurnUsage | undefined = rawUsage ? {
      inputTokens: readNumber(rawUsage, 'inputTokens'),
      cachedInputTokens: readNumber(rawUsage, 'cachedInputTokens'),
      outputTokens: readNumber(rawUsage, 'outputTokens'),
      contextWindowMaxTokens: readNumber(rawUsage, 'contextWindowMaxTokens'),
      contextWindowUsedTokens: readNumber(rawUsage, 'contextWindowUsedTokens'),
    } : undefined
    return { type: 'turn_completed', turnId: readString(raw, 'turnId'), usage }
  }
  if (type === 'turn_failed') {
    return {
      type: 'turn_failed',
      turnId: readString(raw, 'turnId'),
      error: readString(raw, 'error') ?? readString(raw, 'message') ?? 'Paseo turn failed',
    }
  }
  if (type === 'turn_canceled') {
    return { type: 'turn_canceled', turnId: readString(raw, 'turnId'), reason: readString(raw, 'reason') }
  }
  if (type === 'permission_requested') {
    const request = parsePaseoPermissionRequest(isRecord(raw.request) ? raw.request : raw)
    if (!request) return undefined
    return {
      type: 'permission_requested',
      request,
    }
  }
  if (type === 'timeline' && isRecord(raw.item)) {
    const item = raw.item
    const itemType = readString(item, 'type')
    if (itemType === 'assistant_message' && typeof item.text === 'string' && item.text.length > 0) {
      return { type: 'assistant_delta', text: item.text, messageId: readString(item, 'messageId') }
    }
    if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.length > 0) {
      return { type: 'reasoning_delta', text: item.text }
    }
    if (itemType === 'tool_call') {
      const callId = readString(item, 'callId')
      const name = readString(item, 'name')
      if (!callId || !name) return undefined
      return {
        type: 'tool_call',
        callId,
        name,
        status: readString(item, 'status'),
        detail: isRecord(item.detail) ? item.detail : undefined,
        error: typeof item.error === 'string' ? item.error : null,
      }
    }
  }
  return undefined
}
