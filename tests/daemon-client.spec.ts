import { expect, it, onTestFinished, vi } from 'vitest'
import { PaseoDaemonClient, parsePaseoPermissionNotification, readPaseoWebSocketText } from '../src/daemon-client.ts'

function mockDaemon(...replies: Record<string, unknown>[]) {
  const requests: Record<string, unknown>[] = []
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
      const payload = message ? replies.shift() : { status: 'server_info' }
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
  return { client, requests }
}

const params = { provider: 'codebuddy-3', cwd: '/tmp/study', model: 'default-model' }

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
