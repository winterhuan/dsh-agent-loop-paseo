---
description: "让 DSH Student 会话通过本地 Paseo daemon 运行，同时保留 DSH 工具、审批、会话和模型选择。"
kind: "package-bundle"
---

# @winterhuan/dsh-agent-loop-paseo

[English](README.md) | 中文

## Summary

让 DSH agent-loop 通过本地 Paseo daemon 运行。组合包可在指定 profile 中替换默认循环，保留 DSH 会话与收件箱，通过回环 MCP 暴露按会话隔离的 DSH 工具，桥接审批、转发图片，并注册实时 `paseo:<provider>` 模型路由。同一 Provider 的切模保持原会话；跨 Provider 切换使用有界的会话接续上下文。

## Table of Contents

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

使用 Node.js `^22.19.0 || >=24`、pnpm `11.7.0` 和 DSH `0.3.0-rc.2`。Paseo 桌面 daemon 必须已经运行，并通过本地 `paseo.pid` 暴露 WebSocket 端点。此组合包面向已经提供标准 DSH Web、Student 或 headless 服务的 profile。

### 安装本地构建

先构建包，再将它加入隔离 profile。补丁会禁用默认 `agent-loop`，将默认模型指向 Paseo 路由，禁用会抢占同一默认路由的 DeepSeek 适配器，并挂载此组合包。

```sh
pnpm install --frozen-lockfile
pnpm run build
dsh plugin --profile student-paseo add "$PWD"
```

修改包后重启 profile。进行源码验收时，请保持 `DSH_HOME` 和文档目录隔离；真实 DSH 检查通过前不要替换日常 profile。

### 配置 profile

内置补丁默认使用 `paseo:codebuddy-code` 和模型 `deepseek-v4.1-flash`。可以通过 DSH 标准模型选择器或 profile 补丁覆盖模型选择：

```yaml
- id: agent-default-model
  config:
    provider: paseo:codex-dafeiyu
    model: gpt-6.3-astra
```

Paseo Provider 以 `paseo:<provider>` 暴露。DSH Student profile 独占这些直连路由；Study 的旧 `paseo-pool` 仍是独立的后台容灾路由。

-----

<a id="understand-the-implementation"></a>
## 理解实现

循环将 DSH 保留为会话和工具权威源。`PaseoDaemonClient` 直接访问本地 Paseo WebSocket RPC，不再启动 CLI 子进程。`PaseoAgent` 负责 DSH turn 和 step 事件、持久收件箱、流式帧、模型变化、取消和恢复。`DshToolMcpBridge` 为每个会话挂载带 Bearer token 的 HTTP MCP 端点，并通过按作用域筛选的 DSH 工具注册表执行调用，因此 Student 工具、确认卡、SQLite 写入和工具元数据仍留在 DSH 内部。

循环会把组装后的系统指令传给 Paseo，将图片附件转成 Base64 负载，把 Paseo 权限请求映射到 DSH `userQuestions`，并将 Provider 用量记录为 DSH assistant 用量。同一 Provider 的模型和思考等级变化使用 daemon RPC；跨 Provider 变化会归档旧 Paseo agent，并用近期 DSH 消息的有界文本启动新 agent。

同一目录下的多个 DSH 会话可以共用一个 Paseo 工作区，每个会话单独绑定自己的 agent。工作区所属的项目由 Paseo 决定。如果 Paseo 明确报告保存的工作区 ID 不存在，插件会用 DSH 会话的原目录重试创建 agent 一次，并记录 Paseo 返回的新工作区 ID。超时和其他错误不会触发重试。

生成会话标题和压缩上下文时，每个 daemon 共用一个名为 `DSH auxiliary` 的后台工作区。Paseo 托管该目录，不为它登记项目。每次请求都使用单独的后台 agent，禁用工具，插件在流结束时归档该 agent。手动归档工作区后，下次请求会重建工作区。daemon 需要支持无所属项目的工作区、后台工作区和 agent，以及工作区创建回执。缺少任一能力时，辅助请求会报错，不会创建可见项目。

### 验证此包

在此目录运行包检查：

```sh
pnpm run typecheck
pnpm run build
pnpm run test
```

浏览器测试使用单独的 Paseo daemon，将隔离 DSH profile 的 `agent-loop-paseo.config.paseoHome` 指向该实例的临时目录。安装本地构建，重启测试进程并硬刷新 Web 客户端。在同一目录新建两个会话，确认两者均生成标题，且 Paseo 只显示对话所在的项目。另需验证普通回答、Student 工具、审批卡、图片消息，以及同 Provider 和跨 Provider 的模型切换。

-----

<a id="further-exploration"></a>
## 进一步阅读

源码按职责拆分：`src/daemon-client.ts` 负责 daemon 协议，`src/mcp-bridge.ts` 负责回环工具服务器，`src/inbox.ts` 负责持久队列投影，`src/paseo-agent.ts` 负责 DSH Agent 实现。`cordis.patch.yml` 是 profile 的启用契约。

-----

<a id="model-experience"></a>
## 模型体验

### Paseo 驱动的 DSH 会话

#### What the model sees

DSH 请求包含组装后的系统提示、用户和会话消息、可见的 Student 工具及工具结果。Provider 支持时，Paseo 会在创建 agent 时接收系统指令；否则桥接层把它放进首个 prompt。按会话隔离的 DSH 工具通过回环 MCP 展示，结果再写回 DSH 会话。模型路由使用 `paseo:<provider>`。

#### Token effect

每一轮由选中的 Paseo Provider 和模型生成。桥接层记录请求上下文及输入、缓存输入和输出用量，供 DSH token meter 使用；当 Provider 将工具参数和结果纳入对话时，它们也会占用上下文。

#### KV Cache effect

同一会话的 Paseo agent 会保留 Provider 侧历史，因此可能复用 Provider 自己的缓存。切换 Provider 时，新 agent 会收到当前系统指令、最新的 DSH 技能清单和最近 12,000 个字符的对话。历史中的系统消息、开发者消息和技能清单不占用这 12,000 个字符。能否复用缓存取决于新的 Provider。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- Paseo Provider 各自拥有工具、模式、权限和上下文语义；桥接层会归一化 DSH 契约，但无法让所有 Provider 完全一致。
- 跨 Provider 接续是有界文本，不是无损的 Provider 原生会话导入，因为 Paseo 没有提供结构化 DSH Session 种子接口。
- MCP 工具参数要等 Provider 完成工具调用后才发送；因此 Student UI 卡片保持完成结果的正常行为，不提供 Provider token 级预览。
- 插件目前依赖本地 Paseo daemon；Paseo 不可用时不会替代默认 DSH 循环。

-----

<a id="dev-note"></a>
### 开发备注

此包在父工作区维护，profile 组合与真实客户端验收仍在持续进行。不要修改 `upstream/`；它只作为 DSH 契约参考。
