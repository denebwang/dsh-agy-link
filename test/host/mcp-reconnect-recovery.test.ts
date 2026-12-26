import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import { BridgeSteps, enterHostStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { registryGap, resolveStepSchemas } from '../../src/host/mcp-ptc.ts'
import { createLazyMcpCapability, estimateMcpToolsTokens, fitMcpToolboxOverflow } from '../../src/host/mcp-toolbox.ts'
import { mountDynamicToolChangeWatch } from '../../src/host/plugin-wiring.ts'

const schema = (name: string, description = name) => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
})

const agentFor = (id: string) => ({ id, status: 'running', session: { id } })
const ctxFor = (agent: { id: string }) => ({
  get: (key: string) => (key === 'agents' ? { get: (id: unknown) => (String(id) === agent.id ? agent : undefined) } : undefined),
}) as unknown as Context

function makeStrictToolStep(agent: object, declarations: ReturnType<typeof schema>[]) {
  const admitted = new Set(declarations)
  return {
    agent,
    declarations,
    declares: (entry: { name: string }) => admitted.has(entry as ReturnType<typeof schema>),
  }
}

async function spawnStdioBridge(
  t: { after: (fn: () => void) => void },
  bridge: { url: string; token: string; port: number },
  route: string,
) {
  const child = spawn(process.execPath, [resolve('src/host/bridge.mjs')], {
    env: {
      ...process.env,
      DSH_MCP_URL: bridge.url,
      DSH_MCP_TOKEN: bridge.token,
      DSH_MCP_ROUTE: route,
      DSH_MCP_SERVER_KEY: `dsh-tools-${bridge.port}`,
      DSH_MCP_STEP_WAIT_MS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => { child.stdin?.end(); child.kill() })
  const rl = createInterface({ input: child.stdout! })
  t.after(() => rl.close())

  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let listChangedCount = 0
  let waiter: (() => void) | null = null
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>
    if (msg.method === 'notifications/tools/list_changed') {
      listChangedCount += 1
      const fn = waiter
      waiter = null
      fn?.()
    } else if (typeof msg.id === 'number') {
      pending.get(msg.id)?.(msg)
    }
  })

  const waitListChanged = () => new Promise<void>((res, rej) => {
    waiter = res
    const timer = setTimeout(() => rej(new Error('timed out waiting for notifications/tools/list_changed')), 4_000)
    timer.unref?.()
    t.after(() => clearTimeout(timer))
  })
  let nextId = 1
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((res) => {
      const id = nextId++
      pending.set(id, res)
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })

  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  const close = () => {
    rl.close()
    child.stdin?.end()
    child.kill()
  }
  return { rpc, waitListChanged, listChangedCount: () => listChangedCount, close }
}

