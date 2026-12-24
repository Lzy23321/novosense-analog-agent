import { dirname, join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { DEFAULT_POLL_INTERVAL_MS, PLUGIN_ID } from '../shared/constants'
import type { SharedTargetScope } from '../shared/types'
import { indexDocument, preferences, sharedCatalog } from './catalog'
import { journalDir } from './publication'
import { unavailable } from './project-discovery'
import { atomicText, dir, pinnedDir, readText } from './files'
import { parseFrontmatter } from './frontmatter'
import { resolvePaths, type Paths } from './paths'
import type { SkillHub } from './workflow'

interface Lookup { cwd?: string; signal?: AbortSignal }
interface Control { signal: AbortSignal; invalidate(): void }
interface Candidate {
  name: string; description: string; source: string; provider: string; rank: number; locator: string
  path: string; resourceBase: { kind: 'directory'; path: string }
  invocation: { modelInvocable: boolean; userInvocable: boolean }
}
interface Provider {
  name: string
  list(options: Lookup): Promise<Candidate[]>
  get(skill: Candidate, options: Lookup): Promise<(Candidate & { content: string; metadata: Record<string, unknown> }) | undefined>
}
export interface SkillRegistry { registerProvider(factory: (control: Control) => Provider): () => void }
async function fingerprint(path: string) {
  try { const s = await lstat(path, { bigint: true }); return [s.ino, s.mtimeNs, s.ctimeNs, s.size].join(':') }
  catch (e) { if (unavailable(e)) return ''; throw e }
}
export function registerProviders(registry: SkillRegistry, hub: SkillHub, warn: (error: unknown) => void) {
  const dispose: (() => void)[] = []
  function attach(scope: SharedTargetScope, control: Control): Provider {
    const name = PLUGIN_ID + '-' + scope
    const observed = new Map<string, { live: string; queue?: string; stamp: string }>()
    // A rejection updates only .reviews. Never enumerate receipts or skill files on a timer.
    async function stamp(root: string, live: string, queue?: string) {
      const [directory, registry, receipts, inbox] = await Promise.all([
        fingerprint(live), fingerprint(join(root, 'registry.json')), fingerprint(join(root, '.reviews')), queue ? fingerprint(queue) : '',
      ])
      return scope === 'project' && !directory ? '' : [directory, registry, receipts, inbox].join('|')
    }
    let timer: ReturnType<typeof setInterval> | undefined
    let polling = false, stopped = false
    async function poll() {
      if (polling || stopped) return
      polling = true
      try {
        let changed = false
        for (const [root, prev] of observed) {
          try {
            const next = await stamp(root, prev.live, prev.queue)
            if (stopped) return
            if (next === prev.stamp || await fingerprint(join(root, journalDir))) continue
            if (!next && !await fingerprint(dirname(root))) observed.delete(root)
            else prev.stamp = next
            changed = true
          } catch (e) { if (!stopped) warn(e) }
        }
        if (!observed.size) { clearInterval(timer); timer = undefined }
        if (changed && !stopped) control.invalidate()
      } catch (e) { if (!stopped) warn(e) } finally { polling = false }
    }
    async function observe(p: Paths) {
      const root = p.shared(scope), live = p.current(scope)
      if (!root || !live || stopped || observed.has(root)) return
      try {
        const initial = await stamp(root, live, p.queues[scope])
        if (stopped || observed.has(root)) return
        // An empty initial stamp is valid for a bound project awaiting its first publish.
        // A panel opened mid-transaction needs another read after commit.
        const busy = await fingerprint(join(root, journalDir))
        if (stopped || observed.has(root)) return
        observed.set(root, { live, queue: p.queues[scope], stamp: busy ? 'writing' : initial })
      } catch (e) { if (!stopped) warn(e); return }
      if (!timer) {
        timer = setInterval(poll, Math.max(1000, hub.options.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS))
        timer.unref()
      }
    }
    const invalidate = () => control.invalidate()
    hub.observers.add(observe)
    hub.invalidators.add(invalidate)
    function close() {
      stopped = true
      clearInterval(timer)
      observed.clear()
      hub.observers.delete(observe)
      hub.invalidators.delete(invalidate)
      control.signal.removeEventListener('abort', close)
    }
    control.signal.addEventListener('abort', close, { once: true })
    dispose.push(close)
    async function catalog(options: Lookup) {
      options.signal?.throwIfAborted()
      const p = await resolvePaths(hub.options, options.cwd)
      await observe(p)
      const list = await sharedCatalog(p, scope, await preferences(p), false)
      options.signal?.throwIfAborted()
      return { p, list }
    }
    return { name,
      async list(options) {
        const { list } = await catalog(options)
        // DSH merges nearest scope first. Within the same scope lower ranks win;
        // rank 50 precedes the native local/workspace roots and bundled roots.
        return list.filter(s => s.enabled).map(s => ({
          name: s.name, description: s.description, path: s.sourcePath, source: scope === 'corporate' ? 'novosense-corporate' : 'novosense-project',
          provider: name, rank: 50, locator: s.name, resourceBase: { kind: 'directory', path: dirname(s.sourcePath) },
          invocation: { modelInvocable: s.tier !== 'catalog', userInvocable: true },
        }))
      },
      async get(skill, options) {
        const { p, list } = await catalog(options)
        const entry = list.find(s => s.enabled && s.name === skill.locator)
        if (!entry) return
        let raw: string, path = entry.sourcePath
        if (entry.autoGenerated) {
          const index = indexDocument(list, false)
          raw = index.raw
          if (index.overflow) {
            // A private copy keeps disabled entries out of the agent's large index,
            // including on hosts where the shared publication directory is read-only.
            const root = join(p.home, 'novosense-skill-index')
            await dir(join(root, 'references'))
            await atomicText(join(root, 'references/catalog.md'), index.body, 0o600)
            path = join(root, 'SKILL.md')
            await atomicText(path, raw, 0o600)
          }
        } else raw = await pinnedDir(dirname(path), at => readText(join(at, 'SKILL.md')))
        const parsed = parseFrontmatter(raw)
        options.signal?.throwIfAborted()
        return { ...skill, path, description: entry.description, resourceBase: { kind: 'directory', path: dirname(path) },
          invocation: { modelInvocable: entry.tier !== 'catalog', userInvocable: true }, content: parsed.body, metadata: parsed.metadata }
      },
    }
  }
  try {
    for (const scope of ['corporate', 'project'] as const) dispose.push(registry.registerProvider(control => attach(scope, control)))
  } catch (e) { for (const stop of dispose.reverse()) stop(); throw e }
  return () => { for (const stop of dispose.reverse()) stop() }
}

