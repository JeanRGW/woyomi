import { build } from 'esbuild'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import type { PluginManifest } from '@woyomi/core'
import { API_VERSION, validateManifest } from '@woyomi/core'

export interface BuildOptions {
  /** plugin package root (contains package.json + src/index.ts) */
  root: string
  outDir: string
  /** overrides package.json version */
  version?: string
  entry?: string
}

const REGISTER_KEY = '__media_plugin_register'
const REQUIRED_SOURCE_METHODS = ['search', 'getMedia', 'getEpisodes'] as const
const CONTENT_SOURCE_METHODS = ['getChapterContent', 'getStreams'] as const
const BUILD_EVAL_TIMEOUT_MS = 5_000

interface CapturedRegistration {
  manifest: unknown
  sources?: unknown
}

function validateSources(sources: unknown, expectedIds: string[]): void {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error('plugin registration must export a non-empty sources array')
  }
  const seen = new Set<string>()
  for (const item of sources) {
    if (!item || typeof item !== 'object') {
      throw new Error('plugin source entry must be an object')
    }
    const source = item as Record<string, unknown>
    if (typeof source.id !== 'string' || source.id.length === 0) {
      throw new Error('plugin source is missing a valid id')
    }
    if (seen.has(source.id)) {
      throw new Error(`plugin registered duplicate source id: ${source.id}`)
    }
    seen.add(source.id)
    for (const method of REQUIRED_SOURCE_METHODS) {
      if (typeof source[method] !== 'function') {
        throw new Error(`source ${source.id} is missing required method ${method}()`)
      }
    }
    if (!CONTENT_SOURCE_METHODS.some((method) => typeof source[method] === 'function')) {
      throw new Error(`source ${source.id} must implement getChapterContent() or getStreams()`)
    }
  }
  const expectedSet = new Set(expectedIds)
  if (expectedSet.size !== seen.size || [...seen].some((id) => !expectedSet.has(id))) {
    throw new Error(
      `manifest.sourceIds [${expectedIds.join(', ')}] does not match registered sources [${[...seen].join(', ')}]`
    )
  }
}

/**
 * Bundles a plugin's src/index.ts into a self-contained IIFE that registers
 * itself via `globalThis.__media_plugin_register`, plus a sidecar .plugin.json
 * manifest and sha256.
 *
 * The plugin's index.ts is responsible for calling the register global; esbuild
 * just bundles its imports into one IIFE. The bundle is evaluated once here (in
 * an isolated Node `vm` context with a timeout) to sanity-check it and to
 * capture the manifest for the sidecar file.
 */
export async function buildPlugin(opts: BuildOptions): Promise<{ pluginJs: string; manifest: PluginManifest; sha256: string }> {
  const root = resolve(opts.root)
  const outDir = resolve(opts.outDir)
  const entry = opts.entry ?? join(root, 'src', 'index.ts')
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { name?: string; version?: string }

  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    minify: false,
    write: false,
    outfile: 'out.js'
  })

  const code = result.outputFiles[0]?.text
  if (!code) throw new Error('esbuild produced no output')

  const captured: CapturedRegistration[] = []
  const sandbox: Record<string, unknown> = {
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    [REGISTER_KEY]: (reg: CapturedRegistration) => captured.push(reg)
  }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  const context = vm.createContext(sandbox)
  try {
    vm.runInContext(code, context, { timeout: BUILD_EVAL_TIMEOUT_MS, filename: 'plugin.bundle.js' })
  } catch (e) {
    throw new Error(`plugin bundle failed to evaluate: ${String(e)}`, { cause: e })
  }

  if (captured.length !== 1) throw new Error('plugin did not register exactly once during build')
  const manifest = validateManifest(captured[0]!.manifest)
  if (manifest.apiVersion !== API_VERSION) {
    throw new Error(`plugin targets apiVersion ${manifest.apiVersion}, runtime is ${API_VERSION}`)
  }
  validateSources(captured[0]!.sources, manifest.sourceIds)

  const finalManifest: PluginManifest = {
    ...manifest,
    version: opts.version ?? pkg.version ?? manifest.version,
    entry: `${manifest.id}.plugin.js`
  }

  await mkdir(outDir, { recursive: true })
  const sha256 = createHash('sha256').update(code).digest('hex')
  // tmp + rename so an interrupted build never leaves half-written artifacts
  // in outDir (generateRepoIndex would happily index them).
  await writeAtomic(join(outDir, finalManifest.entry), code)
  await writeAtomic(join(outDir, `${finalManifest.id}.plugin.json`), JSON.stringify({ ...finalManifest, sha256 }, null, 2))

  return { pluginJs: code, manifest: finalManifest, sha256 }
}

export async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(tmp, data)
    await rename(tmp, path)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}
