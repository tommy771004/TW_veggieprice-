// Test helper: runs a TypeScript module's real source in an isolated VM with an
// explicit import allowlist, the same way writeRoutes.test.ts does. Used for
// modules that import '@/…' aliases or Next.js, which the plain node test runner
// cannot resolve. Never pass a real database, network or environment here.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

export function loadTsModule<T>(
  url: URL,
  imports: Record<string, unknown>,
  globals: Record<string, unknown> = {},
): T {
  const source = readFileSync(url, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports: Record<string, unknown> = {}
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (!(id in imports)) throw new Error(`Unexpected dependency of ${url.pathname}: ${id}`)
      return imports[id]
    },
    console: { log() {}, warn() {}, error() {}, info() {} },
    setTimeout,
    clearTimeout,
    ...globals,
  })
  return exports as T
}

/** A logger that records what was logged instead of printing it. */
export function silentLogger(entries: unknown[][] = []) {
  const log = (...args: unknown[]) => { entries.push(args) }
  return { makeLogger: () => ({ info: log, warn: log, error: log, debug: log }), entries }
}
