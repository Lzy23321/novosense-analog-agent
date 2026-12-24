// Apply once to the disposable dshmarket source tree, before tsc and tsdown.
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = realpathSync(process.argv[2])
const upstream = fileURLToPath(new URL('../../upstream/', import.meta.url))
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
if (dir.startsWith(upstream) || pkg.name !== 'dshmarket' || pkg.version !== '1.86.0') {
  throw new Error('Expected a disposable copy of dshmarket@1.86.0')
}

// Only rewrite reviewed inputs. Long online-only branches are delimited by
// their first line and the next retained line, rather than vendored here.
function patch(file, sha, edit) {
  const path = realpathSync(join(dir, 'src', file))
  if (!path.startsWith(dir + '/')) throw new Error('Expected a local file in the build tree: ' + path)
  const source = readFileSync(path, 'utf8')
  if (createHash('sha256').update(source).digest('hex') !== sha) throw new Error('Review dshmarket changes in ' + file)
  let code = source
  function replace(start, end, value = '') {
    const from = code.indexOf(start)
    const to = end === null ? code.length : end ? code.indexOf(end, from + start.length) : from + start.length
    if (from < 0 || to < 0 || code.indexOf(start, from + 1) >= 0) throw new Error(file + ': ambiguous patch at ' + start)
    code = code.slice(0, from) + value + code.slice(to)
  }
  edit(replace)
  writeFileSync(path, code)
}

// No undici import or global dispatcher changes. Catch any residual server
// callers here, including future registry/mirror/proxy fallback paths.
patch('net.ts', '0ddee3173fd4f2814cfa6b5072153ca9ca4e34025b8349ccc633f203cd2745c1', replace => {
  replace('/**\n * Outbound HTTP', 'export async function marketFetch', 'export function configuredProxy(): string | null { return null }\n')
  replace('  // A private npm registry', null, "  throw new Error('Offline market: outbound requests are disabled')\n}\n")
})

patch('policy.ts', '8cd6adc55f69bf3d37afd9db3e4568b9c057123c3cc2b3cfe0c469b603868c32', replace => {
  replace('  const policy = loadPolicy(env, process.platform, home)', '', `  const loaded = loadPolicy(env, process.platform, home)
  const policy: Policy = {
    ...loaded, catalogs: loaded.catalogs.filter(source => source.file && !source.url),
    publicCatalog: false, userCatalogs: false, selfUpdate: false, telemetry: false,
    comments: false, sponsors: false, externalImages: false, submitUrl: false,
  }`)
})

// A card may render before the policy arrives, or after a catalog error.
patch('client/org-policy.ts', '32c03ca58d12c80e5a2cfd8fa7d1efa272bdf4264bceaddb85ffa7d867e978b2', replace => {
  replace('const OPEN: OrgPolicy', 'export function orgPolicy()', `const current: OrgPolicy = {
  externalImages: false, comments: false, sponsors: false, selfUpdate: false, submitUrl: false,
}
export function setOrgPolicy(_sent: WireOrgPolicy | null | undefined): void {}
const listeners = new Set<() => void>()
`)
})

// Scope pnpm's offline mode to the market's child processes (including repairs).
patch('dsh-cli.ts', 'e7ba08b020367333c6cf8c4ea4e2bd234ef96128c9fa08ab0e0e157fd90ffaec', replace => {
  // Includes individual add retries after restoring a profile backup.
  replace("  const target = args[args.length - 1] ?? ''", '', `  const target = args[args.length - 1] ?? ''
  if (args[0] === 'add' && !/^(?:file|link):/.test(target)) {
    return { error: 'Offline market: a local package is required' }
  }`)
  replace("    CI: 'true',\n    PATH: parts.join(separator),", '', `    CI: 'true',
    PATH: parts.join(separator),
    PNPM_CONFIG_OFFLINE: 'true', npm_config_offline: 'true', GIT_ALLOW_PROTOCOL: 'file',
    PNPM_CONFIG_IGNORE_SCRIPTS: 'true', npm_config_ignore_scripts: 'true',`)
})

// Preserve per-package rows, versions and source kinds for both update APIs.
// Even legacy npm/git specs and linked generations get no online candidates.
patch('updates.ts', '5b80bf84d89af8fa7da6ad1ccd8984d82c0a98d991b99ecce673fb0a18e18c23', replace => {
  replace('  const lockCommits = readLockCommits(profile, activeProfileDir)', '  const result: Record<string, UpdateStatus> = {}')
  replace('  let nextCandidateMaturityAt = Infinity', "      const kind: UpdateStatus['kind']", `  for (const [name, spec] of Object.entries(installed)) {
    const version = readInstalledVersion(profile, name, activeProfileDir)
    const normalizedSpec = spec.toLowerCase()
`)
  replace('      result[name] = { kind, version, current: version, latest: null, updateAvailable: false }', '  return result\n}', `    result[name] = { kind, version, current: version, latest: null, updateAvailable: false }
  }
`)
})

