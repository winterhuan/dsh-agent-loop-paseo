/** Paseo-backed concrete DSH `Agent` driver honoring DSH Session, Inbox, ModelSelection, MCP tool, and UserQuestions contracts. */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentCancelCause, AgentOptions, AgentStatus, CancelOptions, InboxTarget, ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent';
import { AgentModel } from '@deepseek-ai/dsh-agent';
import { type Scope } from './scope-runtime.ts';
import type { Session, SessionId, UserMessage } from '@deepseek-ai/dsh-session';
import { PaseoInbox, type InboxProjectionState } from './inbox.ts';
import type { PaseoLlmAdapter } from './llm-adapter.ts';
import type { DshToolMcpBridge } from './mcp-bridge.ts';
import { type PaseoDaemonTransport } from './protocol.ts';
/** Persisted DSH-Session-to-Paseo-Agent binding retained across DSH reloads/restarts. */
export interface PaseoSessionBinding {
    readonly paseoAgentId: string;
    readonly provider: string;
    readonly model: string;
    readonly thinkingOptionId?: string | undefined;
    readonly workspaceId?: string | undefined;
    readonly supportsAppendSystemPrompt?: boolean | undefined;
}
/** Minimal key-value store keeping DSH `SessionId` -> {@link PaseoSessionBinding} mappings. */
export interface PaseoBindingStore {
    get(sessionId: SessionId): PaseoSessionBinding | undefined;
    set(sessionId: SessionId, binding: PaseoSessionBinding): void;
    delete(sessionId: SessionId): void;
}
interface LoopProjections {
    readonly modelSelection: () => ModelSelectionProjectionState;
    readonly inbox: () => InboxProjectionState;
}
/** Configuration defaults injected into every {@link PaseoAgent}. */
export interface PaseoAgentDefaults {
    readonly defaultProvider?: string | undefined;
    readonly defaultModel?: string | undefined;
    readonly enableMcpBridge: boolean;
}
/**
 * Concrete DSH `Agent` driven by a Paseo daemon agent.
 * Owns DSH Session event invariants, durable Inbox queuing, live `agent/assistant-stream` framing,
 * in-process DSH MCP tool execution, permission-to-`userQuestions` bridging, and model switching.
 */
export declare class PaseoAgent implements Agent {
    private readonly loopCtx;
    readonly id: SessionId;
    readonly options: AgentOptions;
    readonly session: Session;
    private readonly lifetimeSignal;
    private readonly daemon;
    private readonly mcpBridge;
    private readonly llmAdapter;
    private readonly bindings;
    private readonly defaults;
    /** Agent-scoped DSH context used by tools, prompts, and lifecycle hooks. */
    readonly scope: Scope;
    readonly ctx: Context;
    readonly model: AgentModel;
    readonly inbox: PaseoInbox;
    private readonly dispatch;
    private phase;
    private activityDone;
    private attemptCounter;
    private streamRevision;
    private mcpUnmount;
    private mcpServerConfig;
    private activeTurnTools;
    private activeTurnSignal;
    private activeTurnToolCallOccurred;
    constructor(loopCtx: Context, id: SessionId, options: AgentOptions, session: Session, projections: LoopProjections, lastTurn: number, lifetimeSignal: AbortSignal, daemon: PaseoDaemonTransport, mcpBridge: DshToolMcpBridge, llmAdapter: PaseoLlmAdapter, bindings: PaseoBindingStore, defaults: PaseoAgentDefaults);
    get status(): AgentStatus;
    private setPhase;
    /** Queue one user message at the requested DSH boundary.
     * @param input - message to queue.
     * @param target - inbox queue that receives the message.
     * @param wakeup - whether to start or wake the driver.
     */
    send(input: UserMessage, target: InboxTarget, wakeup: boolean): void;
    /** Queue a new turn after the current work completes.
     * @param input - user message for the next turn.
     */
    followup(input: UserMessage): void;
    /** Queue a message for the next step boundary.
     * @param input - user message to apply at the next step.
     */
    steer(input: UserMessage): void;
    /** Insert a message without waking an idle driver.
     * @param input - message to insert into the next-step queue.
     */
    inject(input: UserMessage): void;
    /** Resume pending input after maintenance or cancellation without adding a message. */
    wake(): void;
    cancel(cause: AgentCancelCause, options?: CancelOptions): void;
    /** Clean up local MCP route on agent disposal WITHOUT archiving the Paseo agent (preserving resume). */
    cleanupLocalResources(): void;
    /** Run an exclusive maintenance task while the agent remains idle to callers.
     * @param job - task receiving the maintenance cancellation signal.
     * @returns the task result.
     */
    runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T>;
    whenIdle(): Promise<void>;
    private wakeDriver;
    private kick;
    private resolveSelection;
    private ensureMcpMounted;
    private executeHostTool;
    private handlePermissionRequest;
    private runTurn;
}
export {};
//# sourceMappingURL=paseo-agent.d.ts.map