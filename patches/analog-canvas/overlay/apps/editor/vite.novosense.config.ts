import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { isOnlineImplementation } from './build/desktop-module-policy.ts';
import { checkModule } from '../../verify-editor.mjs';

const root = resolve(import.meta.dirname, '../..') + '/';
export default defineConfig({
  base: './',
  publicDir: 'novosense-public',
  envDir: false,
  envPrefix: [],
  define: {
    'import.meta.env.ICM_NOVOSENSE': 'true',
    'import.meta.env.ICM_DESKTOP': 'true',
    'import.meta.env.VITE_ICM_AGENT_UI': '"enabled"',
    'import.meta.env.VITE_ICM_BROWSER_SIMULATION': '"disabled"',
  },
  resolve: {
    conditions: ['development', 'module', 'browser'],
    alias: [{ find: /^(?:\.\.?\/)+(?:features\/)?(?:netlist-export\/)?rnl-runtime$/u,
      replacement: resolve(import.meta.dirname, 'src/services/offline-formats.ts') }],
  },
  worker: { format: 'es', plugins: () => [{
    name: 'novosense-offline-worker',
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        checkModule(item.fileName);
        if (item.type === 'chunk') {
          for (const [id, rendered] of Object.entries(item.modules)) {
            if (rendered.renderedLength) checkModule(id);
          }
        }
      }
    },
  }] },
  plugins: [react(), {
    name: 'novosense-offline',
    transform(code, id) {
      if (isOnlineImplementation(id) && !id.includes('/src/agent/'))
        return { code, moduleSideEffects: false };
    },
    generateBundle(_options, bundle) {
      const modules = new Set<string>();
      for (const item of Object.values(bundle)) {
        checkModule(item.fileName);
        if (item.type !== 'chunk') continue;
        for (const [id, rendered] of Object.entries(item.modules)) {
          if (!rendered.renderedLength) continue;
          checkModule(id);
          modules.add(id.replaceAll('\\', '/').replace(root, ''));
        }
      }
      this.emitFile({ type: 'asset', fileName: 'novosense-modules.json', source: JSON.stringify([...modules].sort()) });
    },
  }],
  build: { outDir: 'dist-novosense' },
});