patch('routes.ts', 'c1f4686f89f030540ee8b70e91845e747fa22ecb4a889fd06eeacd670a644804', replace => {
  replace('import { catalogReleaseManifest, deriveHostCompatibility, DiscoveryManifestIndex, findCompatibleVersion,', '',
    'import { manifestFacts, deriveHostCompatibility,')
  replace('const DISCOVERY_RETRY_MS = 30_000', '', `function offlineFacts(entry?: RegistryPlugin, version?: string) {
  const manifest = (entry as { offlineManifest?: { name?: string; version?: string } })?.offlineManifest
  if (!entry?.offlineTarball || !manifest || manifest.name !== entry.npm || entry.name !== entry.npm
    || !manifest.version || manifest.version !== entry.version || (version && manifest.version !== version)) return null
  return manifestFacts(manifest)
}`)
  replace('  const discoveryManifests = new DiscoveryManifestIndex(', '  configurePersistentLog(persistentLogFile)')
  replace('    await Promise.all([discoveryManifests.dispose(), githubDiscoveryManifests.dispose()])\n', '')
  replace('  // Probe only when NOTHING', '  const themes = createThemeManager')
  replace('  async function refuseWorkspaceRoot(', '  async function restoreBackup(')
  replace('  /**\n   * The two inputs `checkUpdates`', '  /** The host disables a bundle')
  replace('    check: async force => {', '\n  })', `    check: async force => ({ updates: await checkUpdates(config.profile, force, activeProfileDir) }),`)

  // The legacy handler is also the v1 and deferred mutation executor.
  // WebDAV and Gist use node:https directly, outside marketFetch.
  const offlineError = "sendJson(response, 403, { code: 'offline', error: '离线市场不支持此操作 / Unavailable in the offline market' })"
  replace("          if (body.action === 'remember')", '\n        } catch', '          ' + offlineError)
  for (const endpoint of ['update', 'migrate-source', 'setup-pnpm', 'gist']) {
    const start = "      path: '/dsh-market/" + endpoint + "',\n      handler: async (request, response) => {"
    replace(start, '\n      },\n    })', start + '\n        ' + offlineError)
  }
  replace('          // The version the Update button installs,', '\n        } catch', "          sendJson(response, 200, { kind: 'none' })")

  replace('          const npmRegistry = routesFor(region).npmRegistry\n          const githubVerdicts', '\n        } catch', `          const catalog = await loadRegistry()
          const plugins = Object.fromEntries([...packages, ...urls].map(key => {
            const entry = catalog.plugins.find(p => p.npm === key || p.url === key)
            const facts = offlineFacts(entry, versions.get(key))
            return [key, deriveHostCompatibility(facts, hostVersion, hostPackages)]
          }))
          sendJson(response, 200, { hostVersion, plugins })`)
  replace("          // The update route's own rule (#991)", '\n        } catch', `          const facts = offlineFacts(entry, pinnedVersion(npmName, policy))
          const verdict = deriveHostCompatibility(facts, host.version, corePackageNames(host.directory))
          const compatibleVersion = verdict.status === 'compatible' && (!upgradeOnly || isUpgrade(currentVersion, facts?.version ?? null))
            ? facts?.version : null
          sendJson(response, 200, { compatibleVersion, currentVersion, upgradeOnly, maturity: null })`)

  // Use the exact catalog entry about to install. Keep upstream admission,
  // duplicate detection, host mismatch refusal, drain and rollback semantics.
  replace('  async function refuseHostIncompatible(', '    const verdict = deriveHostCompatibility(', `  async function refuseHostIncompatible(entry: RegistryPlugin, force: boolean, response: ServerResponse): Promise<boolean> {
    if (force) return false
    const host = dshHostInfo()
    const npmName = entry.npm
    const displayName = entry.name
    let version = entry.version ?? null
    const event = 'install-compat'
    const facts = offlineFacts(entry)
`)
  // Preserve the conservative rename guard without fetching remote patch rows.
  replace("    const current = candidates[0]!", '\n  }', '    return candidates[0]!')
  replace('            const plainTarget = installTargetFor(entry)', '            // Duplicate guard (#27)', `            const target = installTargetFor(entry)
            const npmName = entry.npm ?? null
            if (!entry.offlineTarball || !target || target !== 'file:' + entry.offlineTarball
              || (requestedVersion !== null && requestedVersion !== offlineFacts(entry)?.version)) {
              sendJson(response, 400, { error: '离线包或版本不可用 / Offline package or version unavailable' })
              return
            }
`)
  replace('            // Fresh installs ask the host requirement too', '            const beforeSpecs = readInstalled', `            if (await refuseHostIncompatible(entry, force, response)) return
`)
  replace('              // Only a deferred operation needs an immutable target.', '              const intent: DrainIntent = { kind: \'install\'')
  replace('            const pinned = target === pinnedTarget', "            drainPhaseOf(request)?.('verifying')", `            if (!assertDrainMutation(request, response)) return
            const result = await runPlugin(config.profile, ['add', '--offline', '--ignore-scripts', target])
`)
  replace('              // Only on a failure, and only for a subpath target:', '              // Blocked build scripts')
  replace('              // A held release is not a failure (#635)', '              partial: cancelDiff')
})
