#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const release = '0.2.3-alpha.4'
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

function hideVoiceBundles(source, client) {
  const quote = client ? '`' : '"'
  const separator = client ? ',' : ',\n\t'
  const bundle = suffix => quote + '@deepseek-ai/dsh-' + suffix + quote
  const voice = [bundle('experimental-voice-input-bundle'), bundle('read-aloud-bundle')].join(separator) + separator
  const hidden = client ? 'const HIDDEN_BUNDLES=new Set([' : 'const HIDDEN_BUNDLES = new Set([\n\t'
  const extensions = client ? 'const EXTENSION_BUNDLES=[' : 'const EXTENSION_BUNDLES = [\n\t'
  source = replaceOnce(source, hidden + bundle('base'), hidden + voice + bundle('base'))
  const remove = (before, after) => {
    source = replaceOnce(source, before + voice + after, before + after)
  }
  if (!client) remove(bundle('experimental-session-titles-bundle') + separator, bundle('experimental-cot-translation-bundle'))
  remove(extensions, bundle('experimental-plugin-market-bundle'))
  remove(bundle('experimental-terminal-bundle') + separator, bundle('experimental-auto-review'))
  return source
}

function disableWeb(source) {
  const row = '          - id: tool-web\n'
  const plugin = "            name: '@deepseek-ai/dsh-tool-web'\n"
  return replaceOnce(source, row + plugin, row + '            disabled: true\n' + plugin)
}

function anchorMenu(source) {
  const effect = '(()=>{if(!open||!portal||anchorRef===void 0){setExternalAnchor(null);return}const element=anchorRef.current;setExternalAnchor(element);if(element===null)return;const previous=element.style.getPropertyValue(`anchor-name`);const priority=element.style.getPropertyPriority(`anchor-name`);element.style.setProperty(`anchor-name`,anchorName);return()=>{element.style.setProperty(`anchor-name`,previous,priority)}}'
  source = replaceOnce(source, '(0,react.useEffect)' + effect + ');',
    '(0,react.useLayoutEffect)' + effect + ',[open,portal,anchorRef,anchorName]);')
  source = replaceOnce(source, 'position-try-fallbacks:--dsh-menu-wide-below, --dsh-menu-above,',
    'position-try-fallbacks:--dsh-menu-above, --dsh-menu-wide-below,')
  return replaceOnce(source, 'position-try-fallbacks:--dsh-menu-wide-above, --dsh-menu-below,',
    'position-try-fallbacks:--dsh-menu-below, --dsh-menu-wide-above,')
}

function anchorModelSelect(source) {
  const selector = '._7KE1Ra_menu{box-sizing:border-box;position-anchor:var(--dsh-model-anchor);'
  const windowTop = 'top:max(12px, var(--dsh-frame-overlay-top,12px));'
  const below = 'top:calc(anchor(bottom) + 8px);bottom:12px;align-self:start'
  const wide = 'left:12px;right:12px;'
  return replaceOnce(source, selector + windowTop, [
    `@position-try --dsh-model-below{${below}}`,
    `@position-try --dsh-model-wide-above{${wide}align-self:end}`,
    `@position-try --dsh-model-wide-below{${wide}${below}}`,
    `@position-try --dsh-model-window{${wide}${windowTop}bottom:12px;align-self:safe end}`,
    selector + 'position-try-fallbacks:--dsh-model-below, --dsh-model-wide-above, --dsh-model-wide-below, --dsh-model-window;' + windowTop,
  ].join(''))
}


// Serialized into @deepseek-ai/dsh-client-ui-permission-presets, where react_jsx_runtime exists.
function NovosenseReviewGlyph({ mode, strokeWidth }) {
  const { jsx, jsxs } = react_jsx_runtime
  const shield = jsx('path', {
    vectorEffect: 'non-scaling-stroke',
    d: 'M6.59624 2.14853C7.50155 1.80917 8.49914 1.80919 9.40444 2.14859L14 4V7.11961C14 11.6089 10.5565 13.5975 8.00035 14.5779C5.44423 13.5975 2 11.6089 2 7.11961V4L6.59624 2.14853Z',
    stroke: 'currentColor',
    strokeLinejoin: 'round',
  })
  const props = {
    width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
    xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', strokeWidth,
  }
  if (mode === 'strict') {
    return jsxs('svg', {
      ...props,
      children: [
        shield,
        jsx('path', {
          vectorEffect: 'non-scaling-stroke',
          d: 'M6.35 7.2V6.05A1.65 1.65 0 0 1 9.65 6.05V7.2',
          stroke: 'currentColor',
          strokeLinecap: 'round',
        }),
        jsx('rect', {
          vectorEffect: 'non-scaling-stroke',
          x: 5.3, y: 7.2, width: 5.4, height: 3.8, rx: 0.85,
          stroke: 'currentColor',
          strokeLinejoin: 'round',
        }),
        jsx('circle', { cx: 8, cy: 9.1, r: 0.6, fill: 'currentColor', stroke: 'none' }),
      ],
    })
  }
  return jsxs('svg', {
    ...props,
    children: [
      shield,
      jsx('path', {
        vectorEffect: 'non-scaling-stroke',
        d: 'M8 4.6Q8.6 7.2 11.2 7.8Q8.6 8.4 8 11Q7.4 8.4 4.8 7.8Q7.4 7.2 8 4.6Z',
        stroke: 'currentColor',
        strokeLinejoin: 'round',
      }),
    ],
  })
}

