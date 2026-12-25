import { tmpdir } from 'node:os'
﻿import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  inspectCdslckFile,
  isCdslckFilename,
  isPathWithinRoots,
  parseCdslckContent,
  scanDirectoryCdslcks,
  verifyCdslckLiveness,
  verifyCdslckLivenessSync,
  type ProcReader,
  type ProcStatOutcome,
} from '../src/cdslck.ts'

let root: string
let workspace: string
let outsideDir: string

function makeProcReader(
  table: Readonly<Record<number, ProcStatOutcome>>,
  bootTimeSec: number | null = 1_700_000_000,
  clkTck = 100,
): ProcReader {
  return {
    readProcStat(pid: number) {
      return table[pid] ?? { kind: 'not_found' }
    },
    readBootTimeSec() {
      return bootTimeSec
    },
    getClockTicksPerSec() {
      return clkTck
    },
  }
}

function lockStakeText(fields: {
  host?: string
  user?: string
  pid?: number | string
  creationUtc?: number | string
  timeEditLocked?: string
  extra?: string
  crlf?: boolean
}): string {
  const lines = [
    '#',
    '# Edit Lock-Stake file. CAUTION: Please do not change.',
    '#',
    '# Information about current Edit Lock Owner.',
    '#',
    'LockStakeVersion               1.1',
    ...(fields.user !== undefined ? [`LoginName                      ${fields.user}`] : []),
    ...(fields.host !== undefined ? [`HostName                       ${fields.host}`] : []),
    ...(fields.pid !== undefined ? [`ProcessIdentifier              ${fields.pid}`] : []),
    ...(fields.creationUtc !== undefined ? [`ProcessCreationTime_UTC        ${fields.creationUtc}`] : []),
    'ReasonForPlacingEditLock       OpenAccess edit lock',
    'FilePathUsedToEditLock         /proj/lib/amp/schematic/sch.oa',
    ...(fields.timeEditLocked !== undefined ? [`TimeEditLocked                 ${fields.timeEditLocked}`] : []),
    ...(fields.extra ? [fields.extra] : []),
  ]
  return lines.join(fields.crlf ? '\r\n' : '\n')
}

