import { stateDir } from '../common/config.ts'
import { resolveDeniedNativeToolNames } from '../common/native-tool-policy.ts'
import type { PluginConfig } from '../common/types.ts'
import type { CallContext } from '../provider/call-context.ts'
import { defaultContextTransferDir } from '../provider/context-delivery.ts'
import { defaultMediaDir } from './media.ts'

export function buildNativeToolRestriction(
  cfg: PluginConfig,
  ctx: CallContext,
  stepTools: ReadonlyArray<{ name: string }> | undefined,
  stagedDirs: readonly string[],
): { deniedNativeTools?: readonly string[]; stagedReadDirs?: readonly string[] } {
  const deniedNativeTools = resolveDeniedNativeToolNames({
    isAux: ctx.isAux,
    mcpBridge: cfg.mcpBridge,
    mcpBridgeScope: cfg.mcpBridgeScope,
    dshToolsOnly: cfg.mcpDshToolsOnly,
    stepTools,
  })
  if (deniedNativeTools.length === 0) return {}
  const baseState = stateDir()
  const stagedReadDirs = [...new Set([defaultContextTransferDir(baseState), defaultMediaDir(baseState), ...stagedDirs])]
  return { deniedNativeTools, stagedReadDirs }
}
