import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { UserConfig } from 'tsdown'

const svgPlugin = {
  name: 'inline-brand-svg',
  resolveId(id: string, importer?: string) {
    if (importer && id.endsWith('.svg?raw')) return resolve(dirname(importer), id)
  },
  async load(this: { addWatchFile(file: string): void }, id: string) {
    if (!id.endsWith('.svg?raw')) return
    const file = id.slice(0, -4)
    this.addWatchFile(file)
    return 'export default ' + JSON.stringify(await readFile(file, 'utf8'))
  },
}

export default [
  {
    entry: { index: 'src/index.ts' }, platform: 'node', format: 'esm',
    fixedExtension: false, outDir: 'lib', clean: false, dts: false, plugins: [svgPlugin],
  },
  {
    entry: { client: 'src/client.ts' }, platform: 'browser', target: 'firefox140',
    format: 'cjs', outDir: 'lib', clean: false, dts: false, plugins: [svgPlugin],
    deps: { neverBundle: ['react'] },
    outputOptions: {
      entryFileNames: 'client.js', codeSplitting: false,
      banner: 'window.__ModuleLoader__.load({ id: "novosense-brand", factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
] satisfies UserConfig[]
