import { rolldown } from 'rolldown'
import { readFile } from 'node:fs/promises'

const id = 'novosense-feedback'
const host = await rolldown({ input: 'src/index.ts', platform: 'node' })
await host.write({ file: 'lib/index.js', format: 'esm' })
await host.close()

const client = await rolldown({
  input: 'src/client/index.tsx',
  platform: 'browser',
  external: ['react', 'react/jsx-runtime'],
  plugins: [{
    name: 'feedback-style',
    async load(path) {
      if (path.endsWith('.css')) {
        return { code: 'export default ' + JSON.stringify(await readFile(path, 'utf8')), moduleType: 'js' }
      }
    },
    resolveId(source) {
      if (source.startsWith('@deepseek-ai/') || source.startsWith('node:')) {
        throw new Error('Unsupported client import ' + source)
      }
    },
  }],
})
await client.write({
  file: 'lib/client.js',
  format: 'cjs',
  banner: 'window.__ModuleLoader__.load({ id: "' + id + '", factory: (require) => {',
  intro: 'var module = { exports: {} }; var exports = module.exports;',
  footer: 'return module.exports; } });',
})
await client.close()
