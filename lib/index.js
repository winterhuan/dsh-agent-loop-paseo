import { createRequire } from "node:module";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { AgentModel, agentEvents, assembleContextFor, modelSelectionProjectionDefinition } from "@deepseek-ai/dsh-agent";
import { SessionPreparation } from "@deepseek-ai/dsh-session-store";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isJsonValue } from "@deepseek-ai/dsh-util-values";
import { z as z$1 } from "zod";
import { brandString } from "@deepseek-ai/dsh-brand";
import { AssistantStreamAccumulator, BlockAssembler, LlmAdapter, LlmError, createAssistantMessage, createToolResultMessage, errorChain } from "@deepseek-ai/dsh-llm";
import { createServer } from "node:http";
// lib/types/protocol.js
/** Wire shapes, route helpers, and model metadata defaults for the Paseo daemon bridge. */
/** Provider route prefix registered on DSH `ctx.llm` for Paseo-hosted providers. */
const PASEO_PROVIDER_PREFIX = "paseo:";
/** Strip the `paseo:` prefix from a DSH provider route, returning `undefined` for non-Paseo routes.
* @param route - DSH provider route to parse.
* @returns the bare Paseo provider ID, or `undefined` for another route.
*/
function parsePaseoProvider(route) {
	if (!route.startsWith("paseo:")) return void 0;
	return route.slice(6).trim() || void 0;
}
/** Format a bare Paseo provider ID as a DSH provider route (`paseo:<provider>`).
* @param provider - bare or already formatted provider ID.
* @returns the normalized `paseo:<provider>` route.
*/
function formatPaseoProvider(provider) {
	return provider.startsWith("paseo:") ? provider : `${PASEO_PROVIDER_PREFIX}${provider}`;
}
/**
* Parse the permission request payload emitted by the Paseo daemon.
* @param raw - Untrusted daemon permission payload.
* @returns The normalized permission request, or `undefined` when required fields are absent.
*/
function parsePaseoPermissionRequest(raw) {
	if (!isRecord(raw)) return void 0;
	const requestId = readString(raw, "requestId") ?? readString(raw, "id");
	if (!requestId) return void 0;
	const rawOptions = Array.isArray(raw.actions) ? raw.actions : [];
	const options = [];
	for (const entry of rawOptions) {
		if (!isRecord(entry)) continue;
		const id = readString(entry, "id");
		const label = readString(entry, "label");
		const behavior = entry.behavior;
		if (!id || !label || behavior !== "allow" && behavior !== "deny") continue;
		options.push({
			id,
			label,
			behavior
		});
	}
	return {
		requestId,
		title: readString(raw, "title"),
		description: readString(raw, "description") ?? readString(raw, "message"),
		toolName: readString(raw, "toolName") ?? readString(raw, "name"),
		...options.length > 0 ? { options } : {}
	};
}
/** Estimate a conservative context window when Paseo's model catalog omits one.
* @param modelId - Paseo model identifier.
* @returns the estimated context window in tokens.
*/
function inferContextWindow(modelId) {
	const lower = modelId.toLowerCase();
	if (lower.includes("gemini")) return 1e6;
	if (lower.includes("deepseek")) return 256e3;
	if (lower.includes("gpt-6") || lower.includes("gpt-5")) return 258400;
	if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet")) return 2e5;
	return 2e5;
}
/** Choose a safe default operational mode for a Paseo provider so MCP tools can run without deadlocking.
* @param provider - bare Paseo provider ID.
* @param availableModes - modes advertised by the provider, when known.
* @returns a compatible mode ID, or `undefined` when Paseo should choose.
*/
function defaultModeForProvider(provider, availableModes) {
	if (provider.startsWith("codebuddy") || provider === "claude" || provider === "anyrouter-claude") {
		if (availableModes?.includes("default")) return "default";
		if (availableModes?.includes("auto")) return "auto";
	}
	if (provider.startsWith("codex")) {
		if (!availableModes?.length || availableModes.includes("auto")) return "auto";
	}
}
/** Determine whether Paseo should receive the DSH MCP approval policy for a provider.
* @param provider - bare Paseo provider ID.
* @returns whether the bridge should send its strict MCP policy.
*/
function supportsStrictMcpToolPolicy(provider) {
	return provider.length > 0;
}
/** Return true when `value` is a non-null plain object record.
* @param value - unknown value to inspect.
* @returns whether the value is a record with string keys.
*/
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Read a trimmed non-empty string property from an object record.
* @param record - object whose property should be read.
* @param key - property name.
* @returns the trimmed string, or `undefined` when absent or blank.
*/
function readString(record, key) {
	const value = record[key];
	return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
/** Read a finite numeric property from an object record.
* @param record - object whose property should be read.
* @param key - property name.
* @returns the finite number, or `undefined` when absent or invalid.
*/
function readNumber(record, key) {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
/** Parse one raw Paseo `agent_stream` event object into a typed {@link PaseoStreamEvent}.
* @param raw - untyped daemon event payload.
* @returns a normalized stream event, or `undefined` for unsupported payloads.
*/
function parsePaseoStreamEvent(raw) {
	if (!isRecord(raw)) return void 0;
	const type = readString(raw, "type");
	if (!type) return void 0;
	if (type === "turn_started") return {
		type: "turn_started",
		turnId: readString(raw, "turnId")
	};
	if (type === "turn_completed") {
		const rawUsage = isRecord(raw.usage) ? raw.usage : void 0;
		const usage = rawUsage ? {
			inputTokens: readNumber(rawUsage, "inputTokens"),
			cachedInputTokens: readNumber(rawUsage, "cachedInputTokens"),
			outputTokens: readNumber(rawUsage, "outputTokens"),
			contextWindowMaxTokens: readNumber(rawUsage, "contextWindowMaxTokens"),
			contextWindowUsedTokens: readNumber(rawUsage, "contextWindowUsedTokens")
		} : void 0;
		return {
			type: "turn_completed",
			turnId: readString(raw, "turnId"),
			usage
		};
	}
	if (type === "turn_failed") return {
		type: "turn_failed",
		turnId: readString(raw, "turnId"),
		error: readString(raw, "error") ?? readString(raw, "message") ?? "Paseo turn failed"
	};
	if (type === "turn_canceled") return {
		type: "turn_canceled",
		turnId: readString(raw, "turnId"),
		reason: readString(raw, "reason")
	};
	if (type === "permission_requested") {
		const request = parsePaseoPermissionRequest(isRecord(raw.request) ? raw.request : raw);
		if (!request) return void 0;
		return {
			type: "permission_requested",
			request
		};
	}
	if (type === "timeline" && isRecord(raw.item)) {
		const item = raw.item;
		const itemType = readString(item, "type");
		if (itemType === "assistant_message" && typeof item.text === "string" && item.text.length > 0) return {
			type: "assistant_delta",
			text: item.text,
			messageId: readString(item, "messageId")
		};
		if (itemType === "reasoning" && typeof item.text === "string" && item.text.length > 0) return {
			type: "reasoning_delta",
			text: item.text
		};
		if (itemType === "tool_call") {
			const callId = readString(item, "callId");
			const name = readString(item, "name");
			if (!callId || !name) return void 0;
			return {
				type: "tool_call",
				callId,
				name,
				status: readString(item, "status"),
				detail: isRecord(item.detail) ? item.detail : void 0,
				error: typeof item.error === "string" ? item.error : null
			};
		}
	}
}
// lib/types/daemon-client.js
/** Persistent WebSocket RPC client for the local Paseo daemon (`~/.paseo/paseo.pid`). */
function rpcError(msg) {
	return readString(isRecord(msg.payload) ? msg.payload : msg, "error") ?? readString(msg, "error");
}
/**
* Normalize a daemon-level permission notification into the stream event consumed by the agent loop.
* @param raw - Untrusted daemon notification payload.
* @returns The target agent and normalized permission event, or `undefined` for unrelated payloads.
*/
function parsePaseoPermissionNotification(raw) {
	if (!isRecord(raw) || raw.type !== "agent_permission_request" || !isRecord(raw.payload)) return void 0;
	const agentId = readString(raw.payload, "agentId");
	const request = parsePaseoPermissionRequest(raw.payload.request);
	if (!agentId || !request) return void 0;
	return {
		agentId,
		event: {
			type: "permission_requested",
			request
		}
	};
}
/**
* Decode text and binary WebSocket message payloads emitted by different Node WebSocket runtimes.
* @param data - WebSocket message data supplied by the runtime.
* @returns Decoded UTF-8 text, or `undefined` when the payload is unsupported.
*/
async function readPaseoWebSocketText(data) {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
	if (ArrayBuffer.isView(data)) return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	if (isRecord(data)) {
		const text = Reflect.get(data, "text");
		if (typeof text === "function") {
			const value = await text.call(data);
			return typeof value === "string" ? value : void 0;
		}
	}
}
function resolveDaemonWsUrl(options) {
	if (options.url) return options.url;
	const home = options.paseoHome ?? join(homedir(), ".paseo");
	const raw = readFileSync(join(home, "paseo.pid"), "utf8");
	const parsed = JSON.parse(raw);
	if (!isRecord(parsed) || typeof parsed.listen !== "string" || !parsed.listen.trim()) throw new Error(`Invalid Paseo PID file at ${join(home, "paseo.pid")}`);
	const listen = parsed.listen.trim();
	return listen.startsWith("ws://") || listen.startsWith("wss://") ? listen : `ws://${listen}/ws`;
}
/** Direct WebSocket client talking to Paseo's local daemon without spawning CLI subprocesses. */
var PaseoDaemonClient = class {
	options;
	rpcTimeoutMs;
	ws;
	connecting;
	disposed = false;
	pending = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Map();
	workspaceCache = /* @__PURE__ */ new Map();
	supportsAuxiliaryWorkspace = false;
	auxiliaryWorkspace;
	auxiliaryGeneration = 0;
	timelineSubscriptionId;
	eventSubscriptionId;
	subscriptionSync = Promise.resolve();
	constructor(options = {}) {
		this.options = options;
		this.rpcTimeoutMs = options.rpcTimeoutMs ?? 3e4;
	}
	async ensureConnected(signal) {
		if (this.disposed) throw new Error("Paseo daemon client has been disposed");
		signal?.throwIfAborted();
		if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws;
		if (this.connecting) return this.connecting;
		const job = new Promise((resolve, reject) => {
			let url;
			try {
				url = resolveDaemonWsUrl(this.options);
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
				return;
			}
			const socket = new WebSocket(url);
			let settled = false;
			const handshakeTimer = setTimeout(() => {
				if (settled) return;
				settled = true;
				socket.close();
				reject(/* @__PURE__ */ new Error(`Timed out connecting to Paseo daemon at ${url}`));
			}, 1e4);
			handshakeTimer.unref();
			const fail = (error) => {
				clearTimeout(handshakeTimer);
				if (!settled) {
					settled = true;
					reject(error);
				}
			};
			socket.addEventListener("open", () => {
				socket.send(JSON.stringify({
					type: "hello",
					clientId: `dsh-agent-loop-${randomUUID()}`,
					clientType: "cli",
					protocolVersion: 1,
					capabilities: {
						all_providers: true,
						selective_agent_timeline: true,
						projectless_workspaces: true
					}
				}));
			});
			socket.addEventListener("message", async (event) => {
				const text = await readPaseoWebSocketText(event.data);
				if (text === void 0) return;
				let parsed;
				try {
					parsed = JSON.parse(text);
				} catch {
					return;
				}
				if (!isRecord(parsed) || parsed.type !== "session" || !isRecord(parsed.message)) return;
				const msg = parsed.message;
				const payload = isRecord(msg.payload) ? msg.payload : void 0;
				if (msg.type === "hello.rejected") {
					fail(/* @__PURE__ */ new Error("Paseo daemon rejected the local connection"));
					socket.close();
					return;
				}
				if (msg.type === "status" && payload?.status === "server_info") {
					if (!settled) {
						const features = payload.features;
						this.supportsAuxiliaryWorkspace = isRecord(features) && features.projectlessWorkspaces === true && features.backgroundWorkspaces === true && features.backgroundAgents === true && features.workspaceRequestReceipts === true;
						settled = true;
						clearTimeout(handshakeTimer);
						this.ws = socket;
						resolve(socket);
					}
					return;
				}
				if (msg.type === "agent_permission_request") {
					const notification = parsePaseoPermissionNotification(msg);
					if (notification) this.emitAgentEvent(notification.agentId, notification.event);
					return;
				}
				const reqId = readString(msg, "requestId") ?? (payload ? readString(payload, "requestId") : void 0);
				if (reqId && this.pending.has(reqId)) {
					const entry = this.pending.get(reqId);
					this.pending.delete(reqId);
					clearTimeout(entry.timer);
					entry.resolve(msg);
					return;
				}
				if (msg.type === "agent_stream" && payload) {
					const agentId = readString(payload, "agentId");
					if (!agentId) return;
					const streamEvent = parsePaseoStreamEvent(payload.event);
					if (!streamEvent) return;
					this.emitAgentEvent(agentId, streamEvent);
				}
			});
			socket.addEventListener("error", () => {
				fail(/* @__PURE__ */ new Error(`WebSocket error connecting to Paseo daemon at ${url}`));
			});
			socket.addEventListener("close", (closeEvent) => {
				if (this.ws === socket) {
					this.ws = void 0;
					this.auxiliaryWorkspace = void 0;
					this.auxiliaryGeneration = 0;
				}
				this.timelineSubscriptionId = void 0;
				this.eventSubscriptionId = void 0;
				fail(/* @__PURE__ */ new Error(`Paseo daemon closed connection (${closeEvent.code}: ${closeEvent.reason || "closed"})`));
				for (const [id, entry] of this.pending) {
					clearTimeout(entry.timer);
					entry.reject(/* @__PURE__ */ new Error("Paseo daemon connection closed before RPC completed"));
					this.pending.delete(id);
				}
				if (!this.disposed) for (const subscribers of this.listeners.values()) for (const listener of subscribers) listener({
					type: "connection_lost",
					error: "Paseo daemon connection closed"
				});
			});
		});
		this.connecting = job;
		try {
			return await job;
		} finally {
			if (this.connecting === job) this.connecting = void 0;
		}
	}
	emitAgentEvent(agentId, event) {
		const subs = this.listeners.get(agentId);
		if (!subs || subs.size === 0) return;
		for (const listener of [...subs]) try {
			listener(event);
		} catch {}
	}
	async rpc(type, body, signal, timeoutMs = this.rpcTimeoutMs) {
		signal?.throwIfAborted();
		const socket = await this.ensureConnected(signal);
		signal?.throwIfAborted();
		const requestId = randomUUID();
		return await new Promise((resolve, reject) => {
			const onAbort = () => {
				const entry = this.pending.get(requestId);
				if (!entry) return;
				clearTimeout(entry.timer);
				this.pending.delete(requestId);
				reject(/* @__PURE__ */ new Error(`Paseo RPC ${type} aborted`));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => {
				this.pending.delete(requestId);
				signal?.removeEventListener("abort", onAbort);
				reject(/* @__PURE__ */ new Error(`Paseo RPC ${type} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			timer.unref();
			this.pending.set(requestId, {
				timer,
				resolve: (msg) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(msg);
				},
				reject: (err) => {
					signal?.removeEventListener("abort", onAbort);
					reject(err);
				}
			});
			if (signal?.aborted) {
				onAbort();
				return;
			}
			try {
				socket.send(JSON.stringify({
					type: "session",
					message: {
						type,
						requestId,
						...body
					}
				}));
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(requestId);
				signal?.removeEventListener("abort", onAbort);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}
	extractPayload(msg, context) {
		const error = rpcError(msg);
		if (error) throw new Error(`Paseo ${context}: ${error}`);
		return isRecord(msg.payload) ? msg.payload : msg;
	}
	async listProviders(signal) {
		const response = await this.rpc("get_providers_snapshot_request", {}, signal);
		const payload = this.extractPayload(response, "get_providers_snapshot");
		const rawList = Array.isArray(payload.entries) ? payload.entries : [];
		const out = [];
		for (const item of rawList) {
			if (!isRecord(item)) continue;
			const id = readString(item, "id") ?? readString(item, "provider");
			if (!id) continue;
			const available = item.status === "ready" && item.enabled !== false;
			const modes = (Array.isArray(item.modes) ? item.modes : []).flatMap((mode) => {
				if (typeof mode === "string") return [mode];
				if (isRecord(mode)) {
					const mid = readString(mode, "id");
					return mid ? [mid] : [];
				}
				return [];
			});
			out.push({
				id,
				label: readString(item, "label") ?? id,
				available,
				defaultMode: readString(item, "defaultModeId"),
				modes
			});
		}
		return out;
	}
	async listModels(provider, cwd, signal) {
		const response = await this.rpc("list_provider_models_request", {
			provider,
			...cwd ? { cwd } : {}
		}, signal, 1e4);
		const payload = this.extractPayload(response, `list_provider_models(${provider})`);
		const rawList = Array.isArray(payload.models) ? payload.models : [];
		const out = [];
		for (const item of rawList) {
			if (!isRecord(item)) continue;
			const id = readString(item, "id");
			if (!id) continue;
			const name = readString(item, "label") ?? readString(item, "name") ?? readString(item, "model") ?? id;
			const thinkingIds = [];
			if (Array.isArray(item.thinkingOptionIds)) {
				for (const opt of item.thinkingOptionIds) if (typeof opt === "string" && opt.trim()) thinkingIds.push(opt.trim());
			} else if (Array.isArray(item.thinkingOptions)) {
				for (const opt of item.thinkingOptions) if (isRecord(opt)) {
					const oid = readString(opt, "id");
					if (oid) thinkingIds.push(oid);
				}
			}
			const defaultThinking = readString(item, "defaultThinkingOptionId");
			out.push({
				id,
				name,
				thinkingOptionIds: thinkingIds,
				defaultThinkingOptionId: defaultThinking,
				contextWindow: inferContextWindow(id)
			});
		}
		return out;
	}
	async ensureWorkspace(cwd, signal) {
		const cached = this.workspaceCache.get(cwd);
		if (cached) return cached;
		try {
			const listed = await this.rpc("fetch_workspaces_request", {}, signal, 1e4);
			const payload = isRecord(listed.payload) ? listed.payload : listed;
			const workspaces = Array.isArray(payload.entries) ? payload.entries : payload.workspaces;
			if (!Array.isArray(workspaces)) return void 0;
			for (const item of workspaces) {
				if (!isRecord(item) || item.archivedAt || item.archivingAt) continue;
				const wsPath = readString(item, "workspaceDirectory") ?? readString(item, "path") ?? readString(item, "cwd");
				const wsId = readString(item, "id") ?? readString(item, "workspaceId");
				if (wsPath === cwd && wsId) {
					this.workspaceCache.set(cwd, wsId);
					return wsId;
				}
			}
		} catch {}
	}
	async createAgent(params, signal) {
		let workspaceId = params.workspaceId ?? await this.ensureWorkspace(params.cwd, signal);
		const config = {
			provider: params.provider,
			cwd: params.cwd,
			...params.model ? { model: params.model } : {},
			...params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {},
			...params.modeId ? { modeId: params.modeId } : {},
			...params.title ? { title: params.title } : {},
			...params.systemPrompt ? { systemPrompt: params.systemPrompt } : {},
			...params.mcpServers ? { mcpServers: params.mcpServers } : {},
			...params.toolPolicy ? { toolPolicy: params.toolPolicy } : {}
		};
		const create = (id) => this.rpc("create_agent_request", {
			config,
			...id ? { workspaceId: id } : {},
			...params.initialPrompt !== void 0 ? { initialPrompt: params.initialPrompt } : {},
			...params.images?.length ? { images: params.images } : {},
			...params.env ? { env: params.env } : {}
		}, signal, 3e4);
		let response = await create(workspaceId);
		if (workspaceId && rpcError(response) === `Workspace ${workspaceId} not found`) {
			if (this.workspaceCache.get(params.cwd) === workspaceId) this.workspaceCache.delete(params.cwd);
			workspaceId = void 0;
			response = await create();
		}
		return this.readCreatedAgent(response, params, workspaceId, params.cwd);
	}
	async openAuxiliaryWorkspace() {
		await this.ensureConnected();
		if (!this.supportsAuxiliaryWorkspace) throw new Error("DSH helpers require a Paseo daemon with projectless background workspaces, background agents and creation receipts");
		const deadline = AbortSignal.timeout(this.rpcTimeoutMs);
		for (;;) {
			const response = await this.rpc("workspace.create.request", {
				source: { kind: "managed_directory" },
				title: "DSH auxiliary",
				background: true,
				idempotencyKey: `dsh-agent-loop-paseo:auxiliary:v1:${this.auxiliaryGeneration}`
			}, deadline);
			const payload = isRecord(response.payload) ? response.payload : response;
			const error = rpcError(response);
			if (!payload.creation && (payload.errorCode === "directory_not_found" || error === "Previously created workspace no longer exists")) {
				this.auxiliaryGeneration++;
				continue;
			}
			const { workspace } = this.extractPayload(response, "workspace.create");
			if (!isRecord(workspace) || workspace.background !== true || workspace.projectId !== null) throw new Error("Paseo did not return a projectless background workspace for DSH helpers");
			const id = readString(workspace, "id");
			const cwd = readString(workspace, "workspaceDirectory");
			if (!id || !cwd) throw new Error("Paseo auxiliary workspace is missing its ID or directory");
			return {
				id,
				cwd
			};
		}
	}
	async createAuxiliaryAgent(params, signal) {
		for (let attempt = 0;; attempt++) {
			signal?.throwIfAborted();
			const pending = this.auxiliaryWorkspace ??= this.openAuxiliaryWorkspace();
			const workspace = await pending.catch((error) => {
				if (this.auxiliaryWorkspace === pending) this.auxiliaryWorkspace = void 0;
				throw error;
			});
			signal?.throwIfAborted();
			const response = await this.rpc("create_agent_request", {
				config: {
					...params,
					cwd: workspace.cwd
				},
				workspaceId: workspace.id,
				background: true
			});
			if (rpcError(response) === `Workspace ${workspace.id} not found`) {
				if (this.auxiliaryWorkspace === pending) {
					this.auxiliaryWorkspace = void 0;
					this.auxiliaryGeneration++;
				}
				if (attempt === 0) continue;
			}
			return this.readCreatedAgent(response, params, workspace.id);
		}
	}
	readCreatedAgent(response, params, workspaceId, cacheCwd) {
		const { provider } = params;
		const payload = this.extractPayload(response, `create_agent(${provider})`);
		const agent = isRecord(payload.agent) ? payload.agent : payload;
		const id = readString(agent, "id") ?? readString(payload, "agentId");
		if (!id) throw new Error(`Paseo create_agent(${provider}) returned no agent ID`);
		const resolvedWsId = readString(agent, "workspaceId") ?? readString(payload, "workspaceId");
		if (resolvedWsId && cacheCwd) this.workspaceCache.set(cacheCwd, resolvedWsId);
		const caps = isRecord(agent.capabilities) ? agent.capabilities : void 0;
		return {
			id,
			provider: readString(agent, "provider") ?? provider,
			model: readString(agent, "model") ?? params.model,
			workspaceId: resolvedWsId ?? workspaceId,
			supportsAppendSystemPrompt: typeof caps?.supportsAppendSystemPrompt === "boolean" ? caps.supportsAppendSystemPrompt : void 0
		};
	}
	async sendMessage(agentId, text, behavior, signal, images) {
		const response = await this.rpc("send_agent_message_request", {
			agentId,
			text,
			activeTurnBehavior: behavior,
			messageId: randomUUID(),
			...images?.length ? { images } : {}
		}, signal, 15e3);
		this.extractPayload(response, `send_agent_message(${agentId})`);
	}
	async cancelAgent(agentId, signal) {
		const response = await this.rpc("cancel_agent_request", { agentId }, signal, 1e4);
		this.extractPayload(response, `cancel_agent(${agentId})`);
	}
	async archiveAgent(agentId, signal) {
		const response = await this.rpc("archive_agent_request", { agentId }, signal, 1e4);
		this.extractPayload(response, `archive_agent(${agentId})`);
	}
	async setModel(agentId, modelId, signal) {
		const response = await this.rpc("set_agent_model_request", {
			agentId,
			modelId
		}, signal, 15e3);
		this.extractPayload(response, `set_agent_model(${agentId})`);
	}
	async setThinkingOption(agentId, thinkingOptionId, signal) {
		const response = await this.rpc("set_agent_thinking_request", {
			agentId,
			thinkingOptionId
		}, signal, 15e3);
		this.extractPayload(response, `set_agent_thinking(${agentId})`);
	}
	async respondPermission(agentId, requestId, allow, optionId, signal) {
		const response = await this.rpc("agent_permission_response", {
			agentId,
			requestId,
			response: allow ? {
				behavior: "allow",
				...optionId ? { selectedActionId: optionId } : {}
			} : {
				behavior: "deny",
				...optionId ? { selectedActionId: optionId } : {},
				message: "Denied by user in DSH."
			}
		}, signal, 1e4);
		this.extractPayload(response, `agent_permission_response(${agentId})`);
	}
	async subscribeAgent(agentId, listener) {
		let set = this.listeners.get(agentId);
		const needsSync = !set;
		if (!set) {
			set = /* @__PURE__ */ new Set();
			this.listeners.set(agentId, set);
		}
		set.add(listener);
		if (needsSync) try {
			await this.syncSubscriptions();
		} catch (error) {
			set.delete(listener);
			if (set.size === 0) this.listeners.delete(agentId);
			throw error;
		}
		return () => {
			const current = this.listeners.get(agentId);
			if (!current) return;
			current.delete(listener);
			if (current.size === 0) {
				this.listeners.delete(agentId);
				this.syncSubscriptions().catch(() => void 0);
			}
		};
	}
	async syncSubscriptions() {
		const run = this.subscriptionSync.then(async () => {
			if (this.disposed) return;
			const agentIds = [...this.listeners.keys()];
			if (agentIds.length === 0) {
				await this.releaseSubscription("timeline");
				await this.releaseSubscription("events");
				return;
			}
			await this.releaseSubscription("timeline");
			const timelineResponse = await this.rpc("agent.timeline.set_subscription.request", { agentIds }, void 0, 1e4);
			this.timelineSubscriptionId = readString(this.extractPayload(timelineResponse, "agent.timeline.set_subscription"), "subscriptionId");
			if (!this.eventSubscriptionId) {
				const eventResponse = await this.rpc("session.events.set_subscription.request", { events: ["agent_permission_request", "agent_permission_resolved"] }, void 0, 1e4);
				this.eventSubscriptionId = readString(this.extractPayload(eventResponse, "session.events.set_subscription"), "subscriptionId");
			}
		});
		this.subscriptionSync = run.catch(() => void 0);
		await run;
	}
	async releaseSubscription(kind) {
		const id = kind === "timeline" ? this.timelineSubscriptionId : this.eventSubscriptionId;
		if (!id) return;
		if (kind === "timeline") this.timelineSubscriptionId = void 0;
		else this.eventSubscriptionId = void 0;
		try {
			const response = await this.rpc("subscription.release.request", { subscriptionId: id }, void 0, 1e4);
			this.extractPayload(response, `subscription.release(${kind})`);
		} catch {}
	}
	async dispose() {
		this.disposed = true;
		this.listeners.clear();
		this.timelineSubscriptionId = void 0;
		this.eventSubscriptionId = void 0;
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(/* @__PURE__ */ new Error("Paseo daemon client disposed"));
			this.pending.delete(id);
		}
		const socket = this.ws;
		this.ws = void 0;
		if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) await new Promise((resolve) => {
			socket.addEventListener("close", () => resolve(), { once: true });
			socket.close();
		});
	}
};
// lib/types/inbox.js
const userMessagesSchema = z$1.array(z$1.custom((value) => typeof value === "object" && value !== null && typeof Reflect.get(value, "id") === "string")).readonly();
const inboxProjectionSchema = z$1.object({
	"next-turn": userMessagesSchema,
	"next-step": userMessagesSchema
}).readonly();
const inboxClaimSchema = z$1.object({
	pending: userMessagesSchema,
	interrupted: userMessagesSchema
}).readonly();
const inboxStateSchema = z$1.object({
	queues: inboxProjectionSchema,
	claim: inboxClaimSchema
}).readonly();
const wireMessagesSchema = z$1.array(z$1.custom((value) => isJsonValue(value))).readonly();
const inboxWireStateSchema = z$1.object({
	"next-turn": wireMessagesSchema,
	"next-step": wireMessagesSchema
}).readonly();
function spliceQueue(inbox, splice, removedCount) {
	const { target, start, inserted } = splice;
	const queue = inbox[target].slice();
	const removed = queue.splice(start, removedCount, ...inserted);
	const queues = {
		...inbox,
		[target]: queue
	};
	const ids = /* @__PURE__ */ new Set();
	for (const pending of [queues["next-turn"], queues["next-step"]]) for (const { id } of pending) {
		if (ids.has(id)) throw new Error(`message "${id}" is already pending`);
		ids.add(id);
	}
	return {
		queues,
		removed
	};
}
function foldInboxSplice(state, event) {
	const { data: splice, seq } = event;
	try {
		const { start, target, inserted, outcome } = splice;
		const removedCount = splice.removedCount ?? 0;
		const length = state.queues[target].length;
		if (!Number.isSafeInteger(start) || start < 0 || start > length || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > length) throw new Error("invalid inbox splice");
		const { queues, removed } = spliceQueue(state.queues, splice, removedCount);
		if (removed.length === 0) return {
			...state,
			queues
		};
		const { claim } = state;
		if (outcome !== "canceled") return {
			queues,
			claim: {
				...claim,
				pending: [...claim.pending, ...removed]
			}
		};
		const discarded = new Set(removed.map((message) => message.id));
		for (const { id } of inserted) discarded.delete(id);
		const keep = (message) => !discarded.has(message.id);
		return {
			queues,
			claim: {
				pending: claim.pending.filter(keep),
				interrupted: claim.interrupted.filter(keep)
			}
		};
	} catch (error) {
		throw new Error(`invalid persisted inbox splice at session seq ${seq}`, { cause: error });
	}
}
function toWireList(list) {
	return list.map((item) => z$1.json().parse(JSON.parse(JSON.stringify(item))));
}
/** Session projection definition compatible with `@deepseek-ai/dsh-agent-loop`'s durable inbox contract. */
const inboxProjectionDefinition = {
	key: "inbox",
	stateSchema: inboxStateSchema,
	init: () => ({
		queues: {
			"next-turn": [],
			"next-step": []
		},
		claim: {
			pending: [],
			interrupted: []
		}
	}),
	apply(state, event) {
		switch (event.type) {
			case "agent/inbox/spliced": return foldInboxSplice(state, event);
			case "step/start":
				if (state.claim.pending.length === 0) return state;
				return {
					...state,
					claim: {
						...state.claim,
						pending: []
					}
				};
			case "turn/end": {
				const { pending, interrupted } = state.claim;
				if (pending.length === 0 && interrupted.length === 0) return state;
				return {
					...state,
					claim: {
						pending: [],
						interrupted: event.data.reason.kind === "interrupted" ? pending : []
					}
				};
			}
			case "session/end-seed": {
				const { pending, interrupted } = state.claim;
				if (event.data.inherited !== true || pending.length === 0 && interrupted.length === 0) return state;
				return {
					...state,
					claim: {
						pending: [],
						interrupted: []
					}
				};
			}
			default: return state;
		}
	},
	wire: {
		viewSchema: inboxWireStateSchema,
		view: ({ queues }) => ({
			"next-turn": toWireList(queues["next-turn"]),
			"next-step": toWireList(queues["next-step"])
		})
	},
	stateVersion: 3
};
/** Durable DSH-owned agent inbox controller shared by {@link PaseoAgent}. */
var PaseoInbox = class {
	readState;
	session;
	dispatch;
	claimDiscarded = false;
	constructor(readState, session, dispatch) {
		this.readState = readState;
		this.session = session;
		this.dispatch = dispatch;
	}
	get nextTurn() {
		return this.readState().queues["next-turn"];
	}
	get nextStep() {
		return this.readState().queues["next-step"];
	}
	/** Whether either pending queue holds messages. */
	get hasPending() {
		const { queues } = this.readState();
		return queues["next-turn"].length > 0 || queues["next-step"].length > 0;
	}
	/** Return claims from an unopened step to `next-turn` head unless explicitly cleared. */
	returnClaims() {
		if (!this.claimDiscarded) this.returnClaim("pending");
	}
	/** Restore claims left behind by a previously interrupted turn on resume. */
	restoreInterrupted() {
		this.returnClaim("interrupted");
	}
	returnClaim(source) {
		const state = this.readState();
		const claims = state.claim[source];
		if (claims.length === 0) return;
		const queued = new Set([...state.queues["next-turn"], ...state.queues["next-step"]].map((message) => message.id));
		const missing = claims.filter((message) => !queued.has(message.id));
		if (missing.length > 0) this.splice("next-turn", 0, 0, missing);
	}
	clear() {
		this.claimDiscarded = true;
		this.splice("next-step", 0, this.nextStep.length, []);
		this.splice("next-turn", 0, this.nextTurn.length, []);
	}
	/**
	* Claim next-step messages and optionally the head of `next-turn` for one turn/step boundary.
	* @param target - Boundary to drain (`next-turn` drains `next-step` plus one queued turn).
	* @param turn - Turn number claiming these messages.
	* @returns Ordered batch of claimed messages.
	*/
	claim(target, turn) {
		this.claimDiscarded = false;
		const claimed = this.mutate("next-step", 0, this.nextStep.length, [], false);
		if (target === "next-turn") claimed.push(...this.mutate("next-turn", 0, 1, [], false));
		for (const message of claimed) this.dispatch.emit("agent/inbox/claimed", {
			message,
			turn
		});
		return claimed;
	}
	append(target, message) {
		this.splice(target, this.readState().queues[target].length, 0, [message]);
	}
	prepend(target, message) {
		this.splice(target, 0, 0, [message]);
	}
	replace(messageId, newMessage) {
		for (const target of ["next-step", "next-turn"]) {
			const idx = this.readState().queues[target].findIndex((item) => item.id === messageId);
			if (idx >= 0) {
				this.splice(target, idx, 1, [newMessage]);
				return true;
			}
		}
		return false;
	}
	remove(messageId) {
		for (const target of ["next-step", "next-turn"]) {
			const idx = this.readState().queues[target].findIndex((item) => item.id === messageId);
			if (idx >= 0) {
				this.splice(target, idx, 1, []);
				return true;
			}
		}
		return false;
	}
	splice(target, start, deleteCount, inserted) {
		return this.mutate(target, start, deleteCount, inserted, true);
	}
	mutate(target, start, deleteCount, inserted, isCancel) {
		const queue = this.readState().queues[target];
		const normStart = start < 0 ? Math.max(0, queue.length + start) : Math.min(start, queue.length);
		const normDelete = Math.max(0, Math.min(deleteCount, queue.length - normStart));
		if (normDelete === 0 && inserted.length === 0) return [];
		const removed = queue.slice(normStart, normStart + normDelete);
		this.session.append("agent/inbox/spliced", {
			target,
			start: normStart,
			...normDelete > 0 ? { removedCount: normDelete } : {},
			inserted,
			...isCancel && normDelete > 0 ? { outcome: "canceled" } : {}
		});
		if (isCancel) {
			for (const message of removed) if (!inserted.some((item) => item.id === message.id)) this.dispatch.emit("agent/inbox/discarded", { message });
		}
		for (const message of inserted) this.dispatch.emit("agent/inbox/inserted", { message });
		return removed;
	}
};
// lib/types/llm-adapter.js
/** DSH `ctx.llm` adapter exposing live Paseo providers/models with context windows, reasoning options, and single-turn `stream()`. */
function flattenMessagesForSingleTurn(options) {
	const parts = [];
	if (options.system) parts.push(`System instructions:\n${options.system}`);
	const formatMessage = (msg) => {
		const texts = [];
		for (const block of msg.content) if (block.type === "text") texts.push(block.text);
		else if (block.type === "reasoning") continue;
		else texts.push(JSON.stringify(block));
		return `${msg.role}: ${texts.join("\n")}`.trim();
	};
	for (const message of options.messages) {
		const rendered = formatMessage(message);
		if (rendered) parts.push(rendered);
	}
	parts.push("Respond directly with plain text only. Do not call any tools or modify any files.");
	return parts.join("\n\n");
}
function toReasoningInfo(model) {
	if (model.thinkingOptionIds.length === 0) return void 0;
	return {
		efforts: model.thinkingOptionIds.map((id) => ({
			id: brandString(id),
			name: id
		})),
		...model.defaultThinkingOptionId ? { defaultEffort: brandString(model.defaultThinkingOptionId) } : {}
	};
}
/**
* Registers live Paseo providers under `paseo:<provider>` on `ctx.llm`.
* Supplies model picker metadata, `contextWindow`, `reasoning` levels, and real single-turn `stream()`
* so DSH's `session-title-llm` and `compaction-basic` continue to operate seamlessly.
*/
var PaseoLlmAdapter = class extends LlmAdapter {
	daemon;
	options;
	cacheTtlMs;
	providerByRoute = /* @__PURE__ */ new Map();
	modelsCache = /* @__PURE__ */ new Map();
	constructor(daemon, options = {}) {
		super();
		this.daemon = daemon;
		this.options = options;
		this.cacheTtlMs = options.cacheTtlMs ?? 3e4;
	}
	/** Discover available Paseo providers and refresh internal route metadata.
	* @param signal - optional cancellation signal for provider discovery.
	* @returns the refreshed `paseo:<provider>` routes.
	*/
	async refreshProviders(signal) {
		const providers = (await this.daemon.listProviders(signal)).filter((p) => p.available);
		this.providerByRoute.clear();
		const routes = [];
		for (const provider of providers) {
			const route = formatPaseoProvider(provider.id);
			this.providerByRoute.set(route, provider);
			routes.push(route);
		}
		return routes;
	}
	/** Look up cached Paseo provider capabilities for one bare provider ID or `paseo:<provider>` route.
	* @param providerOrRoute - bare Paseo provider ID or formatted DSH route.
	* @returns the cached provider metadata, when it has been discovered.
	*/
	getProviderInfo(providerOrRoute) {
		const route = formatPaseoProvider(providerOrRoute);
		return this.providerByRoute.get(route);
	}
	providerInfo(provider) {
		const info = this.providerByRoute.get(provider);
		const bare = parsePaseoProvider(provider) ?? provider;
		return {
			id: provider,
			name: info ? `Paseo · ${info.label}` : `Paseo · ${bare}`
		};
	}
	async fetchModels(route, signal) {
		const bare = parsePaseoProvider(route);
		if (!bare) return [];
		const cached = this.modelsCache.get(bare);
		if (cached && Date.now() < cached.expiresAt) return cached.models;
		const models = await this.daemon.listModels(bare, void 0, signal);
		this.modelsCache.set(bare, {
			expiresAt: Date.now() + this.cacheTtlMs,
			models
		});
		return models;
	}
	/** List the live models advertised by one Paseo provider.
	* @param provider - DSH `paseo:<provider>` route.
	* @param signal - optional cancellation signal for catalog discovery.
	* @returns DSH model metadata for the provider.
	*/
	async listModels(provider, signal) {
		return (await this.fetchModels(provider, signal)).map((model) => ({
			provider,
			id: model.id,
			name: model.name,
			inputModalities: ["text", "image"]
		}));
	}
	async resolveModel(provider, model, signal) {
		const matched = (await this.fetchModels(provider, signal).catch(() => [])).find((item) => item.id === model);
		const contextWindow = matched?.contextWindow ?? inferContextWindow(model);
		const reasoning = matched ? toReasoningInfo(matched) : void 0;
		return {
			provider,
			id: model,
			name: matched?.name ?? model,
			inputModalities: ["text", "image"],
			context: { contextWindow },
			...reasoning ? { reasoning } : {}
		};
	}
	/**
	* Execute a single-turn, no-tool completion through an ephemeral Paseo agent so DSH auxiliary consumers
	* (`session-title-llm`, `compaction-basic`) work on `paseo:<provider>` routes.
	*/
	async *stream(options) {
		const bare = parsePaseoProvider(options.provider) ?? this.options.auxiliaryRoute?.provider;
		if (!bare) throw new Error(`PaseoLlmAdapter cannot stream non-Paseo route "${options.provider}"`);
		const model = parsePaseoProvider(options.provider) ? options.model : this.options.auxiliaryRoute?.model ?? options.model;
		const signal = options.signal;
		signal?.throwIfAborted();
		let agentId;
		let unsubscribe;
		const queue = [];
		let wake;
		let done = false;
		let failure;
		const push = (event) => {
			queue.push(event);
			if (event.type === "turn_completed" || event.type === "turn_failed" || event.type === "turn_canceled") done = true;
			wake?.();
			wake = void 0;
		};
		const onAbort = () => {
			failure = /* @__PURE__ */ new Error("Paseo auxiliary stream aborted");
			done = true;
			if (agentId) this.daemon.cancelAgent(agentId).catch(() => void 0);
			wake?.();
			wake = void 0;
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const info = this.getProviderInfo(bare);
			agentId = (await this.daemon.createAuxiliaryAgent({
				provider: bare,
				model,
				...options.reasoningEffort ? { thinkingOptionId: String(options.reasoningEffort) } : {},
				modeId: defaultModeForProvider(bare, info?.modes),
				title: "dsh-auxiliary",
				toolPolicy: {
					preapproved: [],
					unmatched: "deny",
					denyMessage: "Auxiliary completion only."
				}
			}, signal)).id;
			signal?.throwIfAborted();
			unsubscribe = await this.daemon.subscribeAgent(agentId, push);
			await this.daemon.sendMessage(agentId, flattenMessagesForSingleTurn(options), "queue", signal);
			let startedBlock = false;
			let accumulatedText = "";
			let lastUsage;
			while (!done || queue.length > 0) {
				if (queue.length === 0) await new Promise((resolve) => {
					wake = resolve;
				});
				while (queue.length > 0) {
					const event = queue.shift();
					if (event.type === "assistant_delta") {
						if (!startedBlock) {
							startedBlock = true;
							yield {
								type: "block-start",
								index: 0,
								blockType: "text"
							};
						}
						accumulatedText += event.text;
						yield {
							type: "text-delta",
							index: 0,
							text: event.text
						};
					} else if (event.type === "turn_completed") lastUsage = event;
					else if (event.type === "turn_failed") throw new Error(event.error);
					else if (event.type === "turn_canceled") throw new Error(event.reason ?? "Paseo auxiliary turn canceled");
					else if (event.type === "connection_lost") throw new Error(event.error);
				}
			}
			if (failure) throw failure;
			if (!startedBlock) yield {
				type: "block-start",
				index: 0,
				blockType: "text"
			};
			yield {
				type: "block-end",
				index: 0,
				block: {
					type: "text",
					text: accumulatedText
				}
			};
			if (lastUsage?.usage) yield {
				type: "usage",
				usage: {
					inputTokens: lastUsage.usage.inputTokens ?? 0,
					outputTokens: lastUsage.usage.outputTokens ?? 0,
					...lastUsage.usage.cachedInputTokens !== void 0 ? { cacheReadTokens: lastUsage.usage.cachedInputTokens } : {}
				}
			};
			yield {
				type: "finish",
				reason: { kind: "stop" }
			};
		} finally {
			signal?.removeEventListener("abort", onAbort);
			unsubscribe?.();
			if (agentId) await this.daemon.archiveAgent(agentId).catch(() => void 0);
		}
	}
};
// lib/types/mcp-bridge.js
/** Shared loopback Streamable HTTP MCP server exposing scoped DSH tools to Paseo agents. */
function toMcpContent(blocks) {
	const out = [];
	for (const block of blocks) if (block.type === "text") out.push({
		type: "text",
		text: block.text
	});
	else out.push({
		type: "text",
		text: JSON.stringify(block)
	});
	return out.length > 0 ? out : [{
		type: "text",
		text: ""
	}];
}
function sendJson(res, status, body) {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}
function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > 8388608) {
				reject(/* @__PURE__ */ new Error("MCP request body exceeds 8 MiB limit"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8").trim();
			if (!text) {
				resolve({});
				return;
			}
			try {
				resolve(JSON.parse(text));
			} catch (error) {
				reject(error);
			}
		});
		req.on("error", reject);
	});
}
/**
* Process-local loopback HTTP MCP server shared across all live Paseo-backed DSH agents.
* Each agent receives an isolated `/mcp/<sessionId>` route protected by a random Bearer token.
*/
var DshToolMcpBridge = class {
	server;
	port = 0;
	endpoints = /* @__PURE__ */ new Map();
	/** Start listening on an OS-assigned `127.0.0.1` port if not already started. */
	async start() {
		if (this.server) return;
		const srv = createServer((req, res) => {
			this.handleRequest(req, res).catch((error) => {
				if (!res.headersSent) sendJson(res, 500, {
					jsonrpc: "2.0",
					id: null,
					error: {
						code: -32603,
						message: error instanceof Error ? error.message : String(error)
					}
				});
			});
		});
		await new Promise((resolve, reject) => {
			srv.once("error", reject);
			srv.listen(0, "127.0.0.1", () => {
				srv.off("error", reject);
				resolve();
			});
		});
		const addr = srv.address();
		if (!addr || typeof addr === "string") {
			srv.close();
			throw new Error("Failed to bind DSH loopback MCP bridge");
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
		this.endpoints.set(key, {
			token,
			binding
		});
		return {
			server: {
				type: "http",
				url: `http://127.0.0.1:${this.port}/mcp/${key}`,
				headers: { Authorization: `Bearer ${token}` },
				alwaysLoad: true
			},
			dispose: () => {
				this.endpoints.delete(key);
			}
		};
	}
	/** Shut down the loopback HTTP server and clear all agent bindings. */
	async dispose() {
		this.endpoints.clear();
		const srv = this.server;
		this.server = void 0;
		this.port = 0;
		if (!srv) return;
		await new Promise((resolve) => {
			srv.close(() => resolve());
		});
	}
	async handleRequest(req, res) {
		const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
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
		if (req.method === "GET") {
			res.writeHead(405).end();
			return;
		}
		if (req.method === "DELETE") {
			res.writeHead(200).end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const body = await readJsonBody(req);
		if (!isRecord(body)) {
			sendJson(res, 400, {
				jsonrpc: "2.0",
				id: null,
				error: {
					code: -32600,
					message: "Invalid JSON-RPC payload"
				}
			});
			return;
		}
		const id = body.id;
		const method = readString(body, "method");
		const params = isRecord(body.params) ? body.params : {};
		if (method === "initialize") {
			sendJson(res, 200, {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: readString(params, "protocolVersion") ?? "2025-03-26",
					capabilities: { tools: { listChanged: false } },
					serverInfo: {
						name: "dsh-agent-loop-paseo",
						version: "0.1.0"
					}
				}
			});
			return;
		}
		if (method === "notifications/initialized" || id === void 0) {
			res.writeHead(202).end();
			return;
		}
		if (method === "tools/list") {
			sendJson(res, 200, {
				jsonrpc: "2.0",
				id,
				result: { tools: endpoint.binding.listTools().map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.inputSchema
				})) }
			});
			return;
		}
		if (method === "tools/call") {
			const toolName = readString(params, "name");
			if (!toolName) {
				sendJson(res, 200, {
					jsonrpc: "2.0",
					id,
					error: {
						code: -32602,
						message: "Missing tool name"
					}
				});
				return;
			}
			const args = isRecord(params.arguments) ? params.arguments : {};
			const meta = isRecord(params._meta) ? params._meta : void 0;
			const callId = (meta ? readString(meta, "callId") : void 0) ?? `mcp_${randomUUID()}`;
			try {
				const outcome = await endpoint.binding.callTool(toolName, args, callId);
				sendJson(res, 200, {
					jsonrpc: "2.0",
					id,
					result: {
						content: toMcpContent(outcome.content),
						isError: outcome.isError
					}
				});
			} catch (error) {
				sendJson(res, 200, {
					jsonrpc: "2.0",
					id,
					result: {
						content: [{
							type: "text",
							text: error instanceof Error ? error.message : String(error)
						}],
						isError: true
					}
				});
			}
			return;
		}
		sendJson(res, 200, {
			jsonrpc: "2.0",
			id,
			result: {}
		});
	}
};
// lib/types/scope-runtime.js
/** Resolve the DSH Host's single runtime copy of `dsh-scope`.
*
* DSH loads third-party plugins from a profile package tree while the Host
* owns its core packages in the global installation. A normal ESM import can
* therefore create a second `dsh-scope` module instance, whose private scope
* symbol is invisible to `agent-preset` and `dsh-tools`. Resolve from the
* process entry point first so the Host and this plugin share the same module;
* the plugin-local resolver is only a development/test fallback.
*/
function loadScopeRuntime() {
	const entry = process.argv[1];
	const anchors = [
		entry === void 0 ? void 0 : (() => {
			try {
				return realpathSync(entry);
			} catch {
				return;
			}
		})(),
		entry,
		import.meta.url
	].filter((value) => typeof value === "string" && value.length > 0);
	const failures = [];
	for (const anchor of anchors) try {
		const loaded = createRequire(anchor)("@deepseek-ai/dsh-scope");
		if (typeof loaded.createScope === "function") return loaded;
		failures.push(`${anchor}: missing createScope export`);
	} catch (error) {
		failures.push(`${anchor}: ${error instanceof Error ? error.message : String(error)}`);
	}
	throw new Error(`Cannot resolve the DSH Host @deepseek-ai/dsh-scope runtime (${failures.join("; ")})`);
}
const runtime = loadScopeRuntime();
/** Create a scope with the Host's `dsh-scope` module identity. */
const createScope = runtime.createScope.bind(runtime);
// lib/types/paseo-agent.js
function abortedCancelCause(signal) {
	if (!signal.aborted) return void 0;
	const reason = signal.reason;
	if (typeof reason === "object" && reason !== null && "kind" in reason) {
		const kind = Reflect.get(reason, "kind");
		if (kind === "user" || kind === "disposed") return { kind };
	}
	return { kind: "user" };
}
function extractUserText(messages) {
	const sections = [];
	for (const message of messages) {
		const chunks = [];
		for (const block of message.content) if (block.type === "text" && block.text.trim()) chunks.push(block.text);
		else if (block.type === "image") chunks.push("[Attached image]");
		else if (block.type === "file") chunks.push(`[Attached file]`);
		if (chunks.length > 0) sections.push(chunks.join("\n"));
	}
	return sections.length > 0 ? sections.join("\n\n") : "请继续完成刚才中断的回复。";
}
async function extractPaseoImages(ctx, messages, signal) {
	const attachments = ctx.get("attachments");
	if (!attachments) return [];
	const images = [];
	for (const message of messages) for (const block of message.content) {
		if (block.type !== "image" || block.offloaded) continue;
		const stored = await attachments.readImage(block.attachment, signal);
		images.push({
			data: Buffer.from(stored.data).toString("base64"),
			mimeType: stored.ref.mediaType
		});
	}
	return images;
}
function isCatalogMessage(message) {
	return message.role === "user" && "form" in message.source && message.source.form === "catalog";
}
function summarizeHistoryForHandoff(messages, maxChars = 12e3) {
	const lines = [];
	for (const msg of messages) {
		if (msg.role === "system" || msg.role === "developer" || isCatalogMessage(msg)) continue;
		const texts = [];
		for (const block of msg.content) if (block.type === "text" && block.text.trim()) texts.push(block.text.trim());
		else if (block.type === "tool-call") texts.push(`[tool:${block.name}]`);
		if (texts.length > 0) lines.push(`${msg.role}: ${texts.join(" ")}`);
	}
	const joined = lines.join("\n");
	if (!joined) return "";
	return joined.length > maxChars ? `...\n${joined.slice(joined.length - maxChars)}` : joined;
}
function toMcpDescriptor(def) {
	return {
		name: def.name,
		description: def.description,
		inputSchema: def.parameters
	};
}
function buildToolPolicy(provider, tools) {
	if (!supportsStrictMcpToolPolicy(provider)) return void 0;
	return {
		preapproved: tools.map((tool) => ({
			kind: "mcp",
			server: "dsh",
			tool: tool.name
		})),
		unmatched: "ask"
	};
}
/**
* Concrete DSH `Agent` driven by a Paseo daemon agent.
* Owns DSH Session event invariants, durable Inbox queuing, live `agent/assistant-stream` framing,
* in-process DSH MCP tool execution, permission-to-`userQuestions` bridging, and model switching.
*/
var PaseoAgent = class {
	loopCtx;
	id;
	options;
	session;
	lifetimeSignal;
	daemon;
	mcpBridge;
	llmAdapter;
	bindings;
	defaults;
	/** Agent-scoped DSH context used by tools, prompts, and lifecycle hooks. */
	scope;
	ctx;
	model;
	inbox;
	dispatch;
	phase;
	activityDone = Promise.resolve();
	attemptCounter = 0;
	streamRevision = 0;
	mcpUnmount;
	mcpServerConfig;
	activeTurnTools;
	activeTurnSignal;
	activeTurnToolCallOccurred = false;
	constructor(loopCtx, id, options, session, projections, lastTurn, lifetimeSignal, daemon, mcpBridge, llmAdapter, bindings, defaults) {
		this.loopCtx = loopCtx;
		this.id = id;
		this.options = options;
		this.session = session;
		this.lifetimeSignal = lifetimeSignal;
		this.daemon = daemon;
		this.mcpBridge = mcpBridge;
		this.llmAdapter = llmAdapter;
		this.bindings = bindings;
		this.defaults = defaults;
		this.scope = createScope(loopCtx, this);
		this.ctx = this.scope.ctx;
		this.dispatch = agentEvents(loopCtx, this);
		this.model = new AgentModel(projections.modelSelection, session, this.options);
		this.inbox = new PaseoInbox(projections.inbox, session, this.dispatch);
		this.phase = {
			kind: "idle",
			lastTurn
		};
	}
	get status() {
		return this.phase.kind === "running" ? "running" : "idle";
	}
	setPhase(next) {
		const prevStatus = this.status;
		this.phase = next;
		const nextStatus = this.status;
		if (prevStatus !== nextStatus) this.dispatch.emit("agent/status", { status: nextStatus });
	}
	/** Queue one user message at the requested DSH boundary.
	* @param input - message to queue.
	* @param target - inbox queue that receives the message.
	* @param wakeup - whether to start or wake the driver.
	*/
	send(input, target, wakeup) {
		const wakeAfterAbort = this.phase.kind === "running" && this.phase.abort.signal.aborted;
		this.inbox.append(target, input);
		if (wakeup) this.wakeDriver(wakeAfterAbort);
	}
	/** Queue a new turn after the current work completes.
	* @param input - user message for the next turn.
	*/
	followup(input) {
		this.send(input, "next-turn", true);
	}
	/** Queue a message for the next step boundary.
	* @param input - user message to apply at the next step.
	*/
	steer(input) {
		this.send(input, "next-step", true);
	}
	/** Insert a message without waking an idle driver.
	* @param input - message to insert into the next-step queue.
	*/
	inject(input) {
		this.send(input, "next-step", false);
	}
	cancel(cause, options = {}) {
		try {
			if (!options.keepInbox) this.inbox.clear();
		} finally {
			if (this.phase.kind !== "idle") {
				if (!options.keepInbox) this.phase.wakeRequested = false;
				this.phase.abort.abort(cause);
			}
			const bound = this.bindings.get(this.id);
			if (bound) this.daemon.cancelAgent(bound.paseoAgentId).catch(() => void 0);
		}
	}
	/** Clean up local MCP route on agent disposal WITHOUT archiving the Paseo agent (preserving resume). */
	cleanupLocalResources() {
		this.mcpUnmount?.();
		this.mcpUnmount = void 0;
		this.mcpServerConfig = void 0;
	}
	/** Run an exclusive maintenance task while the agent remains idle to callers.
	* @param job - task receiving the maintenance cancellation signal.
	* @returns the task result.
	*/
	runMaintenance(job) {
		if (this.phase.kind !== "idle") throw new Error(`agent "${this.id}" already has active work`);
		const done = Promise.withResolvers();
		const maintenance = {
			kind: "maintenance",
			abort: new AbortController(),
			lastTurn: this.phase.lastTurn,
			wakeRequested: false
		};
		this.setPhase(maintenance);
		this.activityDone = done.promise;
		return (async () => {
			try {
				return await job(maintenance.abort.signal);
			} finally {
				this.setPhase({
					kind: "idle",
					lastTurn: maintenance.lastTurn
				});
				if (abortedCancelCause(maintenance.abort.signal)?.kind !== "disposed" && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver();
				done.resolve();
			}
		})();
	}
	async whenIdle() {
		let activity;
		do
			await (activity = this.activityDone);
		while (activity !== this.activityDone);
	}
	wakeDriver(wakeAfterAbort = false) {
		if (this.lifetimeSignal.aborted) return;
		if (this.phase.kind !== "idle") {
			if (abortedCancelCause(this.phase.abort.signal)?.kind !== "disposed" && (this.phase.kind === "maintenance" || wakeAfterAbort)) this.phase.wakeRequested = true;
			return;
		}
		const driver = Promise.withResolvers();
		this.activityDone = driver.promise;
		this.setPhase({
			kind: "running",
			abort: new AbortController(),
			turn: this.phase.lastTurn,
			step: 0,
			wakeRequested: false
		});
		this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject);
	}
	async kick() {
		try {
			while (await this.runTurn());
		} catch {} finally {
			if (this.phase.kind === "running") {
				const { turn, wakeRequested } = this.phase;
				this.setPhase({
					kind: "idle",
					lastTurn: turn
				});
				if (wakeRequested && this.inbox.hasPending) this.wakeDriver();
			}
		}
	}
	resolveSelection() {
		const current = this.model.current();
		if (current) return current;
		if (this.defaults.defaultProvider && this.defaults.defaultModel) return {
			provider: formatPaseoProvider(this.defaults.defaultProvider),
			model: this.defaults.defaultModel
		};
		throw new Error(`agent "${this.id}" has no provider/model configured for Paseo agent-loop`);
	}
	async ensureMcpMounted() {
		if (!this.defaults.enableMcpBridge || this.mcpServerConfig) return;
		const mounted = await this.mcpBridge.registerAgent(this.id, {
			listTools: () => this.loopCtx.tools.getAll(this).map(toMcpDescriptor),
			callTool: (name, args, callId) => this.executeHostTool(name, args, callId)
		});
		this.mcpServerConfig = mounted.server;
		this.mcpUnmount = mounted.dispose;
	}
	async executeHostTool(name, args, rawCallId) {
		this.activeTurnToolCallOccurred = true;
		const callId = brandString(rawCallId);
		const argumentsJson = JSON.stringify(args);
		const signal = this.activeTurnSignal ?? new AbortController().signal;
		const outcome = (await this.loopCtx.tools.execute({
			agent: this,
			signal,
			calls: [{
				type: "tool-call",
				id: callId,
				name,
				arguments: argumentsJson
			}]
		})).results[0]?.result;
		if (!outcome) throw new Error(`Tool "${name}" produced no execution result`);
		const meta = outcome.meta !== void 0 && isJsonValue(outcome.meta) ? outcome.meta : void 0;
		const recorded = {
			callId,
			name,
			argumentsJson,
			content: outcome.content,
			isError: Boolean(outcome.isError),
			...meta !== void 0 ? { meta } : {},
			...outcome.isError && outcome.error ? { error: {
				name: outcome.error.info?.name ?? "ToolError",
				code: outcome.error.info?.code ?? "TOOL_ERROR",
				...outcome.error.message ? { reason: outcome.error.message } : {}
			} } : {}
		};
		this.activeTurnTools?.push(recorded);
		return {
			content: recorded.content,
			isError: recorded.isError,
			...meta !== void 0 ? { meta } : {}
		};
	}
	async handlePermissionRequest(paseoAgentId, request, signal) {
		const userQuestions = this.ctx.get("userQuestions") ?? this.loopCtx.get("userQuestions");
		if (!userQuestions) {
			await this.daemon.respondPermission(paseoAgentId, request.requestId, false, void 0, signal).catch(() => void 0);
			return;
		}
		const allowOption = request.options?.find((o) => o.behavior === "allow");
		const denyOption = request.options?.find((o) => o.behavior === "deny");
		const approveLabel = allowOption?.label ?? "允许";
		const rejectLabel = denyOption?.label ?? "拒绝";
		try {
			const { answers } = await userQuestions.ask({
				agent: this,
				signal,
				questions: [{
					id: request.requestId,
					header: request.toolName ?? "Paseo 权限确认",
					question: request.title ?? `是否允许 Paseo 执行 ${request.toolName ?? "此操作"}？`,
					detail: request.description ?? `请求编号：${request.requestId}`,
					options: [{ label: approveLabel }, { label: rejectLabel }]
				}]
			});
			const allow = answers.find((answer) => answer.id === request.requestId)?.selected[0] === approveLabel;
			await this.daemon.respondPermission(paseoAgentId, request.requestId, allow, allow ? allowOption?.id : denyOption?.id, signal);
		} catch {
			await this.daemon.respondPermission(paseoAgentId, request.requestId, false, denyOption?.id).catch(() => void 0);
		}
	}
	async runTurn() {
		if (this.phase.kind !== "running") return false;
		if (!this.inbox.hasPending) return false;
		const phase = this.phase;
		const turn = phase.turn + 1;
		let step = 1;
		phase.turn = turn;
		phase.step = step;
		const signal = phase.abort.signal;
		this.session.append("turn/start", { turn });
		let turnEndReason = { kind: "completed" };
		let stepOpened = false;
		let unsubscribe;
		try {
			const claimed = this.inbox.claim("next-turn", turn);
			const selection = this.resolveSelection();
			const bareProvider = parsePaseoProvider(selection.provider);
			if (!bareProvider) throw new Error(`PaseoAgentLoop requires a "paseo:<provider>" route; received "${selection.provider}/${selection.model}"`);
			const assembly = await this.loopCtx.systemPrompt.assemble({
				...assembleContextFor(this, signal),
				modelSelection: selection
			});
			signal.throwIfAborted();
			const decision = await this.dispatch.waterfall("agent/pre-step", {
				messages: claimed,
				turn,
				step,
				signal,
				modelSelection: selection
			}, () => Promise.resolve({
				kind: "enter",
				messages: claimed
			}));
			signal.throwIfAborted();
			if (decision.kind === "reject") {
				this.inbox.returnClaims();
				turnEndReason = { kind: "completed" };
				return false;
			}
			this.session.append("step/start", {
				turn,
				step
			});
			stepOpened = true;
			for (const { message, intent } of assembly.systemUpdates(false)) this.session.append("system/message", {
				turn,
				step,
				message
			}, intent);
			for (const message of decision.messages) this.session.append("user/message", message, { surfaceOp: "append" });
			const systemText = assembly.sections.map((s) => s.text).filter(Boolean).join("\n\n");
			const visibleTools = this.loopCtx.tools.getAll(this);
			const header = {
				config: {
					provider: selection.provider,
					model: selection.model,
					...selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}
				},
				...visibleTools.length > 0 ? { tools: visibleTools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters
				})) } : {}
			};
			this.session.append("request/header", {
				header,
				reason: "initial"
			});
			const contextWindow = (await this.llmAdapter.resolveModel(selection.provider, selection.model, signal).catch(() => void 0))?.context?.contextWindow ?? inferContextWindow(selection.model);
			const requestContext = {
				provider: selection.provider,
				model: selection.model,
				contextWindow
			};
			this.session.append("request/context", requestContext);
			await this.ensureMcpMounted();
			const userPrompt = extractUserText(decision.messages);
			const images = await extractPaseoImages(this.loopCtx, decision.messages, signal);
			const cwd = this.session.header.cwd ?? process.cwd();
			const targetThinking = selection.reasoningEffort ? String(selection.reasoningEffort) : void 0;
			const priorBinding = this.bindings.get(this.id);
			const providerInfo = this.llmAdapter.getProviderInfo(bareProvider);
			const mcpDescriptors = visibleTools.map(toMcpDescriptor);
			const toolPolicy = this.mcpServerConfig ? buildToolPolicy(bareProvider, mcpDescriptors) : void 0;
			const mcpServers = this.mcpServerConfig ? { dsh: this.mcpServerConfig } : void 0;
			let attemptId = brandString(`${this.id}:${++this.attemptCounter}`);
			let accumulator = new AssistantStreamAccumulator();
			let assembler = new BlockAssembler();
			let chunkIndex = 0;
			let textBlockOpen = false;
			let reasoningBlockOpen = false;
			let nextBlockIndex = 0;
			let textBlockIndex = -1;
			let reasoningBlockIndex = -1;
			let accumulatedText = "";
			let accumulatedReasoning = "";
			let turnUsage;
			let sawToolCall = false;
			let textAfterToolCall = false;
			this.activeTurnTools = [];
			this.activeTurnSignal = signal;
			const emitChunk = (chunk) => {
				const timed = accumulator.push({
					time: Date.now(),
					chunk
				});
				assembler.push(timed.chunk);
				this.dispatch.emit("agent/assistant-stream", { frame: {
					type: "chunk",
					attemptId,
					revision: ++this.streamRevision,
					index: chunkIndex++,
					time: timed.time,
					chunk: timed.chunk
				} });
			};
			const closeOpenBlocks = () => {
				if (reasoningBlockOpen) {
					emitChunk({
						type: "block-end",
						index: reasoningBlockIndex,
						block: {
							type: "reasoning",
							text: accumulatedReasoning
						}
					});
					reasoningBlockOpen = false;
				}
				if (textBlockOpen) {
					emitChunk({
						type: "block-end",
						index: textBlockIndex,
						block: {
							type: "text",
							text: accumulatedText
						}
					});
					textBlockOpen = false;
				}
			};
			let resolveTurn;
			let turnFinished;
			let activeBinding;
			let promptForSend = userPrompt;
			const onStream = (event) => {
				if (event.type === "reasoning_delta") {
					if (textBlockOpen) {
						emitChunk({
							type: "block-end",
							index: textBlockIndex,
							block: {
								type: "text",
								text: accumulatedText
							}
						});
						textBlockOpen = false;
					}
					if (!reasoningBlockOpen) {
						reasoningBlockIndex = nextBlockIndex++;
						accumulatedReasoning = "";
						reasoningBlockOpen = true;
						emitChunk({
							type: "block-start",
							index: reasoningBlockIndex,
							blockType: "reasoning"
						});
					}
					accumulatedReasoning += event.text;
					emitChunk({
						type: "reasoning-delta",
						index: reasoningBlockIndex,
						text: event.text
					});
				} else if (event.type === "assistant_delta") {
					if (sawToolCall || this.activeTurnToolCallOccurred) textAfterToolCall = true;
					if (reasoningBlockOpen) {
						emitChunk({
							type: "block-end",
							index: reasoningBlockIndex,
							block: {
								type: "reasoning",
								text: accumulatedReasoning
							}
						});
						reasoningBlockOpen = false;
					}
					if (!textBlockOpen) {
						textBlockIndex = nextBlockIndex++;
						accumulatedText = "";
						textBlockOpen = true;
						emitChunk({
							type: "block-start",
							index: textBlockIndex,
							blockType: "text"
						});
					}
					accumulatedText += event.text;
					emitChunk({
						type: "text-delta",
						index: textBlockIndex,
						text: event.text
					});
				} else if (event.type === "tool_call") sawToolCall = true;
				else if (event.type === "permission_requested") this.handlePermissionRequest(activeBinding.paseoAgentId, event.request, signal);
				else if (event.type === "turn_completed" || event.type === "turn_failed" || event.type === "turn_canceled") {
					if (event.type === "turn_completed") turnUsage = event.usage;
					resolveTurn?.(event);
				} else if (event.type === "connection_lost") resolveTurn?.({
					type: "turn_failed",
					error: event.error
				});
			};
			if (!priorBinding || priorBinding.provider !== bareProvider) {
				const priorMessages = this.session.deriveMessages().slice(0, -decision.messages.length);
				const handoff = priorMessages.length > 0 ? summarizeHistoryForHandoff(priorMessages) : "";
				const promptParts = [];
				const inlineSystem = providerInfo?.supportsAppendSystemPrompt === false && systemText;
				if (inlineSystem) promptParts.push(`[System Instructions]\n${systemText}`);
				const catalog = decision.messages.some(isCatalogMessage) ? void 0 : priorMessages.findLast(isCatalogMessage);
				if (catalog?.role === "user") promptParts.push(extractUserText([catalog]));
				if (handoff) promptParts.push(`[Previous Conversation Context]\n${handoff}`);
				promptParts.push(userPrompt);
				promptForSend = promptParts.join("\n\n");
				if (priorBinding && priorBinding.provider !== bareProvider) await this.daemon.archiveAgent(priorBinding.paseoAgentId).catch(() => void 0);
				const created = await this.daemon.createAgent({
					provider: bareProvider,
					cwd,
					model: selection.model,
					...targetThinking ? { thinkingOptionId: targetThinking } : {},
					modeId: defaultModeForProvider(bareProvider, providerInfo?.modes),
					title: `dsh:${this.id}`,
					...priorBinding?.workspaceId ? { workspaceId: priorBinding.workspaceId } : {},
					...systemText && !inlineSystem ? { systemPrompt: systemText } : {},
					...mcpServers ? { mcpServers } : {},
					...toolPolicy ? { toolPolicy } : {}
				}, signal);
				activeBinding = {
					paseoAgentId: created.id,
					provider: bareProvider,
					model: selection.model,
					thinkingOptionId: targetThinking,
					workspaceId: created.workspaceId,
					supportsAppendSystemPrompt: created.supportsAppendSystemPrompt
				};
				this.bindings.set(this.id, activeBinding);
			} else {
				activeBinding = priorBinding;
				if (activeBinding.model !== selection.model) {
					await this.daemon.setModel(activeBinding.paseoAgentId, selection.model, signal);
					activeBinding = {
						...activeBinding,
						model: selection.model
					};
					this.bindings.set(this.id, activeBinding);
				}
				if (activeBinding.thinkingOptionId !== targetThinking) {
					await this.daemon.setThinkingOption(activeBinding.paseoAgentId, targetThinking ?? null, signal);
					activeBinding = {
						...activeBinding,
						thinkingOptionId: targetThinking
					};
					this.bindings.set(this.id, activeBinding);
				}
			}
			unsubscribe = await this.daemon.subscribeAgent(activeBinding.paseoAgentId, onStream);
			const resetStepState = () => {
				attemptId = brandString(`${this.id}:${++this.attemptCounter}`);
				accumulator = new AssistantStreamAccumulator();
				assembler = new BlockAssembler();
				chunkIndex = 0;
				textBlockOpen = false;
				reasoningBlockOpen = false;
				nextBlockIndex = 0;
				textBlockIndex = -1;
				reasoningBlockIndex = -1;
				accumulatedText = "";
				accumulatedReasoning = "";
				turnUsage = void 0;
				sawToolCall = false;
				textAfterToolCall = false;
				this.activeTurnToolCallOccurred = false;
				this.activeTurnTools = [];
				turnFinished = new Promise((resolve) => {
					resolveTurn = resolve;
				});
				this.dispatch.emit("agent/assistant-stream", { frame: {
					type: "start",
					attemptId,
					revision: ++this.streamRevision,
					turn,
					step
				} });
			};
			const awaitPaseoTurn = async (prompt, promptImages) => {
				const onAbort = () => {
					this.daemon.cancelAgent(activeBinding.paseoAgentId).catch(() => void 0);
					resolveTurn({
						type: "turn_canceled",
						reason: "Canceled by DSH"
					});
				};
				resetStepState();
				if (signal.aborted) onAbort();
				else {
					signal.addEventListener("abort", onAbort, { once: true });
					await this.daemon.sendMessage(activeBinding.paseoAgentId, prompt, "queue", signal, promptImages);
				}
				try {
					return await turnFinished;
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
			};
			const settleStep = (terminal) => {
				closeOpenBlocks();
				const invokedTools = [...this.activeTurnTools ?? []];
				for (const tool of invokedTools) {
					const idx = nextBlockIndex++;
					emitChunk({
						type: "block-start",
						index: idx,
						blockType: "tool-call"
					});
					emitChunk({
						type: "tool-call-delta",
						index: idx,
						id: tool.callId,
						name: tool.name,
						argumentsDelta: tool.argumentsJson
					});
					emitChunk({
						type: "block-end",
						index: idx,
						block: {
							type: "tool-call",
							id: tool.callId,
							name: tool.name,
							arguments: tool.argumentsJson
						}
					});
				}
				const usage = turnUsage ? {
					inputTokens: turnUsage.inputTokens ?? 0,
					outputTokens: turnUsage.outputTokens ?? 0,
					...turnUsage.cachedInputTokens !== void 0 ? { cacheReadTokens: turnUsage.cachedInputTokens } : {}
				} : void 0;
				if (usage) emitChunk({
					type: "usage",
					usage
				});
				if (terminal.type === "turn_failed") {
					emitChunk({
						type: "finish",
						reason: {
							kind: "aborted",
							failure: {
								message: terminal.error,
								code: "PASEO_TURN_FAILED"
							}
						}
					});
					const streamRecords = [...accumulator.snapshot()];
					const seq = this.session.append("assistant/attempt", {
						turn,
						step,
						stream: streamRecords
					}).seq;
					this.dispatch.emit("agent/assistant-stream", { frame: {
						type: "end",
						attemptId,
						revision: ++this.streamRevision,
						index: chunkIndex,
						outcome: {
							kind: "committed",
							eventType: "assistant/attempt",
							seq
						}
					} });
					throw new Error(terminal.error);
				}
				const interrupted = terminal.type === "turn_canceled" || signal.aborted;
				emitChunk({
					type: "finish",
					reason: interrupted ? {
						kind: "aborted",
						failure: {
							message: "Canceled by DSH",
							code: "CANCELED"
						}
					} : invokedTools.length > 0 ? { kind: "tool-calls" } : { kind: "stop" }
				});
				const streamRecords = [...accumulator.snapshot()];
				const blocks = assembler.blocks();
				const message = createAssistantMessage({
					content: blocks.length > 0 ? blocks : [{
						type: "text",
						text: ""
					}],
					source: {
						provider: selection.provider,
						model: selection.model
					}
				});
				const seq = this.session.append("assistant/message", {
					turn,
					step,
					message,
					stream: streamRecords,
					...usage ? { usage } : {},
					...interrupted ? { interrupted: true } : {}
				}, { surfaceOp: "append" }).seq;
				this.dispatch.emit("agent/assistant-stream", { frame: {
					type: "end",
					attemptId,
					revision: ++this.streamRevision,
					index: chunkIndex,
					outcome: {
						kind: "committed",
						eventType: "assistant/message",
						seq
					}
				} });
				for (const tool of invokedTools) {
					this.session.append("tool/call", {
						turn,
						step,
						callId: tool.callId,
						name: tool.name,
						arguments: tool.argumentsJson
					});
					this.session.append("tool/result", {
						turn,
						step,
						message: createToolResultMessage({
							callId: tool.callId,
							content: [...tool.content],
							isError: tool.isError
						}),
						...tool.error ? { error: tool.error } : {},
						...tool.meta !== void 0 ? { meta: tool.meta } : {}
					}, { surfaceOp: "append" });
				}
				return {
					invokedTools,
					interrupted,
					textAfterTool: textAfterToolCall
				};
			};
			let terminal = await awaitPaseoTurn(promptForSend, images);
			let continuationCount = 0;
			while (true) {
				const result = settleStep(terminal);
				if (result.interrupted) {
					turnEndReason = {
						kind: "aborted",
						reason: abortedCancelCause(signal) ?? { kind: "user" }
					};
					break;
				}
				if (result.invokedTools.length > 0 && !result.textAfterTool && continuationCount < 2) {
					this.session.append("step/end", {
						turn,
						step
					});
					stepOpened = false;
					step += 1;
					phase.step = step;
					this.session.append("step/start", {
						turn,
						step
					});
					stepOpened = true;
					this.session.append("request/context", requestContext);
					continuationCount += 1;
					terminal = await awaitPaseoTurn("Continue the current request using the completed tool result. If the task is done, reply with the concise result.");
					continue;
				}
				break;
			}
			return this.inbox.hasPending;
		} catch (error) {
			const cause = abortedCancelCause(signal);
			if (cause) turnEndReason = {
				kind: "aborted",
				reason: cause
			};
			else {
				this.dispatch.emit("agent/error", {
					turn,
					step,
					error
				});
				turnEndReason = {
					kind: "error",
					error: error instanceof LlmError ? error.failure : {
						message: errorChain(error),
						code: "UNKNOWN"
					}
				};
			}
			return false;
		} finally {
			unsubscribe?.();
			this.activeTurnTools = void 0;
			this.activeTurnSignal = void 0;
			if (stepOpened) this.session.append("step/end", {
				turn,
				step
			});
			this.session.append("turn/end", {
				turn,
				reason: turnEndReason
			});
		}
	}
};
// lib/types/index.js
/**
* Paseo-backed concrete DSH agent-loop plugin replacing `@deepseek-ai/dsh-agent-loop` per profile.
*
* @module @winterhuan/dsh-agent-loop-paseo
*/
var __addDisposableResource = function(env, value, async) {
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
		if (inner) dispose = function() {
			try {
				inner.call(this);
			} catch (e) {
				return Promise.reject(e);
			}
		};
		env.stack.push({
			value,
			dispose,
			async
		});
	} else if (async) env.stack.push({ async: true });
	return value;
};
var __disposeResources = (function(SuppressedError) {
	return function(env) {
		function fail(e) {
			env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
			env.hasError = true;
		}
		var r, s = 0;
		function next() {
			while (r = env.stack.pop()) try {
				if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
				if (r.dispose) {
					var result = r.dispose.call(r.value);
					if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) {
						fail(e);
						return next();
					});
				} else s |= 1;
			} catch (e) {
				fail(e);
			}
			if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
			if (env.hasError) throw env.error;
		}
		return next();
	};
})(typeof SuppressedError === "function" ? SuppressedError : function(error, suppressed, message) {
	var e = new Error(message);
	return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
var FileBackedBindingStore = class {
	filePath;
	entries = /* @__PURE__ */ new Map();
	constructor(filePath) {
		this.filePath = filePath;
		if (!filePath) return;
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8"));
			if (!isRecord(parsed)) return;
			for (const [key, value] of Object.entries(parsed)) {
				if (!isRecord(value)) continue;
				const paseoAgentId = readString(value, "paseoAgentId");
				const provider = readString(value, "provider");
				const model = readString(value, "model");
				if (!paseoAgentId || !provider || !model) continue;
				this.entries.set(key, {
					paseoAgentId,
					provider,
					model,
					thinkingOptionId: readString(value, "thinkingOptionId"),
					workspaceId: readString(value, "workspaceId"),
					supportsAppendSystemPrompt: typeof value.supportsAppendSystemPrompt === "boolean" ? value.supportsAppendSystemPrompt : void 0
				});
			}
		} catch {}
	}
	get(sessionId) {
		return this.entries.get(sessionId);
	}
	set(sessionId, binding) {
		this.entries.set(sessionId, binding);
		this.flush();
	}
	delete(sessionId) {
		if (this.entries.delete(sessionId)) this.flush();
	}
	flush() {
		if (!this.filePath) return;
		try {
			mkdirSync(dirname(this.filePath), { recursive: true });
			writeFileSync(this.filePath, JSON.stringify(Object.fromEntries(this.entries), null, 2) + "\n");
		} catch {}
	}
};
var FactoryOwnership = class {
	fiber;
	accepting = true;
	teardown = new AbortController();
	liveAgents = /* @__PURE__ */ new Set();
	constructor(fiber) {
		this.fiber = fiber;
	}
	get signal() {
		return this.teardown.signal;
	}
	isActive() {
		return this.accepting && this.fiber.state < 3;
	}
	track(dispose) {
		this.liveAgents.add(dispose);
		return () => {
			this.liveAgents.delete(dispose);
		};
	}
	async dispose() {
		if (!this.accepting) return;
		this.accepting = false;
		this.teardown.abort(/* @__PURE__ */ new Error("paseo agent loop is not active"));
		await Promise.allSettled([...this.liveAgents].map((fn) => fn()));
	}
};
/**
* Drop-in DSH agent-loop service backed by the local Paseo daemon.
* Registers `modelSelection` and `inbox` projections, `ctx.agents.setFactory`, `paseo:<provider>` on `ctx.llm`,
* and a shared loopback HTTP MCP server bridging scoped DSH tools into Paseo agents.
*/
var PaseoAgentLoop = class extends Service {
	config;
	static inject = [
		"agents",
		"sessions",
		"llm",
		"tools",
		"systemPrompt",
		"sessionProjections",
		"sessionData"
	];
	static Config = z.object({
		daemonUrl: z.union([z.string(), z.const(void 0)]),
		paseoHome: z.union([z.string(), z.const(void 0)]),
		defaultProvider: z.union([z.string(), z.const(void 0)]),
		defaultModel: z.union([z.string(), z.const(void 0)]),
		bindingsFile: z.union([z.string(), z.const(void 0)]),
		enableMcpBridge: z.boolean().default(true),
		rpcTimeoutMs: z.number().step(1).min(1e3).max(6e5).default(3e4)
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
		createFromData: (ownerCtx, data, options) => this.createFromData(ownerCtx, data, options)
	};
	constructor(ctx, config = {}) {
		super(ctx, "paseoAgentLoop");
		this.config = config;
		this.runtime = { ctx };
		this.ownership = new FactoryOwnership(ctx.fiber);
		this.daemon = config.transport ?? new PaseoDaemonClient({
			url: config.daemonUrl,
			paseoHome: config.paseoHome,
			rpcTimeoutMs: config.rpcTimeoutMs
		});
		this.llmAdapter = new PaseoLlmAdapter(this.daemon, { ...config.defaultProvider && config.defaultModel ? { auxiliaryRoute: {
			provider: config.defaultProvider,
			model: config.defaultModel
		} } : {} });
		this.bindings = new FileBackedBindingStore(config.bindingsFile);
	}
	async [Service.init]() {
		const ctx = this.runtime.ctx;
		ctx.effect(() => async () => {
			await this.ownership.dispose();
			await this.mcpBridge.dispose();
			if (!this.config.transport) await this.daemon.dispose();
		}, "paseoAgentLoop.teardown()");
		this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition);
		this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition);
		ctx.effect(() => ctx.agents.setFactory(this.factory), "paseoAgentLoop.setFactory()");
		ctx.systemPrompt.variable("provider", (context) => context.modelSelection?.provider ?? context.agent?.options.provider);
		ctx.systemPrompt.variable("model", (context) => context.modelSelection?.model ?? context.agent?.options.model);
		const routes = await this.llmAdapter.refreshProviders().catch(() => []);
		if (routes.length > 0) {
			const handle = ctx.llm.registerAdapter([...routes], this.llmAdapter);
			this.adapterHandle = handle;
			ctx.effect(() => () => {
				handle();
			}, "paseoAgentLoop.llmAdapter()");
		}
	}
	/** Re-query live Paseo providers and atomically update the `paseo:<provider>` routes on `ctx.llm`.
	* @param signal - optional cancellation signal for provider discovery.
	* @returns the refreshed DSH provider routes.
	*/
	async refreshCatalog(signal) {
		const routes = await this.llmAdapter.refreshProviders(signal);
		if (this.adapterHandle) this.adapterHandle.replace([...routes]);
		else if (routes.length > 0) {
			const handle = this.runtime.ctx.llm.registerAdapter([...routes], this.llmAdapter);
			this.adapterHandle = handle;
			this.runtime.ctx.effect(() => () => {
				handle();
			}, "paseoAgentLoop.llmAdapter()");
		}
		return routes;
	}
	/** Explicitly archive the Paseo agent bound to a deleted DSH session.
	* @param sessionId - DSH session whose remote binding should be removed.
	* @param signal - optional cancellation signal for the archive request.
	*/
	async archiveSessionBinding(sessionId, signal) {
		const binding = this.bindings.get(sessionId);
		if (!binding) return;
		this.bindings.delete(sessionId);
		await this.daemon.archiveAgent(binding.paseoAgentId, signal);
	}
	async createAgent(ownerCtx, options) {
		const env_1 = {
			stack: [],
			error: void 0,
			hasError: false
		};
		try {
			const data = await this.runtime.ctx.sessionData.create(options.sessionId, options.meta ? { ...options.meta } : void 0, {
				...options.seed !== void 0 ? { seed: options.seed } : {},
				...options.inheritedEventCount !== void 0 ? { inheritedEventCount: options.inheritedEventCount } : {},
				...options.parentSource !== void 0 ? { parentSource: options.parentSource } : {}
			});
			let session;
			try {
				session = this.runtime.ctx.sessions.prepare(data, { mode: "create" });
			} catch (error) {
				await data.close().catch(() => void 0);
				throw error;
			}
			const preparation = __addDisposableResource(env_1, SessionPreparation.create(session), false);
			return this.initializeAgent(ownerCtx, {
				session: preparation.session,
				data,
				agentOptions: options.agentOptions ?? {},
				setup: options.setup,
				signal: options.signal,
				source: "startup"
			});
		} catch (e_1) {
			env_1.error = e_1;
			env_1.hasError = true;
		} finally {
			__disposeResources(env_1);
		}
	}
	async createFromData(ownerCtx, data, options) {
		const env_2 = {
			stack: [],
			error: void 0,
			hasError: false
		};
		try {
			let session;
			try {
				session = this.runtime.ctx.sessions.prepare(data, { mode: options.mode });
				if (options.mode === "restore" && options.signal?.aborted !== true) await data.flush();
			} catch (error) {
				await data.close().catch(() => void 0);
				throw error;
			}
			const preparation = __addDisposableResource(env_2, SessionPreparation.create(session), false);
			return this.initializeAgent(ownerCtx, {
				session: preparation.session,
				data,
				agentOptions: options.agentOptions ?? {},
				setup: options.setup,
				signal: options.signal,
				source: options.mode === "create" ? "startup" : "resume"
			});
		} catch (e_2) {
			env_2.error = e_2;
			env_2.hasError = true;
		} finally {
			__disposeResources(env_2);
		}
	}
	async resume(ownerCtx, options) {
		const env_3 = {
			stack: [],
			error: void 0,
			hasError: false
		};
		try {
			if (this.runtime.ctx.get("sessionPersistence") === void 0) throw new Error("cannot resume: session persistence is not configured");
			const data = await this.runtime.ctx.sessionData.open(options.resumeSessionId, {
				mode: "write",
				...options.signal ? { signal: options.signal } : {}
			});
			let session;
			try {
				session = this.runtime.ctx.sessions.prepare(data, { mode: "restore" });
				if (options.signal?.aborted !== true) await data.flush();
			} catch (error) {
				await data.close().catch(() => void 0);
				throw error;
			}
			const preparation = __addDisposableResource(env_3, SessionPreparation.create(session), false);
			return this.initializeAgent(ownerCtx, {
				session: preparation.session,
				data,
				agentOptions: options.agentOptions ?? {},
				setup: options.setup,
				signal: options.signal,
				source: "resume"
			});
		} catch (e_3) {
			env_3.error = e_3;
			env_3.hasError = true;
		} finally {
			__disposeResources(env_3);
		}
	}
	async initializeAgent(ownerCtx, options) {
		const { session, data, agentOptions, setup, signal: callerSignal, source } = options;
		const id = session.id;
		const loopCtx = this.runtime.ctx;
		const abort = new AbortController();
		const onCallerAbort = () => abort.abort(callerSignal?.reason ?? /* @__PURE__ */ new Error(`agent "${id}" creation aborted`));
		const onFactoryTeardown = () => abort.abort(this.ownership.signal.reason);
		callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
		this.ownership.signal.addEventListener("abort", onFactoryTeardown, { once: true });
		let machine;
		let detachSession;
		let detachAgent;
		let disposing;
		let ready = false;
		const teardown = () => disposing ??= (async () => {
			abort.abort(/* @__PURE__ */ new Error(`agent "${id}" lifecycle disposed`));
			callerSignal?.removeEventListener("abort", onCallerAbort);
			this.ownership.signal.removeEventListener("abort", onFactoryTeardown);
			try {
				if (machine) {
					machine.cancel({ kind: "disposed" }, { keepInbox: !ready });
					await machine.whenIdle();
					machine.cleanupLocalResources();
					await machine.scope.dispose();
				}
			} finally {
				await data.close().catch(() => void 0);
				detachAgent?.();
				detachSession?.();
				untrack();
			}
		})();
		let unfollowOwner;
		const dispose = async () => {
			try {
				await teardown();
			} finally {
				await unfollowOwner?.();
			}
		};
		const untrack = this.ownership.track(dispose);
		try {
			ownerCtx.fiber.assertActive();
			if (!this.ownership.isActive()) throw new Error("paseo agent loop is not active");
			callerSignal?.throwIfAborted();
			const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn;
			const projections = {
				modelSelection: this.modelProjectionHandle.readerFor(session),
				inbox: this.inboxProjectionHandle.readerFor(session)
			};
			const daemon = this.daemon;
			const mcpBridge = this.mcpBridge;
			const llmAdapter = this.llmAdapter;
			const bindings = this.bindings;
			const defaults = {
				defaultProvider: this.config.defaultProvider,
				defaultModel: this.config.defaultModel,
				enableMcpBridge: this.config.enableMcpBridge !== false
			};
			unfollowOwner = ownerCtx.effect(function* () {
				machine = new PaseoAgent(loopCtx, id, agentOptions, session, projections, lastTurn, abort.signal, daemon, mcpBridge, llmAdapter, bindings, defaults);
				yield () => teardown();
			}, `paseoAgentLoop.lifecycle(${id})`);
			if (!machine) throw new Error(`agent "${id}" failed to initialize`);
			const agent = machine;
			const liveMachine = machine;
			return await liveMachine.runMaintenance(async () => {
				await data.flush();
				detachSession = liveMachine.ctx.sessions.enter(session);
				liveMachine.ctx.sessions.announce(session);
				liveMachine.inbox.restoreInterrupted();
				(await setup?.(liveMachine.ctx, agent))?.commit();
				detachAgent = loopCtx.agents.enter(agent);
				await loopCtx.agents.announce(agent, source, abort.signal);
				ready = true;
				callerSignal?.removeEventListener("abort", onCallerAbort);
				return {
					agent,
					dispose
				};
			});
		} catch (error) {
			await dispose().catch(() => void 0);
			throw error;
		}
	}
};
export { DshToolMcpBridge, PASEO_PROVIDER_PREFIX, PaseoAgent, PaseoAgentLoop, PaseoAgentLoop as default, PaseoDaemonClient, PaseoInbox, PaseoLlmAdapter, defaultModeForProvider, formatPaseoProvider, inboxProjectionDefinition, inferContextWindow, isRecord, parsePaseoPermissionNotification, parsePaseoPermissionRequest, parsePaseoProvider, parsePaseoStreamEvent, readNumber, readPaseoWebSocketText, readString, supportsStrictMcpToolPolicy };
