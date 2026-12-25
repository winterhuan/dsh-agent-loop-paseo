import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { type PaseoHttpMcpServer } from './protocol.ts';
/** JSON Schema descriptor for one DSH tool advertised over MCP. */
export interface McpToolDescriptor {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
}
/** Result returned by the DSH host executor for one MCP `tools/call` invocation. */
export interface McpToolCallOutcome {
    readonly content: readonly ContentBlock[];
    readonly isError: boolean;
    readonly meta?: JsonValue | undefined;
}
/** Per-agent handler mounted on {@link DshToolMcpBridge}. */
export interface AgentMcpBinding {
    /** Return currently visible DSH tools for this agent. */
    listTools(): readonly McpToolDescriptor[];
    /** Execute one DSH tool in-process and record it on the DSH session. */
    callTool(name: string, args: Record<string, unknown>, callId: string): Promise<McpToolCallOutcome>;
}
/**
 * Process-local loopback HTTP MCP server shared across all live Paseo-backed DSH agents.
 * Each agent receives an isolated `/mcp/<sessionId>` route protected by a random Bearer token.
 */
export declare class DshToolMcpBridge {
    private server;
    private port;
    private readonly endpoints;
    /** Start listening on an OS-assigned `127.0.0.1` port if not already started. */
    start(): Promise<void>;
    /**
     * Register one DSH agent's tool surface on the loopback MCP bridge.
     * @param sessionId - DSH session identity used to route requests.
     * @param binding - Dynamic tool lister and host executor bound to the agent.
     * @returns Ready-to-pass Paseo HTTP MCP server configuration and an unmount disposer.
     */
    registerAgent(sessionId: string, binding: AgentMcpBinding): Promise<{
        readonly server: PaseoHttpMcpServer;
        readonly dispose: () => void;
    }>;
    /** Shut down the loopback HTTP server and clear all agent bindings. */
    dispose(): Promise<void>;
    private handleRequest;
}
//# sourceMappingURL=mcp-bridge.d.ts.map