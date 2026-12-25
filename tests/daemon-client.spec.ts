import { expect, it } from 'vitest'
import { parsePaseoPermissionNotification, readPaseoWebSocketText } from '../src/daemon-client.ts'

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