function addReviewPermissionGlyphs(source) {
  const tail = '[AUTO_REVIEW_PRESET,{menu:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.PermissionIconAutoReviewRegular,{}),trigger:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.PermissionIconAutoReviewMedium,{})}]]);'
  const entry = (id, mode) =>
    `[\`${id}\`,{menu:(0,react_jsx_runtime.jsx)(NovosenseReviewGlyph,{mode:\`${mode}\`,strokeWidth:1}),trigger:(0,react_jsx_runtime.jsx)(NovosenseReviewGlyph,{mode:\`${mode}\`,strokeWidth:1.3})}]`
  const branded = [
    tail.slice(0, -3),
    entry('review-balanced', 'balanced'),
    entry('review-strict', 'strict'),
  ].join(',') + ']);' + NovosenseReviewGlyph.toString()
  return replaceOnce(source, tail, branded)
}

const changes = [
  ['dsh-client-ui-layout', 'lib/client.js', s => replaceOnce(s,
    'const productTitle=`DeepSeek Harness`;', 'const productTitle=`纳芯智研 · NovaLab`;')],
  ['dsh-web-frontend', undefined, s => replaceOnce(s,
    'this.wordmark=$e(he.wordmark,"HARNESS")', 'this.wordmark=$e(he.wordmark,"NovaLab")')],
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
    hideVoiceBundles(s, true),
    '`@deepseek-ai/dsh-experimental-tool-worktree`,`@deepseek-ai/dsh-cua-mcp`,`@deepseek-ai/dsh-client-ui-environment`]);',
    '`@deepseek-ai/dsh-experimental-tool-worktree`,`@deepseek-ai/dsh-cua-mcp`,`@deepseek-ai/dsh-client-ui-environment`,`novosense-brand`,`novosense-account-admin`,`novosense-feedback`,`dshmarket`]);',
  )],
  ['dsh-official-bundles', 'lib/index.js', s => {
    s = hideVoiceBundles(s, false)
    s = replaceOnce(
      s,
      '\t"@deepseek-ai/dsh-tools",\n\t"@deepseek-ai/dsh-hmr"\n]);',
      '\t"@deepseek-ai/dsh-tools",\n\t"@deepseek-ai/dsh-hmr",\n\t"novosense-brand",\n\t"novosense-account-admin",\n\t"novosense-feedback",\n\t"dshmarket"\n]);',
    )
    return replaceOnce(
      s,
      '\t"@deepseek-ai/dsh-experimental-tool-worktree",\n\t"@deepseek-ai/dsh-cua-mcp",\n\t"@deepseek-ai/dsh-client-ui-environment"\n]);',
      '\t"@deepseek-ai/dsh-experimental-tool-worktree",\n\t"@deepseek-ai/dsh-cua-mcp",\n\t"@deepseek-ai/dsh-client-ui-environment",\n\t"novosense-brand",\n\t"novosense-account-admin",\n\t"novosense-feedback",\n\t"dshmarket"\n]);',
    )
  }],
  ...['standard', 'ptc', 'cordis'].map(preset => ['dsh-web-app', `presets/${preset}.patch.yml`, disableWeb]),
  ['dsh-client-ui-primitives', 'lib/client.js', anchorMenu],
  ['dsh-client-ui-model-selection', 'lib/client.js', anchorModelSelect],
  ['dsh-client-ui-permission-presets', 'lib/client.js', addReviewPermissionGlyphs],
]

function checkSyntax(file) {
  if (extname(file) !== '.js') return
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
      const temporary = join(dirname(plan.file), '.novosense-' + randomUUID() + extname(plan.file))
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
