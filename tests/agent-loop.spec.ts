import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { expect, it, onTestFinished, vi } from 'vitest'
import PaseoAgentLoop, {
  type PaseoAuxiliaryAgentParams,
  type PaseoCreateAgentParams,
  type PaseoCreatedAgent,
  type PaseoDaemonTransport,
  type PaseoStreamEvent,
} from '../src/index.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test-catalog': { kind: 'test-catalog'; form: 'catalog' }
  }
}

class MockPaseoDaemon implements PaseoDaemonTransport {
  private counter = 0
  readonly created: Array<{ id: string; params: PaseoCreateAgentParams }> = []
  readonly sent: Array<{ agentId: string; text: string; behavior: string; images?: readonly { data: string; mimeType: string }[] }> = []
  readonly modelUpdates: Array<{ agentId: string; modelId: string | null }> = []
  readonly thinkingUpdates: Array<{ agentId: string; thinkingOptionId: string | null }> = []
  readonly archived: string[] = []
  readonly canceled: string[] = []
  readonly permissionReplies: Array<{ agentId: string; requestId: string; allow: boolean; optionId?: string }> = []
  private readonly listeners = new Map<string, Set<(event: PaseoStreamEvent) => void>>()
  onTurn?: (agentId: string, prompt: string, params?: PaseoCreateAgentParams) => Promise<void>

  emit(agentId: string, event: PaseoStreamEvent): void {
    const subs = this.listeners.get(agentId)
    if (!subs) return
    for (const fn of [...subs]) fn(event)
  }

  async listProviders() {
    return [
      { id: 'codex-dafeiyu', label: '大肥鱼', available: true, defaultMode: 'auto-review', modes: ['auto', 'auto-review'] },
      { id: 'codebuddy-code', label: 'CodeBuddy', available: true, defaultMode: 'acceptEdits', supportsAppendSystemPrompt: false, modes: ['acceptEdits', 'plan'] },
    ]
  }

  async listModels(provider: string) {
    if (provider === 'codex-dafeiyu') {
      return [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', thinkingOptionIds: ['low', 'medium', 'high', 'xhigh'], contextWindow: 258_400 }]
    }
    return [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', thinkingOptionIds: ['low', 'high'], defaultThinkingOptionId: 'high', contextWindow: 256_000 },
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', thinkingOptionIds: ['low', 'high'], contextWindow: 200_000 },
    ]
  }

  async ensureWorkspace(cwd: string) {
    return `ws:${cwd}`
  }

  async createAuxiliaryAgent(params: PaseoAuxiliaryAgentParams): Promise<PaseoCreatedAgent> {
    return this.createAgent({ ...params, cwd: '/managed/helpers', workspaceId: 'ws-aux' })
  }

  async createAgent(params: PaseoCreateAgentParams): Promise<PaseoCreatedAgent> {
    const id = `paseo-agent-${++this.counter}`
    this.created.push({ id, params })
    if (params.initialPrompt !== undefined) {
      queueMicrotask(() => {
        setTimeout(() => { void this.onTurn?.(id, params.initialPrompt!, params) }, 10)
      })
    }
    return {
      id,
      provider: params.provider,
      model: params.model,
      workspaceId: params.workspaceId ?? `ws:${params.cwd}`,
      supportsAppendSystemPrompt: params.provider === 'codex-dafeiyu',
    }
  }

  async sendMessage(agentId: string, text: string, behavior: 'queue' | 'steer' | 'interrupt', _signal?: AbortSignal, images?: readonly { data: string; mimeType: string }[]): Promise<void> {
    this.sent.push({ agentId, text, behavior, ...(images?.length ? { images } : {}) })
    const created = this.created.find(c => c.id === agentId)
    queueMicrotask(() => {
      setTimeout(() => { void this.onTurn?.(agentId, text, created?.params) }, 10)
    })
  }

  async cancelAgent(agentId: string): Promise<void> { this.canceled.push(agentId) }
  async archiveAgent(agentId: string): Promise<void> { this.archived.push(agentId) }
  async setModel(agentId: string, modelId: string | null): Promise<void> { this.modelUpdates.push({ agentId, modelId }) }
  async setThinkingOption(agentId: string, thinkingOptionId: string | null): Promise<void> { this.thinkingUpdates.push({ agentId, thinkingOptionId }) }
  async respondPermission(agentId: string, requestId: string, allow: boolean, optionId?: string): Promise<void> {
    this.permissionReplies.push({ agentId, requestId, allow, ...(optionId ? { optionId } : {}) })
  }

  async subscribeAgent(agentId: string, listener: (event: PaseoStreamEvent) => void): Promise<() => void> {
    let set = this.listeners.get(agentId)
    if (!set) { set = new Set(); this.listeners.set(agentId, set) }
    set.add(listener)
    return () => { set?.delete(listener) }
  }

  async dispose(): Promise<void> { this.listeners.clear() }
}

async function setupFixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  const daemon = new MockPaseoDaemon()
  await ctx.plugin(PaseoAgentLoop, {
    transport: daemon,
    defaultProvider: 'codebuddy-code',
    defaultModel: 'deepseek-v4.1-flash',
    enableMcpBridge: true,
  })
  return { ctx, daemon }
}

