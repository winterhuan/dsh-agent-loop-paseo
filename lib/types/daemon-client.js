/** Persistent WebSocket RPC client for the local Paseo daemon (`~/.paseo/paseo.pid`). */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inferContextWindow, isRecord, parsePaseoPermissionRequest, parsePaseoStreamEvent, readString, } from "./protocol.js";
function rpcError(msg) {
    const payload = isRecord(msg.payload) ? msg.payload : msg;
    return readString(payload, 'error') ?? readString(msg, 'error');
}
/**
 * Normalize a daemon-level permission notification into the stream event consumed by the agent loop.
 * @param raw - Untrusted daemon notification payload.
 * @returns The target agent and normalized permission event, or `undefined` for unrelated payloads.
 */
export function parsePaseoPermissionNotification(raw) {
    if (!isRecord(raw) || raw.type !== 'agent_permission_request' || !isRecord(raw.payload))
        return undefined;
    const agentId = readString(raw.payload, 'agentId');
    const request = parsePaseoPermissionRequest(raw.payload.request);
    if (!agentId || !request)
        return undefined;
    return { agentId, event: { type: 'permission_requested', request } };
}
/**
 * Decode text and binary WebSocket message payloads emitted by different Node WebSocket runtimes.
 * @param data - WebSocket message data supplied by the runtime.
 * @returns Decoded UTF-8 text, or `undefined` when the payload is unsupported.
 */
