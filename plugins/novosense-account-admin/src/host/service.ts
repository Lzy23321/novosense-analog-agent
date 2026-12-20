import type { Binding, Identity, OverviewQuery, Snapshot, Status } from '../types'
import { PricingStore } from './pricing'
import { range } from './overview'
import { AccountError, Gateway } from './gateway'
import { bindingOf, siteAdminGroup, overview, readMembers, type ReadUsage, writeSnapshot } from './telemetry'

export interface Options {
  fastHubUrl: string; credentialRef: string; telemetryDir: string; adminUsers: string[]; onboardingEnabled: boolean
}
export interface Credentials {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}
export class AccountService {
  private tail = Promise.resolve()
  private timer?: NodeJS.Timeout
  private publishing = false
  private dirty = false
  private lastWrite = 0
  private stopped = new AbortController()
  constructor(private options: Options, private identity: Identity, private credentials: Credentials,
    private usage: ReadUsage, private warn: (message: string) => void,
    private gateway = new Gateway(options.fastHubUrl),
    private pricing = new PricingStore(gateway, process.env.DSH_HOME, warn)) {}
  private async isAdmin() {
    const group = await siteAdminGroup()
    if (!group) return this.options.adminUsers.includes(this.identity.userId)
    return group.authorized && group.users.get(this.identity.userId) === this.identity.uid && this.identity.uid === process.getuid?.()
  }
  private async key() { return (await this.credentials.resolve(this.options.credentialRef))?.value }
  async getStatus(): Promise<Status> {
    return { ...this.identity, ...bindingOf(await this.key()), isAdmin: await this.isAdmin(),
      fastHubUrl: this.gateway.base, balancePortalUrl: this.gateway.base + '/balance', onboardingEnabled: this.options.onboardingEnabled }
  }
  private serial<T>(work: () => Promise<T>) {
    const result = this.tail.then(work)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }
  private async snapshot(binding: Binding): Promise<Snapshot> {
    const signal = AbortSignal.any([this.stopped.signal, AbortSignal.timeout(120_000)])
    return { ...this.identity, ...binding, ...await this.usage(signal) }
  }
  private async publish(binding?: Binding) {
    try {
      const row = await this.snapshot(binding ?? bindingOf(await this.key()))
      this.stopped.signal.throwIfAborted()
      await writeSnapshot(this.options.telemetryDir, row)
    } catch {
      if (!this.stopped.signal.aborted) this.warn('个人用量快照更新失败，请检查会话与目录权限')
    } finally { this.lastWrite = Date.now() }
  }
  schedule(startup = false) {
    this.dirty = true
    if (this.timer || this.publishing || this.stopped.signal.aborted) return
    const delay = startup ? 1500 : Math.max(0, this.lastWrite + 60000 - Date.now())
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.lastWrite + 60000 > Date.now()) { this.schedule(); return }
      this.publishing = true
      void this.serial(async () => {
        this.dirty = false
        try { await this.publish() }
        finally {
          this.publishing = false
          if (this.dirty) this.schedule()
        }
      })
    }, delay)
    this.timer.unref()
  }
  dispose() {
    this.stopped.abort()
    clearTimeout(this.timer)
    return Promise.all([this.tail, this.pricing.dispose()]).then(() => undefined)
  }
  verifyAndBind(input: unknown) {
    if (typeof input !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(input.trim()))
      throw new AccountError('emptyKey', '请输入有效的 API Key', 400)
    const key = input.trim()
    return this.serial(async () => {
      const result = await this.gateway.verify(key)
      try { await this.credentials.set(this.options.credentialRef, key) }
      catch { throw new AccountError('saveFailed', '无法保存 API Key，请检查凭据权限', 500) }
      const binding = bindingOf(key)
      await this.publish(binding)
      return { ok: true as const, keyTail: binding.keyTail, ...result }
    })
  }
  async getBalance() {
    const key = await this.key()
    if (!key) throw new AccountError('unbound', '请先绑定 API Key', 409)
    return this.gateway.balance(key)
  }
  unbind() {
    return this.serial(async () => {
      await this.credentials.unset(this.options.credentialRef)
      const binding = bindingOf(await this.key())
      await this.publish(binding)
      return binding
    })
  }
  async getCompanyOverview(query: OverviewQuery = {}) {
    if (!await this.isAdmin()) throw new AccountError('forbidden', '仅管理员可查看全公司用量', 403)
    const now = Date.now()
    const selection = range(query,now)
    const pricing = await this.pricing.get(query.refreshPricing)
    const own = await this.serial(async () => this.snapshot(bindingOf(await this.key())))
    try {
      return overview(await readMembers(this.options.telemetryDir, own, () => this.warn('已跳过无法读取的成员快照')),
        now, selection, pricing, this.gateway.base)
    } catch { throw new AccountError('telemetryUnavailable', '无法读取公司用量目录，请检查权限', 503) }
  }
}
