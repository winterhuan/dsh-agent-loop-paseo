import { Context, Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { type PaseoDaemonTransport } from './protocol.ts';
export { PaseoDaemonClient, parsePaseoPermissionNotification, readPaseoWebSocketText, type PaseoDaemonClientOptions } from './daemon-client.ts';
export { DshToolMcpBridge, type AgentMcpBinding, type McpToolCallOutcome, type McpToolDescriptor } from './mcp-bridge.ts';
export { inboxProjectionDefinition, PaseoInbox, type InboxProjectionState } from './inbox.ts';
export { PaseoLlmAdapter, type PaseoLlmAdapterOptions } from './llm-adapter.ts';
export { PaseoAgent, type PaseoAgentDefaults, type PaseoBindingStore, type PaseoSessionBinding } from './paseo-agent.ts';
export * from './protocol.ts';
/** Configuration for {@link PaseoAgentLoop}. */
export interface Config {
    /** Optional explicit Paseo daemon WebSocket URL (`ws://127.0.0.1:6767/ws`). */
    daemonUrl?: string;
    /** Optional Paseo home directory containing `paseo.pid` (defaults to `~/.paseo`). */
    paseoHome?: string;
    /** Optional default bare Paseo provider ID when a Session has no explicit selection. */
    defaultProvider?: string;
    /** Optional default Paseo model ID paired with `defaultProvider`. */
    defaultModel?: string;
    /** Optional JSON file persisting `DSH SessionId -> Paseo AgentId` bindings across restarts. */
    bindingsFile?: string;
    /** Expose scoped DSH tools to Paseo agents over a loopback HTTP MCP server (defaults to `true`). */
    enableMcpBridge?: boolean;
    /** RPC timeout in milliseconds for Paseo daemon calls (defaults to `30000`). */
    rpcTimeoutMs?: number;
    /** Optional injected transport for deterministic testing. */
    transport?: PaseoDaemonTransport;
}
/**
 * Drop-in DSH agent-loop service backed by the local Paseo daemon.
 * Registers `modelSelection` and `inbox` projections, `ctx.agents.setFactory`, `paseo:<provider>` on `ctx.llm`,
 * and a shared loopback HTTP MCP server bridging scoped DSH tools into Paseo agents.
 */
export declare class PaseoAgentLoop extends Service {
    private readonly config;
    static inject: string[];
    static Config: z<Schemastery.ObjectS<NoInfer<{
        daemonUrl: z<string | undefined, string | undefined, "plain">;
        paseoHome: z<string | undefined, string | undefined, "plain">;
        defaultProvider: z<string | undefined, string | undefined, "plain">;
        defaultModel: z<string | undefined, string | undefined, "plain">;
        bindingsFile: z<string | undefined, string | undefined, "plain">;
        enableMcpBridge: z<boolean, boolean, "defined">;
        rpcTimeoutMs: z<number, number, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        daemonUrl: z<string | undefined, string | undefined, "plain">;
        paseoHome: z<string | undefined, string | undefined, "plain">;
        defaultProvider: z<string | undefined, string | undefined, "plain">;
        defaultModel: z<string | undefined, string | undefined, "plain">;
        bindingsFile: z<string | undefined, string | undefined, "plain">;
        enableMcpBridge: z<boolean, boolean, "defined">;
        rpcTimeoutMs: z<number, number, "defined">;
    }>>, "plain">;
    private readonly runtime;
    private readonly ownership;
    private readonly daemon;
    private readonly mcpBridge;
    private readonly llmAdapter;
    private readonly bindings;
    private modelProjectionHandle;
    private inboxProjectionHandle;
    private adapterHandle;
    private readonly factory;
    constructor(ctx: Context, config?: Config);
    protected [Service.init](): Promise<void>;
    /** Re-query live Paseo providers and atomically update the `paseo:<provider>` routes on `ctx.llm`.
     * @param signal - optional cancellation signal for provider discovery.
     * @returns the refreshed DSH provider routes.
     */
    refreshCatalog(signal?: AbortSignal): Promise<readonly string[]>;
    /** Explicitly archive the Paseo agent bound to a deleted DSH session.
     * @param sessionId - DSH session whose remote binding should be removed.
     * @param signal - optional cancellation signal for the archive request.
     */
    archiveSessionBinding(sessionId: SessionId, signal?: AbortSignal): Promise<void>;
    private createAgent;
    private createFromData;
    private resume;
    private initializeAgent;
}
export default PaseoAgentLoop;
//# sourceMappingURL=index.d.ts.map