beforeEach(() => {
  root = mkdtempSync('/tmp/novosense-cdslck-')
  workspace = join(root, 'workspace')
  outsideDir = join(root, 'outside')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('cdslck parser', () => {
  it('stores ProcessCreationTime_UTC and TimeEditLocked in separate fields for both LF and CRLF', () => {
    const crlfLock = lockStakeText({
      host: 'compute01.local',
      user: 'alice',
      pid: 4242,
      creationUtc: 1_700_001_000,
      timeEditLocked: 'Tue Nov 14 22:30:00 2023 CST',
      crlf: true,
    })
    const parsed = parseCdslckContent(crlfLock)
    expect(parsed).toMatchObject({
      format: 'lock_stake',
      lockStakeVersion: '1.1',
      host: 'compute01.local',
      user: 'alice',
      pid: 4242,
      processCreationTimeUtc: 1_700_001_000,
      timeEditLocked: 'Tue Nov 14 22:30:00 2023 CST',
      hasHistoricalBlocks: false,
      ambiguous: false,
    })
    expect(parsed.timeEditLocked).not.toBe('1700001000')
  })

  it('never writes ProcessCreationTime_UTC into timeEditLocked when TimeEditLocked is absent', () => {
    const text = lockStakeText({
      host: 'compute01',
      user: 'alice',
      pid: 1234,
      creationUtc: 1_700_002_000,
    })
    const parsed = parseCdslckContent(text)
    expect(parsed.processCreationTimeUtc).toBe(1_700_002_000)
    expect(parsed.timeEditLocked).toBeUndefined()
  })

  it('parses only the active holder block and ignores trailing historical takeover blocks', () => {
    const withCommentHistory = [
      lockStakeText({
        host: 'compute01',
        user: 'current_user',
        pid: 2001,
        creationUtc: 1_700_005_000,
        timeEditLocked: 'Wed Nov 15 01:00:00 2023',
      }),
      '',
      '#',
      '# Information about previous Edit Lock Owner.',
      '#',
      'LockStakeVersion               1.1',
      'LoginName                      old_user',
      'HostName                       compute99',
      'ProcessIdentifier              9999',
      'ProcessCreationTime_UTC        1699000000',
      'TimeEditLocked                 Mon Nov 13 01:00:00 2023',
    ].join('\n')

    const parsed1 = parseCdslckContent(withCommentHistory)
    expect(parsed1).toMatchObject({
      format: 'lock_stake',
      host: 'compute01',
      user: 'current_user',
      pid: 2001,
      processCreationTimeUtc: 1_700_005_000,
      timeEditLocked: 'Wed Nov 15 01:00:00 2023',
      hasHistoricalBlocks: true,
      ambiguous: false,
    })

    const withSecondVersionHeader = [
      lockStakeText({ host: 'compute01', user: 'active_user', pid: 3001 }),
      'LockStakeVersion               1.1',
      'LoginName                      former_user',
      'HostName                       compute02',
      'ProcessIdentifier              8888',
    ].join('\n')

    const parsed2 = parseCdslckContent(withSecondVersionHeader)
    expect(parsed2).toMatchObject({
      format: 'lock_stake',
      host: 'compute01',
      user: 'active_user',
      pid: 3001,
      hasHistoricalBlocks: true,
      ambiguous: false,
    })
  })

  it('flags conflicting duplicate keys in the active block as ambiguous so liveness fails closed to unknown', async () => {
    const conflicting = [
      'LockStakeVersion 1.1',
      'HostName compute01',
      'HostName compute02',
      'LoginName alice',
      'ProcessIdentifier 1001',
    ].join('\n')

    const parsed = parseCdslckContent(conflicting)
    expect(parsed.ambiguous).toBe(true)
    expect(parsed.parseError).toContain('conflicting_duplicate_key')

    const liveness = await verifyCdslckLiveness(parsed, {
      localHostname: 'compute01',
      procReader: makeProcReader({}),
    })
    expect(liveness.status).toBe('unknown')
  })

  it('detects short lock format by content regardless of filename and rejects trailing garbage', () => {
    const shortParsed = parseCdslckContent('compute01:mortal:5566:session_abc\r\n')
    expect(shortParsed).toEqual({
      format: 'short',
      host: 'compute01',
      user: 'mortal',
      pid: 5566,
      session: 'session_abc',
      hasHistoricalBlocks: false,
      ambiguous: false,
    })

    const malformedShort = parseCdslckContent('compute01:mortal:5566:sess\nextra_garbage')
    expect(malformedShort.ambiguous).toBe(true)

    expect(parseCdslckContent('abc\0def').format).toBe('unknown')
    expect(parseCdslckContent('').format).toBe('unknown')
    expect(isCdslckFilename('sch.oa.cdslck')).toBe(true)
    expect(isCdslckFilename('sch.oa.cdslck.RHEL30.compute01.1234')).toBe(true)
    expect(isCdslckFilename('sch.oa.cdslck.txt')).toBe(true)
    expect(isCdslckFilename('notes_cdslck_backup.txt')).toBe(false)
  })
})

describe('host /proc liveness and safe file reading', () => {
  it('distinguishes alive, stale (ENOENT / Z / PID reuse), remote_host, and unknown (EACCES / unreliable time)', async () => {
    const bootTime = 1_700_000_000
    const lockCreation = bootTime + 1000
    const procReader = makeProcReader(
      {
        // Live matching process (started at lockCreation + 10s, well within ±120s margin)
        101: { kind: 'ok', state: 'S', startTicks: 101_000 },
        // Zombie process
        102: { kind: 'ok', state: 'Z', startTicks: 100_000 },
        // EACCES / EPERM on /proc/<pid>/stat
        103: { kind: 'permission_denied' },
        // PID reused: started 500s AFTER ProcessCreationTime_UTC (> 120s margin)
        104: { kind: 'ok', state: 'R', startTicks: 150_000 },
        // Unreliable time: started 500s BEFORE ProcessCreationTime_UTC (< -120s margin)
        105: { kind: 'ok', state: 'S', startTicks: 50_000 },
      },
      bootTime,
      100,
    )
    const opts = { localHostname: 'compute01.corp', procReader, clockSkewMarginSec: 120 }

    const alive = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01.corp', pid: 101, creationUtc: lockCreation })),
      opts,
    )
    expect(alive.status).toBe('alive')

    const enoent = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01.corp', pid: 999, creationUtc: lockCreation })),
      opts,
    )
    expect(enoent.status).toBe('stale')
    expect(enoent.reason).toBe('pid_not_found')

    const zombie = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01.corp', pid: 102, creationUtc: lockCreation })),
      opts,
    )
    expect(zombie.status).toBe('stale')
    expect(zombie.reason).toBe('pid_zombie_or_dead')

    const eacces = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01.corp', pid: 103, creationUtc: lockCreation })),
      opts,
    )
    expect(eacces.status).toBe('unknown')
    expect(eacces.reason).toBe('proc_permission_denied')

    const reused = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01.corp', pid: 104, creationUtc: lockCreation })),
      opts,
    )
    expect(reused.status).toBe('stale')
    expect(reused.reason).toBe('pid_reused')

    const unreliable = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01.corp', pid: 105, creationUtc: lockCreation })),
      opts,
    )
    expect(unreliable.status).toBe('unknown')
    expect(unreliable.reason).toBe('unreliable_start_time')

    // Never blindly strip domain parts to match localHostname!
    const strippedMismatch = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01', pid: 101, creationUtc: lockCreation })),
      opts,
    )
    expect(strippedMismatch.status).toBe('remote_host')

    // Explicit trusted alias matches cleanly.
    const aliasedMatch = await verifyCdslckLiveness(
      parseCdslckContent(lockStakeText({ host: 'compute01', pid: 101, creationUtc: lockCreation })),
      { ...opts, localHostAliases: ['compute01'] },
    )
    expect(aliasedMatch.status).toBe('alive')

    // Short lock without creation time on alive local PID -> alive
    const shortAlive = await verifyCdslckLiveness(
      parseCdslckContent('compute01.corp:alice:101:sess'),
      opts,
    )
    expect(shortAlive.status).toBe('alive')
  })

  it('verifies the real local process via /proc without mocking', async () => {
    const lockFile = join(workspace, 'live.oa.cdslck')
    writeFileSync(lockFile, `${osHostname()}:user:${process.pid}:sess\n`)
    const res = await inspectCdslckFile(lockFile, { allowedRoots: [workspace] })
    expect(res.exists).toBe(true)
    expect(res.status).toBe('alive')
    expect(res.parsed.pid).toBe(process.pid)
  })

  it('refuses symlinks, FIFOs, oversized files, and paths outside allowedRoots', async () => {
    const realLock = join(workspace, 'real.oa.cdslck')
    writeFileSync(realLock, lockStakeText({ host: 'h1', pid: 999 }))

    const symLock = join(workspace, 'sym.oa.cdslck')
    symlinkSync(realLock, symLock)
    const symRes = await inspectCdslckFile(symLock, { allowedRoots: [workspace], localHostname: 'h1', procReader: makeProcReader({}) })
    expect(symRes.status).toBe('unknown')
    expect(symRes.reason).toBe('symlink_forbidden')

    const escapeSym = join(workspace, 'escape.oa.cdslck')
    const outsideLock = join(outsideDir, 'secret.cdslck')
    writeFileSync(outsideLock, lockStakeText({ host: 'h1', pid: 999 }))
    symlinkSync(outsideLock, escapeSym)
    const boundary = await isPathWithinRoots(escapeSym, [workspace])
    expect(boundary.allowed).toBe(false)
    const outsideRes = await inspectCdslckFile(outsideLock, { allowedRoots: [workspace], localHostname: 'h1', procReader: makeProcReader({}) })
    expect(outsideRes.status).toBe('unknown')
    expect(outsideRes.reason).toBe('outside_allowed_roots')

    const bigLock = join(workspace, 'big.oa.cdslck')
    writeFileSync(bigLock, 'A'.repeat(70 * 1024))
    const bigRes = await inspectCdslckFile(bigLock, { allowedRoots: [workspace], maxFileBytes: 64 * 1024 })
    expect(bigRes.status).toBe('unknown')
    expect(bigRes.reason).toBe('file_too_large')

    const fifoPath = join(workspace, 'pipe.oa.cdslck')
    execFileSync('mkfifo', [fifoPath])
    const fifoRes = await inspectCdslckFile(fifoPath, { allowedRoots: [workspace] })
    expect(fifoRes.status).toBe('unknown')
    expect(fifoRes.reason).toMatch(/not_regular_file|open_failed:ENXIO/)
  })

  it('scans directories with bounded depth/entries/locks and fails closed when truncated', async () => {
    const procReader = makeProcReader({ 101: { kind: 'ok', state: 'S', startTicks: 1000 } })
    mkdirSync(join(workspace, 'a/b/c'), { recursive: true })
    writeFileSync(join(workspace, 'a/live.oa.cdslck'), lockStakeText({ host: 'h1', pid: 101 }))
    writeFileSync(join(workspace, 'a/b/stale.oa.cdslck'), lockStakeText({ host: 'h1', pid: 999 }))
    writeFileSync(join(workspace, 'a/b/c/remote.oa.cdslck'), lockStakeText({ host: 'otherhost', pid: 55 }))

    const full = await scanDirectoryCdslcks(workspace, {
      allowedRoots: [workspace],
      localHostname: 'h1',
      procReader,
    })
    expect(full.truncated).toBe(false)
    expect(full.counts).toEqual({ alive: 1, stale: 1, remote_host: 1, unknown: 0 })

    const depthLimited = await scanDirectoryCdslcks(workspace, {
      allowedRoots: [workspace],
      localHostname: 'h1',
      procReader,
      maxDepth: 1,
    })
    expect(depthLimited.truncated).toBe(true)
    expect(depthLimited.truncatedReason).toBe('max_depth')

    const entryLimited = await scanDirectoryCdslcks(workspace, {
      allowedRoots: [workspace],
      localHostname: 'h1',
      procReader,
      maxEntries: 2,
    })
    expect(entryLimited.truncated).toBe(true)
    expect(entryLimited.truncatedReason).toBe('max_entries')
  })
})

