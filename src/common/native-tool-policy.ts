// Policy helpers for mirroring DSH host tool restrictions (e.g. dsh-orchestrator)
// onto agy's native built-in file, search, and shell tools.

export interface NativeToolGroup {
  id: 'read' | 'search' | 'write' | 'exec'
  /** DSH tool names that satisfy this capability when present in the step catalog. */
  dshTools: readonly string[]
  /** Unprefixed agy built-in tool names blocked when no DSH tool in this group is allowed. */
  nativeTools: readonly string[]
}

export const NATIVE_TOOL_GROUPS: readonly NativeToolGroup[] = [
  {
    id: 'read',
    dshTools: ['read', 'read_file', 'view_file', 'open_file', 'read_image'],
    nativeTools: ['read_file', 'view_file'],
  },
  {
    id: 'search',
    dshTools: ['grep', 'glob', 'ls', 'grep_search', 'find_by_name', 'search_files', 'search_file_content', 'list_dir', 'list_directory'],
    nativeTools: ['grep_search', 'find_by_name', 'list_dir'],
  },
  {
    id: 'write',
    dshTools: ['write', 'edit', 'apply_patch', 'write_file', 'write_to_file', 'create_file', 'delete_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content'],
    nativeTools: ['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content'],
  },
  {
    id: 'exec',
    dshTools: ['bash', 'pwsh', 'sh', 'shell', 'run_command', 'execute_command', 'terminal_open', 'terminal_send'],
    nativeTools: ['run_command'],
  },
]

const STAGED_READ_EXEMPT_TOOLS = new Set(['read_file', 'view_file'])

/**
 * Compute agy built-in tool names to block for one foreground step.
 * Only active when `mcpBridge` is enabled with `mcpBridgeScope: 'all'` and the
 * step exposes an unfolded, non-empty DSH tool list (skipping bare `[run_code]`
 * PTC stubs whose inner tool grants are not visible here).
 */
export function resolveDeniedNativeToolNames(opts: {
  isAux: boolean
  mcpBridge: boolean
  mcpBridgeScope: 'all' | 'host-only'
  stepTools?: ReadonlyArray<{ name: string }>
}): string[] {
  if (opts.isAux || !opts.mcpBridge || opts.mcpBridgeScope !== 'all') return []
  const tools = opts.stepTools
  if (!tools || tools.length === 0) return []
  if (tools.length === 1 && tools[0]?.name === 'run_code') return []
  const allowed = new Set(tools.map((t) => t.name))
  const denied: string[] = []
  for (const group of NATIVE_TOOL_GROUPS) {
    if (!group.dshTools.some((name) => allowed.has(name))) {
      denied.push(...group.nativeTools)
    }
  }
  return denied
}

/** True when an unprefixed tool call targets one of the denied native tools. */
export function isDeniedNativeToolName(toolName: string, denied: ReadonlySet<string>): boolean {
  if (denied.size === 0) return false
  const normalized = toolName.trim().toLowerCase()
  if (normalized === '' || normalized.startsWith('mcp_') || normalized.startsWith('mcp__')) return false
  return denied.has(normalized)
}

/** True when `toolName` supports reading adapter-staged context-transfer/media files. */
export function isStagedReadExemptTool(toolName: string): boolean {
  return STAGED_READ_EXEMPT_TOOLS.has(toolName.trim().toLowerCase())
}

/** Prompt directive injected when DSH host policy removes native workspace capabilities. */
export function formatDeniedNativeToolsNotice(deniedTools: readonly string[]): string {
  const list = deniedTools.map((n) => `\`${n}\``).join(', ')
  const allowStagedRead = deniedTools.some((n) => STAGED_READ_EXEMPT_TOOLS.has(n))
  const stagedClause = allowStagedRead
    ? ' Exception: `read_file`/`view_file` may ONLY read exact adapter-staged context-transfer or media files explicitly referenced in the prompt.'
    : ''
  return `DSH host tool policy DISABLES these native AGY tools for this turn: ${list}. Do NOT invoke them to read, search, edit, write, or execute directly; delegate or use only the bridged DSH MCP tools listed above.${stagedClause}`
}

/** Human-visible notice recorded once if agy attempts a denied native tool anyway. */
export function formatRestrictedNativeToolWarning(toolName: string): string {
  return `DSH host tool policy disabled native AGY tool \`${toolName}\` for this turn. Blocked/flagged; delegate or use allowed DSH MCP tools instead.`
}