import { realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { PersonalScope } from '../shared/types'
import { preferences } from './catalog'
import { atomicText, failMissing, info, pinnedDir, requireValue, temporary } from './files'
import { normalizeHome } from './project-discovery'
import type { Paths } from './paths'
import { exclusive } from './publication'

function isOwned(uid: number, currentUid: number | undefined) {
  return currentUid === undefined || uid === currentUid
}

async function assertSymlinkFreeOwnedDir(path: string, currentUid: number | undefined, label: string) {
  const st = await info(path)
  if (!st) throw failMissing()
  requireValue(st.isDirectory(), label + '无效或包含符号链接', 403)
  requireValue(isOwned(st.uid, currentUid), label + '属主不匹配', 403)
  const resolved = await realpath(path)
  requireValue(resolved === await normalizeHome(path), label + '父目录链包含符号链接', 403)
}

async function clearPreference(p: Paths, base: string, scope: PersonalScope, name: string) {
  if (!await info(p.prefs)) return
  const clear = async () => {
    const prefs = await preferences(p)
    const disabled = prefs.disabled.filter(key => key !== scope + ':' + name
      && !(scope === 'workspace-personal' && key === scope + ':' + p.cwd + ':' + name))
    if (disabled.length !== prefs.disabled.length) {
      await atomicText(p.prefs, JSON.stringify({ ...prefs, disabled }), 0o600)
    }
  }
  // Global skills and shared-skill preferences already use the same mutex.
  if (await realpath(p.home) === await realpath(base)) await clear()
  else await exclusive(p.home, clear)
}

export async function removePersonalSkill(p: Paths, scope: PersonalScope, name: string) {
  const currentUid = process.getuid?.()
  if (scope === 'workspace-personal') {
    await assertSymlinkFreeOwnedDir(p.cwd, currentUid, '工作区目录')
  }
  const base = dirname(p.personal(scope))
  await assertSymlinkFreeOwnedDir(base, currentUid, '个人目录')
  await pinnedDir(base, (pinned, baseUid) => {
    requireValue(isOwned(baseUid, currentUid), '个人目录属主不匹配', 403)
    return exclusive(pinned, async () => {
      let selected: { root: string; dev: number; ino: number } | undefined
      for (const enabled of [true, false]) {
        const root = join(pinned, basename(p.personal(scope, enabled)))
        const parent = await info(root)
        if (!parent) continue
        requireValue(parent.isDirectory(), '技能父目录无效或包含符号链接', 403)
        requireValue(isOwned(parent.uid, currentUid), '技能父目录属主不匹配', 403)
        const target = await pinnedDir(root, (dir, rootUid) => {
          requireValue(isOwned(rootUid, currentUid), '技能父目录属主不匹配', 403)
          return info(join(dir, name))
        })
        if (!target) continue
        requireValue(target.isDirectory(), '技能目录无效或包含符号链接', 403)
        requireValue(isOwned(target.uid, currentUid), '技能目录属主不匹配', 403)
        requireValue(!selected, '启用和停用目录中存在同名技能，请先核对', 409)
        selected = { root, dev: target.dev, ino: target.ino }
      }
      if (!selected) throw failMissing()
      const { root, dev, ino } = selected
      await pinnedDir(root, async (dir, rootUid) => {
        requireValue(isOwned(rootUid, currentUid), '技能父目录属主不匹配', 403)
        // A misconfigured project override can point at the same directory as
        // a personal skill root. Never bypass publication checks in that case.
        const candidate = join(await realpath(dir), name)
        for (const shared of [p.companyRoot, p.projectOverride ? p.project : p.shared('project'), p.builtinDir]) {
          if (!shared || !await info(shared)) continue
          const protectedRoot = await realpath(shared)
          requireValue(candidate !== protectedRoot && !candidate.startsWith(protectedRoot + '/') && !protectedRoot.startsWith(candidate + '/'),
            '不能通过个人删除接口移除共享技能', 403)
        }
        const path = join(dir, name)
        const entry = await pinnedDir(path, (skill, skillUid) => {
          requireValue(isOwned(skillUid, currentUid), '技能目录属主不匹配', 403)
          return info(join(skill, 'SKILL.md'))
        })
        requireValue(entry?.isFile() && isOwned(entry.uid, currentUid), '缺少有效的 SKILL.md 或属主不匹配，无法删除', 403)
        // Detach the checked directory before recursive removal. A replacement
        // created at the old name must never be swept up by the delete.
        const detached = temporary(dir)
        await rename(path, detached)
        try {
          const moved = await info(detached)
          requireValue(moved?.dev === dev && moved.ino === ino && isOwned(moved.uid, currentUid), '技能目录已变动，请刷新后重试', 409)
          await clearPreference(p, pinned, scope, name)
          await rm(detached, { recursive: true })
        } catch (error) {
          if (await info(detached) && !await info(path)) await rename(detached, path)
          throw error
        }
      })
    })
  })
}
