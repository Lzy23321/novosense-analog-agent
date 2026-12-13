#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync,
  readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { applyRuntimeOverlay } from './runtime-overlay.mjs';
import { applyEditorOverlay } from './editor-overlay.mjs';
import { verifyEditor } from './verify-editor.mjs';

const here = import.meta.dirname;
const root = resolve(here, '../..');
const upstream = join(root, 'upstream/analog-canvas');
const revision = '660e36cb2d6877b1c8afc0c8877fe413c0907a03';
const version = '0.9.2';
const cache = join(root, '.runtime/cache');
const { values } = parseArgs({ options: {
  'stage-dir': { type: 'string', default: join(cache, 'analog-canvas-stage') },
  out: { type: 'string', default: join(cache, 'analog-canvas-dist') },
  pnpm: { type: 'string' },
  offline: { type: 'boolean' },
} });
const pnpm = resolve(values.pnpm || process.env.NOVOSENSE_PNPM_BIN || join(root, '.runtime/base-dist/runtime/pnpm/node_modules/pnpm/bin/pnpm.cjs'));
const stage = resolve(values['stage-dir']);
const out = resolve(values.out);
const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
delete env.LD_LIBRARY_PATH;

function run(cwd, command, args, options = {}) {
  return execFileSync(command, args, {
    cwd, env, timeout: 300_000, stdio: ['ignore', 'inherit', 'inherit'], ...options,
  });
}

function readCommand(cwd, command, args) {
  return run(cwd, command, args, { encoding: 'utf8', stdio: 'pipe' }).trim();
}

function nested(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('../');
}

function prepare(path, role) {
  const marker = join(path, '.novosense-canvas-build');
  if (existsSync(path) && readdirSync(path).length) {
    if (!existsSync(marker) || readFileSync(marker, 'utf8') !== role)
      throw new Error(`Refusing to overwrite unowned ${role}: ${path}`);
    rmSync(path, { recursive: true });
  }
  mkdirSync(path, { recursive: true });
  writeFileSync(marker, role, { flag: 'wx' });
}

function patch(file, transform) {
  const target = join(stage, file);
  let source = readFileSync(target, 'utf8');
  const replace = (anchor, replacement) => {
    const matches = [...source.matchAll(typeof anchor === 'string'
      ? new RegExp(RegExp.escape(anchor), 'g') : anchor)];
    if (matches.length !== 1) throw new Error(`${file}: expected one ${anchor}, got ${matches.length}`);
    source = source.replace(anchor, replacement);
  };
  transform(replace);
  writeFileSync(target, source);
}

function install() {
  const args = [pnpm, '--filter', '@icm/editor...', '--filter', '@icm/mcp-server...',
    '--filter', 'analog-canvas', 'install', '--frozen-lockfile', '--ignore-scripts'];
  try {
    run(stage, process.execPath, [...args, '--offline']);
  } catch (error) {
    if (values.offline || !error.status) throw error;
    console.warn('Offline install failed; fetching locked development dependencies.');
    run(stage, process.execPath, [...args, '--fetch-retries=1']);
  }
}

async function bundleRuntime() {
  const modules = join(stage, 'node_modules/.pnpm/node_modules');
  const require = createRequire(join(modules, '../package.json'));
  const esbuild = require(join(modules, 'esbuild'));
  const result = await esbuild.build({
    absWorkingDir: stage, entryPoints: ['index.mjs', 'node-agent-relay.mjs'],
    bundle: true, platform: 'node', target: 'node26', format: 'esm', splitting: true,
    conditions: ['development'], nodePaths: [modules], outdir: join(out, 'runtime'),
    outExtension: { '.js': '.mjs' }, metafile: true, logLevel: 'warning',
    banner: { js: `import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);` },
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
  });
  for (const file of Object.keys(result.metafile.inputs)) {
    if (/(^|\/)(wrangler|workerd|vite|electron)(\/|$)/u.test(file))
      throw new Error(`Forbidden runtime dependency: ${file}`);
  }
  for (const output of Object.values(result.metafile.outputs)) {
    for (const dependency of output.imports) {
      if (dependency.external && !dependency.path.startsWith('node:') && !process.getBuiltinModule(dependency.path))
        throw new Error(`Unbundled dependency: ${dependency.path}`);
    }
  }
}

if (readCommand(upstream, 'git', ['rev-parse', 'HEAD']) !== revision ||
    JSON.parse(readFileSync(join(upstream, 'package.json'))).version !== version)
  throw new Error(`Expected Analog Canvas ${version} @ ${revision}`);
run(upstream, 'git', ['diff', '--exit-code', '--quiet', 'HEAD', '--']);
if (readCommand(root, process.execPath, [pnpm, '-v']) !== '11.16.0') throw new Error('Expected pnpm 11.16.0');
for (const path of [stage, out]) {
  let parent = path;
  while (!existsSync(parent)) parent = dirname(parent);
  if (realpathSync(parent) !== parent || nested(join(root, 'upstream'), path) || nested(path, root) ||
      (nested(root, path) && !nested(cache, path)) || nested(path, cache))
    throw new Error(`Unsafe build path: ${path}`);
}
if (nested(stage, out) || nested(out, stage)) throw new Error('Stage and output must be disjoint');
prepare(stage, 'stage');
const archive = join(stage, 'source.tar');
run(upstream, 'git', ['archive', '--output', archive, revision]);
run(stage, 'tar', ['-xf', archive]);
rmSync(archive);
cpSync(join(here, 'overlay'), stage, { recursive: true, filter(source, target) {
  if (!statSync(source).isDirectory() && existsSync(target)) throw new Error(`Overlay collides with ${target}`);
  return true;
} });
copyFileSync(join(here, 'verify-editor.mjs'), join(stage, 'verify-editor.mjs'));
applyRuntimeOverlay(patch);
applyEditorOverlay(patch);
install();
run(stage, join(stage, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.novosense.json']);
prepare(out, 'out');
await bundleRuntime();
const editor = join(stage, 'apps/editor');
mkdirSync(join(editor, 'novosense-public'));
copyFileSync(join(editor, 'public/icon.svg'), join(editor, 'novosense-public/icon.svg'));
run(editor, process.execPath, [join(stage, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'vite.novosense.config.ts']);
const dist = join(editor, 'dist-novosense');
verifyEditor(dist);
cpSync(dist, join(out, 'dist-novosense'), { recursive: true });
console.log(`Built Analog Canvas ${version} @ ${revision} → ${out}`);
