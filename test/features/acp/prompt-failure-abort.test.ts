import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig, Err } from '../../../src/common/types.ts'
import { buildPromptFailure } from '../../../src/features/acp/prompt-failure.ts'
import { settleEarlyAbort } from '../../../src/features/acp/settle.ts'
import { RunRecording } from '../../../src/host/recording.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'

function makeHarness(dir: string) {
  const store = new SessionStore(join(dir, 'sessions.json'))
  const deps: AttemptDeps = {
    acquire: async () => () => undefined,
    pool: {
      recordFailure: () => undefined,
      recordSuccess: () => undefined,
      advanceAccount: () => undefined,
      markAuthRequired: () => undefined,
      noteAuthFailure: () => undefined,
      getAccount: () => undefined,
      getAccounts: () => [],
      getPoolData: () => ({ mode: 'sequential', accounts: [] }),
    } as never,
    runs: new RunRegistry(),
    store,
    clearInFlightPrompt: () => undefined,
    registerActiveRun: () => undefined,
    unregisterActiveRun: () => undefined,
    isSuperseded: () => false,
    noteNetworkFailure: () => 1,
    clearNetworkStreak: () => undefined,
    dropFailoverBudget: () => undefined,
    clearRateLimitFailover: () => undefined,
    sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
  } as unknown as AttemptDeps
  const input: AttemptInput = {
    cfg: defaultConfig(),
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey: 's-abort',
    workspaceRoot: dir,
    isAux: false,
    isBackgroundAux: false,
    account: undefined,
    prompt: 'hi',
    model: 'gemini-2.5-pro',
    activeModel: 'gemini-2.5-pro',
    effort: undefined,
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages: [],
    newlySentImageIds: [],
    sessionAccountKey: 's-abort',
    family: 'google',
  } as unknown as AttemptInput
  return { deps, input }
}

test('buildPromptFailure classifies transport aborts as NETWORK unless the caller aborted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pf-abort-'))
  try {
    const { deps, input } = makeHarness(dir)
    const rec = new RunRecording()

    const netAbort = buildPromptFailure({
      cfg: input.cfg,
      deps,
      input,
      rec,
      err: new Error('read tcp: ECONNABORTED connection aborted'),
      stderrText: '',
      logText: '',
      quotaFailover: null,
      quotaCancelled: false,
      emittedAny: false,
      sawRealOutput: false,
      cooledInLiveFamilies: new Set(),
      startedAt: Date.now() - 50,
    })
    assert.equal(netAbort.failure?.code, Err.NETWORK)
    assert.equal(netAbort.failure?.kind, 'error')

    const ac = new AbortController()
    ac.abort()
    const callerAbort = buildPromptFailure({
      cfg: input.cfg,
      deps,
      input: { ...input, signal: ac.signal },
      rec,
      err: new Error('read tcp: ECONNABORTED connection aborted'),
      stderrText: '',
      logText: '',
      quotaFailover: null,
      quotaCancelled: false,
      emittedAny: false,
      sawRealOutput: false,
      cooledInLiveFamilies: new Set(),
      startedAt: Date.now() - 50,
    })
    assert.equal(callerAbort.failure?.code, 'ABORTED')
    assert.equal(callerAbort.failure?.kind, 'aborted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settleEarlyAbort records ABORTED code instead of AGY_ERROR', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-early-abort-'))
  try {
    const { deps, input } = makeHarness(dir)
    const slot: AttemptSlot = {
      releaseOnce: () => undefined,
      armHandoff: () => ({ release: () => undefined, disarm: () => undefined }),
    } as unknown as AttemptSlot
    const rec = await settleEarlyAbort(deps, input, slot, 'sid-1', 'request aborted before ACP session opened')
    assert.equal(rec.failureInfo?.code, 'ABORTED')
    assert.equal(rec.failureInfo?.message, 'request aborted before ACP session opened')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
