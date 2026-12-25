import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { baseDir, hasFixtures, lockedValue } from './test-environment.mjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const baseCatalog = join(baseDir, 'plugins-offline')
const npmCache = join(repo, '.runtime/cache/npm')

// Run the production packer and catalog generator in isolation. Reuse the
// other ten archives without modifying or rebuilding the base.
function build(work) {
  const script = readFileSync(join(repo, 'scripts/build-base.sh'), 'utf8')
  const fragment = re => {
    const match = script.match(re)
    assert.ok(match, 'build-base.sh fragment changed: ' + re)
    return match[0]
  }
  const dir = join(work, 'plugins-offline')
  mkdirSync(join(dir, 'tarballs'), { recursive: true })
  const version = lockedValue('dshmarket', 'plugins')
  // A development fixture can still contain a retired bundle. The release
  // comparison below still checks every package in the delivered manifest.
  const current = read(join(baseCatalog, 'installed-manifest.json')).plugins.filter(p => p.name !== 'novosense-prompt-polish')
  const fbVersion = lockedValue('novosense-feedback', 'plugins')
  const hasFeedback = current.some(p => p.name === 'novosense-feedback')
  const archives = current.map(({ name, tarball }) => {
    if (name === 'dshmarket') return 'tarballs/dshmarket-' + version + '.tgz'
    copyFileSync(join(baseCatalog, tarball), join(dir, tarball))
    return tarball.slice(2)
  })
  if (!hasFeedback) archives.push('tarballs/novosense-feedback-' + fbVersion + '.tgz')
  execFileSync('bash', ['-euo', 'pipefail', '-c', `
    repo=$1 work=$2 offline_dir=$3 tarballs=$3/tarballs version=$4 fb_version=$5 pack_fb=$6
    shift 6
    archives=("$@")
    offline=true
    cache="$repo/.runtime/cache"
    offline_args=(--offline)
    ${fragment(/^die\(\).*\nlog\(\).*/m)}
    ${fragment(/^bounded\(\).*/m)}
    ${fragment(/^install_with_local_cache\(\) \{[\s\S]*?^\}/m)}
    ${fragment(/^check_tree\(\)[\s\S]*?^\}/m)}
    ${fragment(/^check_private_keys\(\)[\s\S]*?^\)$/m)}
    build_plugin "$repo/upstream/dsh-market" dshmarket "$version" js-yaml argparse undici
    if [[ $pack_fb == 1 ]]; then
      build_plugin "$repo/plugins/novosense-feedback" novosense-feedback "$fb_version"
    fi
    ${fragment(/^node - "\$offline_dir"[\s\S]*?^NODE$/m)}
  `, 'test', repo, work, dir, version, fbVersion, hasFeedback ? '0' : '1', ...archives], {
    timeout: 120000, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, dsh_version: lockedValue("dsh"), pnpm_version: lockedValue("pnpm"), HOME: work, npm_config_cache: npmCache, npm_config_offline: 'true',
      PNPM_CONFIG_STORE_DIR: join(repo, '.runtime/cache/pnpm/store'),
      PNPM_CONFIG_OFFLINE: 'true', PATH: join(baseDir, 'runtime/pnpm/bin') + ':' + process.env.PATH },
  })
  return dir
}

