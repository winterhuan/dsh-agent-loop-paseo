import { expect, it, onTestFinished, vi } from 'vitest'
import { PaseoDaemonClient, parsePaseoPermissionNotification, readPaseoWebSocketText } from '../src/daemon-client.ts'

const features = { projectlessWorkspaces: true, backgroundWorkspaces: true, backgroundAgents: true, workspaceRequestReceipts: true }

function mockDaemon(...replies: Record<string, unknown>[]) {
  const requests: Record<string, unknown>[] = []
  const hello = { status: 'server_info', features: { ...features } }
  class Socket extends EventTarget {
    static readonly OPEN = 1
    readonly readyState = Socket.OPEN

    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }

    send(text: string) {
      const { message } = JSON.parse(text) as { message?: Record<string, unknown> }
      if (message) requests.push(message)
      const payload = message ? replies.shift() : hello
      if (!payload) throw new Error('Unexpected extra RPC')
      const data = JSON.stringify({
        type: 'session',
        message: { type: message ? 'response' : 'status', payload: { requestId: message?.requestId, ...payload } },
      })
      this.dispatchEvent(new MessageEvent('message', { data }))
    }

    close() { this.dispatchEvent(new Event('close')) }
  }
  vi.stubGlobal('WebSocket', Socket)
  const client = new PaseoDaemonClient({ url: 'ws://localhost/ws' })
  onTestFinished(async () => {
    await client.dispose()
    vi.unstubAllGlobals()
  })
  return { client, requests, hello }
}

const params = { provider: 'codebuddy-3', cwd: '/tmp/study', model: 'default-model' }
const helper = { provider: 'codebuddy-3', model: 'default-model', title: 'dsh-auxiliary' }
const ws = { id: 'wks_aux', projectId: null, background: true, workspaceDirectory: '/managed/aux' }

it('shares one projectless workspace across overlapping helpers and keeps it out of directory lookups', async () => {
  const { client, requests } = mockDaemon(
    { workspace: ws },
    { agent: { id: 'title', workspaceId: ws.id } },
    { agent: { id: 'compact' } },
    { agent: { id: 'next' } },
    { entries: [] },
  )
  const agents = await Promise.all([client.createAuxiliaryAgent(helper), client.createAuxiliaryAgent(helper)])
  agents.push(await client.createAuxiliaryAgent(helper))
  expect(agents.map(a => a.id)).toEqual(['title', 'compact', 'next'])
  expect(agents.map(a => a.workspaceId)).toEqual([ws.id, ws.id, ws.id])
  expect(requests[0]).toMatchObject({
    type: 'workspace.create.request', source: { kind: 'managed_directory' },
    background: true, idempotencyKey: expect.any(String),
  })
  expect(requests).toHaveLength(4)
  for (const request of requests.slice(1)) {
    expect(request).toMatchObject({
      type: 'create_agent_request', workspaceId: ws.id, background: true,
      config: { ...helper, cwd: ws.workspaceDirectory },
    })
  }
  expect(await client.ensureWorkspace(ws.workspaceDirectory)).toBeUndefined()
})

it('uses the same durable receipt after reconnecting and skips archived managed directories', async () => {
  const { client, requests } = mockDaemon(
    { error: 'Directory not found: /managed/archived', errorCode: 'directory_not_found' },
    { workspace: ws }, { agent: { id: 'first' } },
    { error: 'Directory not found: /managed/archived', errorCode: 'directory_not_found' },
    { workspace: ws }, { agent: { id: 'second' } },
  )
  const next = new PaseoDaemonClient({ url: 'ws://localhost/ws' })
  onTestFinished(() => next.dispose())
  await client.createAuxiliaryAgent(helper)
  expect((await next.createAuxiliaryAgent(helper)).workspaceId).toBe(ws.id)
  expect(requests[0]?.idempotencyKey).not.toBe(requests[1]?.idempotencyKey)
  expect(requests[0]?.idempotencyKey).toBe(requests[3]?.idempotencyKey)
  expect(requests[1]?.idempotencyKey).toBe(requests[4]?.idempotencyKey)
})

