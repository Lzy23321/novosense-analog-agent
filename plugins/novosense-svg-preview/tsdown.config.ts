import type { UserConfig } from 'tsdown'
export default [
  {
    entry: { index: 'src/index.ts' }, platform: 'node', format: 'esm',
    fixedExtension: false, outDir: 'lib', clean: false, dts: false,
  },
  {
    entry: { client: 'src/client.tsx' }, platform: 'browser', target: 'firefox140',
    format: 'cjs', outDir: 'lib', clean: false, dts: false, minify: true,
    deps: { neverBundle: ['react', 'react/jsx-runtime'] },
    outputOptions: {
      entryFileNames: 'client.js', codeSplitting: false,
      banner: 'window.__ModuleLoader__.load({ id: "novosense-svg-preview", factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
] satisfies UserConfig[]