test('same-step unityMCP reconnect survives strict toolStep.declares identity change and executes live ToolDef', async (t) => {
  const steps = new BridgeSteps()
  const agent = agentFor('main-unity')
  const ac = new AbortController()
  const read = schema('read')
  const grep = schema('grep')
  const oldUnity = [
    schema('mcp__unityMCP__read_console', 'v1 console'),
    schema('mcp__unityMCP__refresh_unity', 'v1 refresh'),
    schema('list_mcp_resources', 'v1 resources'),
  ]
  const initialTools = [read, grep, ...oldUnity]
  let live = [...initialTools]

  const strictStep = makeStrictToolStep(agent, initialTools)
  steps.capture({ agent, signal: ac.signal, toolStep: strictStep } as never, undefined, { getAll: () => live })
  const lease = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: initialTools })!
  t.after(() => lease.close())
  const route = lease.bind('acc_primary')

  const seenExecutions: Array<{ name: string; hadToolStep: boolean; liveInToolSet: unknown }> = []
  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'),
    allowlist: () => '',
    nativeWeb: () => true,
    callRebindWaitMs: 0,
    resolveStep: (tok) => steps.resolveDispatch(tok),
    tools: () => ({
      getAll: () => live,
      get: (name) => live.find((entry) => entry.name === name),
      execute: async (input) => {
        const call = input.calls[0]!
        const liveDef = live.find((entry) => entry.name === call.name)
        // Simulate strict DSH 0.2.3/0.3.x host rejecting stale toolStep.declares(liveDef) === false.
        const ts = input.toolStep as { declares?: (d: unknown) => boolean } | undefined
        if (ts?.declares && liveDef && !ts.declares(liveDef)) {
          throw new Error('UNKNOWN_TOOL: ' + call.name)
        }
        seenExecutions.push({
          name: call.name,
          hadToolStep: input.toolStep !== undefined,
          liveInToolSet: input.toolSet?.view(agent).get(call.name),
        })
        return { results: [{ callId: call.id, result: { text: 'ok:' + (liveDef?.description ?? call.name) } }] }
      },
    }),
  })
  t.after(async () => { await bridge.close() })

  const stdio = await spawnStdioBridge(t, bridge, route)
  try {
    const listBefore = await stdio.rpc('tools/list')
    assert.deepEqual(
      ((listBefore.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name),
      ['read', 'grep', 'mcp__unityMCP__read_console', 'mcp__unityMCP__refresh_unity', 'list_mcp_resources'],
    )

    // Unity C# compile error / domain reload disconnects unityMCP, then reconnects with fresh ToolDef instances.
    live = [read, grep]
    const newUnity = [
      schema('mcp__unityMCP__read_console', 'v2 console after reload'),
      schema('mcp__unityMCP__refresh_unity', 'v2 refresh after reload'),
      schema('list_mcp_resources', 'v2 resources after reload'),
    ]
    live = [read, grep, ...newUnity]

    // Strict toolStep.declares rejects the new ToolDef instances, yet resolveStepSchemas & registryGap recover.
    const boundStep = steps.resolveDispatch(route)!
    assert.equal(strictStep.declares(newUnity[0]!), false)
    assert.equal(registryGap(boundStep, { getAll: () => live }, 'mcp__unityMCP__read_console'), false)
    const resolved = resolveStepSchemas(boundStep, { getAll: () => live })
    assert.equal(resolved.find((x) => x.name === 'mcp__unityMCP__read_console')?.description, 'v2 console after reload')

    const changed = stdio.waitListChanged()
    bridge.noteToolsChanged()
    await changed

    const listAfter = await stdio.rpc('tools/list')
    const afterTools = (listAfter.result as { tools: Array<{ name: string; description: string }> }).tools
    assert.equal(afterTools.find((x) => x.name === 'mcp__unityMCP__read_console')?.description, 'v2 console after reload')
    assert.equal(afterTools.find((x) => x.name === 'mcp__unityMCP__refresh_unity')?.description, 'v2 refresh after reload')

    const callRes = await stdio.rpc('tools/call', { name: 'mcp__unityMCP__read_console', arguments: {} })
    assert.deepEqual(
      (callRes.result as { content: Array<{ text: string }> }).content,
      [{ type: 'text', text: 'ok:v2 console after reload' }],
    )
    assert.equal(seenExecutions.at(-1)?.hadToolStep, false, 'stale toolStep must be omitted for reconciled live MCP tool')
    assert.equal(seenExecutions.at(-1)?.liveInToolSet, newUnity[0], 'live ToolDef must be overlaid into toolSet')

    // Built-in tools declared directly by toolStep keep passing the original toolStep verbatim.
    const readCall = await stdio.rpc('tools/call', { name: 'read', arguments: {} })
    assert.deepEqual(
      (readCall.result as { content: Array<{ text: string }> }).content,
      [{ type: 'text', text: 'ok:read' }],
    )
    assert.equal(seenExecutions.at(-1)?.hadToolStep, true)
  } finally {
    stdio.close()
    lease.close()
  }
})

test('toolSet-only steps survive external MCP ToolDef replacement while still dropping replaced non-MCP tools', () => {
  const agent = agentFor('toolset-only')
  const read = schema('read')
  const oldUnity = schema('mcp__unityMCP__read_console', 'v1')
  const newUnity = schema('mcp__unityMCP__read_console', 'v2')
  const step = {
    agent,
    toolSet: { view: () => new Map([[read.name, read], [oldUnity.name, oldUnity]]) },
    schemas: [read, oldUnity],
  }
  const out = resolveStepSchemas(step, { getAll: () => [schema('read'), newUnity] })
  assert.deepEqual(out.map((t) => [t.name, t.description]), [['mcp__unityMCP__read_console', 'v2']])
})

