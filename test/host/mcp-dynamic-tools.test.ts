import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import { BridgeSteps, enterHostStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { resolveStepSchemas } from '../../src/host/mcp-ptc.ts'
import { mountDynamicToolChangeWatch } from '../../src/host/plugin-wiring.ts'

const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const agentFor = (id: string) => ({ id, status: 'running', session: { id } })
const ctxFor = (agent: { id: string }) => ({
  get: (key: string) => (key === 'agents' ? { get: (id: unknown) => (String(id) === agent.id ? agent : undefined) } : undefined),
}) as unknown as Context

test('mountDynamicToolChangeWatch coalesces tools/change and mcp-manager/status bursts and cleans up on dispose', async () => {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const cleanups: Array<() => void> = []
  const ctx = {
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    effect(fn: () => () => void) {
      cleanups.push(fn())
    },
  } as unknown as Context
  let bumps = 0
  let disposed = false
  const bridgeState = { bridge: { noteToolsChanged: () => { bumps += 1 } } } as never
  mountDynamicToolChangeWatch(ctx, bridgeState, () => disposed, 15)

  // Connecting status is ignored.
  for (const fn of listeners.get('mcp-manager/status') ?? []) fn('unityMCP', { state: 'connecting' })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(bumps, 0)

  // Burst of 51 dynamic tool registrations coalesces into a single bump.
  for (let i = 0; i < 51; i++) {
    for (const fn of listeners.get('tools/change') ?? []) fn()
  }
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(bumps, 1)

  // Connected status triggers a bump.
  for (const fn of listeners.get('mcp-manager/status') ?? []) fn('unityMCP', { state: 'connected' })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(bumps, 2)

  // Disposal removes listeners and cancels pending timer.
  for (const fn of listeners.get('tools/change') ?? []) fn()
  disposed = true
  for (const c of cleanups) c()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(bumps, 2)
  assert.equal((listeners.get('tools/change') ?? []).length, 0)
  assert.equal((listeners.get('mcp-manager/status') ?? []).length, 0)
})

test('resolveStepSchemas honors toolStep.declares for lagging schemas while preserving orchestrator exclusions', () => {
  const agent = agentFor('dyn-step')
  const read = schema('read')
  const unity = schema('mcp__unityMCP__refresh_unity')
  const resTool = schema('list_mcp_resources')
  const blocked = schema('pwsh')
  const admitted = new Set([read, unity, resTool])
  const toolStep = {
    agent,
    declarations: [read, unity, resTool],
    declares: (entry: { name: string }) => admitted.has(entry as typeof read),
  }
  // `step.schemas` lagged behind and only had `read`; `toolSet` held a wrapped copy.
  const step = {
    agent,
    toolStep,
    toolSet: { view: () => new Map([[read.name, { ...read }]]) },
    schemas: [read, blocked],
  }
  const out = resolveStepSchemas(step, { getAll: () => [read, unity, resTool, blocked] })
  assert.deepEqual(out.map((t) => t.name), ['read', 'mcp__unityMCP__refresh_unity', 'list_mcp_resources'])

  // Replacing a tool definition with a new object that `declares` rejects drops it.
  const replaced = resolveStepSchemas(step, { getAll: () => [schema('read'), unity, resTool] })
  assert.deepEqual(replaced.map((t) => t.name), ['mcp__unityMCP__refresh_unity', 'list_mcp_resources'])
})

test('BridgeSteps.capture notifies onChange when admitted tool set grows from 59 to 110', () => {
  const steps = new BridgeSteps()
  const agent = agentFor('grow-step')
  const ac = new AbortController()
  const baseTools = [schema('read'), schema('grep')]
  const dynamicTools = [
    ...Array.from({ length: 48 }, (_, i) => schema(`mcp__unityMCP__t${i}`)),
    schema('list_mcp_resources'),
    schema('list_mcp_resource_templates'),
    schema('read_mcp_resource'),
  ]
  const changes: Array<string | undefined> = []
  steps.capture({ agent, signal: ac.signal, toolStep: { agent, declarations: baseTools } } as never, (r) => changes.push(r))
  const lease1 = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: baseTools })!
  const route = lease1.bind('acc_primary')
  assert.equal(changes.length, 0)

  steps.capture({ agent, signal: ac.signal, toolStep: { agent, declarations: [...baseTools, ...dynamicTools] } } as never, (r) => changes.push(r))
  assert.deepEqual(changes, [route])
  lease1.close()
})

