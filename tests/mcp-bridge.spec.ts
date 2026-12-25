import { afterEach, expect, it, vi } from 'vitest'
import { DshToolMcpBridge } from '../src/mcp-bridge.ts'

let bridge: DshToolMcpBridge | undefined

afterEach(async () => {
  await bridge?.dispose()
  bridge = undefined
})

it('authenticates per-agent loopback MCP endpoints, lists tools, and forwards tools/call with callId', async () => {
  bridge = new DshToolMcpBridge()
  const callTool = vi.fn(async (name: string, args: Record<string, unknown>, callId: string) => ({
    content: [{ type: 'text' as const, text: `${name}:${String(args.title)}:${callId}` }],
    isError: false,
    meta: { kind: 'openmaic-render', title: String(args.title) },
  }))

  const mounted = await bridge.registerAgent('session-1', {
    listTools: () => [{
      name: 'openmaic_render',
      description: 'Render an inline card.',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    }],
    callTool,
  })

  // Missing or wrong auth fails with 401
  const unauth = await fetch(mounted.server.url, { method: 'POST', body: '{}' })
  expect(unauth.status).toBe(401)

  const headers = { 'content-type': 'application/json', ...(mounted.server.headers ?? {}) }

  // initialize
  const initRes = await fetch(mounted.server.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  })
  expect(initRes.status).toBe(200)
  const initJson = await initRes.json() as { result: { serverInfo: { name: string } } }
  expect(initJson.result.serverInfo.name).toBe('dsh-agent-loop-paseo')

  // tools/list
  const listRes = await fetch(mounted.server.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })
  const listJson = await listRes.json() as { result: { tools: Array<{ name: string }> } }
  expect(listJson.result.tools.map(t => t.name)).toEqual(['openmaic_render'])

  // tools/call
  const callRes = await fetch(mounted.server.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'openmaic_render', arguments: { title: 'Fractions' }, _meta: { callId: 'call_ext_42' } },
    }),
  })
  const callJson = await callRes.json() as { result: { content: Array<{ text: string }>; isError: boolean } }
  expect(callJson.result.isError).toBe(false)
  expect(callJson.result.content[0]?.text).toBe('openmaic_render:Fractions:call_ext_42')
  expect(callTool).toHaveBeenCalledWith('openmaic_render', { title: 'Fractions' }, 'call_ext_42')

  // After unmount, endpoint returns 404
  mounted.dispose()
  const gone = await fetch(mounted.server.url, { method: 'POST', headers, body: '{}' })
  expect(gone.status).toBe(404)
})