test('new subagents inherit external MCP tools both immediately and after mid-step mount while orchestrator stays isolated', async (t) => {
  const steps = new BridgeSteps()
  const ac = new AbortController()
  const read = schema('read')
  const pwsh = schema('pwsh')
  const delegate = schema('subagent')
  const unityConsole = schema('mcp__unityMCP__read_console')
  const unityRefresh = schema('mcp__unityMCP__refresh_unity')
  const listRes = schema('list_mcp_resources')

  const subImmediate = agentFor('sub-immediate')
  const subLate = agentFor('sub-late')
  const orchestrator = agentFor('orch')
  const byAgent = new Map<object, ReturnType<typeof schema>[]>([
    [subImmediate, [read, pwsh, unityConsole, unityRefresh, listRes]],
    [subLate, [read, pwsh]],
    [orchestrator, [delegate, read, pwsh, unityConsole]],
  ])

  const listeners = new Map<string, Array<{ fn: (...args: unknown[]) => unknown; global?: boolean }>>()
  const ctx = {
    get: (key: string) => {
      if (key === 'agents') {
        return {
          get: (id: unknown) => [subImmediate, subLate, orchestrator].find((a) => a.id === String(id)),
        }
      }
      return undefined
    },
    on(event: string, fn: (...args: unknown[]) => unknown, opts?: { global?: boolean }) {
      const list = listeners.get(event) ?? []
      const entry = { fn, ...(opts?.global ? { global: true } : {}) }
      list.push(entry)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(entry)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    effect(fn: () => () => void) {
      const cleanup = fn()
      t.after(cleanup)
    },
  } as unknown as Context

  const toolsSvc = {
    getAll: (agent?: unknown) => byAgent.get(agent as object) ?? [],
    execute: async ({ calls }: { calls: Array<{ id: string; name: string }> }) => ({
      results: calls.map((c) => ({ callId: c.id, result: { text: 'ran:' + c.name } })),
    }),
  }

  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'),
    allowlist: () => '',
    nativeWeb: () => true,
    callRebindWaitMs: 0,
    resolveStep: (tok) => steps.resolveDispatch(tok),
    tools: () => toolsSvc,
  })
  t.after(async () => { await bridge.close() })
  mountDynamicToolChangeWatch(ctx, { bridge } as never, () => false, 15)
  assert.equal(listeners.get('tools/change')?.[0]?.global, true, 'tools/change listener must subscribe globally for agent-scoped mounts')
  assert.equal(listeners.get('mcp-manager/status')?.[0]?.global, true)

  // Subagent 1: spawns with unityMCP already connected.
  const immTools = byAgent.get(subImmediate)!
  steps.capture({ agent: subImmediate, signal: ac.signal, toolStep: makeStrictToolStep(subImmediate, immTools) } as never, undefined, toolsSvc)
  const leaseImm = enterHostStep(ctx, steps, { sessionId: subImmediate.id, signal: ac.signal, tools: immTools })!
  t.after(() => leaseImm.close())
  const routeImm = leaseImm.bind('acc_primary')

  // Subagent 2: spawns while unityMCP is still mounting (only built-ins in initial toolStep).
  const lateBase = byAgent.get(subLate)!
  steps.capture({ agent: subLate, signal: ac.signal, toolStep: makeStrictToolStep(subLate, lateBase) } as never, undefined, toolsSvc)
  const leaseLate = enterHostStep(ctx, steps, { sessionId: subLate.id, signal: ac.signal, tools: lateBase })!
  t.after(() => leaseLate.close())
  const routeLate = leaseLate.bind('acc_primary')

  // Orchestrator: restricted step (only `subagent` admitted, `read`/`pwsh`/`unityConsole` excluded at capture).
  steps.capture({ agent: orchestrator, signal: ac.signal, toolStep: makeStrictToolStep(orchestrator, [delegate]) } as never, undefined, toolsSvc)
  const leaseOrch = enterHostStep(ctx, steps, { sessionId: orchestrator.id, signal: ac.signal, tools: [delegate] })!
  t.after(() => leaseOrch.close())
  const routeOrch = leaseOrch.bind('acc_primary')

  const stdioImm = await spawnStdioBridge(t, bridge, routeImm)
  const stdioLate = await spawnStdioBridge(t, bridge, routeLate)
  try {
    const immList = await stdioImm.rpc('tools/list')
    assert.ok(((immList.result as { tools: Array<{ name: string }> }).tools).some((x) => x.name === 'mcp__unityMCP__read_console'))

    const lateBefore = await stdioLate.rpc('tools/list')
    assert.deepEqual(((lateBefore.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name), ['read', 'pwsh'])

    // Mid-step mount completes for subLate -> global tools/change triggers list_changed and exposes unityMCP.
    const lateChanged = stdioLate.waitListChanged()
    byAgent.set(subLate, [read, pwsh, unityConsole, unityRefresh, listRes])
    for (const l of listeners.get('tools/change') ?? []) l.fn()
    await lateChanged

    const lateAfter = await stdioLate.rpc('tools/list')
    assert.deepEqual(
      ((lateAfter.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name),
      ['read', 'pwsh', 'mcp__unityMCP__read_console', 'mcp__unityMCP__refresh_unity', 'list_mcp_resources'],
    )
    const lateCall = await stdioLate.rpc('tools/call', { name: 'mcp__unityMCP__refresh_unity', arguments: {} })
    assert.deepEqual((lateCall.result as { content: Array<{ text: string }> }).content, [{ type: 'text', text: 'ran:mcp__unityMCP__refresh_unity' }])

    // Transient unbound /tools poll must not clobber bridge.toolReport() with total: 0.
    const reportBeforeGap = bridge.toolReport?.()
    assert.ok((reportBeforeGap?.total ?? 0) >= 5)
    const gapRes = await fetch(bridge.url + '/tools', {
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'unbound-route' },
    })
    assert.equal(((await gapRes.json()) as { reason?: string }).reason, 'no-step-binding')
    assert.equal(bridge.toolReport?.()?.total, reportBeforeGap?.total)

    // Orchestrator stays strictly isolated even if a brand-new external MCP tool appears in live registry.
    byAgent.set(orchestrator, [delegate, read, pwsh, unityConsole, schema('mcp__unityMCP__new_tool')])
    const orchRes = await fetch(bridge.url + '/tools', {
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': routeOrch },
    })
    const orchBody = await orchRes.json() as { tools: Array<{ dshName: string }> }
    assert.deepEqual(orchBody.tools.map((x) => x.dshName), ['subagent'])
  } finally {
    stdioImm.close()
    stdioLate.close()
    leaseImm.close()
    leaseLate.close()
    leaseOrch.close()
  }
})

test('legacy version fallback and overflow pruning emit clear diagnostics for external mcp__* tools', async () => {
  const capLogs: string[] = []
  const capability = createLazyMcpCapability({
    version: () => null,
    resolveVersion: async () => null,
    log: (msg) => capLogs.push(msg),
  })
  assert.equal(await capability(), false)
  assert.equal(capLogs.length, 1)
  assert.match(capLogs[0]!, /AGY version unknown.*falling back to legacy.*mcp__\*/i)

  const pruneLogs: string[] = []
  const tools = [
    { name: 'read', dshName: 'read', description: 'read', inputSchema: { type: 'object', properties: {} } },
    { name: 'unity_console', dshName: 'mcp__unityMCP__read_console', description: 'x'.repeat(2_000), inputSchema: { type: 'object', properties: {} } },
  ]
  const budget = estimateMcpToolsTokens([tools[0]!]) + 10
  const kept = fitMcpToolboxOverflow(tools, budget, (msg) => pruneLogs.push(msg))
  assert.deepEqual(kept.map((x) => x.dshName), ['read'])
  assert.ok(pruneLogs.some((m) => m.includes('externalMcpPruned=1') && m.includes('mcpEagerTools')))
})
