---
description: "Run DSH student sessions through the local Paseo daemon while preserving DSH tools, approvals, sessions, and model selection."
kind: "package-bundle"
---

# @winterhuan/dsh-agent-loop-paseo

English | [中文](README.zh.md)

## Summary

Run a DSH agent-loop through the local Paseo daemon. The bundle replaces the stock loop for a selected profile, preserves DSH sessions and inboxes, exposes scoped DSH tools through loopback MCP, bridges approvals, forwards images, and registers live `paseo:<provider>` model routes. Same-provider model changes stay in place; cross-provider changes use bounded session handoff context.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use Node.js `^22.19.0 || >=24`, pnpm `11.7.0`, and DSH `0.3.0-rc.2`. The Paseo desktop daemon must be running and expose its local `paseo.pid` WebSocket endpoint. This bundle is intended for a profile that already supplies the normal DSH Web, Student, or headless services.

### Install a local build

Build the package, then add it to an isolated profile. The patch disables the stock `agent-loop`, points the default model at a live Paseo route, disables the DeepSeek adapters that would otherwise claim the same default route, and mounts this bundle.

```sh
pnpm install --frozen-lockfile
pnpm run build
dsh plugin --profile student-paseo add "$PWD"
```

Restart the profile after changing the package. For source verification, keep `DSH_HOME` isolated and use a separate documents directory; do not replace a daily profile until the real DSH checks pass.

### Configure the profile

The bundled patch defaults to `paseo:codebuddy-code` with model `deepseek-v4.1-flash`. Override the model selection through the normal DSH model picker or a profile patch:

```yaml
- id: agent-default-model
  config:
    provider: paseo:codex-dafeiyu
    model: gpt-6.3-astra
```

Paseo providers are exposed as `paseo:<provider>`. The DSH Student profile owns these direct routes; Study's legacy `paseo-pool` remains a separate backend fallback route.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The loop keeps DSH as the session and tool authority. `PaseoDaemonClient` talks to the local Paseo WebSocket RPC instead of spawning CLI subprocesses. `PaseoAgent` owns DSH turn and step events, the durable inbox, stream frames, model changes, cancellation, and resume. `DshToolMcpBridge` mounts one bearer-token-protected HTTP MCP endpoint per session and executes calls through the scoped DSH tool registry, so Student tools, confirmation cards, SQLite writes, and tool metadata remain inside DSH.

The loop passes assembled system instructions to Paseo, forwards image attachments as base64 payloads, maps Paseo permission requests to DSH `userQuestions`, and records provider usage as DSH assistant usage. Same-provider model and thinking changes use daemon RPCs. Cross-provider changes archive the previous Paseo agent and start a new one with a bounded textual handoff from recent DSH messages.

DSH sessions in the same directory can share a Paseo workspace. Each session has its own agent binding. Paseo determines the project that owns the workspace. If Paseo reports that the saved workspace ID is missing, the plugin retries agent creation once using the original DSH session directory and records the returned workspace ID. Timeouts and other errors do not trigger a retry.

Session titles and context compaction share one background workspace named `DSH auxiliary` per daemon. Paseo manages its directory without registering a project. Each request runs in a separate background agent with tools disabled. The plugin archives that agent when the stream closes. Archiving the workspace lets the next request create a replacement. The daemon must support projectless workspaces, background workspaces and agents, and workspace creation receipts. If any capability is missing, the auxiliary request fails without creating a visible project.

### Verify the package

Run the package checks from this directory:

```sh
pnpm run typecheck
pnpm run build
pnpm run test
```

For browser tests, run a separate Paseo daemon and set `agent-loop-paseo.config.paseoHome` in the isolated DSH profile to its temporary home. Install the local build, restart the test process and hard-refresh the Web client. Create two sessions in the same directory and check that both get titles while only the conversation project appears. Also exercise a normal answer, a Student tool, an approval card, an image message and both same-provider and cross-provider model changes.

-----

<a id="further-exploration"></a>
## Further Exploration

The source modules are intentionally separated by responsibility: `src/daemon-client.ts` contains the daemon protocol, `src/mcp-bridge.ts` contains the loopback tool server, `src/inbox.ts` contains the durable queue projection, and `src/paseo-agent.ts` contains the DSH Agent implementation. `cordis.patch.yml` is the profile activation contract.

-----

<a id="model-experience"></a>
## Model Experience

### Paseo-backed DSH sessions

#### What the model sees

The DSH request includes the assembled system prompt, user/session messages, visible Student tools, and tool results. Paseo receives the system instructions at agent creation when supported; otherwise the bridge places them in the first prompt. Scoped DSH tools are advertised through loopback MCP and their results are recorded back into the DSH session. Model routes use `paseo:<provider>`.

#### Token effect

Each turn is generated by the selected Paseo provider and model. The bridge records request context and reported input, cached-input, and output usage for DSH token metering; tool arguments and results add context when the provider includes them in its conversation.

#### KV Cache effect

Same-session Paseo agents preserve provider-side history, so provider-specific cache reuse may apply. When switching providers, the new agent receives current system instructions and the latest DSH skill catalog separately from the last 12,000 characters of conversation. Historical system messages, developer messages and catalogs do not count toward that limit. Cache reuse depends on the new provider.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Paseo providers expose their own tool, mode, permission, and context semantics; the bridge normalizes the DSH contract but cannot make every provider identical.
- Cross-provider handoff is intentionally bounded text rather than a lossless provider-native transcript import, because Paseo does not expose a structured DSH Session seed API.
- MCP tool arguments are sent after the provider completes the tool call; Student UI cards therefore keep their normal completed-result behavior rather than a provider-token preview.
- The plugin currently targets the local Paseo daemon and is not a replacement for the stock DSH loop when Paseo is unavailable.

-----

<a id="dev-note"></a>
### Dev Note

This package is maintained in the parent workspace while its profile composition and real-client acceptance remain under active verification. Do not edit `upstream/`; use it only as the DSH contract reference.
