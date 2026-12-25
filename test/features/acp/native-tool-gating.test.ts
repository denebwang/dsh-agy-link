import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig, type AgyEvent } from '../../../src/common/types.ts'
import {
  formatDeniedNativeToolsNotice,
  isDeniedNativeToolName,
  resolveDeniedNativeToolNames,
} from '../../../src/common/native-tool-policy.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { bindAcpPermissionBridge, maybeWarnRestrictedNativeTool } from '../../../src/features/acp/turn-format.ts'
import { buildPromptPlan } from '../../../src/provider/prompt.ts'
import { resolveCallContext } from '../../../src/provider/call-context.ts'
import { purposePolicy } from '../../../src/provider/purpose-policy.ts'

test('resolveDeniedNativeToolNames mirrors missing DSH tool groups only for bridge all non-aux unfolded steps', () => {
  const orchTools = ['ask_user_question', 'delegate', 'delegate_status', 'orchestrate', 'send_message'].map((name) => ({ name }))
  assert.deepEqual(
    resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'all', stepTools: orchTools }),
    ['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'run_command'],
  )

  const readOnlyPlanner = ['delegate', 'read', 'grep', 'glob'].map((name) => ({ name }))
  assert.deepEqual(
    resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'all', stepTools: readOnlyPlanner }),
    ['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'run_command'],
  )

  const normalTools = ['read', 'grep', 'write', 'pwsh'].map((name) => ({ name }))
  assert.deepEqual(
    resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'all', stepTools: normalTools }),
    [],
  )

  // Fail-open guards: aux turns, bridge disabled, host-only scope, empty list, folded PTC stub.
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: true, mcpBridge: true, mcpBridgeScope: 'all', stepTools: orchTools }), [])
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: false, mcpBridge: false, mcpBridgeScope: 'all', stepTools: orchTools }), [])
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'host-only', stepTools: orchTools }), [])
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'all', stepTools: [] }), [])
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'all', stepTools: [{ name: 'run_code' }] }), [])

  // Strict dshToolsOnly blocks every workspace group even with full DSH tools or folded [run_code],
  // while keeping AGY-exclusive capabilities (search_web, read_url_content, generate_image, etc.) allowed.
  const allDenied = resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'all', dshToolsOnly: true, stepTools: normalTools })
  assert.deepEqual(allDenied, ['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'run_command'])
  assert.deepEqual(
    resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'all', dshToolsOnly: true, stepTools: [{ name: 'run_code' }] }),
    allDenied,
  )
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: true, mcpBridge: true, mcpBridgeScope: 'all', dshToolsOnly: true, stepTools: normalTools }), [])
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: false, mcpBridge: false, mcpBridgeScope: 'all', dshToolsOnly: true, stepTools: normalTools }), [])
  assert.deepEqual(resolveDeniedNativeToolNames({ isAux: false, mcpBridge: true, mcpBridgeScope: 'host-only', dshToolsOnly: true, stepTools: normalTools }), [])
  const deniedSet = new Set(allDenied)
  for (const exclusive of ['search_web', 'read_url_content', 'generate_image', 'schedule', 'manage_task', 'update_steps', 'swarm', 'run_workflow']) {
    assert.equal(isDeniedNativeToolName(exclusive, deniedSet), false, `${exclusive} must remain allowed`)
  }
  const notice = formatDeniedNativeToolsNotice(allDenied, true)
  assert.match(notice, /search_web/)
  assert.match(notice, /read_url_content/)
  assert.match(notice, /generate_image/)
})

test('isDeniedNativeToolName never denies mcp_* prefixed calls', () => {
  const denied = new Set(['read_file', 'run_command'])
  assert.equal(isDeniedNativeToolName('read_file', denied), true)
  assert.equal(isDeniedNativeToolName(' Run_Command ', denied), true)
  assert.equal(isDeniedNativeToolName('mcp_dsh_read_file', denied), false)
  assert.equal(isDeniedNativeToolName('mcp__unityMCP__manage_scene', denied), false)
  assert.equal(isDeniedNativeToolName('send_message', denied), false)
})

