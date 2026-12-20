import { readFileSync, writeFileSync } from 'node:fs'

// Preserve the upstream integrity hashes and peer resolution. Only install the
// importer rows used by the renderer and the compiler, never the host itself.
const read = name => readFileSync(name, 'utf8')
const manifest = JSON.parse(read('package.json'))
const allowed = new Set('react react-dom katex mdast-util-from-markdown @floating-ui/react echarts echarts-wordcloud mermaid three tsdown lightningcss typescript'.split(' '))
const lock = read('pnpm-lock.yaml')
const split = lock.indexOf('\npackages:')
if (split < 0) throw Error('Unexpected upstream lockfile')
const head = lock.slice(0, split).replace(/^      '?([^'\n:]+)'?:\n        specifier: .*\n        version: .*\n/gm,
  (row, key) => allowed.has(key) ? row : '')
writeFileSync('pnpm-lock.yaml', head + lock.slice(split))
const filter = group => Object.fromEntries(Object.entries(group).filter(([name]) => allowed.has(name)))
writeFileSync('package.json', JSON.stringify({
  name: manifest.name, version: manifest.version, type: 'module',
  dependencies: filter(manifest.dependencies), devDependencies: filter(manifest.devDependencies)
}))