it('recovers a manually archived helper workspace once and never falls back to a project directory', async () => {
  const replacement = { ...ws, id: 'wks_new', workspaceDirectory: '/managed/new' }
  const { client, requests } = mockDaemon(
    { workspace: ws }, { agent: { id: 'first' } }, { error: 'Workspace wks_aux not found' },
    { workspace: replacement }, { error: 'Workspace wks_new not found' },
  )
  await client.createAuxiliaryAgent(helper)
  await expect(client.createAuxiliaryAgent(helper)).rejects.toThrow('Workspace wks_new not found')
  expect(requests[3]?.idempotencyKey).not.toBe(requests[0]?.idempotencyKey)
  expect(requests[4]).toMatchObject({ workspaceId: replacement.id, background: true, config: { cwd: replacement.workspaceDirectory } })
  expect(requests).toHaveLength(5)
})

it('reuses the same key after a failed workspace request and never retries a provider error', async () => {
  const { client, requests } = mockDaemon({ error: 'permission denied' }, { workspace: ws }, { error: 'provider error' })
  await expect(client.createAuxiliaryAgent(helper)).rejects.toThrow('permission denied')
  await expect(client.createAuxiliaryAgent(helper)).rejects.toThrow('provider error')
  expect(requests[1]?.idempotencyKey).toBe(requests[0]?.idempotencyKey)
  expect(requests).toHaveLength(3)
})

it('refuses unsupported daemons and never creates a visible helper', async () => {
  const { client, requests, hello } = mockDaemon()
  hello.features.backgroundWorkspaces = false
  await expect(client.createAuxiliaryAgent(helper)).rejects.toThrow('background workspaces')
  expect(requests).toHaveLength(0)
})

it('does not issue a second creation when provisioning a new managed directory fails', async () => {
  const { client, requests } = mockDaemon({
    error: 'Directory not found: /managed', errorCode: 'directory_not_found', creation: { phase: 'failed' },
  })
  await expect(client.createAuxiliaryAgent(helper)).rejects.toThrow('Directory not found')
  expect(requests).toHaveLength(1)
})

it('lets another caller finish opening the workspace when the first is canceled', async () => {
  const { client, requests } = mockDaemon({ workspace: ws }, { agent: { id: 'second' } })
  const controller = new AbortController()
  const first = client.createAuxiliaryAgent(helper, controller.signal)
  const second = client.createAuxiliaryAgent(helper)
  controller.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  expect((await second).id).toBe('second')
  expect(requests.map(r => r.type)).toEqual(['workspace.create.request', 'create_agent_request'])
})

it.each([{ background: false }, { projectId: 'prj_user' }, { workspaceDirectory: '' }])(
  'rejects an unexpected helper workspace %j before starting an agent', async overrides => {
    const { client, requests } = mockDaemon({ workspace: { ...ws, ...overrides } })
    await expect(client.createAuxiliaryAgent(helper)).rejects.toThrow('workspace')
    expect(requests).toHaveLength(1)
  },
)

it('replaces an archived session workspace by cwd during a provider switch and caches the replacement', async () => {
  const { client, requests } = mockDaemon(
    { error: 'Workspace wks_old not found' },
    { agent: { id: 'agent-2', workspaceId: 'wks_new' } },
    { agent: { id: 'agent-3' } },
  )
  const created = await client.createAgent({ ...params, workspaceId: 'wks_old', systemPrompt: 'Teach fractions' })
  expect(created.workspaceId).toBe('wks_new')
  expect(requests[0]).toMatchObject({ type: 'create_agent_request', workspaceId: 'wks_old' })
  expect(requests[1]).toEqual({
    type: 'create_agent_request', requestId: expect.any(String), config: { ...params, systemPrompt: 'Teach fractions' },
  })
  expect(requests[1]?.requestId).not.toBe(requests[0]?.requestId)
  expect((await client.createAgent(params)).workspaceId).toBe('wks_new')
  expect(requests[2]?.workspaceId).toBe('wks_new')
})