it('registers paseo:<provider> catalog with contextWindow, reasoning efforts, and working single-turn stream()', async () => {
  const { ctx, daemon } = await setupFixture()
  const providers = ctx.llm.listProviders()
  expect(providers.map(p => p.id).sort()).toEqual(['paseo:codebuddy-code', 'paseo:codex-dafeiyu'])

  const resolved = await ctx.llm.resolveModelInfo('paseo:codex-dafeiyu', 'gpt-6.3-astra')
  expect(resolved.context?.contextWindow).toBe(258_400)
  expect(resolved.reasoning?.efforts.map(e => e.id)).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(resolved.reasoning?.defaultEffort).toBeUndefined()

  daemon.onTurn = async (agentId) => {
    daemon.emit(agentId, { type: 'assistant_delta', text: 'Title: ' })
    daemon.emit(agentId, { type: 'assistant_delta', text: 'Fractions' })
    daemon.emit(agentId, { type: 'turn_completed', usage: { inputTokens: 12, outputTokens: 4 } })
  }

  let text = ''
  for await (const chunk of ctx.llm.stream({
    provider: 'paseo:codex-dafeiyu',
    model: 'gpt-6.3-astra',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Summarize title' }], source: { kind: 'user' } })],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  expect(text).toBe('Title: Fractions')
  expect(daemon.created[0]?.params).toMatchObject({ workspaceId: 'ws-aux', toolPolicy: { unmatched: 'deny' } })
  expect(daemon.archived).toEqual(['paseo-agent-1'])
})

it('executes DSH tools via loopback HTTP MCP, preserves presentationMeta, passes TokenMeter, and handles all 3 model switches without archiving on dispose', async () => {
  const { ctx, daemon } = await setupFixture()
  const permAsk = vi.fn(async () => ({ answers: [{ id: 'perm-1', selected: ['Allow once'] }] }))
  ctx.on('user-questions/request', permAsk)

  const renderCard = defineTool({
    name: 'openmaic_render',
    description: 'Render interactive study card',
    parameters: { title: { type: 'string', required: true, description: 'Card title' } },
    output: {
      schema: { type: 'string' as const },
      render: (_args, value) => [{ type: 'text' as const, text: String(value) }],
      presentationMeta: (args) => ({ kind: 'openmaic-render', title: args.title }),
    },
    execute: async (args) => `Rendered ${args.title}`,
  })

  const handle = await ctx.agents.create({
    sessionId: SessionId('student-paseo-1'),
    meta: { cwd: '/tmp/student-work' },
    agentOptions: { provider: 'paseo:codebuddy-code', model: 'deepseek-v4.1-flash' },
    setup: (agentCtx) => {
      agentCtx.tools.register(renderCard)
      agentCtx.systemPrompt.section({ name: 'student-persona', order: 10, text: 'Be a warm elementary tutor.' })
    },
  })

  // Turn 1: Paseo agent calls our loopback HTTP MCP server and requests a permission
  daemon.onTurn = async (agentId, _prompt, params) => {
    const mcp = params?.mcpServers?.dsh
    expect(mcp?.type).toBe('http')
    const headers = { 'content-type': 'application/json', ...(mcp?.headers ?? {}) }
    const callRes = await fetch(mcp!.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'openmaic_render', arguments: { title: 'Unit 9 Senses' }, _meta: { callId: 'call_study_1' } },
      }),
    })
    const callJson = await callRes.json() as { result: { content: Array<{ text: string }> } }
    expect(callJson.result.content[0]?.text).toBe('Rendered Unit 9 Senses')

    daemon.emit(agentId, {
      type: 'permission_requested',
      request: {
        requestId: 'perm-1',
        title: 'Run helper',
        options: [{ id: 'opt-allow', label: 'Allow once', behavior: 'allow' }, { id: 'opt-deny', label: 'Deny', behavior: 'deny' }],
      },
    })
    await new Promise(r => setTimeout(r, 20))
    daemon.emit(agentId, { type: 'reasoning_delta', text: 'Planning card.' })
    daemon.emit(agentId, { type: 'assistant_delta', text: 'Here is your card!' })
    daemon.emit(agentId, { type: 'turn_completed', usage: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 20 } })
  }

  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Teach me Unit 9' }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()

  // Verify system prompt was inlined for codebuddy-code (supportsAppendSystemPrompt: false)
  expect(daemon.sent[0]?.text).toContain('Be a warm elementary tutor.')
  // Verify permission was bridged through ctx.userQuestions
  expect(permAsk).toHaveBeenCalledTimes(1)
  expect(daemon.permissionReplies).toEqual([{ agentId: 'paseo-agent-1', requestId: 'perm-1', allow: true, optionId: 'opt-allow' }])

  // Verify exact DSH Session events including tool/call (no mcp__ prefix) and tool/result presentationMeta
  const events = handle.agent.session.snapshotEvents()
  const toolCall = events.find(e => e.type === 'tool/call')
  const toolResult = events.find(e => e.type === 'tool/result')
  const assistantMsg = events.find(e => e.type === 'assistant/message')
  expect(toolCall?.type === 'tool/call' && toolCall.data.name).toBe('openmaic_render')
  expect(toolResult?.type === 'tool/result' && toolResult.data.meta).toEqual({ kind: 'openmaic-render', title: 'Unit 9 Senses' })
  expect(assistantMsg?.type === 'assistant/message' && assistantMsg.data.usage).toEqual({ inputTokens: 100, outputTokens: 25, cacheReadTokens: 20 })

  // Turn 2: Same provider -> in-place model switch + thinking reset to null (Provider default)
  daemon.onTurn = async (agentId) => {
    daemon.emit(agentId, { type: 'assistant_delta', text: 'Switched in place!' })
    daemon.emit(agentId, { type: 'turn_completed', usage: { inputTokens: 50, outputTokens: 10 } })
  }
  handle.agent.model.select({
    provider: 'paseo:codebuddy-code',
    model: 'glm-5.3-flash',
    reasoningEffort: brandString<ReasoningEffortId>('high'),
  })
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Next question' }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
  expect(daemon.modelUpdates).toEqual([{ agentId: 'paseo-agent-1', modelId: 'glm-5.3-flash' }])
  expect(daemon.thinkingUpdates).toEqual([{ agentId: 'paseo-agent-1', thinkingOptionId: 'high' }])

  // Reset thinking effort back to undefined ("Provider default") -> null
  handle.agent.model.select({ provider: 'paseo:codebuddy-code', model: 'glm-5.3-flash' })
  handle.agent.followup(createUserMessage({ content: [], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
  expect(daemon.thinkingUpdates.at(-1)).toEqual({ agentId: 'paseo-agent-1', thinkingOptionId: null })
  expect(daemon.sent.at(-1)?.text).toContain('请继续')

  // Turn 4: Cross-provider switch -> archives old agent and creates codex-dafeiyu seeded with DSH history + reviewable toolPolicy
  handle.agent.model.select({ provider: 'paseo:codex-dafeiyu', model: 'gpt-6.3-astra' })
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Switch to Codex' }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
  expect(daemon.archived).toEqual(['paseo-agent-1'])
  expect(daemon.created).toHaveLength(2)
  expect(daemon.created[1]?.params.provider).toBe('codex-dafeiyu')
  expect(daemon.created[1]?.params.toolPolicy?.unmatched).toBe('ask')
  expect(daemon.sent.at(-1)?.text).toContain('[Previous Conversation Context]')
  expect(daemon.sent.at(-1)?.text).toContain('Teach me Unit 9')

  // Normal DSH dispose MUST NOT archive the active Paseo agent so resume still works!
  const archivedBeforeDispose = daemon.archived.length
  await handle.dispose()
  expect(daemon.archived).toHaveLength(archivedBeforeDispose)
})

it('keeps the prior user turn and one full catalog across provider switches', async () => {
  const { ctx, daemon } = await setupFixture()
  const catalog = 'Available skills '.repeat(800)
  ctx.on('agent/pre-step', async ({ turn }, next) => {
    const decision = await next()
    if (turn === 2 || decision.kind === 'reject') return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({
      source: { kind: 'test-catalog', form: 'catalog' },
      content: [{ type: 'text', text: turn === 1 ? catalog : 'Replacement catalog' }],
    })] }
  })
  const handle = await ctx.agents.create({
    sessionId: SessionId('paseo-catalog-handoff'),
    meta: { cwd: '/tmp/student-work' },
    agentOptions: { provider: 'paseo:codebuddy-code', model: 'deepseek-v4.1-flash' },
  })
  daemon.onTurn = async agentId => {
    daemon.emit(agentId, { type: 'assistant_delta', text: 'Understood.' })
    daemon.emit(agentId, { type: 'turn_completed' })
  }
  const send = async (text: string) => {
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
  }
  await send('Remember pinecone.')
  expect(daemon.sent[0]?.text).toContain(catalog)
  handle.agent.model.select({ provider: 'paseo:codex-dafeiyu', model: 'gpt-6.3-astra' })
  await send('What did I ask you to remember?')
  expect(daemon.sent[1]?.text).toContain('user: Remember pinecone.')
  expect(daemon.sent[1]?.text).toContain('assistant: Understood.')
  expect(daemon.sent[1]?.text.split(catalog)).toHaveLength(2)
  expect(daemon.sent[1]?.text.split('[Previous Conversation Context]').at(-1)).not.toContain('Available skills')
  handle.agent.model.select({ provider: 'paseo:codebuddy-code', model: 'deepseek-v4.1-flash' })
  await send('Back to the first provider')
  expect(daemon.sent[2]?.text).not.toContain('Available skills')
  expect(daemon.sent[2]?.text.split('Replacement catalog')).toHaveLength(2)
  expect(daemon.sent[2]?.text).toContain('user: Remember pinecone.')
  await handle.dispose()
})

