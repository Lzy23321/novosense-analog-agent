#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const release = '0.2.3-alpha.3'
const read = file => readFileSync(file, 'utf8')

function replaceOnce(source, original, branded) {
  const oldCount = source.split(original).length - 1
  const newCount = source.split(branded).length - 1
  if (oldCount === 0 && newCount === 1) return source
  if (oldCount !== 1 || newCount !== 0) {
    throw new Error(`Expected one original or branded match for ${branded.slice(0, 70)} (found ${oldCount}/${newCount})`)
  }
  return source.replace(original, () => branded)
}

function welcome(source) {
  for (const [oldTitle, digest, title] of [
    ['Preview Notice', '80a1f383fff40e264d9996d370adec58107975f9c514352bf1a4f6b030e35a60', 'NovaLab'],
    ['预览版说明', '08d783c5e98620970805827db6767ec25df54a258aa7291837d36bf7c48e7491', '纳芯智研'],
  ]) {
    const prefix = 'welcomeTitle:`' + oldTitle + '`,welcomeBody:`'
    const start = source.indexOf(prefix)
    const end = source.indexOf('`,welcomeContinue:', start + prefix.length)
    const branded = 'welcomeTitle:`' + title + '`,welcomeBody:`NOVOSENSE Advanced Lab`'
    if (start === -1) {
      source = replaceOnce(source, prefix, branded)
      continue
    }
    const body = source.slice(start + prefix.length, end)
    if (source.indexOf(prefix, start + 1) !== -1 || end < 0 || createHash('sha256').update(body).digest('hex') !== digest) {
      throw new Error('Unexpected welcome copy for ' + oldTitle)
    }
    source = replaceOnce(source, prefix + body + '`', branded)
  }
  return source
}