it('drops a stale cached workspace even when the daemon returns no replacement ID', async () => {
  const { client, requests } = mockDaemon(
    { entries: [{ id: 'wks_old', workspaceDirectory: params.cwd }] },
    { error: 'Workspace wks_old not found' },
    { agent: { id: 'agent-2' } },
    { entries: [{ id: 'wks_new', workspaceDirectory: params.cwd }] },
  )
  expect(await client.ensureWorkspace(params.cwd)).toBe('wks_old')
  expect((await client.createAgent(params)).workspaceId).toBeUndefined()
  expect(requests[1]?.workspaceId).toBe('wks_old')
  expect(requests[2]).not.toHaveProperty('workspaceId')
  expect(await client.ensureWorkspace(params.cwd)).toBe('wks_new')
})

it.each(['Workspace wks_other not found', 'Provider not found', 'Permission denied'])(
  'does not repeat agent creation for %s', async error => {
    const { client, requests } = mockDaemon({ error })
    await expect(client.createAgent({ ...params, workspaceId: 'wks_old' })).rejects.toThrow(error)
    expect(requests).toHaveLength(1)
  },
)

it('reports the second error and stops after one workspace retry', async () => {
  const { client, requests } = mockDaemon(
    { error: 'Workspace wks_old not found' },
    { error: 'Workspace wks_new not found' },
  )
  await expect(client.createAgent({ ...params, workspaceId: 'wks_old' })).rejects.toThrow('Workspace wks_new not found')
  expect(requests).toHaveLength(2)
})

it('decodes text, ArrayBuffer, typed-array, and Blob WebSocket payloads', async () => {
  const text = JSON.stringify({ ok: true })
  expect(await readPaseoWebSocketText(text)).toBe(text)
  expect(await readPaseoWebSocketText(new TextEncoder().encode(text).buffer)).toBe(text)
  expect(await readPaseoWebSocketText(new Uint8Array(new TextEncoder().encode(text)))).toBe(text)
  expect(await readPaseoWebSocketText(new Blob([text]))).toBe(text)
  expect(await readPaseoWebSocketText(42)).toBeUndefined()
})

it('normalizes daemon permission notifications for the agent loop', () => {
  expect(parsePaseoPermissionNotification({
    type: 'agent_permission_request',
    payload: {
      agentId: 'paseo-agent-42',
      request: {
        id: 'permission-7',
        name: 'Skill',
        title: 'Allow skill access?',
        description: 'The agent wants to read a skill file.',
        actions: [
          { id: 'allow-once', label: 'Allow once', behavior: 'allow' },
          { id: 'deny', label: 'Deny', behavior: 'deny' },
          { id: 'invalid', label: 'Ignore', behavior: 'unknown' },
        ],
      },
    },
  })).toEqual({
    agentId: 'paseo-agent-42',
    event: {
      type: 'permission_requested',
      request: {
        requestId: 'permission-7',
        toolName: 'Skill',
        title: 'Allow skill access?',
        description: 'The agent wants to read a skill file.',
        options: [
          { id: 'allow-once', label: 'Allow once', behavior: 'allow' },
          { id: 'deny', label: 'Deny', behavior: 'deny' },
        ],
      },
    },
  })
})

it('rejects malformed or unrelated daemon notifications', () => {
  expect(parsePaseoPermissionNotification(undefined)).toBeUndefined()
  expect(parsePaseoPermissionNotification({ type: 'agent_stream', payload: {} })).toBeUndefined()
  expect(parsePaseoPermissionNotification({
    type: 'agent_permission_request',
    payload: { agentId: 'paseo-agent-42', request: { name: 'Skill' } },
  })).toBeUndefined()
})
