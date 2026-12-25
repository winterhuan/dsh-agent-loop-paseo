import { type PaseoAuxiliaryAgentParams, type PaseoCreateAgentParams, type PaseoCreatedAgent, type PaseoDaemonTransport, type PaseoModelInfo, type PaseoProviderInfo, type PaseoStreamEvent, type PaseoImage } from './protocol.ts';
/** Connection options for {@link PaseoDaemonClient}. */
export interface PaseoDaemonClientOptions {
    /** Explicit WebSocket URL (e.g. `ws://127.0.0.1:6767/ws`). When omitted, read from `paseoHome/paseo.pid`. */
    readonly url?: string | undefined;
    /** Paseo daemon home directory (defaults to `~/.paseo`). */
    readonly paseoHome?: string | undefined;
    /** Default RPC request timeout in milliseconds (defaults to 30,000). */
    readonly rpcTimeoutMs?: number | undefined;
}
/**
 * Normalize a daemon-level permission notification into the stream event consumed by the agent loop.
 * @param raw - Untrusted daemon notification payload.
 * @returns The target agent and normalized permission event, or `undefined` for unrelated payloads.
 */
export declare function parsePaseoPermissionNotification(raw: unknown): {
    readonly agentId: string;
    readonly event: PaseoStreamEvent;
} | undefined;
/**
 * Decode text and binary WebSocket message payloads emitted by different Node WebSocket runtimes.
 * @param data - WebSocket message data supplied by the runtime.
 * @returns Decoded UTF-8 text, or `undefined` when the payload is unsupported.
 */
export declare function readPaseoWebSocketText(data: unknown): Promise<string | undefined>;
/** Direct WebSocket client talking to Paseo's local daemon without spawning CLI subprocesses. */
export declare class PaseoDaemonClient implements PaseoDaemonTransport {
    private readonly options;
    private readonly rpcTimeoutMs;
    private ws;
    private connecting;
    private disposed;
    private readonly pending;
    private readonly listeners;
    private readonly workspaceCache;
    private supportsAuxiliaryWorkspace;
    private auxiliaryWorkspace;
    private auxiliaryGeneration;
    private timelineSubscriptionId;
    private eventSubscriptionId;
    private subscriptionSync;
    constructor(options?: PaseoDaemonClientOptions);
    private ensureConnected;
    private emitAgentEvent;
    private rpc;
    private extractPayload;
    listProviders(signal?: AbortSignal): Promise<readonly PaseoProviderInfo[]>;
    listModels(provider: string, cwd?: string, signal?: AbortSignal): Promise<readonly PaseoModelInfo[]>;
    ensureWorkspace(cwd: string, signal?: AbortSignal): Promise<string | undefined>;
    createAgent(params: PaseoCreateAgentParams, signal?: AbortSignal): Promise<PaseoCreatedAgent>;
    private openAuxiliaryWorkspace;
    createAuxiliaryAgent(params: PaseoAuxiliaryAgentParams, signal?: AbortSignal): Promise<PaseoCreatedAgent>;
    private readCreatedAgent;
    sendMessage(agentId: string, text: string, behavior: 'queue' | 'steer' | 'interrupt', signal?: AbortSignal, images?: readonly PaseoImage[]): Promise<void>;
    cancelAgent(agentId: string, signal?: AbortSignal): Promise<void>;
    archiveAgent(agentId: string, signal?: AbortSignal): Promise<void>;
    setModel(agentId: string, modelId: string | null, signal?: AbortSignal): Promise<void>;
    setThinkingOption(agentId: string, thinkingOptionId: string | null, signal?: AbortSignal): Promise<void>;
    respondPermission(agentId: string, requestId: string, allow: boolean, optionId?: string, signal?: AbortSignal): Promise<void>;
    subscribeAgent(agentId: string, listener: (event: PaseoStreamEvent) => void): Promise<() => void>;
    private syncSubscriptions;
    private releaseSubscription;
    dispose(): Promise<void>;
}
//# sourceMappingURL=daemon-client.d.ts.map