import type { UserConfig } from 'tsdown'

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
] satisfies UserConfig[]
