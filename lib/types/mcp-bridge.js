/** Shared loopback Streamable HTTP MCP server exposing scoped DSH tools to Paseo agents. */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { isRecord, readString } from "./protocol.js";
function toMcpContent(blocks) {
    const out = [];
    for (const block of blocks) {
        if (block.type === 'text') {
            out.push({ type: 'text', text: block.text });
        }
        else {
            out.push({ type: 'text', text: JSON.stringify(block) });
        }
    }
    return out.length > 0 ? out : [{ type: 'text', text: '' }];
}
function sendJson(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}
function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > 8 * 1024 * 1024) {
                reject(new Error('MCP request body exceeds 8 MiB limit'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            if (!text) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(text));
            }
            catch (error) {
                reject(error);
            }
        });
        req.on('error', reject);
    });
}
/**
 * Process-local loopback HTTP MCP server shared across all live Paseo-backed DSH agents.
 * Each agent receives an isolated `/mcp/<sessionId>` route protected by a random Bearer token.
 */
export class DshToolMcpBridge {
    server;
    port = 0;
    endpoints = new Map();
    /** Start listening on an OS-assigned `127.0.0.1` port if not already started. */
    async start() {
        if (this.server)
            return;
        const srv = createServer((req, res) => {
            void this.handleRequest(req, res).catch(error => {
                if (!res.headersSent) {
                    sendJson(res, 500, {
                        jsonrpc: '2.0',
                        id: null,
                        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
                    });
                }
            });
        });
        await new Promise((resolve, reject) => {
            srv.once('error', reject);
            srv.listen(0, '127.0.0.1', () => {
                srv.off('error', reject);
                resolve();
            });
        });
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
            srv.close();
            throw new Error('Failed to bind DSH loopback MCP bridge');
        }
        this.server = srv;
        this.port = addr.port;
    }
    /**
     * Register one DSH agent's tool surface on the loopback MCP bridge.
     * @param sessionId - DSH session identity used to route requests.
     * @param binding - Dynamic tool lister and host executor bound to the agent.
     * @returns Ready-to-pass Paseo HTTP MCP server configuration and an unmount disposer.
     */
    async registerAgent(sessionId, binding) {
        await this.start();
        const token = randomUUID();
        const key = encodeURIComponent(sessionId);
        this.endpoints.set(key, { token, binding });
        return {
            server: {
                type: 'http',
                url: `http://127.0.0.1:${this.port}/mcp/${key}`,
                headers: { Authorization: `Bearer ${token}` },
                alwaysLoad: true,
            },
            dispose: () => { this.endpoints.delete(key); },
        };
    }
    /** Shut down the loopback HTTP server and clear all agent bindings. */
    async dispose() {
        this.endpoints.clear();
        const srv = this.server;
        this.server = undefined;
        this.port = 0;
        if (!srv)
            return;
        await new Promise(resolve => { srv.close(() => resolve()); });
    }
    async handleRequest(req, res) {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const match = /^\/mcp\/([^/]+)$/u.exec(pathname);
        if (!match) {
            res.writeHead(404).end();
            return;
        }
        const endpoint = this.endpoints.get(match[1]);
        if (!endpoint) {
            res.writeHead(404).end();
            return;
        }
        if (req.headers.authorization !== `Bearer ${endpoint.token}`) {
            res.writeHead(401).end();
            return;
        }
        if (req.method === 'GET') {
            res.writeHead(405).end();
            return;
        }
        if (req.method === 'DELETE') {
            res.writeHead(200).end();
            return;
        }
        if (req.method !== 'POST') {
            res.writeHead(405).end();
            return;
        }
        const body = await readJsonBody(req);
        if (!isRecord(body)) {
            sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC payload' } });
            return;
        }
        const id = body.id;
        const method = readString(body, 'method');
        const params = isRecord(body.params) ? body.params : {};
        if (method === 'initialize') {
            const protocolVersion = readString(params, 'protocolVersion') ?? '2025-03-26';
            sendJson(res, 200, {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'dsh-agent-loop-paseo', version: '0.1.0' },
                },
            });
            return;
        }
        if (method === 'notifications/initialized' || id === undefined) {
            res.writeHead(202).end();
            return;
        }
        if (method === 'tools/list') {
            const tools = endpoint.binding.listTools().map(tool => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
            }));
            sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools } });
            return;
        }
        if (method === 'tools/call') {
            const toolName = readString(params, 'name');
            if (!toolName) {
                sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } });
                return;
            }
            const args = isRecord(params.arguments) ? params.arguments : {};
            const meta = isRecord(params._meta) ? params._meta : undefined;
            const callId = (meta ? readString(meta, 'callId') : undefined) ?? `mcp_${randomUUID()}`;
            try {
                const outcome = await endpoint.binding.callTool(toolName, args, callId);
                sendJson(res, 200, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: toMcpContent(outcome.content),
                        isError: outcome.isError,
                    },
                });
            }
            catch (error) {
                sendJson(res, 200, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
                        isError: true,
                    },
                });
            }
            return;
        }
        sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
    }
}
//# sourceMappingURL=mcp-bridge.js.map