test('stdio bridge emits notifications/tools/list_changed and serves dynamic unityMCP + resource tools', { timeout: 8_000 }, async (t) => {
  const agent = agentFor('stdio-dyn')
  const steps = new BridgeSteps()
  const base = [
    schema('read'),
    schema('agy_image'),
    schema('agy_tool'),
    schema('web_search'),
    schema('web_fetch'),
  ]
  const extras = [
    ...Array.from({ length: 48 }, (_, i) => schema(`mcp__unityMCP__op_${i}`)),
    schema('list_mcp_resources'),
    schema('list_mcp_resource_templates'),
    schema('read_mcp_resource'),
  ]
  let live = base
  const makeStep = (list: typeof base) => {
    const admitted = new Set(list)
    return { agent, declarations: list, declares: (entry: { name: string }) => admitted.has(entry as typeof base[number]) }
  }
  const ac = new AbortController()
  t.after(() => ac.abort())
  steps.capture({ agent, signal: ac.signal, toolStep: makeStep(base) } as never)
  const lease1 = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: base })!
  const route = lease1.bind('acc_primary')
  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'),
    allowlist: () => '',
    nativeWeb: () => true,
    resolveStep: (tok) => steps.resolveDispatch(tok),
    tools: () => ({
      getAll: () => live,
      execute: async ({ calls }) => ({ results: calls.map((c) => ({ callId: c.id, result: { text: c.name } })) }),
    }),
  })
  t.after(async () => { await bridge.close() })

  const child = spawn(process.execPath, [resolve('src/host/bridge.mjs')], {
    env: {
      ...process.env,
      DSH_MCP_URL: bridge.url,
      DSH_MCP_TOKEN: bridge.token,
      DSH_MCP_ROUTE: route,
      DSH_MCP_SERVER_KEY: 'dsh-tools-63432',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => { child.stdin?.end(); child.kill() })

  const rl = createInterface({ input: child.stdout! })
  t.after(() => rl.close())
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let listChangedResolve!: () => void
  const listChanged = new Promise<void>((res, rej) => {
    listChangedResolve = res
    const timer = setTimeout(() => rej(new Error('timed out waiting for notifications/tools/list_changed')), 4_000)
    timer.unref?.()
    t.after(() => clearTimeout(timer))
  })
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>
    if (msg.method === 'notifications/tools/list_changed') listChangedResolve()
    else if (typeof msg.id === 'number') pending.get(msg.id)?.(msg)
  })
  const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((res) => {
      pending.set(id, res)
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })

  await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  const first = await rpc(2, 'tools/list')
  const firstNames = ((first.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name)
  assert.deepEqual(firstNames, ['read'])

  // Dynamic MCP mount completes: step 2 captures all tools and notifies waiters.
  live = [...base, ...extras]
  steps.capture({ agent, signal: ac.signal, toolStep: makeStep(live) } as never, (r) => bridge.noteToolsChanged(r))
  const lease2 = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: live })!
  lease2.bind('acc_primary')
  bridge.noteToolsChanged(route)
  await listChanged

  const second = await rpc(3, 'tools/list')
  const secondNames = ((second.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name)
  assert.equal(secondNames.length, 52, 'read + 48 unityMCP + 3 mcp_resource (minus 4 filtered)')
  assert.ok(secondNames.includes('mcp__unityMCP__op_0'))
  assert.ok(secondNames.includes('list_mcp_resources'))
  lease2.close()
  rl.close()
  child.stdin?.end()
  child.kill()
})