it('opens a follow-up DSH step when Paseo ends immediately after an MCP tool result', async () => {
  const { ctx, daemon } = await setupFixture()
  const tool = defineTool({
    name: 'openmaic_render',
    description: 'Render a study card',
    parameters: { title: { type: 'string', required: true, description: 'Card title' } },
    output: {
      schema: { type: 'string' as const },
      render: (_args, value) => [{ type: 'text' as const, text: String(value) }],
    },
    execute: async (args) => `Rendered ${args.title}`,
  })

  const handle = await ctx.agents.create({
    sessionId: SessionId('student-paseo-tool-continuation'),
    meta: { cwd: '/tmp/student-work' },
    agentOptions: { provider: 'paseo:codebuddy-code', model: 'deepseek-v4.1-flash' },
    setup: agentCtx => { agentCtx.tools.register(tool) },
  })

  let calls = 0
  daemon.onTurn = async (agentId, _prompt, params) => {
    calls += 1
    if (calls === 1) {
      const mcp = params?.mcpServers?.dsh
      expect(mcp).toBeDefined()
      daemon.emit(agentId, { type: 'tool_call', callId: 'call-continuation', name: 'openmaic_render', status: 'running' })
      const response = await fetch(mcp!.url, {
        method: 'POST',
        headers: { ...mcp!.headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'openmaic_render', arguments: { title: 'Continuation' }, _meta: { callId: 'call-continuation' } },
        }),
      })
      expect(response.ok).toBe(true)
      daemon.emit(agentId, { type: 'turn_completed', usage: { inputTokens: 10, outputTokens: 5 } })
      return
    }
    daemon.emit(agentId, { type: 'assistant_delta', text: '工具结果已收到，卡片完成。' })
    daemon.emit(agentId, { type: 'turn_completed', usage: { inputTokens: 12, outputTokens: 8 } })
  }

  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '请生成卡片' }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()

  expect(calls).toBe(2)
  const events = handle.agent.session.snapshotEvents()
  expect(events.filter(event => event.type === 'step/start')).toHaveLength(2)
  expect(events.filter(event => event.type === 'step/end')).toHaveLength(2)
  const messages = handle.agent.session.deriveMessages()
  expect(messages.some(message => message.content.some(block => block.type === 'text' && block.text.includes('工具结果已收到')))).toBe(true)
  await handle.dispose()
})