test('buildPromptPlan injects denied native tool notice when DSH step omits workspace tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-native-gate-prompt-'))
  try {
    const cfg = { ...defaultConfig(), mcpBridge: true, mcpBridgeScope: 'all' as const }
    const deps = {
      runs: {} as never,
      pool: undefined,
      store: { get: () => undefined, set: () => {}, delete: () => {} } as never,
      getActiveRun: () => undefined,
      recentlyCompactedSessions: { consume: () => undefined } as never,
      deliverContext: { deliver: async () => undefined } as never,
    } as never
    const orchOpts = {
      messages: [{ role: 'user', content: 'Plan the feature' }],
      tools: [{ name: 'delegate', description: 'd', parameters: {} }, { name: 'orchestrate', description: 'o', parameters: {} }],
    } as never
    const ctx = resolveCallContext({ options: orchOpts, cfg, bin: 'agy', warnOnce: () => {}, cwd: dir })
    const plan = await buildPromptPlan({
      bridgeServer: 'dsh-tools-57372',
      options: orchOpts,
      cfg,
      ctx,
      policy: purposePolicy(ctx),
      account: undefined,
      model: 'gemini-helium',
      activeModel: 'gemini-helium',
      deps,
    })
    assert.ok(plan.prompt.includes('DISABLES these native AGY tools'))
    assert.ok(plan.prompt.includes('`run_command`'))
    assert.ok(plan.prompt.includes('`read_file`'))
    assert.ok(plan.prompt.includes(formatDeniedNativeToolsNotice(['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'run_command'])))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AcpProcess + bindAcpPermissionBridge denies missing native tools while exempting staged reads and mcp_*', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-deny-native-'))
  const stagedDir = join(dir, 'context-transfer')
  const stagedFile = join(stagedDir, 'digest.md')
  const workspaceFile = join(dir, 'workspace', 'secret.ts')
  try {
    const fakeServer = join(dir, 'acp-perm-native.mjs')
    writeFileSync(
      fakeServer,
      `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const outcomes = []
let promptRpcId = null
const calls = [
  { id: 101, callId: 'c1', name: 'run_command', rawInput: { CommandLine: 'dir' } },
  { id: 102, callId: 'c2', name: 'read_file', rawInput: { Path: ${JSON.stringify(workspaceFile)} } },
  { id: 103, callId: 'c3', name: 'read_file', rawInput: { Path: ${JSON.stringify(stagedFile)} } },
  { id: 104, callId: 'c4', name: 'read_file', rawInput: { Path: ${JSON.stringify(join(stagedDir, '..', 'workspace', 'escape.ts'))} } },
  { id: 105, callId: 'c5', name: 'mcp_dsh_delegate', rawInput: { task: 'ok' } },
  { id: 106, callId: 'c6', name: 'invoke_subagent', rawInput: {} },
]
function sendCall(i) {
  const c = calls[i]
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id: c.id, method: 'session/request_permission',
    params: {
      sessionId: 'sid-1',
      toolCall: { toolCallId: c.callId, name: c.name, rawInput: c.rawInput },
      options: [{ optionId: 'allow-' + c.callId, kind: 'allow_always' }, { optionId: 'deny-' + c.callId, kind: 'reject_once' }],
    },
  }) + '\\n')
}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sid-1' } }) + '\\n')
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    promptRpcId = msg.id
    sendCall(0)
  } else {
    const idx = calls.findIndex((c) => c.id === msg.id)
    if (idx >= 0) {
      outcomes.push({ callId: calls[idx].callId, optionId: msg.result.outcome.optionId })
      if (idx + 1 < calls.length) sendCall(idx + 1)
      else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn', outcomes } }) + '\\n')
    }
  }
})
`,
      'utf8',
    )
    const proc = new AcpProcess({
      bin: fakeServer,
      cwd: dir,
      permissionMode: 'skip',
      preemptAutoUpdate: false,
      logFile: join(dir, 'acp.log'),
    })
    try {
      await proc.ensureInitialized()
      const opened = await proc.openSession({ cwd: dir, mode: 'skip' })
      const unbind = bindAcpPermissionBridge(
        proc,
        opened.sessionId,
        {
          permissionMode: 'skip',
          sessionKey: 'sess-1',
          signal: undefined,
          isAux: false,
          cfg: { nativeSubagents: false },
          deniedNativeTools: ['read_file', 'view_file', 'run_command'],
          stagedReadDirs: [stagedDir],
        },
        {},
      )
      try {
        const res = await proc.prompt({ sessionId: opened.sessionId, text: 'test', timeoutMs: 5_000, onUpdate: () => {} })
        assert.deepEqual(res.outcomes, [
          { callId: 'c1', optionId: 'deny-c1' },
          { callId: 'c2', optionId: 'deny-c2' },
          { callId: 'c3', optionId: 'allow-c3' },
          { callId: 'c4', optionId: 'deny-c4' },
          { callId: 'c5', optionId: 'allow-c5' },
          { callId: 'c6', optionId: 'deny-c6' },
        ])
      } finally {
        unbind()
      }
    } finally {
      await proc.closeGracefully(1_000)
    }
  } finally {
    const deadline = Date.now() + 5_000
    for (;;) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        break
      } catch (e) {
        const code = (e as { code?: string }).code
        if (Date.now() >= deadline || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY')) throw e
        await new Promise((r) => setTimeout(r, 100))
      }
    }
  }
})

test('maybeWarnRestrictedNativeTool emits one ERROR step per turn and deduplicates repeats', () => {
  const events: AgyEvent[] = []
  const logs: string[] = []
  const rec = { append: (ev: AgyEvent) => { events.push(ev) } }
  const denied = new Set(['run_command', 'edit_file'])
  assert.equal(maybeWarnRestrictedNativeTool('delegate', denied, rec, false, (m) => logs.push(m)), false)
  assert.equal(events.length, 0)
  assert.equal(maybeWarnRestrictedNativeTool('run_command', denied, rec, false, (m) => logs.push(m)), true)
  assert.equal(events.length, 1)
  const ev = events[0]
  assert.ok(ev?.kind === 'step')
  assert.equal(ev.stepKey, 'acp-native-tool-disabled')
  assert.equal(ev.state, 'ERROR')
  assert.match(ev.text, /run_command/)
  assert.equal(maybeWarnRestrictedNativeTool('edit_file', denied, rec, true, (m) => logs.push(m)), true)
  assert.equal(events.length, 1)
  assert.equal(logs.length, 1)
})