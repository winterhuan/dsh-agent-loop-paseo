/** Wire shapes, route helpers, and model metadata defaults for the Paseo daemon bridge. */
/** Provider route prefix registered on DSH `ctx.llm` for Paseo-hosted providers. */
export const PASEO_PROVIDER_PREFIX = 'paseo:';
/** Strip the `paseo:` prefix from a DSH provider route, returning `undefined` for non-Paseo routes.
 * @param route - DSH provider route to parse.
 * @returns the bare Paseo provider ID, or `undefined` for another route.
 */
export function parsePaseoProvider(route) {
    if (!route.startsWith(PASEO_PROVIDER_PREFIX))
        return undefined;
    const provider = route.slice(PASEO_PROVIDER_PREFIX.length).trim();
    return provider || undefined;
}
/** Format a bare Paseo provider ID as a DSH provider route (`paseo:<provider>`).
 * @param provider - bare or already formatted provider ID.
 * @returns the normalized `paseo:<provider>` route.
 */
export function formatPaseoProvider(provider) {
    return provider.startsWith(PASEO_PROVIDER_PREFIX) ? provider : `${PASEO_PROVIDER_PREFIX}${provider}`;
}
/**
 * Parse the permission request payload emitted by the Paseo daemon.
 * @param raw - Untrusted daemon permission payload.
 * @returns The normalized permission request, or `undefined` when required fields are absent.
 */
export function parsePaseoPermissionRequest(raw) {
    if (!isRecord(raw))
        return undefined;
    const requestId = readString(raw, 'requestId') ?? readString(raw, 'id');
    if (!requestId)
        return undefined;
    const rawOptions = Array.isArray(raw.actions) ? raw.actions : [];
    const options = [];
    for (const entry of rawOptions) {
        if (!isRecord(entry))
            continue;
        const id = readString(entry, 'id');
        const label = readString(entry, 'label');
        const behavior = entry.behavior;
        if (!id || !label || (behavior !== 'allow' && behavior !== 'deny'))
            continue;
        options.push({ id, label, behavior });
    }
    return {
        requestId,
        title: readString(raw, 'title'),
        description: readString(raw, 'description') ?? readString(raw, 'message'),
        toolName: readString(raw, 'toolName') ?? readString(raw, 'name'),
        ...(options.length > 0 ? { options } : {}),
    };
}
/** Estimate a conservative context window when Paseo's model catalog omits one.
 * @param modelId - Paseo model identifier.
 * @returns the estimated context window in tokens.
 */
export function inferContextWindow(modelId) {
    const lower = modelId.toLowerCase();
    if (lower.includes('gemini'))
        return 1_000_000;
    if (lower.includes('deepseek'))
        return 256_000;
    if (lower.includes('gpt-6') || lower.includes('gpt-5'))
        return 258_400;
    if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet'))
        return 200_000;
    return 200_000;
}
/** Choose a safe default operational mode for a Paseo provider so MCP tools can run without deadlocking.
 * @param provider - bare Paseo provider ID.
 * @param availableModes - modes advertised by the provider, when known.
 * @returns a compatible mode ID, or `undefined` when Paseo should choose.
 */
export function defaultModeForProvider(provider, availableModes) {
    if (provider.startsWith('codebuddy') || provider === 'claude' || provider === 'anyrouter-claude') {
        if (availableModes?.includes('default'))
            return 'default';
        if (availableModes?.includes('auto'))
            return 'auto';
    }
    if (provider.startsWith('codex')) {
        if (!availableModes?.length || availableModes.includes('auto'))
            return 'auto';
    }
    return undefined;
}
/** Determine whether Paseo should receive the DSH MCP approval policy for a provider.
 * @param provider - bare Paseo provider ID.
 * @returns whether the bridge should send its strict MCP policy.
 */
export function supportsStrictMcpToolPolicy(provider) {
    return provider.length > 0;
}
/** Return true when `value` is a non-null plain object record.
 * @param value - unknown value to inspect.
 * @returns whether the value is a record with string keys.
 */
export function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Read a trimmed non-empty string property from an object record.
 * @param record - object whose property should be read.
 * @param key - property name.
 * @returns the trimmed string, or `undefined` when absent or blank.
 */
export function readString(record, key) {
    const value = record[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
/** Read a finite numeric property from an object record.
 * @param record - object whose property should be read.
 * @param key - property name.
 * @returns the finite number, or `undefined` when absent or invalid.
 */
export function readNumber(record, key) {
    const value = record[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
/** Parse one raw Paseo `agent_stream` event object into a typed {@link PaseoStreamEvent}.
 * @param raw - untyped daemon event payload.
 * @returns a normalized stream event, or `undefined` for unsupported payloads.
 */
export function parsePaseoStreamEvent(raw) {
    if (!isRecord(raw))
        return undefined;
    const type = readString(raw, 'type');
    if (!type)
        return undefined;
    if (type === 'turn_started') {
        return { type: 'turn_started', turnId: readString(raw, 'turnId') };
    }
    if (type === 'turn_completed') {
        const rawUsage = isRecord(raw.usage) ? raw.usage : undefined;
        const usage = rawUsage ? {
            inputTokens: readNumber(rawUsage, 'inputTokens'),
            cachedInputTokens: readNumber(rawUsage, 'cachedInputTokens'),
            outputTokens: readNumber(rawUsage, 'outputTokens'),
            contextWindowMaxTokens: readNumber(rawUsage, 'contextWindowMaxTokens'),
            contextWindowUsedTokens: readNumber(rawUsage, 'contextWindowUsedTokens'),
        } : undefined;
        return { type: 'turn_completed', turnId: readString(raw, 'turnId'), usage };
    }
    if (type === 'turn_failed') {
        return {
            type: 'turn_failed',
            turnId: readString(raw, 'turnId'),
            error: readString(raw, 'error') ?? readString(raw, 'message') ?? 'Paseo turn failed',
        };
    }
    if (type === 'turn_canceled') {
        return { type: 'turn_canceled', turnId: readString(raw, 'turnId'), reason: readString(raw, 'reason') };
    }
    if (type === 'permission_requested') {
        const request = parsePaseoPermissionRequest(isRecord(raw.request) ? raw.request : raw);
        if (!request)
            return undefined;
        return {
            type: 'permission_requested',
            request,
        };
    }
    if (type === 'timeline' && isRecord(raw.item)) {
        const item = raw.item;
        const itemType = readString(item, 'type');
        if (itemType === 'assistant_message' && typeof item.text === 'string' && item.text.length > 0) {
            return { type: 'assistant_delta', text: item.text, messageId: readString(item, 'messageId') };
        }
        if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.length > 0) {
            return { type: 'reasoning_delta', text: item.text };
        }
        if (itemType === 'tool_call') {
            const callId = readString(item, 'callId');
            const name = readString(item, 'name');
            if (!callId || !name)
                return undefined;
            return {
                type: 'tool_call',
                callId,
                name,
                status: readString(item, 'status'),
                detail: isRecord(item.detail) ? item.detail : undefined,
                error: typeof item.error === 'string' ? item.error : null,
            };
        }
    }
    return undefined;
}
//# sourceMappingURL=protocol.js.map