it('supports inbox edit/remove/clear and honors agent/pre-step reject without waking Paseo', async () => {
  const { ctx, daemon } = await setupFixture()
  const handle = await ctx.agents.create({
    sessionId: SessionId('student-paseo-inbox'),
    meta: { cwd: '/tmp/student-work' },
    agentOptions: { provider: 'paseo:codebuddy-code', model: 'deepseek-v4.1-flash' },
    setup: (agentCtx) => {
      agentCtx.on('agent/pre-step', async () => ({ kind: 'reject' as const }))
    },
  })

  const m1 = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
  const m2 = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
  handle.agent.inject(m1)
  expect(handle.agent.inbox.nextStep).toHaveLength(1)
  expect(handle.agent.inbox.replace(m1.id, m2)).toBe(true)
  expect(handle.agent.inbox.nextStep[0]?.id).toBe(m2.id)
  expect(handle.agent.inbox.remove(m2.id)).toBe(true)
  expect(handle.agent.inbox.nextStep).toHaveLength(0)

  // Followup rejected by pre-step never creates a Paseo agent
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'blocked' }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
  expect(daemon.created).toHaveLength(0)
  await handle.dispose()
})

it('forwards durable DSH image attachments to the Paseo daemon as base64 images', async () => {
  const { ctx, daemon } = await setupFixture()
  const attachment: ImageAttachmentRef = {
    attachmentId: brandString<AttachmentId>('sha256:image-1'),
    mediaType: 'image/png',
    bytes: 3,
    width: 1,
    height: 1,
  }
  const attachments: Context['attachments'] = Object.create(null)
  attachments.readImage = async () => ({ ref: attachment, data: Uint8Array.from([1, 2, 3]) })
  ctx.provide('attachments', attachments)
  daemon.onTurn = async agentId => {
    daemon.emit(agentId, { type: 'assistant_delta', text: '收到图片' })
    daemon.emit(agentId, { type: 'turn_completed' })
  }
  const handle = await ctx.agents.create({
    sessionId: SessionId('student-paseo-image'),
    meta: { cwd: '/tmp/student-work' },
    agentOptions: { provider: 'paseo:codebuddy-code', model: 'deepseek-v4.1-flash' },
  })

  handle.agent.followup(createUserMessage({
    content: [{ type: 'image', attachment }],
    source: { kind: 'user' },
  }))
  await handle.agent.whenIdle()

  expect(daemon.sent.at(-1)?.images).toEqual([{ data: 'AQID', mimeType: 'image/png' }])
  await handle.dispose()
})
