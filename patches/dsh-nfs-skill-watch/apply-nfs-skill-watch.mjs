#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const nodeModules = args.find(arg => !arg.startsWith('-'))
if (!nodeModules) {
  console.error('Usage: apply-nfs-skill-watch.mjs [--check] <dsh/node_modules>')
  process.exit(2)
}

const presets = ['standard.patch.yml', 'ptc.patch.yml', 'cordis.patch.yml']
const marker = 'watchPollIntervalMs: !!js Math.max(100, Number(process.env.CHOKIDAR_INTERVAL) || 1000)'
const pollingLine = "watchUsePolling: !!js process.env.CHOKIDAR_USEPOLLING === 'true'"
const anchor = [
  '          - id: skill-filesystem',
  "            name: '@deepseek-ai/dsh-skill-filesystem'",
  '            config:',
].join('\n')
const patchedBlock = [
  anchor,
  '              ' + marker,
  '              ' + pollingLine,
].join('\n')

for (const preset of presets) {
  const file = join(nodeModules, '@deepseek-ai/dsh-web-app/presets', preset)
  const content = readFileSync(file, 'utf8')
  const already = content.includes(marker) && content.includes(pollingLine)
  if (checkOnly) {
    if (!already) throw new Error('Missing NFS skill watch poll config in ' + preset)
    continue
  }
  if (already) continue
  const count = content.split(anchor).length - 1
  if (count !== 1) {
    throw new Error('Expected exactly one skill-filesystem anchor in ' + preset + ', found ' + count)
  }
  const updated = content.replace(anchor, () => patchedBlock)
  writeFileSync(file, updated, 'utf8')
}
console.log((checkOnly ? 'Verified' : 'Applied') + ' NFS skill watch poll interval across 3 web presets.')
