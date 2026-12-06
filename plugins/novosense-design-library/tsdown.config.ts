import { readFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { UserConfig } from 'tsdown'

const pluginId = 'novosense-design-library'
const builtins = new Set(builtinModules)
const clientExternals = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']
const cssPrefix = '\0clv-css:'
const cssSuffix = '.mjs'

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
    entry: { client: 'src/client/index.tsx' },
    outDir: 'lib',
    platform: 'browser',
    target: 'firefox140',
    // DSH imports this .js as a browser module. Its exports are registered through
    // the shared module-loader factory, which supplies the host's React instance.
    format: 'cjs',
    dts: false,
    clean: false,
    deps: { neverBundle: clientExternals },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'novosense-clv-browser-boundary',
      resolveId(source, importer) {
        if (source.startsWith('@deepseek-ai/') || source.startsWith('node:') || builtins.has(source)) {
          throw new Error('Client runtime import is forbidden: ' + source + '. Use injected services.')
        }
        if (source.endsWith('.css') && importer) return cssPrefix + resolve(dirname(importer), source) + cssSuffix
        return null
      },
      async load(id) {
        if (!id.startsWith(cssPrefix)) return null
        const path = id.slice(cssPrefix.length, -cssSuffix.length)
        this.addWatchFile(path)
        const css = JSON.stringify(await readFile(path, 'utf8'))
        const key = JSON.stringify(pluginId + '/' + path.split('/').at(-1))
        return {
          code: [
            'const key = ' + key,
            'if (typeof document !== "undefined" && !Array.from(document.querySelectorAll("style[data-plugin-css]")).some(style => style.dataset.pluginCss === key)) {',
            '  const style = document.createElement("style")',
            '  style.dataset.plugin = ' + JSON.stringify(pluginId),
            '  style.dataset.pluginCss = key',
            '  style.textContent = ' + css,
            '  document.head.appendChild(style)',
            '}',
          ].join('\n'),
          moduleType: 'js',
          moduleSideEffects: true,
        }
      },
    }],
    outputOptions: {
      entryFileNames: 'client.js',
      codeSplitting: false,
      banner: 'window.__ModuleLoader__.load({ id: ' + JSON.stringify(pluginId) + ', factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
] satisfies UserConfig[]
