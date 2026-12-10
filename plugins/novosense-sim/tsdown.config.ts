import { builtinModules } from 'node:module'
import type { UserConfig } from 'tsdown'

const builtins = new Set(builtinModules)

export default [
  {
    name: 'host',
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    platform: 'node',
    target: 'node20',
    format: 'esm',
    fixedExtension: false,
    clean: false,
    dts: false,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    outputOptions: { codeSplitting: false },
  },
  {
    name: 'client',
    entry: { client: 'src/client.ts' },
    outDir: 'lib',
    platform: 'browser',
    target: 'firefox140',
    format: 'cjs',
    clean: false,
    dts: false,
    deps: { neverBundle: ['react'] },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'novosense-sim-browser-boundary',
      resolveId(source) {
        if (source.startsWith('@deepseek-ai/') || source.startsWith('node:') || builtins.has(source)) {
          throw new Error('Client runtime import is forbidden: ' + source + '. Use injected services.')
        }
        return null
      },
    }],
    outputOptions: {
      entryFileNames: 'client.js',
      codeSplitting: false,
      banner: 'window.__ModuleLoader__.load({ id: "novosense-sim", factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
] satisfies UserConfig[]
