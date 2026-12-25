var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
/**
 * Paseo-backed concrete DSH agent-loop plugin replacing `@deepseek-ai/dsh-agent-loop` per profile.
 *
 * @module @winterhuan/dsh-agent-loop-paseo
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { modelSelectionProjectionDefinition, } from '@deepseek-ai/dsh-agent';
import { SessionPreparation } from '@deepseek-ai/dsh-session-store';
import { PaseoDaemonClient } from "./daemon-client.js";
import { inboxProjectionDefinition } from "./inbox.js";
import { PaseoLlmAdapter } from "./llm-adapter.js";
import { DshToolMcpBridge } from "./mcp-bridge.js";
import { PaseoAgent } from "./paseo-agent.js";
import { isRecord, readString } from "./protocol.js";
export { PaseoDaemonClient, parsePaseoPermissionNotification, readPaseoWebSocketText } from "./daemon-client.js";
export { DshToolMcpBridge } from "./mcp-bridge.js";
export { inboxProjectionDefinition, PaseoInbox } from "./inbox.js";
export { PaseoLlmAdapter } from "./llm-adapter.js";
export { PaseoAgent } from "./paseo-agent.js";
export * from "./protocol.js";
class FileBackedBindingStore {
    filePath;
    entries = new Map();
    constructor(filePath) {
        this.filePath = filePath;
        if (!filePath)
            return;
        try {
            const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
            if (!isRecord(parsed))
                return;
            for (const [key, value] of Object.entries(parsed)) {
                if (!isRecord(value))
                    continue;
                const paseoAgentId = readString(value, 'paseoAgentId');
                const provider = readString(value, 'provider');
                const model = readString(value, 'model');
                if (!paseoAgentId || !provider || !model)
                    continue;
                this.entries.set(key, {
                    paseoAgentId,
                    provider,
                    model,
                    thinkingOptionId: readString(value, 'thinkingOptionId'),
                    workspaceId: readString(value, 'workspaceId'),
                    supportsAppendSystemPrompt: typeof value.supportsAppendSystemPrompt === 'boolean' ? value.supportsAppendSystemPrompt : undefined,
                });
            }
        }
        catch {
            // Missing or unreadable binding file starts empty.
        }
    }
    get(sessionId) {
        return this.entries.get(sessionId);
    }
    set(sessionId, binding) {
        this.entries.set(sessionId, binding);
        this.flush();
    }
    delete(sessionId) {
        if (this.entries.delete(sessionId))
            this.flush();
    }
    flush() {
        if (!this.filePath)
            return;
        try {
            mkdirSync(dirname(this.filePath), { recursive: true });
            writeFileSync(this.filePath, JSON.stringify(Object.fromEntries(this.entries), null, 2) + '\n');
        }
        catch {
            // Best-effort persistence.
        }
    }
}
class FactoryOwnership {
    fiber;
    accepting = true;
    teardown = new AbortController();
    liveAgents = new Set();
    constructor(fiber) {
        this.fiber = fiber;
    }
    get signal() { return this.teardown.signal; }
    isActive() { return this.accepting && this.fiber.state < 3; }
    track(dispose) {
        this.liveAgents.add(dispose);
        return () => { this.liveAgents.delete(dispose); };
    }
    async dispose() {
        if (!this.accepting)
            return;
        this.accepting = false;
        this.teardown.abort(new Error('paseo agent loop is not active'));
        await Promise.allSettled([...this.liveAgents].map(fn => fn()));
    }
}
/**
 * Drop-in DSH agent-loop service backed by the local Paseo daemon.
 * Registers `modelSelection` and `inbox` projections, `ctx.agents.setFactory`, `paseo:<provider>` on `ctx.llm`,
 * and a shared loopback HTTP MCP server bridging scoped DSH tools into Paseo agents.
 */
