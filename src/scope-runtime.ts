/** Resolve the DSH Host's single runtime copy of `dsh-scope`.
 *
 * DSH loads third-party plugins from a profile package tree while the Host
 * owns its core packages in the global installation. A normal ESM import can
 * therefore create a second `dsh-scope` module instance, whose private scope
 * symbol is invisible to `agent-preset` and `dsh-tools`. Resolve from the
 * process entry point first so the Host and this plugin share the same module;
 * the plugin-local resolver is only a development/test fallback.
 */
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Scope, ScopeKey } from '@deepseek-ai/dsh-scope'

interface ScopeRuntime {
  createScope(ctx: Context, key: ScopeKey): Scope
}

function loadScopeRuntime(): ScopeRuntime {
  const entry = process.argv[1]
  const resolvedEntry = entry === undefined ? undefined : (() => {
    try { return realpathSync(entry) } catch { return undefined }
  })()
  const anchors = [
    resolvedEntry,
    entry,
    import.meta.url,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
  const failures: string[] = []
  for (const anchor of anchors) {
    try {
      const loaded = createRequire(anchor)('@deepseek-ai/dsh-scope') as Partial<ScopeRuntime>
      if (typeof loaded.createScope === 'function') return loaded as ScopeRuntime
      failures.push(`${anchor}: missing createScope export`)
    } catch (error) {
      failures.push(`${anchor}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`Cannot resolve the DSH Host @deepseek-ai/dsh-scope runtime (${failures.join('; ')})`)
}

const runtime = loadScopeRuntime()

/** Create a scope with the Host's `dsh-scope` module identity. */
export const createScope = runtime.createScope.bind(runtime)

export type { Scope, ScopeKey }
