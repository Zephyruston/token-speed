#!/usr/bin/env node
// The engine loads only files inside a plugin's folder, so the hooks cannot
// import ../src. `src/` stays the single source; this script refreshes the
// byte-identical copies in hooks/, then optionally mirrors the plugin's
// runtime files into a dev-mods folder the engine hot-reloads.
//
//   node scripts/sync-mod.mjs
//   node scripts/sync-mod.mjs "$HOME/.claude/dev-mods/<id>"
import { cp, copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))

await mkdir(join(projectRoot, 'hooks'), { recursive: true })
for (const file of ['metrics.ts', 'format.ts']) {
  await copyFile(join(projectRoot, 'src', file), join(projectRoot, 'hooks', file))
  console.log(`synced src/${file} -> hooks/${file}`)
}

const modsFolder = process.argv[2]
if (modsFolder !== undefined) {
  const target = join(modsFolder, 'token-speed')
  await mkdir(join(target, '.claude-plugin'), { recursive: true })
  // The engine needs the manifest and the hooks module; src/, tests/,
  // scripts/ and .git stay out of the mirror.
  await copyFile(
    join(projectRoot, '.claude-plugin', 'plugin.json'),
    join(target, '.claude-plugin', 'plugin.json'),
  )
  await cp(join(projectRoot, 'hooks'), join(target, 'hooks'), {
    recursive: true,
    force: true,
  })
  await copyFile(join(projectRoot, 'README.md'), join(target, 'README.md'))
  await copyFile(join(projectRoot, 'LICENSE'), join(target, 'LICENSE'))
  await copyFile(join(projectRoot, 'tsconfig.json'), join(target, 'tsconfig.json'))
  console.log(`mirrored the plugin -> ${target}`)
}