test('stdio bridge preserves last-good tools/list across transient no-step-binding while enforcing /call isolation', { timeout: 8_000 }, async (t) => {
  const agent = agentFor('stdio-preserve')
  const steps = new BridgeSteps()
  const unity = schema('mcp__unityMCP__read_console')
  const resList = schema('list_mcp_resources')
  const delegate = schema('delegate')
  const full = [schema('read'), unity, resList, delegate]
  const restricted = [delegate]
  let live = full
  const makeStep = (list: typeof full) => {
    const admitted = new Set(list)
    return { agent, declarations: list, declares: (entry: { name: string }) => admitted.has(entry as typeof full[number]) }
  }
  const ac = new AbortController()
  t.after(() => ac.abort())
  steps.capture({ agent, signal: ac.signal, toolStep: makeStep(full) } as never)
  const lease1 = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: full })!
  const route = lease1.bind('acc_primary')
  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'),
    allowlist: () => '',
    nativeWeb: () => true,
    callRebindWaitMs: 0,
    resolveStep: (tok) => steps.resolveDispatch(tok),
    tools: () => ({
      getAll: () => live,
      execute: async ({ calls }) => ({ results: calls.map((c) => ({ callId: c.id, result: { text: 'ok:' + c.name } })) }),
    }),
  })
  t.after(async () => { await bridge.close() })

  const child = spawn(process.execPath, [resolve('src/host/bridge.mjs')], {
    env: {
      ...process.env,
      DSH_MCP_URL: bridge.url,
      DSH_MCP_TOKEN: bridge.token,
      DSH_MCP_ROUTE: route,
      DSH_MCP_SERVER_KEY: 'dsh-tools-63203',
      DSH_MCP_STEP_WAIT_MS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => { child.stdin?.end(); child.kill() })

  const rl = createInterface({ input: child.stdout! })
  t.after(() => rl.close())
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let listChangedCount = 0
  let nextListChanged: (() => void) | null = null
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>
    if (msg.method === 'notifications/tools/list_changed') {
      listChangedCount += 1
      const fn = nextListChanged
      nextListChanged = null
      fn?.()
    } else if (typeof msg.id === 'number') pending.get(msg.id)?.(msg)
  })
  const waitListChanged = () => new Promise<void>((res, rej) => {
    nextListChanged = res
    const timer = setTimeout(() => rej(new Error('timed out waiting for notifications/tools/list_changed')), 4_000)
    timer.unref?.()
    t.after(() => clearTimeout(timer))
  })
  const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((res) => {
      pending.set(id, res)
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })

  await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  const initial = await rpc(2, 'tools/list')
  assert.deepEqual(
    ((initial.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name),
    ['read', 'mcp__unityMCP__read_console', 'list_mcp_resources', 'delegate'],
  )

  // Step closes transiently -> tools/list must keep last-good list (not wipe cache with []),
  // while tools/call must fail closed because the host step is unbound.
  lease1.close()
  bridge.noteToolsChanged(route)
  const duringGap = await rpc(3, 'tools/list')
  assert.deepEqual(
    ((duringGap.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name),
    ['read', 'mcp__unityMCP__read_console', 'list_mcp_resources', 'delegate'],
  )
  const blockedCall = await rpc(4, 'tools/call', { name: 'mcp__unityMCP__read_console', arguments: {} })
  assert.match(String((blockedCall.error as { message?: string })?.message), /no-step-binding/)

  // Rebinding with the same tool set must not emit a spurious list_changed.
  const lease2 = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: full })!
  lease2.bind('acc_primary')
  bridge.noteToolsChanged(route)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(listChangedCount, 0)

  // Call succeeds again and matches tools/list.
  const okCall = await rpc(5, 'tools/call', { name: 'mcp__unityMCP__read_console', arguments: {} })
  assert.deepEqual((okCall.result as { content: Array<{ text: string }> }).content, [{ type: 'text', text: 'ok:mcp__unityMCP__read_console' }])

  // Rebinding to a restricted orchestrator step MUST replace last-good tools/list
  // and reject excluded unityMCP calls.
  live = restricted
  const changed = waitListChanged()
  steps.capture({ agent, signal: ac.signal, toolStep: makeStep(restricted) } as never, (r) => bridge.noteToolsChanged(r))
  const lease3 = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: restricted })!
  lease3.bind('acc_primary')
  bridge.noteToolsChanged(route)
  await changed
  const restrictedList = await rpc(6, 'tools/list')
  assert.deepEqual(((restrictedList.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name), ['delegate'])
  const deniedCall = await rpc(7, 'tools/call', { name: 'mcp__unityMCP__read_console', arguments: {} })
  assert.match(String((deniedCall.error as { message?: string })?.message), /unknown tool/)
  lease3.close()
  rl.close()
  child.stdin?.end()
  child.kill()
})
test('perf regression: /tools reuses svc.getAll() map instead of calling svc.get() N times per tool', async (t) => {
  const agent = { id: 'perf-agent' }
  const defs = Array.from({ length: 60 }, (_, i) => ({
    name: `tool_${i}`,
    description: `Tool ${i}`,
    parameters: { type: 'object', properties: {} },
  }))
  let getCalls = 0
  let getAllCalls = 0
  const svc = {
    getAll(viewer: unknown) {
      assert.equal(viewer, agent)
      getAllCalls += 1
      return defs
    },
    get(name: string) {
      getCalls += 1
      return defs.find(d => d.name === name)
    },
    async execute() { return { results: [] } },
  }
  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'),
    resolveAgent: () => agent,
    tools: () => svc as never,
    allowlist: () => '',
  })
  t.after(() => bridge.close())
  const res = await fetch(bridge.url + '/tools', {
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-session': 'perf-agent' },
  })
  assert.equal(res.status, 200)
  const body = (await res.json()) as { tools: Array<{ dshName: string }> }
  assert.equal(body.tools.length, 60)
  assert.equal(getCalls, 0, 'must not call svc.get() in an O(N) loop when svc.getAll() already returned definitions')
  assert.ok(getAllCalls >= 1)
})