export async function readPaseoWebSocketText(data) {
    if (typeof data === 'string')
        return data;
    if (data instanceof ArrayBuffer)
        return new TextDecoder().decode(new Uint8Array(data));
    if (ArrayBuffer.isView(data)) {
        return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    if (isRecord(data)) {
        const text = Reflect.get(data, 'text');
        if (typeof text === 'function') {
            const value = await text.call(data);
            return typeof value === 'string' ? value : undefined;
        }
    }
    return undefined;
}
function resolveDaemonWsUrl(options) {
    if (options.url)
        return options.url;
    const home = options.paseoHome ?? join(homedir(), '.paseo');
    const raw = readFileSync(join(home, 'paseo.pid'), 'utf8');
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.listen !== 'string' || !parsed.listen.trim()) {
        throw new Error(`Invalid Paseo PID file at ${join(home, 'paseo.pid')}`);
    }
    const listen = parsed.listen.trim();
    return listen.startsWith('ws://') || listen.startsWith('wss://') ? listen : `ws://${listen}/ws`;
}
/** Direct WebSocket client talking to Paseo's local daemon without spawning CLI subprocesses. */
export class PaseoDaemonClient {
    options;
    rpcTimeoutMs;
    ws;
    connecting;
    disposed = false;
    pending = new Map();
    listeners = new Map();
    workspaceCache = new Map();
    supportsAuxiliaryWorkspace = false;
    auxiliaryWorkspace;
    auxiliaryGeneration = 0;
    timelineSubscriptionId;
    eventSubscriptionId;
    subscriptionSync = Promise.resolve();
    constructor(options = {}) {
        this.options = options;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    }
    async ensureConnected(signal) {
        if (this.disposed)
            throw new Error('Paseo daemon client has been disposed');
        signal?.throwIfAborted();
        if (this.ws && this.ws.readyState === WebSocket.OPEN)
            return this.ws;
        if (this.connecting)
            return this.connecting;
        const job = new Promise((resolve, reject) => {
            let url;
            try {
                url = resolveDaemonWsUrl(this.options);
            }
            catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
                return;
            }
            const socket = new WebSocket(url);
            let settled = false;
            const handshakeTimer = setTimeout(() => {
                if (settled)
                    return;
                settled = true;
                socket.close();
                reject(new Error(`Timed out connecting to Paseo daemon at ${url}`));
            }, 10_000);
            handshakeTimer.unref();
            const fail = (error) => {
                clearTimeout(handshakeTimer);
                if (!settled) {
                    settled = true;
                    reject(error);
                }
            };
            socket.addEventListener('open', () => {
                socket.send(JSON.stringify({
                    type: 'hello',
                    clientId: `dsh-agent-loop-${randomUUID()}`,
                    clientType: 'cli',
                    protocolVersion: 1,
                    capabilities: { all_providers: true, selective_agent_timeline: true, projectless_workspaces: true },
                }));
            });
            socket.addEventListener('message', async (event) => {
                const text = await readPaseoWebSocketText(event.data);
                if (text === undefined)
                    return;
                let parsed;
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    return;
                }
                if (!isRecord(parsed) || parsed.type !== 'session' || !isRecord(parsed.message))
                    return;
                const msg = parsed.message;
                const payload = isRecord(msg.payload) ? msg.payload : undefined;
                if (msg.type === 'hello.rejected') {
                    fail(new Error('Paseo daemon rejected the local connection'));
                    socket.close();
                    return;
                }
                if (msg.type === 'status' && payload?.status === 'server_info') {
                    if (!settled) {
                        const features = payload.features;
                        this.supportsAuxiliaryWorkspace = isRecord(features) && features.projectlessWorkspaces === true &&
                            features.backgroundWorkspaces === true && features.backgroundAgents === true && features.workspaceRequestReceipts === true;
                        settled = true;
                        clearTimeout(handshakeTimer);
                        this.ws = socket;
                        resolve(socket);
                    }
                    return;
                }
                if (msg.type === 'agent_permission_request') {
                    const notification = parsePaseoPermissionNotification(msg);
                    if (notification)
                        this.emitAgentEvent(notification.agentId, notification.event);
                    return;
                }
                const reqId = readString(msg, 'requestId') ?? (payload ? readString(payload, 'requestId') : undefined);
                if (reqId && this.pending.has(reqId)) {
                    const entry = this.pending.get(reqId);
                    this.pending.delete(reqId);
                    clearTimeout(entry.timer);
                    entry.resolve(msg);
                    return;
                }
                if (msg.type === 'agent_stream' && payload) {
                    const agentId = readString(payload, 'agentId');
                    if (!agentId)
                        return;
                    const streamEvent = parsePaseoStreamEvent(payload.event);
                    if (!streamEvent)
                        return;
                    this.emitAgentEvent(agentId, streamEvent);
                }
            });
            socket.addEventListener('error', () => {
                fail(new Error(`WebSocket error connecting to Paseo daemon at ${url}`));
            });
            socket.addEventListener('close', closeEvent => {
                if (this.ws === socket) {
                    this.ws = undefined;
                    this.auxiliaryWorkspace = undefined;
                    this.auxiliaryGeneration = 0;
                }
                this.timelineSubscriptionId = undefined;
                this.eventSubscriptionId = undefined;
                fail(new Error(`Paseo daemon closed connection (${closeEvent.code}: ${closeEvent.reason || 'closed'})`));
                for (const [id, entry] of this.pending) {
                    clearTimeout(entry.timer);
                    entry.reject(new Error('Paseo daemon connection closed before RPC completed'));
                    this.pending.delete(id);
                }
                if (!this.disposed) {
                    for (const subscribers of this.listeners.values()) {
                        for (const listener of subscribers)
                            listener({ type: 'connection_lost', error: 'Paseo daemon connection closed' });
                    }
                }
            });
        });
        this.connecting = job;
        try {
            return await job;
        }
        finally {
            if (this.connecting === job)
                this.connecting = undefined;
        }
    }
    emitAgentEvent(agentId, event) {
        const subs = this.listeners.get(agentId);
        if (!subs || subs.size === 0)
            return;
        for (const listener of [...subs]) {
            try {
                listener(event);
            }
            catch { /* isolate subscriber errors */ }
        }
    }
    async rpc(type, body, signal, timeoutMs = this.rpcTimeoutMs) {
        signal?.throwIfAborted();
        const socket = await this.ensureConnected(signal);
        signal?.throwIfAborted();
        const requestId = randomUUID();
        return await new Promise((resolve, reject) => {
            const onAbort = () => {
                const entry = this.pending.get(requestId);
                if (!entry)
                    return;
                clearTimeout(entry.timer);
                this.pending.delete(requestId);
                reject(new Error(`Paseo RPC ${type} aborted`));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                signal?.removeEventListener('abort', onAbort);
                reject(new Error(`Paseo RPC ${type} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref();
            this.pending.set(requestId, {
                timer,
                resolve: msg => { signal?.removeEventListener('abort', onAbort); resolve(msg); },
                reject: err => { signal?.removeEventListener('abort', onAbort); reject(err); },
            });
            if (signal?.aborted) {
                onAbort();
                return;
            }
            try {
                socket.send(JSON.stringify({ type: 'session', message: { type, requestId, ...body } }));
            }
            catch (error) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                signal?.removeEventListener('abort', onAbort);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }
    extractPayload(msg, context) {
        const error = rpcError(msg);
        if (error)
            throw new Error(`Paseo ${context}: ${error}`);
        return isRecord(msg.payload) ? msg.payload : msg;
    }
    async listProviders(signal) {
        const response = await this.rpc('get_providers_snapshot_request', {}, signal);
        const payload = this.extractPayload(response, 'get_providers_snapshot');
        const rawList = Array.isArray(payload.entries) ? payload.entries : [];
        const out = [];
        for (const item of rawList) {
            if (!isRecord(item))
                continue;
            const id = readString(item, 'id') ?? readString(item, 'provider');
            if (!id)
                continue;
            const available = item.status === 'ready' && item.enabled !== false;
            const rawModes = Array.isArray(item.modes) ? item.modes : [];
            const modes = rawModes.flatMap(mode => {
                if (typeof mode === 'string')
                    return [mode];
                if (isRecord(mode)) {
                    const mid = readString(mode, 'id');
                    return mid ? [mid] : [];
                }
                return [];
            });
            out.push({
                id,
                label: readString(item, 'label') ?? id,
                available,
                defaultMode: readString(item, 'defaultModeId'),
                modes,
            });
        }
        return out;
    }
    async listModels(provider, cwd, signal) {
        const response = await this.rpc('list_provider_models_request', { provider, ...(cwd ? { cwd } : {}) }, signal, 10_000);
        const payload = this.extractPayload(response, `list_provider_models(${provider})`);
        const rawList = Array.isArray(payload.models) ? payload.models : [];
        const out = [];
        for (const item of rawList) {
            if (!isRecord(item))
                continue;
            const id = readString(item, 'id');
            if (!id)
                continue;
            const name = readString(item, 'label') ?? readString(item, 'name') ?? readString(item, 'model') ?? id;
            const thinkingIds = [];
            if (Array.isArray(item.thinkingOptionIds)) {
                for (const opt of item.thinkingOptionIds) {
                    if (typeof opt === 'string' && opt.trim())
                        thinkingIds.push(opt.trim());
                }
            }
            else if (Array.isArray(item.thinkingOptions)) {
                for (const opt of item.thinkingOptions) {
                    if (isRecord(opt)) {
                        const oid = readString(opt, 'id');
                        if (oid)
                            thinkingIds.push(oid);
                    }
                }
            }
            const defaultThinking = readString(item, 'defaultThinkingOptionId');
            out.push({
                id,
                name,
                thinkingOptionIds: thinkingIds,
                defaultThinkingOptionId: defaultThinking,
                contextWindow: inferContextWindow(id),
            });
        }
        return out;
    }
    async ensureWorkspace(cwd, signal) {
        const cached = this.workspaceCache.get(cwd);
        if (cached)
            return cached;
        try {
            const listed = await this.rpc('fetch_workspaces_request', {}, signal, 10_000);
            const payload = isRecord(listed.payload) ? listed.payload : listed;
            const workspaces = Array.isArray(payload.entries) ? payload.entries : payload.workspaces;
            if (!Array.isArray(workspaces))
                return undefined;
            for (const item of workspaces) {
                if (!isRecord(item) || item.archivedAt || item.archivingAt)
                    continue;
                const wsPath = readString(item, 'workspaceDirectory') ?? readString(item, 'path') ?? readString(item, 'cwd');
                const wsId = readString(item, 'id') ?? readString(item, 'workspaceId');
                if (wsPath === cwd && wsId) {
                    this.workspaceCache.set(cwd, wsId);
                    return wsId;
                }
            }
        }
        catch {
            // Fall back to letting Paseo resolve by cwd if workspace listing is unavailable.
        }
        return undefined;
    }
    async createAgent(params, signal) {
        let workspaceId = params.workspaceId ?? await this.ensureWorkspace(params.cwd, signal);
        const config = {
            provider: params.provider,
            cwd: params.cwd,
            ...(params.model ? { model: params.model } : {}),
            ...(params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {}),
            ...(params.modeId ? { modeId: params.modeId } : {}),
            ...(params.title ? { title: params.title } : {}),
            ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
            ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
            ...(params.toolPolicy ? { toolPolicy: params.toolPolicy } : {}),
        };
        const create = (id) => this.rpc('create_agent_request', {
            config,
            ...(id ? { workspaceId: id } : {}),
            ...(params.initialPrompt !== undefined ? { initialPrompt: params.initialPrompt } : {}),
            ...(params.images?.length ? { images: params.images } : {}),
            ...(params.env ? { env: params.env } : {}),
        }, signal, 30_000);
        let response = await create(workspaceId);
        // Only this rejection confirms the daemon could not start an agent. A timeout may have started one.
        if (workspaceId && rpcError(response) === `Workspace ${workspaceId} not found`) {
            if (this.workspaceCache.get(params.cwd) === workspaceId)
                this.workspaceCache.delete(params.cwd);
            workspaceId = undefined;
            response = await create();
        }
        return this.readCreatedAgent(response, params, workspaceId, params.cwd);
    }
    async openAuxiliaryWorkspace() {
        await this.ensureConnected();
        if (!this.supportsAuxiliaryWorkspace) {
            throw new Error('DSH helpers require a Paseo daemon with projectless background workspaces, background agents and creation receipts');
        }
        // Paseo replays a durable receipt across processes. Archived managed directories leave a receipt behind.
        const deadline = AbortSignal.timeout(this.rpcTimeoutMs);
        for (;;) {
            const response = await this.rpc('workspace.create.request', {
                source: { kind: 'managed_directory' },
                title: 'DSH auxiliary',
                background: true,
                idempotencyKey: `dsh-agent-loop-paseo:auxiliary:v1:${this.auxiliaryGeneration}`,
            }, deadline);
            const payload = isRecord(response.payload) ? response.payload : response;
            // A fresh provisioning failure includes its creation record. Only advance past a missing prior receipt target.
            const error = rpcError(response);
            if (!payload.creation && (payload.errorCode === 'directory_not_found' || error === 'Previously created workspace no longer exists')) {
                this.auxiliaryGeneration++;
                continue;
            }
            const { workspace } = this.extractPayload(response, 'workspace.create');
            if (!isRecord(workspace) || workspace.background !== true || workspace.projectId !== null) {
                throw new Error('Paseo did not return a projectless background workspace for DSH helpers');
            }
            const id = readString(workspace, 'id');
            const cwd = readString(workspace, 'workspaceDirectory');
            if (!id || !cwd)
                throw new Error('Paseo auxiliary workspace is missing its ID or directory');
            return { id, cwd };
        }
    }
    async createAuxiliaryAgent(params, signal) {
        for (let attempt = 0;; attempt++) {
            signal?.throwIfAborted();
            // Canceling one stream must leave concurrent callers' workspace initialization intact.
            const pending = this.auxiliaryWorkspace ??= this.openAuxiliaryWorkspace();
            const workspace = await pending.catch(error => {
                if (this.auxiliaryWorkspace === pending)
                    this.auxiliaryWorkspace = undefined;
                throw error;
            });
            signal?.throwIfAborted();
            // Keep the response on cancellation so the stream's finally block can archive the agent.
            const response = await this.rpc('create_agent_request', {
                config: { ...params, cwd: workspace.cwd },
                workspaceId: workspace.id,
                background: true,
            });
            if (rpcError(response) === `Workspace ${workspace.id} not found`) {
                if (this.auxiliaryWorkspace === pending) {
                    this.auxiliaryWorkspace = undefined;
                    this.auxiliaryGeneration++;
                }
                if (attempt === 0)
                    continue;
            }
            return this.readCreatedAgent(response, params, workspace.id);
        }
    }
    readCreatedAgent(response, params, workspaceId, cacheCwd) {
        const { provider } = params;
        const payload = this.extractPayload(response, `create_agent(${provider})`);
        const agent = isRecord(payload.agent) ? payload.agent : payload;
        const id = readString(agent, 'id') ?? readString(payload, 'agentId');
        if (!id)
            throw new Error(`Paseo create_agent(${provider}) returned no agent ID`);
        const resolvedWsId = readString(agent, 'workspaceId') ?? readString(payload, 'workspaceId');
        if (resolvedWsId && cacheCwd)
            this.workspaceCache.set(cacheCwd, resolvedWsId);
        const caps = isRecord(agent.capabilities) ? agent.capabilities : undefined;
        return {
            id,
            provider: readString(agent, 'provider') ?? provider,
            model: readString(agent, 'model') ?? params.model,
            workspaceId: resolvedWsId ?? workspaceId,
            supportsAppendSystemPrompt: typeof caps?.supportsAppendSystemPrompt === 'boolean' ? caps.supportsAppendSystemPrompt : undefined,
        };
    }
    async sendMessage(agentId, text, behavior, signal, images) {
        const response = await this.rpc('send_agent_message_request', {
            agentId,
            text,
            activeTurnBehavior: behavior,
            messageId: randomUUID(),
            ...(images?.length ? { images } : {}),
        }, signal, 15_000);
        this.extractPayload(response, `send_agent_message(${agentId})`);
    }
    async cancelAgent(agentId, signal) {
        const response = await this.rpc('cancel_agent_request', { agentId }, signal, 10_000);
        this.extractPayload(response, `cancel_agent(${agentId})`);
    }
    async archiveAgent(agentId, signal) {
        const response = await this.rpc('archive_agent_request', { agentId }, signal, 10_000);
        this.extractPayload(response, `archive_agent(${agentId})`);
    }
    async setModel(agentId, modelId, signal) {
        const response = await this.rpc('set_agent_model_request', { agentId, modelId }, signal, 15_000);
        this.extractPayload(response, `set_agent_model(${agentId})`);
    }
    async setThinkingOption(agentId, thinkingOptionId, signal) {
        const response = await this.rpc('set_agent_thinking_request', { agentId, thinkingOptionId }, signal, 15_000);
        this.extractPayload(response, `set_agent_thinking(${agentId})`);
    }
    async respondPermission(agentId, requestId, allow, optionId, signal) {
        const response = await this.rpc('agent_permission_response', {
            agentId,
            requestId,
            response: allow
                ? { behavior: 'allow', ...(optionId ? { selectedActionId: optionId } : {}) }
                : { behavior: 'deny', ...(optionId ? { selectedActionId: optionId } : {}), message: 'Denied by user in DSH.' },
        }, signal, 10_000);
        this.extractPayload(response, `agent_permission_response(${agentId})`);
    }
    async subscribeAgent(agentId, listener) {
        let set = this.listeners.get(agentId);
        const needsSync = !set;
        if (!set) {
            set = new Set();
            this.listeners.set(agentId, set);
        }
        set.add(listener);
        if (needsSync) {
            try {
                await this.syncSubscriptions();
            }
            catch (error) {
                set.delete(listener);
                if (set.size === 0)
                    this.listeners.delete(agentId);
                throw error;
            }
        }
        return () => {
            const current = this.listeners.get(agentId);
            if (!current)
                return;
            current.delete(listener);
            if (current.size === 0) {
                this.listeners.delete(agentId);
                void this.syncSubscriptions().catch(() => undefined);
            }
        };
    }
    async syncSubscriptions() {
        const run = this.subscriptionSync.then(async () => {
            if (this.disposed)
                return;
            const agentIds = [...this.listeners.keys()];
            if (agentIds.length === 0) {
                await this.releaseSubscription('timeline');
                await this.releaseSubscription('events');
                return;
            }
            await this.releaseSubscription('timeline');
            const timelineResponse = await this.rpc('agent.timeline.set_subscription.request', { agentIds }, undefined, 10_000);
            this.timelineSubscriptionId = readString(this.extractPayload(timelineResponse, 'agent.timeline.set_subscription'), 'subscriptionId');
            if (!this.eventSubscriptionId) {
                const eventResponse = await this.rpc('session.events.set_subscription.request', {
                    events: ['agent_permission_request', 'agent_permission_resolved'],
                }, undefined, 10_000);
                this.eventSubscriptionId = readString(this.extractPayload(eventResponse, 'session.events.set_subscription'), 'subscriptionId');
            }
        });
        this.subscriptionSync = run.catch(() => undefined);
        await run;
    }
    async releaseSubscription(kind) {
        const id = kind === 'timeline' ? this.timelineSubscriptionId : this.eventSubscriptionId;
        if (!id)
            return;
        if (kind === 'timeline')
            this.timelineSubscriptionId = undefined;
        else
            this.eventSubscriptionId = undefined;
        try {
            const response = await this.rpc('subscription.release.request', { subscriptionId: id }, undefined, 10_000);
            this.extractPayload(response, `subscription.release(${kind})`);
        }
        catch {
            // A closed daemon connection already releases all source-owned subscriptions.
        }
    }
    async dispose() {
        this.disposed = true;
        this.listeners.clear();
        this.timelineSubscriptionId = undefined;
        this.eventSubscriptionId = undefined;
        for (const [id, entry] of this.pending) {
            clearTimeout(entry.timer);
            entry.reject(new Error('Paseo daemon client disposed'));
            this.pending.delete(id);
        }
        const socket = this.ws;
        this.ws = undefined;
        if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
            await new Promise(resolve => {
                socket.addEventListener('close', () => resolve(), { once: true });
                socket.close();
            });
        }
    }
}
//# sourceMappingURL=daemon-client.js.map