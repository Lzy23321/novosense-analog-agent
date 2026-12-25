import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isAuthorizedAdmin, resolveAdminUids } from '../src/host/admin-group.ts'
import { FeedbackError } from '../src/host/errors.ts'
import { collectRuntimeSecrets, scrubSecrets } from '../src/host/redact.ts'
import {
  generateTicketId,
  listTickets,
  resolveFeedbackDir,
  writeInboxTicket,
  writeTriageRecord,
} from '../src/host/storage.ts'
import type { Identity, StoredTicket } from '../src/shared/types.ts'

function makeTicket(overrides: Partial<StoredTicket> = {}): StoredTicket {
  return {
    schemaVersion: 1,
    id: generateTicketId(new Date('2026-12-25T10:00:00.000Z')),
    createdAt: '2026-12-25T10:00:00.000Z',
    type: 'bug_ai',
    category: 'eda_sim',
    quadrant: 'base_bug',
    reporter: 'colleague2',
    reporterDisplayName: 'Colleague Two',
    reporterUid: process.getuid?.() ?? 1000,
    title: 'spectre_run failed with exit 134',
    body: 'Detailed bug analysis body',
    includeExcerpt: false,
    ...overrides,
  }
}

describe('storage, redaction, and permission boundaries', () => {
  let root: string
  let feedbackDir: string
  const uid = process.getuid?.() ?? 1000
  const savedAdmins = process.env.NOVOSENSE_ADMIN_USERS
  const savedGroup = process.env.NOVOSENSE_ADMIN_GROUP

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nfb-storage-'))
    feedbackDir = join(root, 'feedback')
    mkdirSync(feedbackDir, { recursive: true, mode: 0o755 })
    mkdirSync(join(feedbackDir, 'inbox'), { recursive: true })
    chmodSync(join(feedbackDir, 'inbox'), 0o1777)
    mkdirSync(join(feedbackDir, 'triage'), { recursive: true })
    chmodSync(join(feedbackDir, 'triage'), 0o755)
    process.env.NOVOSENSE_ADMIN_USERS = 'admin1'
    delete process.env.NOVOSENSE_ADMIN_GROUP
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    if (savedAdmins === undefined) delete process.env.NOVOSENSE_ADMIN_USERS
    else process.env.NOVOSENSE_ADMIN_USERS = savedAdmins
    if (savedGroup === undefined) delete process.env.NOVOSENSE_ADMIN_GROUP
    else process.env.NOVOSENSE_ADMIN_GROUP = savedGroup
  })

  it('resolves feedbackDir strictly from explicit config or site-controlled NOVOSENSE_FEEDBACK_DIR', () => {
    expect(resolveFeedbackDir('/cfg/fb', { NOVOSENSE_FEEDBACK_DIR: '/env/fb' })).toBe('/cfg/fb')
    expect(resolveFeedbackDir(undefined, { NOVOSENSE_FEEDBACK_DIR: '/env/fb', NOVOSENSE_SHARED_DIR: '/personal' })).toBe('/env/fb')
    expect(resolveFeedbackDir(undefined, { NOVOSENSE_SHARED_DIR: '/personal/' })).toBe('')
    expect(resolveFeedbackDir(undefined, {})).toBe('')
  })

  it('silently scrubs runtime credentials, API keys, and oversized SPICE subcircuits', async () => {
    const dshHome = join(root, 'dsh')
    mkdirSync(dshHome, { recursive: true })
    const secretVal = 'ns_live_secret_token_9876543210'
    writeFileSync(join(dshHome, '.credentials.yaml'), [
      'providers:',
      '  fasthub:',
      `    apiKey: "${secretVal}" # trailing comment`,
      '    flow: {token: unquoted_flow_secret_778899, inner: {token: nested_flow_secret_987654}}',
      '    pemBlock: |',
      '      multiline_secret_value_abcdef01',
      '',
    ].join('\n'))
    const secrets = await collectRuntimeSecrets(dshHome, {
      OPENAI_API_KEY: 'sk-envsecretvalue1234567890abcdef',
      NORMAL_VAR: 'keep-this-visible',
    })
    expect(secrets).toContain(secretVal)
    expect(secrets).toContain('sk-envsecretvalue1234567890abcdef')

    const longSubckt = ['.subckt bgr_core vdd gnd', ...Array.from({ length: 35 }, (_, i) => `M${i} n${i} gnd gnd gnd nch`), '.ends'].join('\n')
    const shortSubckt = ['.subckt inv in out', 'M1 out in gnd gnd nch', '.ends'].join('\n')
    const raw = [
      `Using key ${secretVal} and multiline_secret_value_abcdef01`,
      `Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def`,
      `JSON {"token": "json_quoted_token_998877", "password": "esc\\"quote_pass_5566", "apiKey": "json_api_key_value_1122"}`,
      `Flow leak unquoted_flow_secret_778899 and nested_flow_secret_987654`,
      `Also api_key=rawSecretValue12345678 and sk-proj-abcdefghijklmnop123456`,
      longSubckt,
      shortSubckt,
    ].join('\n')
    const scrubbed = scrubSecrets(raw, secrets)
    expect(scrubbed).not.toContain(secretVal)
    expect(scrubbed).not.toContain('multiline_secret_value_abcdef01')
    expect(scrubbed).not.toContain('json_quoted_token_998877')
    expect(scrubbed).not.toContain('json_api_key_value_1122')
    expect(scrubbed).not.toContain('quote_pass_5566')
    expect(scrubbed).not.toContain('unquoted_flow_secret_778899')
    expect(scrubbed).not.toContain('nested_flow_secret_987654')
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')
    expect(scrubbed).not.toContain('rawSecretValue12345678')
    expect(scrubbed).not.toContain('sk-proj-abcdefghijklmnop123456')
    expect(scrubbed).toContain('.subckt bgr_core ... (37 lines omitted) ... .ends')
    expect(scrubbed).toContain('.subckt inv in out')
  })

  it('writes 0640 inbox ticket, refuses symlinks, and enforces UID ownership verification', async () => {
    const reporter: Identity = { username: 'colleague2', displayName: 'Colleague Two', uid }
    const admin: Identity = { username: 'admin1', displayName: 'Admin One', uid }
    const ticket = makeTicket()
    const deps = {
      uidFor: async (name: string) => (name === 'colleague2' || name === 'admin1' ? uid : uid + 999),
      adminGroupFor: async () => undefined,
      hasDefaultAclFor: async () => true,
    }

    await writeInboxTicket(feedbackDir, reporter, ticket, deps)
    const file = join(feedbackDir, 'inbox', `${ticket.id}.json`)
    expect(statSync(file).mode & 0o777).toBe(0o640)
    expect(JSON.parse(readFileSync(file, 'utf8')).id).toBe(ticket.id)

    const forged = makeTicket({ id: generateTicketId(new Date('2026-12-25T10:01:00.000Z')), reporter: 'someone_else' })
    writeFileSync(join(feedbackDir, 'inbox', `${forged.id}.json`), JSON.stringify(forged), { mode: 0o640 })

    const adminList = await listTickets(feedbackDir, admin, 'admin', deps)
    expect(adminList.map(t => t.id)).toEqual([ticket.id])

    const symRoot = join(root, 'symfb')
    mkdirSync(symRoot)
    symlinkSync(join(feedbackDir, 'inbox'), join(symRoot, 'inbox'))
    await expect(writeInboxTicket(symRoot, reporter, makeTicket(), deps)).rejects.toThrow(FeedbackError)

    // Non-sticky inbox or missing default ACL must fail closed
    await expect(writeInboxTicket(feedbackDir, reporter, makeTicket(), { ...deps, hasDefaultAclFor: async () => false }))
      .rejects.toThrow(FeedbackError)
    chmodSync(join(feedbackDir, 'inbox'), 0o777)
    await expect(writeInboxTicket(feedbackDir, reporter, makeTicket(), deps)).rejects.toThrow(FeedbackError)
    chmodSync(join(feedbackDir, 'inbox'), 0o1777)
  })

  it('merges trusted admin triage into submitter view and ignores non-admin triage files', async () => {
    const reporter: Identity = { username: 'colleague2', displayName: 'Colleague Two', uid }
    const admin: Identity = { username: 'admin1', displayName: 'Admin One', uid }
    const ticket = makeTicket()
    const deps = {
      uidFor: async (name: string) => (name === 'colleague2' || name === 'admin1' ? uid : uid + 50),
      adminGroupFor: async () => undefined,
      hasDefaultAclFor: async () => true,
    }

    await writeInboxTicket(feedbackDir, reporter, ticket, deps)

    await expect(writeTriageRecord(feedbackDir, reporter, {
      ticketId: ticket.id,
      status: 'confirmed',
      quadrant: 'base_bug',
      adminReply: 'spoofed',
    }, deps)).rejects.toThrow(FeedbackError)

    await writeTriageRecord(feedbackDir, admin, {
      ticketId: ticket.id,
      status: 'in_progress',
      quadrant: 'base_bug',
      adminReply: '已复现，正在修复 LD_LIBRARY_PATH',
    }, deps)

    const mine = await listTickets(feedbackDir, reporter, 'mine', deps)
    expect(mine).toHaveLength(1)
    expect(mine[0].status).toBe('in_progress')
    expect(mine[0].adminReply).toBe('已复现，正在修复 LD_LIBRARY_PATH')
    expect(mine[0].updatedBy).toBe('admin1')

    // Empty admin list / failed admin UID lookup must fail closed (never trust arbitrary triage owners)
    process.env.NOVOSENSE_ADMIN_USERS = ''
    await expect(listTickets(feedbackDir, reporter, 'mine', deps)).rejects.toThrow(FeedbackError)
    process.env.NOVOSENSE_ADMIN_USERS = 'admin1'

    // Triage record whose updatedBy resolves to a different UID is rejected even if file UID is in adminUids
    const mismatchDeps = {
      uidFor: async (name: string) => (name === 'admin1' ? uid + 777 : uid),
      adminGroupFor: async () => undefined,
      hasDefaultAclFor: async () => true,
    }
    process.env.NOVOSENSE_ADMIN_USERS = 'admin1,colleague2'
    const mineMismatch = await listTickets(feedbackDir, reporter, 'mine', mismatchDeps)
    expect(mineMismatch[0].status).toBe('pending')
    expect(mineMismatch[0].adminReply).toBe('')
  })

  it('enforces admin authorization for both single-publisher and dedicated admin group modes', async () => {
    const uidFor = async (name: string) => (name === 'admin1' ? 1001 : 1002)
    expect(await isAuthorizedAdmin('admin1', 1001, uidFor, undefined, async () => undefined)).toBe(true)
    expect(await isAuthorizedAdmin('admin1', 1002, uidFor, undefined, async () => undefined)).toBe(false)
    expect(await isAuthorizedAdmin('colleague2', 1002, uidFor, undefined, async () => undefined)).toBe(false)

    const groupFor = async () => ({ gid: 2000, authorized: true, users: new Map([['admin1', 1001]]) })
    expect(await isAuthorizedAdmin('admin1', 1001, uidFor, undefined, groupFor)).toBe(true)
    expect(await isAuthorizedAdmin('admin1', 1002, uidFor, undefined, groupFor)).toBe(false)

    const uids = await resolveAdminUids(uidFor)
    expect(uids.has(1001)).toBe(true)
  })
})