test('packed dshmarket uses local declarations for discovery, install and all update checks', { timeout: 180000 }, async t => {
  const anchor = join(baseDir, 'dsh/node_modules/@deepseek-ai/dsh/package.json')
  if (!hasFixtures(t, anchor, npmCache, join(baseCatalog, 'installed-manifest.json'))) return
  const release = process.env.NOVOSENSE_TEST_MODE === 'release'
  const work = mkdtempSync(join(tmpdir(), 'novalab-market-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const dir = build(work)
  const installed = read(join(dir, 'installed-manifest.json')).plugins
  const catalog = read(join(dir, 'plugins.json'))
  assert.equal(installed.length, 12)
  assert.equal(catalog.count, 8)
  assert.deepEqual(catalog.plugins, installed.filter(p => !['dshmarket', 'novosense-brand', 'novosense-account-admin', 'novosense-feedback'].includes(p.name)))
  for (const p of installed) {
    const pkg = JSON.parse(execFileSync('tar', ['-xzOf', join(dir, p.tarball), 'package/package.json'], { timeout: 10000 }))
    assert.deepEqual([p.name, p.npm, p.install, p.version], [pkg.name, pkg.name, pkg.name, pkg.version])
    assert.equal(p.offlineManifest.engines.dsh, pkg.engines?.dsh)
  }

  if (release) {
    const delivered = read(join(baseCatalog, 'installed-manifest.json')).plugins
    assert.deepEqual(delivered.map(p => p.offlineManifest), installed.map(p => p.offlineManifest))
    const archive = join(baseCatalog, delivered.find(p => p.name === 'dshmarket').tarball)
    for (const name of ['net', 'routes', 'policy', 'updates', 'dsh-cli']) {
      const file = 'package/lib/' + name + '.js'
      const bytes = execFileSync('tar', ['-xzOf', archive, file], { timeout: 10000 })
      assert.ok(bytes.equals(readFileSync(join(work, 'dshmarket-unpacked', file))), 'Rebuild dshmarket: ' + file)
    }
  }
  const home = join(work, 'home')
  const profile = join(home, 'dsh/profiles/web')
  mkdirSync(profile, { recursive: true })
  const policy = join(home, 'policy.json')
  writeFileSync(policy, readFileSync(join(repo, 'config/dsh-market-policy.json.template'), 'utf8').replace('__OFFLINE_PLUGINS_DIR__', dir))
  const old = process.env
  t.after(() => { process.env = old })
  process.env = {
    HOME: home, DSH_HOME: join(home, 'dsh'), DSH_TELEMETRY_MODE: 'DISABLED', DSH_MARKET_POLICY: policy,
    PATH: [join(baseDir, 'dsh/node_modules/.bin'), join(baseDir, 'runtime/pnpm/bin'), old.PATH].join(':'),
    PNPM_CONFIG_STORE_DIR: join(home, 'store'), DSH_MARKET_INSTALL_TIMEOUT_MS: '25000',
  }
  symlinkSync(join(baseDir, 'dsh/node_modules'), join(work, 'node_modules'))
  const lib = join(work, 'dshmarket-unpacked/package/lib')
  const load = name => import(pathToFileURL(join(lib, name + '.js')))
  // Count attempts even when an upstream catch would hide a rejected fetch.
  const attempts = []
  const net = pathToFileURL(join(lib, 'net.js')).href
  const hooks = registerHooks({ load(url, context, next) {
    const result = next(url, context)
    if (url !== net) return result
    return { ...result, source: String(result.source).replace("throw new Error('Offline market:", "globalThis.marketAttempts.push(url); throw new Error('Offline market:") }
  } })
  globalThis.marketAttempts = attempts
  t.after(() => { hooks.deregister(); delete globalThis.marketAttempts })
  await assert.rejects((await load('net')).marketFetch('https://registry.npmjs.org/'), /Offline market/)
  assert.equal(attempts.length, 1)
  attempts.length = 0

  const { runDshPlugin } = await load('dsh-cli')
  const remote = await runDshPlugin('web', ['add', 'legacy@1.0.0'])
  assert.match(remote.stderr, /local package is required/)
  const { setLauncherInstallAnchorSource } = await load('dsh-install')
  let host = anchor
  setLauncherInstallAnchorSource(() => host)
  const { mountMarketRoutes } = await load('routes')
  const { resetPolicyCache } = await load('policy')
  const { forgetCatalog } = await load('registry')
  const routes = new Map()
  const dispose = mountMarketRoutes({
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } },
    loader: { entries: () => [] },
  }, { profile: 'web', hostReplayWaitMs: 0 })
  async function call(path, body, expected = 200) {
    const url = '/dsh-market/' + path
    const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),
      { url, method: body ? 'POST' : 'GET', headers: { host: 'localhost' } })
    let status, data
    await routes.get(url.split('?')[0])(request, { writeHead(code) { status = code }, end(raw) { data = JSON.parse(raw) } })
    assert.equal(status, expected, path + ': ' + JSON.stringify(data).slice(0, 1200))
    return data
  }
  try {
    const { registry, hostVersion, policy: clientPolicy } = await call('registry')
    assert.equal(hostVersion, lockedValue('dsh'))
    assert.equal(clientPolicy.externalImages, false)
    assert.equal(clientPolicy.selfUpdate, false)
    assert.equal(registry.plugins.length, 8)
    assert.equal(registry.plugins.some(p => p.offlineTarball), false)
    const packages = registry.plugins.map(p => p.npm)
    const plugin = registry.plugins.find(p => p.npm === 'novosense-svg-preview')
    const discover = body => call('discovery-compatibility', body).then(result => result.plugins)
    const verdicts = await discover({ packages })
    for (const p of catalog.plugins) {
      assert.equal(verdicts[p.npm].requirement, p.offlineManifest.engines.dsh)
      assert.equal(verdicts[p.npm].status, 'compatible', p.name)
    }
    host = null
    assert.equal((await discover({ packages: [plugin.name] }))[plugin.name].status, 'unknown')
    host = anchor
    const unknown = await discover({ packages: [plugin.name, 'missing'], versions: { [plugin.name]: '9.9.9' }, entries: ['https://github.com/unknown/repo'] })
    assert.equal(Object.keys(unknown).length, 3)
    for (const verdict of Object.values(unknown)) assert.equal(verdict.status, 'unknown')
    const version = await call('find-compatible', { npmName: plugin.name })
    assert.equal(version.compatibleVersion, plugin.version)
    host = join(work, 'package.json')
    writeFileSync(host, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.1.0' }))
    assert.equal((await discover({ packages: [plugin.name] }))[plugin.name].status, 'incompatible')
    const failure = await call('install', { url: plugin.url }, 400)
    assert.equal(failure.hostIncompatible.name, plugin.name)
    host = anchor
    await call('install', { url: plugin.url, version: '9.9.9' }, 400)
    // An online-only target, even when in a policy catalog, must never
    // turn into a registry name or a GitHub install.
    const changed = structuredClone(catalog)
    delete changed.plugins.find(p => p.name === plugin.name).tarball
    const catalogFile = join(dir, 'plugins.json')
    writeFileSync(catalogFile, JSON.stringify(changed))
    forgetCatalog()
    assert.equal((await discover({ packages: [plugin.name] }))[plugin.name].status, 'unknown')
    assert.match((await call('install', { url: plugin.url }, 400)).error, /Offline package/)
    writeFileSync(catalogFile, JSON.stringify(catalog))
    forgetCatalog()
    const success = await call('install', { url: plugin.url })
    assert.equal(success.ok, true)
    const manifest = read(join(profile, 'package.json'))
    assert.match(manifest.dependencies[plugin.name], /^file:/)
    assert.ok(manifest.dsh.profile.bundles.includes(plugin.name))
    // Only corrupt the disposable copy. An add failure must not switch to
    // npm or the repository URL, or leave a failed entry behind.
    const broken = catalog.plugins.find(p => p.name === 'novosense-skill-hub')
    writeFileSync(join(dir, broken.tarball), 'not a package')
    const failed = await call('install', { url: broken.url }, 502)
    assert.equal(failed.ok, false)
    assert.deepEqual(read(join(profile, 'package.json')).dependencies, manifest.dependencies)
    manifest.dependencies.legacy = '^1.0.0'
    manifest.dependencies.remote = 'github:example/remote'
    writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
    // Fire the real scheduler callback without waiting its 30-second delay.
    const { UPDATE_CHECK_START_DELAY_MS } = await load('update-notifications')
    const timer = setTimeout
    let scheduled
    const clock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms === UPDATE_CHECK_START_DELAY_MS) scheduled = fn
      return timer(fn, ms, ...args)
    })
    await call('update-notifications', { enabled: true })
    clock.mock.restore()
    assert.equal(typeof scheduled, 'function')
    scheduled()
    await new Promise(resolve => setImmediate(resolve))
    assert.ok((await call('update-notifications')).lastSuccessAt)
    for (const path of ['updates', 'updates?force=1', 'update-notifications']) {
      const { updates } = await call(path, path === 'update-notifications' ? { enabled: true, check: true } : undefined)
      assert.equal(updates[plugin.name].version, plugin.version)
      assert.equal(updates.legacy.kind, 'npm')
      assert.equal(updates.remote.kind, 'github')
      for (const item of Object.values(updates)) assert.equal(item.updateAvailable, false)
    }
    assert.equal((await call('api/v1/updates/summary?force=1')).updatable, 0)
    assert.equal((await call('api/v1/updates?name=legacy&force=1')).package.updateAvailable, false)
    assert.equal((await call('changelog?name=legacy')).kind, 'none')
    for (const path of ['update', 'migrate-source', 'setup-pnpm', 'gist', 'webdav']) {
      assert.equal((await call(path, { name: plugin.name, force: true }, 403)).code, 'offline')
    }
    for (const badPolicy of ['{', JSON.stringify({ publicCatalog: true, catalogs: [{ id: 'remote', url: 'https://example.org/plugins.json' }] })]) {
      writeFileSync(policy, badPolicy)
      resetPolicyCache()
      forgetCatalog()
      await call('registry', undefined, 502)
    }
    rmSync(policy)
    resetPolicyCache()
    await call('registry', undefined, 502)
  } finally {
    await dispose()
  }
  assert.deepEqual(attempts, [])
})
