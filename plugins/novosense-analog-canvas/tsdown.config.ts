import { readFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { dirname, relative, resolve } from 'node:path'
import type { UserConfig } from 'tsdown'

export default [
  {
    name: 'host', entry: { index: 'src/index.ts' }, outDir: 'lib', platform: 'node',
    target: 'node26', format: 'esm', fixedExtension: false, clean: false, dts: false,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
    outputOptions: { codeSplitting: false },
  },
  {
    name: 'client', entry: { client: 'src/client/index.tsx' }, outDir: 'lib', platform: 'browser',
    target: 'firefox140', format: 'cjs', clean: false, dts: false,
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'] },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'novosense-canvas-browser-boundary',
      resolveId(source, importer) {
        if (source.startsWith('@deepseek-ai/') || isBuiltin(source)) throw new Error('Use injected services: ' + source)
        if (importer && source === './styles.css?raw') return '\0canvas-css:' + relative(process.cwd(), resolve(dirname(importer), 'styles.css')).replaceAll('\\', '/') + '.mjs'
        return null
      },
      async load(id) {
        if (!id.startsWith('\0canvas-css:')) return null
        const file = resolve(process.cwd(), id.slice('\0canvas-css:'.length, -'.mjs'.length))
        this.addWatchFile(file)
        return { code: `export default ${JSON.stringify(await readFile(file, 'utf8'))}`, moduleType: 'js' }
      },
    }],
    outputOptions: {
      entryFileNames: 'client.js', codeSplitting: false,
      banner: 'window.__ModuleLoader__.load({ id: "novosense-analog-canvas", factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
] satisfies UserConfig[]
