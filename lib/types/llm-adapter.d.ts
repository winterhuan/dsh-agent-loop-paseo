import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { type PaseoDaemonTransport, type PaseoProviderInfo } from './protocol.ts';
/** Options configuring {@link PaseoLlmAdapter}. */
export interface PaseoLlmAdapterOptions {
    /** Cache TTL in milliseconds for provider/model discovery (defaults to 30,000). */
    readonly cacheTtlMs?: number | undefined;
    /** Optional fallback Paseo provider/model used when auxiliary callers invoke `stream()` with a non-responsive route. */
    readonly auxiliaryRoute?: {
        readonly provider: string;
        readonly model: string;
    } | undefined;
}
/**
 * Registers live Paseo providers under `paseo:<provider>` on `ctx.llm`.
 * Supplies model picker metadata, `contextWindow`, `reasoning` levels, and real single-turn `stream()`
 * so DSH's `session-title-llm` and `compaction-basic` continue to operate seamlessly.
 */
export declare class PaseoLlmAdapter extends LlmAdapter {
    private readonly daemon;
    private readonly options;
    private readonly cacheTtlMs;
    private readonly providerByRoute;
    private readonly modelsCache;
    constructor(daemon: PaseoDaemonTransport, options?: PaseoLlmAdapterOptions);
    /** Discover available Paseo providers and refresh internal route metadata.
     * @param signal - optional cancellation signal for provider discovery.
     * @returns the refreshed `paseo:<provider>` routes.
     */
    refreshProviders(signal?: AbortSignal): Promise<readonly string[]>;
    /** Look up cached Paseo provider capabilities for one bare provider ID or `paseo:<provider>` route.
     * @param providerOrRoute - bare Paseo provider ID or formatted DSH route.
     * @returns the cached provider metadata, when it has been discovered.
     */
    getProviderInfo(providerOrRoute: string): PaseoProviderInfo | undefined;
    providerInfo(provider: string): LlmProviderInfo;
    private fetchModels;
    /** List the live models advertised by one Paseo provider.
     * @param provider - DSH `paseo:<provider>` route.
     * @param signal - optional cancellation signal for catalog discovery.
     * @returns DSH model metadata for the provider.
     */
    listModels(provider: string, signal?: AbortSignal): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    /**
     * Execute a single-turn, no-tool completion through an ephemeral Paseo agent so DSH auxiliary consumers
     * (`session-title-llm`, `compaction-basic`) work on `paseo:<provider>` routes.
     */
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
//# sourceMappingURL=llm-adapter.d.ts.map