export class PaseoAgentLoop extends Service {
    config;
    static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections', 'sessionData'];
    static Config = z.object({
        daemonUrl: z.union([z.string(), z.const(undefined)]),
        paseoHome: z.union([z.string(), z.const(undefined)]),
        defaultProvider: z.union([z.string(), z.const(undefined)]),
        defaultModel: z.union([z.string(), z.const(undefined)]),
        bindingsFile: z.union([z.string(), z.const(undefined)]),
        enableMcpBridge: z.boolean().default(true),
        rpcTimeoutMs: z.number().step(1).min(1000).max(600_000).default(30_000),
    });
    runtime;
    ownership;
    daemon;
    mcpBridge = new DshToolMcpBridge();
    llmAdapter;
    bindings;
    modelProjectionHandle;
    inboxProjectionHandle;
    adapterHandle;
    factory = {
        createAgent: (ownerCtx, options) => this.createAgent(ownerCtx, options),
        resume: (ownerCtx, options) => this.resume(ownerCtx, options),
        createFromData: (ownerCtx, data, options) => this.createFromData(ownerCtx, data, options),
    };
    constructor(ctx, config = {}) {
        super(ctx, 'paseoAgentLoop');
        this.config = config;
        this.runtime = { ctx };
        this.ownership = new FactoryOwnership(ctx.fiber);
        this.daemon = config.transport ?? new PaseoDaemonClient({
            url: config.daemonUrl,
            paseoHome: config.paseoHome,
            rpcTimeoutMs: config.rpcTimeoutMs,
        });
        this.llmAdapter = new PaseoLlmAdapter(this.daemon, {
            ...(config.defaultProvider && config.defaultModel
                ? { auxiliaryRoute: { provider: config.defaultProvider, model: config.defaultModel } }
                : {}),
        });
        this.bindings = new FileBackedBindingStore(config.bindingsFile);
    }
    async [Service.init]() {
        const ctx = this.runtime.ctx;
        ctx.effect(() => async () => {
            await this.ownership.dispose();
            await this.mcpBridge.dispose();
            if (!this.config.transport)
                await this.daemon.dispose();
        }, 'paseoAgentLoop.teardown()');
        this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition);
        this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition);
        ctx.effect(() => ctx.agents.setFactory(this.factory), 'paseoAgentLoop.setFactory()');
        ctx.systemPrompt.variable('provider', context => context.modelSelection?.provider ?? context.agent?.options.provider);
        ctx.systemPrompt.variable('model', context => context.modelSelection?.model ?? context.agent?.options.model);
        const routes = await this.llmAdapter.refreshProviders().catch(() => []);
        if (routes.length > 0) {
            const handle = ctx.llm.registerAdapter([...routes], this.llmAdapter);
            this.adapterHandle = handle;
            ctx.effect(() => () => { handle(); }, 'paseoAgentLoop.llmAdapter()');
        }
    }
    /** Re-query live Paseo providers and atomically update the `paseo:<provider>` routes on `ctx.llm`.
     * @param signal - optional cancellation signal for provider discovery.
     * @returns the refreshed DSH provider routes.
     */
    async refreshCatalog(signal) {
        const routes = await this.llmAdapter.refreshProviders(signal);
        if (this.adapterHandle) {
            this.adapterHandle.replace([...routes]);
        }
        else if (routes.length > 0) {
            const handle = this.runtime.ctx.llm.registerAdapter([...routes], this.llmAdapter);
            this.adapterHandle = handle;
            this.runtime.ctx.effect(() => () => { handle(); }, 'paseoAgentLoop.llmAdapter()');
        }
        return routes;
    }
    /** Explicitly archive the Paseo agent bound to a deleted DSH session.
     * @param sessionId - DSH session whose remote binding should be removed.
     * @param signal - optional cancellation signal for the archive request.
     */
    async archiveSessionBinding(sessionId, signal) {
        const binding = this.bindings.get(sessionId);
        if (!binding)
            return;
        this.bindings.delete(sessionId);
        await this.daemon.archiveAgent(binding.paseoAgentId, signal);
    }
    async createAgent(ownerCtx, options) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const data = await this.runtime.ctx.sessionData.create(options.sessionId, options.meta ? { ...options.meta } : undefined, {
                ...(options.seed !== undefined ? { seed: options.seed } : {}),
                ...(options.inheritedEventCount !== undefined ? { inheritedEventCount: options.inheritedEventCount } : {}),
                ...(options.parentSource !== undefined ? { parentSource: options.parentSource } : {}),
            });
            let session;
            try {
                session = this.runtime.ctx.sessions.prepare(data, { mode: 'create' });
            }
            catch (error) {
                await data.close().catch(() => undefined);
                throw error;
            }
            const preparation = __addDisposableResource(env_1, SessionPreparation.create(session), false);
            return this.initializeAgent(ownerCtx, {
                session: preparation.session,
                data,
                agentOptions: options.agentOptions ?? {},
                setup: options.setup,
                signal: options.signal,
                source: 'startup',
            });
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            __disposeResources(env_1);
        }
    }
    async createFromData(ownerCtx, data, options) {
        const env_2 = { stack: [], error: void 0, hasError: false };
        try {
            let session;
            try {
                session = this.runtime.ctx.sessions.prepare(data, { mode: options.mode });
                if (options.mode === 'restore' && options.signal?.aborted !== true)
                    await data.flush();
            }
            catch (error) {
                await data.close().catch(() => undefined);
                throw error;
            }
            const preparation = __addDisposableResource(env_2, SessionPreparation.create(session), false);
            return this.initializeAgent(ownerCtx, {
                session: preparation.session,
                data,
                agentOptions: options.agentOptions ?? {},
                setup: options.setup,
                signal: options.signal,
                source: options.mode === 'create' ? 'startup' : 'resume',
            });
        }
        catch (e_2) {
            env_2.error = e_2;
            env_2.hasError = true;
        }
        finally {
            __disposeResources(env_2);
        }
    }
    async resume(ownerCtx, options) {
        const env_3 = { stack: [], error: void 0, hasError: false };
        try {
            if (this.runtime.ctx.get('sessionPersistence') === undefined) {
                throw new Error('cannot resume: session persistence is not configured');
            }
            const data = await this.runtime.ctx.sessionData.open(options.resumeSessionId, {
                mode: 'write',
                ...(options.signal ? { signal: options.signal } : {}),
            });
            let session;
            try {
                session = this.runtime.ctx.sessions.prepare(data, { mode: 'restore' });
                if (options.signal?.aborted !== true)
                    await data.flush();
            }
            catch (error) {
                await data.close().catch(() => undefined);
                throw error;
            }
            const preparation = __addDisposableResource(env_3, SessionPreparation.create(session), false);
            return this.initializeAgent(ownerCtx, {
                session: preparation.session,
                data,
                agentOptions: options.agentOptions ?? {},
                setup: options.setup,
                signal: options.signal,
                source: 'resume',
            });
        }
        catch (e_3) {
            env_3.error = e_3;
            env_3.hasError = true;
        }
        finally {
            __disposeResources(env_3);
        }
    }
    async initializeAgent(ownerCtx, options) {
        const { session, data, agentOptions, setup, signal: callerSignal, source } = options;
        const id = session.id;
        const loopCtx = this.runtime.ctx;
        const abort = new AbortController();
        const onCallerAbort = () => abort.abort(callerSignal?.reason ?? new Error(`agent "${id}" creation aborted`));
        const onFactoryTeardown = () => abort.abort(this.ownership.signal.reason);
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
        this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true });
        let machine;
        let detachSession;
        let detachAgent;
        let disposing;
        let ready = false;
        const teardown = () => (disposing ??= (async () => {
            abort.abort(new Error(`agent "${id}" lifecycle disposed`));
            callerSignal?.removeEventListener('abort', onCallerAbort);
            this.ownership.signal.removeEventListener('abort', onFactoryTeardown);
            try {
                if (machine) {
                    machine.cancel({ kind: 'disposed' }, { keepInbox: !ready });
                    await machine.whenIdle();
                    machine.cleanupLocalResources();
                    await machine.scope.dispose();
                }
            }
            finally {
                await data.close().catch(() => undefined);
                detachAgent?.();
                detachSession?.();
                untrack();
            }
        })());
        let unfollowOwner;
        const dispose = async () => {
            try {
                await teardown();
            }
            finally {
                await unfollowOwner?.();
            }
        };
        const untrack = this.ownership.track(dispose);
        try {
            ownerCtx.fiber.assertActive();
            if (!this.ownership.isActive())
                throw new Error('paseo agent loop is not active');
            callerSignal?.throwIfAborted();
            const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn;
            const projections = {
                modelSelection: this.modelProjectionHandle.readerFor(session),
                inbox: this.inboxProjectionHandle.readerFor(session),
            };
            const daemon = this.daemon;
            const mcpBridge = this.mcpBridge;
            const llmAdapter = this.llmAdapter;
            const bindings = this.bindings;
            const defaults = {
                defaultProvider: this.config.defaultProvider,
                defaultModel: this.config.defaultModel,
                enableMcpBridge: this.config.enableMcpBridge !== false,
            };
            unfollowOwner = ownerCtx.effect(function* () {
                machine = new PaseoAgent(loopCtx, id, agentOptions, session, projections, lastTurn, abort.signal, daemon, mcpBridge, llmAdapter, bindings, defaults);
                yield () => teardown();
            }, `paseoAgentLoop.lifecycle(${id})`);
            if (!machine)
                throw new Error(`agent "${id}" failed to initialize`);
            const agent = machine;
            const liveMachine = machine;
            return await liveMachine.runMaintenance(async () => {
                await data.flush();
                detachSession = liveMachine.ctx.sessions.enter(session);
                liveMachine.ctx.sessions.announce(session);
                liveMachine.inbox.restoreInterrupted();
                const setupCommit = await setup?.(liveMachine.ctx, agent);
                setupCommit?.commit();
                detachAgent = loopCtx.agents.enter(agent);
                await loopCtx.agents.announce(agent, source, abort.signal);
                ready = true;
                callerSignal?.removeEventListener('abort', onCallerAbort);
                return { agent, dispose };
            });
        }
        catch (error) {
            await dispose().catch(() => undefined);
            throw error;
        }
    }
}
export default PaseoAgentLoop;
//# sourceMappingURL=index.js.map