// This function is serialized into the DSH chat module, where both bindings exist.
function RunningWhaleTail() {
  const { jsx, jsxs } = react_jsx_runtime
  return jsx('span', {
    className: ChatView_module_css_default.runningIcon, 'aria-hidden': 'true',
    children: jsxs('svg', {
      width: '100%', height: '100%', viewBox: '0 0 16 16', fill: 'none',
      style: { color: 'light-dark(#0459C1, #FFFFFF)' },
      children: [
        jsx('style', { children:
          '@media (prefers-reduced-motion: no-preference) and (forced-colors: none) {' +
          '.novosense-pulse-dot { animation: novosense-pulse 1.65s ease-in-out infinite }' +
          '@keyframes novosense-pulse { 0%,100% { opacity:1 } 50% { opacity:.32 } } }',
        }),
        jsx('path', { d: 'M1.5 9.5h3.2l2-5.1 3.7 9.1 2.3-6.4h1.8', stroke: 'currentColor',
          strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        jsx('circle', { className: 'novosense-pulse-dot', cx: 14.4, cy: 7.1, r: 1.35, fill: 'currentColor' }),
      ],
    }),
  })
}

const originalTail = "function RunningWhaleTail(){return(0,react_jsx_runtime.jsxs)(`span`,{className:ChatView_module_css_default.runningIcon,\"aria-hidden\":`true`,children:[(0,react_jsx_runtime.jsx)(`span`,{className:ChatView_module_css_default.runningWhaleAnimated}),(0,react_jsx_runtime.jsx)(`svg`,{className:ChatView_module_css_default.runningWhaleStill,width:`100%`,height:`100%`,viewBox:`0 0 16 16`,fill:`none`,children:(0,react_jsx_runtime.jsx)(`path`,{d:REST_PATH,stroke:`currentColor`,strokeWidth:1})})]})}"

export function entryFrom(html) {
  const entries = Array.from(html.matchAll(/<script\b[^>]*>/gi), ([tag]) => {
    if (!/\stype\s*=\s*(["'])module\1/i.test(tag)) return
    return /\ssrc\s*=\s*(["'])(?:\.\/|\/)?(assets\/index-[\w-]+\.js)\1/i.exec(tag)?.[2]
  }).filter(Boolean)
  if (entries.length !== 1) throw new Error('Expected one DSH module entry in dist/index.html')
  return 'dist/' + entries[0]
}

const changes = [
  ['dsh-client-ui-layout', 'lib/client.js', s => replaceOnce(s,
    'const productTitle=`DeepSeek Harness`;', 'const productTitle=`纳芯智研 · NovaLab`;')],
  ['dsh-web-frontend', undefined, s => replaceOnce(s,
    'this.wordmark=di(fi.wordmark,"HARNESS")', 'this.wordmark=di(fi.wordmark,"NovaLab")')],
  ['dsh-client-ui-settings-models', 'lib/client.js', welcome],
  ['dsh-client-remote-connection', 'lib/index.js', s => {
    s = replaceOnce(s, 'authenticationTitle: "连接到此 Host"', 'authenticationTitle: "连接到 纳芯智研"')
    return replaceOnce(s, 'authenticationTitle: "Connect to this Host"', 'authenticationTitle: "Connect to NovaLab"')
  }],
  ['dsh-client-ui-chat', 'lib/client.js', s => replaceOnce(s, originalTail, RunningWhaleTail.toString())],
  ['dsh-client-ui-conversation', 'lib/client.js', s => {
    s = replaceOnce(s, '"hero.headline":`探索未至之境`', '"hero.headline":`探寻未见之微`')
    s = replaceOnce(s, '"hero.headline":`Into the Unknown`', '"hero.headline":`Explore the Unseen`')
    return replaceOnce(
      s,
      'headline===void 0&&(0,react_jsx_runtime.jsx)(`span`,{className:HeroShell_module_css_default.previewBadge,children:t(`hero.preview`)})',
      'false&&(0,react_jsx_runtime.jsx)(`span`,{className:HeroShell_module_css_default.previewBadge,children:t(`hero.preview`)})',
    )
  }],
  ['dsh-client-ui-plugin-manager', 'lib/client.js', s => replaceOnce(
    s,
    'const HIDDEN_BUNDLES=new Set([`@deepseek-ai/dsh-base`,`@deepseek-ai/dsh-web-app`,`@deepseek-ai/dsh-headless`,`@deepseek-ai/dsh-sdk-app`,`@deepseek-ai/dsh-acp-app`,`@deepseek-ai/dsh-sdk-minimal`,`@deepseek-ai/dsh-experimental-tool-worktree`,`@deepseek-ai/dsh-cua-mcp`]);',
    'const HIDDEN_BUNDLES=new Set([`@deepseek-ai/dsh-base`,`@deepseek-ai/dsh-web-app`,`@deepseek-ai/dsh-headless`,`@deepseek-ai/dsh-sdk-app`,`@deepseek-ai/dsh-acp-app`,`@deepseek-ai/dsh-sdk-minimal`,`@deepseek-ai/dsh-experimental-tool-worktree`,`@deepseek-ai/dsh-cua-mcp`,`novosense-brand`,`novosense-account-admin`,`dshmarket`]);',
  )],
  ['dsh-official-bundles', 'lib/index.js', s => {
    s = replaceOnce(
      s,
      '\t"@deepseek-ai/dsh-tools",\n\t"@deepseek-ai/dsh-hmr"\n]);',
      '\t"@deepseek-ai/dsh-tools",\n\t"@deepseek-ai/dsh-hmr",\n\t"novosense-brand",\n\t"novosense-account-admin",\n\t"dshmarket"\n]);',
    )
    return replaceOnce(
      s,
      '\t"@deepseek-ai/dsh-experimental-tool-worktree",\n\t"@deepseek-ai/dsh-cua-mcp"\n]);',
      '\t"@deepseek-ai/dsh-experimental-tool-worktree",\n\t"@deepseek-ai/dsh-cua-mcp",\n\t"novosense-brand",\n\t"novosense-account-admin",\n\t"dshmarket"\n]);',
    )
  }],
]

function checkSyntax(file) {
  execFileSync(process.execPath, ['--check', file], { timeout: 30_000, stdio: 'pipe' })
}

export function applyBranding(dir, checkOnly) {
  const root = realpathSync(dir)
  function inside(file) {
    const target = realpathSync(file)
    if (!target.startsWith(root + sep)) throw new Error('Target outside node_modules: ' + file)
    return target
  }
  const plans = changes.map(([pkg, relative, transform]) => {
    const folder = join(root, '@deepseek-ai', pkg)
    const manifest = JSON.parse(read(inside(join(folder, 'package.json'))))
    if (manifest.name !== '@deepseek-ai/' + pkg || manifest.version !== release) {
      throw new Error('Expected ' + pkg + '@' + release + ', found ' + manifest.name + '@' + manifest.version)
    }
    const asset = relative ?? entryFrom(read(inside(join(folder, 'dist/index.html'))))
    const file = inside(join(folder, asset))
    const source = read(file)
    try {
      const output = transform(source)
      return { file, label: pkg + '/' + asset, source, output }
    } catch (error) {
      throw new Error(file + ': ' + error.message, { cause: error })
    }
  })

  // Validate every match before touching disk. Stage beside each target so
  // replacement is atomic even if the installation and /tmp live on different mounts.
  const staged = new Map()
  try {
    for (const plan of plans) {
      if (plan.source === plan.output) {
        checkSyntax(plan.file)
        continue
      }
      if (checkOnly) throw new Error('Branding missing: ' + plan.label)
      const temporary = join(dirname(plan.file), '.novosense-' + randomUUID() + '.js')
      writeFileSync(temporary, plan.output, { flag: 'wx', mode: 0o600 })
      staged.set(plan.file, temporary)
      checkSyntax(temporary)
      chmodSync(temporary, statSync(plan.file).mode & 0o777)
    }
    for (const plan of plans) {
      const temporary = staged.get(plan.file)
      if (temporary) {
        renameSync(temporary, plan.file)
        checkSyntax(plan.file)
      }
      console.log((temporary ? 'patched ' : 'verified ') + plan.label)
    }
  } finally {
    for (const temporary of staged.values()) rmSync(temporary, { force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2)
    const paths = args.filter(arg => !arg.startsWith('--'))
    if (paths.length !== 1 || args.some(arg => arg.startsWith('--') && arg !== '--check')) {
      throw new Error('Usage: node apply-dsh-branding.mjs [--check] <dsh-node-modules-dir>')
    }
    applyBranding(paths[0], args.includes('--check'))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
