import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

function katexWoff2Only(): Plugin {
  return {
    name: 'katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/katex/dist/katex.min.css')) return null
      // Keep only modern woff2 font faces so offline single-file bundle stays compact and crisp on all OSes
      const stripped = code.replace(
        /,url\(fonts\/[^)]+\.woff\)\s*format\("woff"\),url\(fonts\/[^)]+\.ttf\)\s*format\("truetype"\)/g,
        '',
      )
      return { code: stripped, map: null }
    },
  }
}

export default defineConfig({
  plugins: [katexWoff2Only(), react()],
  resolve: {
    alias: {
      '@pricing-core': path.resolve(__dirname, '../../scripts/lib/eval-pricing-core.mjs'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 18881,
    proxy: {
      '/api': 'http://127.0.0.1:18880',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 100000000,
    target: 'es2022',
    minify: 'esbuild',
    rollupOptions: {
      output: {
        format: 'iife',
        inlineDynamicImports: true,
        entryFileNames: 'bundle.js',
        assetFileNames: 'bundle.[ext]',
      },
    },
  },
})
