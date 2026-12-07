import { readdir, readFile, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { validateManifest } from '@woyomi/core'
import { writeAtomic } from './build.js'

/**
 * Generates a Mihon/Aniyomi-style repo `index.json` from a directory of
 * built `.plugin.js` / `.plugin.json` artifacts (produced by plugin-builder).
 * `file` entries are relative to this directory; the app resolves them
 * against the index.json's own location, so the index.json and plugin files
 * must be served from the same directory.
 * Usage: `pnpm --filter @woyomi/plugin-builder exec node dist/gen-repo.js <dir> [outfile]`
 */
export async function generateRepoIndex(pluginDir: string, outfile = 'index.json'): Promise<unknown> {
  const rootDir = await realpath(pluginDir)
  const files = (await readdir(rootDir)).sort()
  const plugins = []
  const seenIds = new Set<string>()
  for (const f of files) {
    if (!f.endsWith('.plugin.json')) continue
    const raw = JSON.parse(await readFile(join(rootDir, f), 'utf8')) as { icon?: string; sha256?: string }
    const manifest = validateManifest(raw)
    if (seenIds.has(manifest.id)) {
      throw new Error(`${f}: duplicate plugin id '${manifest.id}'`)
    }
    seenIds.add(manifest.id)
    // The sidecar's sha256 is copied into the index as the install-time
    // integrity check — re-hash the actual bundle so a drifted artifact can
    // never be published as "verified".
    const sidecarSha = raw.sha256
    if (!sidecarSha) throw new Error(`${f}: sidecar is missing sha256`)

    const candidate = resolve(rootDir, manifest.entry)
    if (!candidate.startsWith(rootDir + sep)) {
      throw new Error(`${f}: entry '${manifest.entry}' escapes plugin directory`)
    }
    const realEntry = await realpath(candidate)
    if (!realEntry.startsWith(rootDir + sep)) {
      throw new Error(`${f}: entry '${manifest.entry}' resolves outside plugin directory`)
    }

    const bundle = await readFile(realEntry)
    const actual = createHash('sha256').update(bundle).digest('hex')
    if (actual !== sidecarSha) {
      throw new Error(`${f}: sha256 mismatch for ${manifest.entry} (sidecar ${sidecarSha}, actual ${actual})`)
    }
    plugins.push({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      lang: manifest.lang,
      nsfw: manifest.nsfw,
      description: manifest.description,
      mediaTypes: manifest.mediaTypes,
      file: manifest.entry,
      sha256: sidecarSha
    })
  }
  const index = { name: 'woyomi Repo', plugins }
  const outPath = resolve(rootDir, outfile)
  if (!outPath.startsWith(rootDir + sep)) {
    throw new Error(`outfile '${outfile}' escapes plugin directory`)
  }
  await writeAtomic(outPath, JSON.stringify(index, null, 2))
  return index
}

// CLI
if (process.argv[1] && process.argv[1].endsWith('gen-repo.js')) {
  const [, , dir, out] = process.argv
  if (!dir) {
    console.error('usage: gen-repo.js <pluginDir> [outfile]')
    process.exit(1)
  }
  await generateRepoIndex(dir, out)
  console.log(`wrote ${out ?? 'index.json'} in ${dir}`)
}