describe('cdslck parser comment-separated duplicate field regression', () => {
  it('flags duplicate PID separated by ordinary # comment as ambiguous/unknown (B-P2-1)', () => {
    const content = [
      'LockStakeVersion 1.1',
      'LoginName alice',
      'HostName host1',
      'ProcessIdentifier 11111',
      '# ordinary inline note',
      'ProcessIdentifier 22222',
    ].join('\n')
    const parsed = parseCdslckContent(content)
    expect(parsed.ambiguous).toBe(true)
  })
})

describe('local host FQDN alias matching', () => {
  it('treats <shortHostname>.localdomain as local in both async and sync liveness checks', async () => {
    const localShort = osHostname().trim()
    const fqdn = localShort.includes('.') ? localShort : `${localShort}.localdomain`
    const parsed = parseCdslckContent(lockStakeText({
      host: fqdn,
      user: 'mortal',
      pid: 999_999_991,
      creationUtc: 1_700_000_000,
    }))

    const asyncRes = await verifyCdslckLiveness(parsed, {
      procReader: makeProcReader({}),
    })
    expect(asyncRes.status).toBe('stale')
    expect(asyncRes.reason).toBe('pid_not_found')

    const syncRes = verifyCdslckLivenessSync(parsed)
    expect(syncRes.status).toBe('stale')
    expect(syncRes.reason).toMatch(/local_pid_not_found/)
  })
})
