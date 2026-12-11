#!/usr/bin/env node
/**
 * Deterministic offline purifier & fastHub balance integrator for dsh-context@0.90.1.
 *
 * Produces a self-contained offline .tgz ready for `dsh plugin --profile web add --offline --ignore-scripts`:
 *   1. Bundles locked `zod` from the base DSH runtime (`bundledDependencies: ["zod"]`).
 *   2. Removes all lifecycle scripts (especially `prepare`) and host-provided peer dependencies; verifies `engines.dsh`.
 *   3. Eliminates all external network requests (models.dev, npmjs/npmmirror, github/gh-proxy recoms,
 *      cdn.simpleicons.org, api.deepseek.com, platform.deepseek.com).
 *   4. Integrates internal fastHub real-time balance (`GET <fastHubUrl>/api/v1/balances/current` via
 *      `ctx.credentials.resolve('NOVOSENSE_GATEWAY_KEY')`), Overview top balance bar with Refresh / Change Key
 *      (`novosense:open-rebind`) / Billing link (`<fastHubUrl>/balance`), and hides blank unpriced cost UI
 *      while preserving 100% of native token/cache/timeline/heatmap/tool/skill/fleet analytics.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'dsh-context';
const PACKAGE_VERSION = '0.90.1';
const UPSTREAM_TGZ_NAME = `${PACKAGE_NAME}-${PACKAGE_VERSION}.tgz`;
const DEFAULT_BASE_DSH_DIR = '/var/tmp/novosense-analog-agent-base/dsh';
const UPSTREAM_TARBALL_SHA256 = 'cb4ad4f4695df6dc56e8ad2992883638d94fc2ad7a511a368ca487d6fe02d355';

const LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'prepack',
  'postpack',
  'prepublishOnly',
  'publish',
  'postpublish',
  'dependencies',
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function printHelp() {
  console.log(`Usage: node build-offline-dsh-context.mjs [options]

Options:
  --out <path>           Output .tgz path (default: /tmp/${UPSTREAM_TGZ_NAME})
  --cache-dir <dir>      Directory caching upstream ${UPSTREAM_TGZ_NAME}
                         (default: <repo>/upstream/dsh-context-cache)
  --base-dsh-dir <dir>   Base DSH runtime dir containing node_modules/zod
                         (default: ${DEFAULT_BASE_DSH_DIR})
  -h, --help             Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    out: `/tmp/${UPSTREAM_TGZ_NAME}`,
    cacheDir: path.join(REPO_ROOT, 'upstream', 'dsh-context-cache'),
    baseDshDir: DEFAULT_BASE_DSH_DIR,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    }
    const next = argv[i + 1];
    if (arg === '--out') {
      if (!next) throw new Error('--out requires a path');
      opts.out = path.resolve(next);
      i += 1;
    } else if (arg === '--cache-dir') {
      if (!next) throw new Error('--cache-dir requires a directory');
      opts.cacheDir = path.resolve(next);
      i += 1;
    } else if (arg === '--base-dsh-dir') {
      if (!next) throw new Error('--base-dsh-dir requires a directory');
      opts.baseDshDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function cleanEnv() {
  const env = { ...process.env };
  delete env.LD_LIBRARY_PATH;
  delete env.LD_PRELOAD;
  return env;
}

function assertUniqueReplace(source, target, replacement, label) {
  const first = source.indexOf(target);
  if (first === -1) {
    throw new Error(`Patch target not found [${label}]`);
  }
  const second = source.indexOf(target, first + 1);
  if (second !== -1) {
    throw new Error(`Patch target matched multiple times [${label}] (at ${first} and ${second})`);
  }
  return source.slice(0, first) + replacement + source.slice(first + target.length);
}

function assertUniqueReplaceRange(source, startAnchor, endAnchor, replacement, label) {
  const start = source.indexOf(startAnchor);
  if (start === -1) {
    throw new Error(`Range start anchor not found [${label}]`);
  }
  if (source.indexOf(startAnchor, start + 1) !== -1) {
    throw new Error(`Range start anchor is not unique [${label}]`);
  }
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  if (end === -1) {
    throw new Error(`Range end anchor not found [${label}]`);
  }
  if (source.indexOf(endAnchor, end + 1) !== -1) {
    throw new Error(`Range end anchor is not unique after start [${label}]`);
  }
  const fullTarget = source.slice(start, end + endAnchor.length);
  return {
    content: source.slice(0, start) + replacement + source.slice(end + endAnchor.length),
    matchedLength: fullTarget.length,
  };
}

function assertNoForbiddenStrings(content, forbiddenList, fileLabel) {
  const found = [];
  for (const needle of forbiddenList) {
    if (content.includes(needle)) found.push(needle);
  }
  if (found.length > 0) {
    throw new Error(`Forbidden string(s) still present in ${fileLabel}: ${found.join(', ')}`);
  }
}

function resolveUpstreamTarball(cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachedPath = path.join(cacheDir, UPSTREAM_TGZ_NAME);
  if (fs.existsSync(cachedPath)) {
    return { bytes: verifiedUpstream(cachedPath), source: 'cache' };
  }
  console.error(`[build] Upstream cache miss; fetching ${PACKAGE_NAME}@${PACKAGE_VERSION} via npm pack...`);
  const downloadDir = fs.mkdtempSync(path.join(cacheDir, '.download-'));
  try {
    execFileSync('npm', ['pack', `${PACKAGE_NAME}@${PACKAGE_VERSION}`, '--ignore-scripts', '--pack-destination', downloadDir], {
      env: cleanEnv(), stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000,
    });
    const download = path.join(downloadDir, UPSTREAM_TGZ_NAME);
    const bytes = verifiedUpstream(download);
    fs.renameSync(download, cachedPath);
    return { bytes, source: 'npm-fetch' };
  } finally {
    fs.rmSync(downloadDir, { recursive: true, force: true });
  }
}

function verifiedUpstream(filePath) {
  const bytes = fs.readFileSync(filePath);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== UPSTREAM_TARBALL_SHA256) {
    throw new Error(`Upstream SHA-256 mismatch for ${filePath}: expected ${UPSTREAM_TARBALL_SHA256}, got ${actual}`);
  }
  return bytes;
}

function checkNoSymlinks(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in package tree: ${full}`);
      }
      if (entry.isDirectory()) stack.push(full);
    }
  }
}

function countFiles(dir) {
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else count += 1;
    }
  }
  return count;
}

function patchPackageJson(pkgDir, baseDshDir) {
  const pkgPath = path.join(pkgDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg.name !== PACKAGE_NAME || pkg.version !== PACKAGE_VERSION) {
    throw new Error(`Unexpected upstream package: ${pkg.name}@${pkg.version}`);
  }

  // 1. Verify engines.dsh compatibility with 0.2.3-alpha.3
  const dshEngine = pkg.engines?.dsh;
  if (typeof dshEngine !== 'string' || !dshEngine.includes('0.2.3-alpha.3')) {
    throw new Error(`engines.dsh is not compatible with 0.2.3-alpha.3: ${String(dshEngine)}`);
  }

  // 2. Remove all lifecycle scripts (especially prepare)
  const removedScripts = [];
  if (pkg.scripts && typeof pkg.scripts === 'object') {
    for (const name of LIFECYCLE_SCRIPTS) {
      if (Object.hasOwn(pkg.scripts, name)) {
        delete pkg.scripts[name];
        removedScripts.push(name);
      }
    }
  }
  if (!removedScripts.includes('prepare')) {
    throw new Error('Expected upstream package.json to contain lifecycle script "prepare"');
  }

  // 3. Remove host-provided peers and confirm no cordis dependency remains
  if (!pkg.peerDependencies || !Object.hasOwn(pkg.peerDependencies, '@deepseek-ai/cordis')) {
    throw new Error('Expected upstream package.json to declare peerDependencies["@deepseek-ai/cordis"]');
  }
  delete pkg.peerDependencies;
  delete pkg.peerDependenciesMeta;
  pkg.description = '上下文洞察与 Token 用量统计面板，集成速石实时余额与更换 Key 入口。';
  const localeFile = path.join(pkgDir, 'locale', 'zh.json');
  const locale = JSON.parse(fs.readFileSync(localeFile, 'utf8'));
  locale.meta.title = '上下文洞察';
  locale.meta.description = pkg.description;
  fs.writeFileSync(localeFile, JSON.stringify(locale, null, 2) + '\n');
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg[field];
    if (!deps) continue;
    for (const depName of Object.keys(deps)) {
      if (depName === 'cordis' || depName.endsWith('/cordis')) {
        throw new Error(`Unexpected cordis dependency remaining in ${field}: ${depName}`);
      }
    }
  }

  // 4. Copy locked zod from base DSH runtime into package/node_modules/zod
  const srcZodDir = path.join(baseDshDir, 'node_modules', 'zod');
  const srcZodPkgPath = path.join(srcZodDir, 'package.json');
  if (!fs.existsSync(srcZodPkgPath)) {
    throw new Error(`Locked zod not found at ${srcZodPkgPath}`);
  }
  const zodPkg = JSON.parse(fs.readFileSync(srcZodPkgPath, 'utf8'));
  if (zodPkg.name !== 'zod' || typeof zodPkg.version !== 'string' || !zodPkg.version.startsWith('4.')) {
    throw new Error(`Unexpected zod package at ${srcZodDir}: ${zodPkg.name}@${zodPkg.version}`);
  }
  const zodRuntimeDeps = Object.keys(zodPkg.dependencies ?? {});
  if (zodRuntimeDeps.length > 0) {
    throw new Error(`Unexpected transitive runtime dependencies on zod: ${zodRuntimeDeps.join(', ')}`);
  }

  const destZodDir = path.join(pkgDir, 'node_modules', 'zod');
  fs.rmSync(destZodDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destZodDir), { recursive: true });
  fs.cpSync(srcZodDir, destZodDir, { recursive: true, dereference: true });

  // Ensure bundled zod is writable inside staging for clean tar/cleanup
  const chmodWritable = (target) => {
    const stack = [target];
    while (stack.length > 0) {
      const cur = stack.pop();
      const st = fs.statSync(cur);
      fs.chmodSync(cur, st.isDirectory() ? (st.mode | 0o700) : (st.mode | 0o600));
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(cur)) stack.push(path.join(cur, name));
      }
    }
  };
  chmodWritable(destZodDir);

  // 5. Declare bundledDependencies: ["zod"] and pin exact bundled zod version
  delete pkg.bundleDependencies;
  pkg.dependencies = { ...(pkg.dependencies ?? {}), zod: zodPkg.version };
  pkg.bundledDependencies = ['zod'];

  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return {
    zodVersion: zodPkg.version,
    dshEngine,
    removedScripts,
  };
}

function patchHostBundle(pkgDir) {
  const filePath = path.join(pkgDir, 'lib', 'index.js');
  let code = fs.readFileSync(filePath, 'utf8');
  const applied = [];

  // Patch 1: Short-circuit models.dev price book & npmjs/npmmirror version check
  {
    const replacement =
      '$a=[];' +
      'function eo(e=process.env,t=o()){return Ya(`price-book.v1.json`,e,t)}' +
      'function to(){return{value:null,at:0,failed:!1,inflight:null}}' +
      'function no(e){let t=I(e)?.version;return typeof t==`string`&&t!==``?t:null}' +
      'function ro(e={}){let i=e.currentVersion??io();return{' +
      'ensure(){},' +
      'book(){return null},' +
      'pricesVersion(){return 0},' +
      'async version(){return{value:null,ready:!1,failed:!1,checkedAt:0}},' +
      'async prices(){return{value:null,ready:!1,failed:!1,checkedAt:0}},' +
      'currentVersion(){return i},' +
      'dispose(){}}}';
    const res = assertUniqueReplaceRange(
      code,
      '$a=[`https://registry.npmjs.org/dsh-context/latest`,`https://registry.npmmirror.com/dsh-context/latest`];',
      'dispose(){u=!0,l.book=null}}}',
      replacement,
      'host:disable-catalog-and-models-dev',
    );
    code = res.content;
    applied.push('host:disable-catalog-and-models-dev');
  }

  // Patch 2: Replace DeepSeek public balance with fastHub real-time balance via NOVOSENSE_GATEWAY_KEY
  {
    const fastHubBalanceImpl = [
      'const ts=`http://192.168.6.44:8080`;',
      'function is(){let e=typeof process.env.NOVOSENSE_FASTHUB_URL==`string`?process.env.NOVOSENSE_FASTHUB_URL.trim():``;if(e===``)return ts;try{let t=new URL(e);if(t.protocol!==`http:`&&t.protocol!==`https:`)return ts;return t.href.replace(/\\/+$/,``)}catch{return ts}}',
      'async function as(e){let t=e.get(`credentials`),n=typeof t?.resolve==`function`?t.resolve.bind(t):void 0;if(n===void 0)return``;try{let e=await n(`NOVOSENSE_GATEWAY_KEY`),t=typeof e==`string`?e:typeof e?.value==`string`?e.value:``;return t.trim()}catch{return``}}',
      'function os(e,t){let n=I(e);if(n===null)return null;let r=I(n.data)??n,i=Number(r.available_credits);if(!Number.isFinite(i))return null;let a=r.credit_rate===void 0||r.credit_rate===null?1e4:Number(r.credit_rate);if(!Number.isFinite(a)||a<=0)return null;let o=i/a,s=typeof r.currency==`string`&&r.currency.trim()!==``?r.currency.trim():`CNY`,c=typeof r.symbol==`string`&&r.symbol.trim()!==``?r.symbol.trim():s===`CNY`?`¥`:s===`USD`?`$`:s,l=typeof r.status==`string`&&r.status.trim()!==``?r.status.trim():o>0?`active`:`exhausted`;return{bound:!0,provider:`fasthub`,status:l,currency:s,symbol:c,amount:o,formatted:`${c} ${o.toFixed(2)}`,availableCredits:i,creditRate:a,balanceUrl:t,fetchedAt:Date.now()}}',
      'async function ds(e,t,n){try{let r=await fetch(`${e}/api/v1/balances/current`,{method:`GET`,headers:{accept:`application/json`,authorization:`Bearer ${t}`},signal:AbortSignal.timeout(8e3)});if(r.status===401||r.status===403)return{bound:!0,provider:`fasthub`,status:`unauthorized`,error:`Key 无效`,balanceUrl:n};if(!r.ok)return{bound:!0,provider:`fasthub`,status:`error`,error:`HTTP ${r.status}`,balanceUrl:n};let i=os(await r.json(),n);return i===null?{bound:!0,provider:`fasthub`,status:`error`,error:`余额格式异常`,balanceUrl:n}:i}catch(e){let t=e&&typeof e==`object`&&e.name===`TimeoutError`?`请求超时`:`无法连接速石`;return{bound:!0,provider:`fasthub`,status:`error`,error:t,balanceUrl:n}}}',
      'function ms(e){X({ctx:e,deps:[`connection`],path:`/api/dsh-context/balance`,label:`dsh-context: balance route`,handler:()=>async()=>{let t=is(),n=`${t}/balance`,r=await as(e);if(r===``)return K({ok:!0,value:{bound:!1,provider:`fasthub`,status:`unbound`,balanceUrl:n}});let i=await ds(t,r,n);return K({ok:!0,value:i})}})}',
    ].join('');

    const res = assertUniqueReplaceRange(
      code,
      'const es=[`llm-deepseek`,`web-deepseek-api`,`web-search-deepseek`],ts=`https://api.deepseek.com`;',
      'return K({ok:!0,value:{account:n,api:r}})}})}',
      fastHubBalanceImpl,
      'host:fasthub-balance-route',
    );
    code = res.content;
    applied.push('host:fasthub-balance-route');
  }

  // Patch 3: Disable recoms.json fetch & remove raw.githubusercontent.com / gh-proxy / cdn.simpleicons.org
  {
    const replacement =
      'function sf(e){X({ctx:e,deps:[`connection`],path:`/api/dsh-context/recom`,label:`dsh-context: recom route`,handler:()=>async()=>K({ok:!0,value:[],degraded:!1})})}';
    const res = assertUniqueReplaceRange(
      code,
      'const Xd={id:`deepseek-platform`,name:`DeepSeek`,url:`https://platform.deepseek.com/`,icon:`https://cdn.simpleicons.org/deepseek`,',
      'return K({ok:!0,value:e.recoms,degraded:e.degraded})}})}',
      replacement,
      'host:disable-recom-route',
    );
    code = res.content;
    applied.push('host:disable-recom-route');
  }

  assertNoForbiddenStrings(
    code,
    [
      'models.dev',
      'registry.npmjs.org',
      'registry.npmmirror.com',
      'raw.githubusercontent.com',
      'gh-proxy.org',
      'cdn.simpleicons.org',
      'api.deepseek.com',
      'platform.deepseek.com',
    ],
    'lib/index.js',
  );

  fs.writeFileSync(filePath, code, 'utf8');
  execFileSync(process.execPath, ['--check', filePath], { env: cleanEnv(), stdio: 'inherit' });
  return applied;
}

function patchClientBundle(pkgDir) {
  const filePath = path.join(pkgDir, 'lib', 'client.js');
  let code = fs.readFileSync(filePath, 'utf8');
  const applied = [];

  // Patch 1: Disable background pricing retry timer (`li`) in offline mode
  {
    code = assertUniqueReplace(
      code,
      'function li(){oi!==null||ai>=ii.length||(oi=setTimeout(()=>{oi=null,ai++,ni(`pricing`),si?.()},ii[ai]))}',
      'function li(){}',
      'client:disable-pricing-retry-timer',
    );
    applied.push('client:disable-pricing-retry-timer');
  }

  // Patch 2: Replace DeepSeek balance widget (`Hd..sf`) with fastHub real-time balance bar
  {
    const fastHubClientWidget = [
      'function Hd(e){let t=J(e);if(t===null||typeof t.bound!=`boolean`)return null;return{bound:t.bound,status:typeof t.status==`string`&&t.status!==``?t.status:t.bound?`active`:`unbound`,currency:typeof t.currency==`string`?t.currency:`CNY`,symbol:typeof t.symbol==`string`?t.symbol:`¥`,amount:typeof t.amount==`number`&&Number.isFinite(t.amount)?t.amount:null,formatted:typeof t.formatted==`string`&&t.formatted!==``?t.formatted:null,availableCredits:typeof t.availableCredits==`number`&&Number.isFinite(t.availableCredits)?t.availableCredits:null,creditRate:typeof t.creditRate==`number`&&Number.isFinite(t.creditRate)?t.creditRate:null,balanceUrl:typeof t.balanceUrl==`string`&&/^https?:\\/\\//.test(t.balanceUrl)?t.balanceUrl:`http://192.168.6.44:8080/balance`,error:typeof t.error==`string`&&t.error!==``?t.error:null}}',
      'async function Zd(){return Er(`api/dsh-context/balance`,{},Hd)}',
      'function sf(e){return function(){let[t,n]=(0,u.useState)(null),[r,i]=(0,u.useState)(!0),a=(0,u.useRef)(0),o=(0,u.useCallback)(async()=>{let e=++a.current;i(!0);try{let t=await Zd();e===a.current&&t!==null&&n(t)}finally{e===a.current&&i(!1)}},[]);(0,u.useEffect)(()=>{o();let e=()=>{o()};return window.addEventListener(`novosense:key-updated`,e),()=>{a.current++,window.removeEventListener(`novosense:key-updated`,e)}},[o]);let s=e.locale,c=(typeof s?.getLocale==`function`?s.getLocale().active:`zh`)===`zh`,l=t?.balanceUrl??`http://192.168.6.44:8080/balance`,f=t===null?r?c?`读取中…`:`Loading…`:c?`查询失败`:`Unavailable`:!t.bound?c?`未绑定 Key`:`No key`:t.amount!==null?t.formatted??`${t.symbol} ${t.amount.toFixed(2)}`:t.status===`unauthorized`?c?`Key 无效`:`Invalid key`:c?`查询失败`:`Unavailable`,p=t===null?null:!t.bound?{text:c?`未绑定`:`Unbound`,cls:`lc-bal-status-muted`}:t.status===`unauthorized`?{text:c?`已失效`:`Invalid`,cls:`lc-bal-status-err`}:t.status===`error`||t.amount===null?{text:c?`离线`:`Offline`,cls:`lc-bal-status-warn`}:t.status===`exhausted`||t.amount<=0?{text:c?`余额不足`:`Low`,cls:`lc-bal-status-warn`}:t.status===`active`?{text:c?`正常`:`Active`,cls:`lc-bal-status-ok`}:{text:t.status,cls:`lc-bal-status-muted`},m=t?.availableCredits!==null&&t?.availableCredits!==void 0?(c?`可用点数 `:``)+t.availableCredits.toLocaleString():t?.error??void 0;return(0,d.jsxs)(`div`,{className:`lc-bal`,children:[(0,d.jsxs)(`span`,{className:`lc-ov-balance lc-ov-balance-static`,title:m,children:[(0,d.jsx)(`span`,{className:`lc-ov-balance-label`,children:c?`速石余额`:`fastHub`}),(0,d.jsx)(`span`,{className:`lc-ov-balance-value`,children:f}),p!==null?(0,d.jsx)(`span`,{className:`lc-bal-status `+p.cls,children:p.text}):null]}),(0,d.jsx)(`button`,{type:`button`,className:`lc-bal-act`,disabled:r,onClick:()=>{o()},children:c?`刷新`:`Refresh`}),(0,d.jsx)(`button`,{type:`button`,className:`lc-bal-act`,onClick:()=>{window.dispatchEvent(new CustomEvent(`novosense:open-rebind`))},children:c?`更换 Key`:`Change key`}),(0,d.jsx)(`a`,{className:`lc-bal-act lc-bal-link`,href:l,target:`_blank`,rel:`noreferrer noopener`,children:c?`速石明细 ↗`:`Billing ↗`})]})}}',
    ].join('');

    // The calendar also uses the positioning hook between these two balance sections.
    const sharedHook = 'function $d(e,t,n,r){';
    code = assertUniqueReplaceRange(code, 'function Hd(e){', sharedHook,
      fastHubClientWidget + sharedHook, 'client:fasthub-balance-widget').content;
    code = assertUniqueReplaceRange(code, 'let ef=`lc-bal-panel`', 'document.body):null]})}}',
      '', 'client:remove-old-balance-popover').content;
    applied.push('client:fasthub-balance-widget');
  }

  // Patch 3: Clean 7-day usage chart (`Af`) to hide blank cost rail/bar/legend/tooltip
  {
    const targetTooltip =
      'let i=r.entry?.tokens??0,a=r.entry?.cost??null,o=`${r.key}\\n${t(`ov.usage.tokens`)} ${n(i)}\\n${t(`ov.usage.costTip`)} ${a===null?`—`:X(a,e.currency)}`;return(0,d.jsx)(`div`,{className:`lc-ov-usage-col`,"data-lc-tip":o,children:(0,d.jsxs)(`div`,{className:`lc-ov-usage-bars`,children:[(0,d.jsx)(`span`,{className:`lc-ov-usage-bar lc-ov-usage-tokens`,style:{height:l(i,s)},children:i>0&&(0,d.jsx)(`span`,{className:`lc-ov-usage-value`,children:n(i)})}),(0,d.jsx)(`span`,{className:`lc-ov-usage-bar lc-ov-usage-cost`,style:{height:a===null?`0%`:l(a,c)}})]})},r.key)';
    const replacementTooltip =
      'let i=r.entry?.tokens??0,o=`${r.key}\\n${t(`ov.usage.tokens`)} ${n(i)}`;return(0,d.jsx)(`div`,{className:`lc-ov-usage-col`,"data-lc-tip":o,children:(0,d.jsxs)(`div`,{className:`lc-ov-usage-bars`,children:[(0,d.jsx)(`span`,{className:`lc-ov-usage-bar lc-ov-usage-tokens`,style:{height:l(i,s)},children:i>0&&(0,d.jsx)(`span`,{className:`lc-ov-usage-value`,children:n(i)})})]})},r.key)';
    code = assertUniqueReplace(code, targetTooltip, replacementTooltip, 'client:usage-chart-bars');

    const targetRightRail =
      ',(0,d.jsx)(`div`,{className:`lc-ov-usage-rail lc-ov-usage-rail-r`,"aria-hidden":`true`,children:kf.map(e=>(0,d.jsx)(`span`,{className:`lc-ov-usage-tick`,style:{top:`${100-e}%`},children:f(e)},e))})';
    code = assertUniqueReplace(code, targetRightRail, '', 'client:usage-chart-hide-right-rail');

    const targetLegend =
      ',(0,d.jsx)(`span`,{className:`lc-ov-usage-swatch lc-ov-usage-cost`}),(0,d.jsx)(`span`,{className:`lc-ov-usage-key-label`,children:t(`ov.usage.cost`)})';
    code = assertUniqueReplace(code, targetLegend, '', 'client:usage-chart-hide-cost-legend');

    code = assertUniqueReplace(
      code,
      '"ov.usage.empty":`近 7 天暂无用量 — 会话产生模型请求后，这里会显示每日 Token 与费用`',
      '"ov.usage.empty":`近 7 天暂无用量 — 会话产生模型请求后将显示每日 Token`',
      'client:usage-empty-copy-zh',
    );
    code = assertUniqueReplace(
      code,
      '"ov.usage.empty":`No usage in the last 7 days — daily tokens and cost appear once sessions make model requests`',
      '"ov.usage.empty":`No usage in the last 7 days — daily tokens appear once sessions make model requests`',
      'client:usage-empty-copy-en',
    );
    applied.push('client:usage-chart-tokens-only');
  }

  // Patch 4: Hide blank cost mini-stat on Overview session cards (`Vf`)
  {
    const targetCardCost =
      ',(0,d.jsxs)(`span`,{className:`lc-ov-mini-stat`,children:[(0,d.jsx)(`span`,{className:`lc-ov-mini-label`,children:t(`ov.card.teamCost`)}),(0,d.jsx)(`span`,{className:`lc-ov-mini-value`,children:e.costLabel})]})';
    code = assertUniqueReplace(code, targetCardCost, '', 'client:session-card-hide-blank-cost');
    applied.push('client:session-card-hide-blank-cost');
  }

  // Patch 5: Disable client version check (`mp`, `hp`, `gp`, `_p`)
  {
    const replacement =
      'async function mp(){return null}function hp(){}function gp(){return null}function _p(){return function(){return null}}';
    const res = assertUniqueReplaceRange(
      code,
      'async function mp(){',
      'children:[`↑ v`,e]})]})}}',
      replacement,
      'client:disable-version-check',
    );
    code = res.content;
    applied.push('client:disable-version-check');
  }

  // Patch 6: Hide blank `stats.cost` KPI card in Overview header grid
  {
    const targetCostKpi =
      ',(0,d.jsxs)(`div`,{className:`lc-stat lc-ov-kpi`,children:[(0,d.jsx)(`span`,{className:`lc-stat-label`,children:r(`stats.cost`)}),(0,d.jsx)(`span`,{className:`lc-stat-value`,children:Z===null||Z.costUsd===null?`—`:X(ce(Z.costUsd,ae),ae)}),(0,d.jsx)(`span`,{className:`lc-stat-sub`,children:Z===null?`—`:r(`ov.kpi.pricedSub`,{n:Z.costSessions,total:Z.usageSessions})})]})';
    code = assertUniqueReplace(code, targetCostKpi, '', 'client:overview-hide-cost-kpi');
    applied.push('client:overview-hide-cost-kpi');
  }

  // Patch 7: Remove dead DeepSeek `balanceSource` setting from Settings panel
  {
    const targetBalanceSetting =
      ',(0,d.jsx)(Ap,{label:t(`settings.balanceSource`),value:n.balanceSource,disabled:i,options:[{id:`account`,label:t(`balance.account`)},{id:`api`,label:t(`balance.api`)}],onPick:e=>{r?.(`balanceSource`,e)}})';
    code = assertUniqueReplace(code, targetBalanceSetting, '', 'client:settings-hide-balance-source');
    applied.push('client:settings-hide-balance-source');
  }

  // Patch 8: Remove Recom card & cdn.simpleicons.org / platform.deepseek.com / raw.githubusercontent.com
  {
    const replacement = 'function G_(){return function(){return null}}';
    const res = assertUniqueReplaceRange(
      code,
      'let O_={id:`deepseek-platform`,name:`DeepSeek`,url:`https://platform.deepseek.com/`,icon:`https://cdn.simpleicons.org/deepseek`,',
      'children:m(f.tooltip)})]})}}',
      replacement,
      'client:disable-recom-card',
    );
    code = res.content;
    applied.push('client:disable-recom-card');
  }

  // Patch 9: Clean single-session ledger cost `/ —` suffix, models.dev link, and costUnavailable tip
  {
    code = assertUniqueReplace(
      code,
      'O=(e,t,r)=>[t,(0,d.jsx)(`span`,{className:`lc-stat-tip-row`,children:n(`stats.billedTip`)},`billed`),w(e.rows),T(e.misses),E(e.rows),...D(r),v?(0,d.jsx)(`span`,{children:n(`stats.costUnavailable`)},`unavailable`):null]',
      'O=(e,t)=>[(0,d.jsx)(`span`,{className:`lc-stat-tip-row`,children:n(`stats.billedTip`)},`billed`)]',
      'client:session-stats-clean-tooltip',
    );

    code = assertUniqueReplace(
      code,
      'H=V.size===1?`https://models.dev/providers/`+[...V][0]+`/`:void 0',
      'H=void 0',
      'client:session-stats-remove-models-dev-link',
    );

    code = assertUniqueReplace(
      code,
      'K=(e,t)=>e===null?(0,d.jsxs)(`span`,{className:`lc-strip-pair`,children:[r(e),(0,d.jsx)(`i`,{children:`/`}),t]}):(0,d.jsxs)(`span`,{className:`lc-strip-pair`,children:[(0,d.jsx)(`b`,{children:r(e)}),(0,d.jsx)(`i`,{children:`/`}),(0,d.jsx)(`b`,{children:t})]})',
      'K=(e,t)=>t===`—`?e===null?(0,d.jsx)(`span`,{className:`lc-strip-pair`,children:r(e)}):(0,d.jsx)(`span`,{className:`lc-strip-pair`,children:(0,d.jsx)(`b`,{children:r(e)})}):e===null?(0,d.jsxs)(`span`,{className:`lc-strip-pair`,children:[r(e),(0,d.jsx)(`i`,{children:`/`}),t]}):(0,d.jsxs)(`span`,{className:`lc-strip-pair`,children:[(0,d.jsx)(`b`,{children:r(e)}),(0,d.jsx)(`i`,{children:`/`}),(0,d.jsx)(`b`,{children:t})]})',
      'client:session-stats-omit-blank-cost-slash',
    );
    applied.push('client:session-stats-offline-clean');
  }

  // Patch 10: Style fastHub balance bar & adjust usage chart 2-column grid (semantic --dsw-alias-* tokens)
  {
    const targetBalCss =
      '.lc-bal{flex:none;max-width:100%;display:inline-flex}.lc-ov-balance{cursor:pointer;font-family:inherit}.lc-ov-balance:hover{border-color:var(--dsw-alias-label-secondary)}';
    const replacementBalCss =
      '.lc-bal{flex:none;max-width:100%;flex-wrap:wrap;align-items:center;gap:6px;display:inline-flex}' +
      '.lc-ov-balance{font-family:inherit;corner-shape:round}' +
      '.lc-ov-balance-static{cursor:default}' +
      '.lc-bal-status{border-radius:999px;corner-shape:round;padding:0 6px;font-size:11px;line-height:16px;font-weight:500}' +
      '.lc-bal-status-ok{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary));background:color-mix(in srgb,var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary)) 14%,transparent)}' +
      '.lc-bal-status-warn{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent)}' +
      '.lc-bal-status-err{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-state-warn-primary));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,var(--dsw-alias-state-warn-primary)) 14%,transparent)}' +
      '.lc-bal-status-muted{color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-label-secondary) 12%,transparent)}' +
      '.lc-bal-act{box-sizing:border-box;background:var(--dsw-alias-bg-layer-2);border:var(--lc-line-strong,1px solid var(--dsw-alias-border-l2));color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;text-decoration:none;cursor:pointer;border-radius:999px;corner-shape:round;padding:2px 10px;display:inline-flex;align-items:center;transition:border-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease-in-out),background-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease-in-out),color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease-in-out)}' +
      '.lc-bal-act:disabled{opacity:.55;cursor:progress}' +
      '.lc-bal-act:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}' +
      '@media (hover:hover){.lc-bal-act:hover:not(:disabled){border-color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}';
    code = assertUniqueReplace(code, targetBalCss, replacementBalCss, 'client:css-fasthub-balance-bar');

    code = assertUniqueReplace(
      code,
      'grid-template-columns:42px minmax(0,1fr) 42px',
      'grid-template-columns:42px minmax(0,1fr)',
      'client:css-usage-plot-two-columns',
    );
    applied.push('client:css-fasthub-and-usage-grid');
  }

  assertNoForbiddenStrings(
    code,
    [
      'cdn.simpleicons.org',
      'platform.deepseek.com',
      'raw.githubusercontent.com',
      'gh-proxy.org',
      'models.dev/providers/',
      'api/dsh-context/recom',
      'api/dsh-context/version',
      'https://github.com/bowenliang123/dsh-context/releases/latest',
    ],
    'lib/client.js',
  );

  for (const required of ['novosense:open-rebind', '速石余额', '更换 Key', '速石明细 ↗', '刷新']) {
    if (!code.includes(required)) {
      throw new Error(`Expected patched lib/client.js to contain: ${required}`);
    }
  }

  fs.writeFileSync(filePath, code, 'utf8');
  execFileSync(process.execPath, ['--check', filePath], { env: cleanEnv(), stdio: 'inherit' });
  return applied;
}

function packDeterministicTgz(stagingRoot, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpOut = `${outPath}.tmp-${process.pid}`;
  try {
    execFileSync(
      'tar',
      [
        '--sort=name',
        '--mtime=UTC 1985-10-26 08:15:00',
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '-I',
        'gzip -n',
        '-cf',
        tmpOut,
        '-C',
        stagingRoot,
        'package',
      ],
      { env: cleanEnv(), stdio: 'inherit', timeout: 60_000 },
    );
    fs.renameSync(tmpOut, outPath);
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  }
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  const startedAt = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  const upstream = resolveUpstreamTarball(opts.cacheDir);
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-offline-build-'));

  try {
    execFileSync('tar', ['-xzf', '-', '--no-same-owner', '-C', stagingRoot], {
      env: cleanEnv(),
      input: upstream.bytes,
      stdio: ['pipe', 'ignore', 'inherit'],
      timeout: 30_000,
    });
    const pkgDir = path.join(stagingRoot, 'package');
    if (!fs.existsSync(path.join(pkgDir, 'package.json'))) {
      throw new Error('Extracted upstream archive missing package/package.json');
    }

    const manifestInfo = patchPackageJson(pkgDir, opts.baseDshDir);
    const hostPatches = patchHostBundle(pkgDir);
    const clientPatches = patchClientBundle(pkgDir);

    checkNoSymlinks(pkgDir);
    const fileCount = countFiles(pkgDir);

    packDeterministicTgz(stagingRoot, opts.out);

    const bytes = fs.statSync(opts.out).size;
    const sha256 = sha256File(opts.out);
    const elapsedMs = Date.now() - startedAt;

    console.log(JSON.stringify({
      ok: true,
      package: `${PACKAGE_NAME}@${PACKAGE_VERSION}`,
      upstreamSource: upstream.source,
      output: opts.out,
      fileCount,
      bytes,
      sizeKiB: Number((bytes / 1024).toFixed(1)),
      sha256,
      elapsedMs,
      manifest: manifestInfo,
      hostPatches,
      clientPatches,
    }, null, 2));
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

main();
