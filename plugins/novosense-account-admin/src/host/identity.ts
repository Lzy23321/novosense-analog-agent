import { userInfo } from 'node:os'
import { readFile } from 'node:fs/promises'
import type { Identity } from '../types'

export async function currentIdentity(): Promise<Identity> {
  const { username: userId, uid } = userInfo()
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._$-]*$/.test(userId)) throw new Error('Linux 账号名不受支持')
  let displayName = userId
  try {
    const passwd = await readFile('/etc/passwd', 'utf8')
    const record = passwd.split('\n').map(line => line.split(':')).find(f => f[0] === userId && Number(f[2]) === uid)
    displayName = record?.[4]?.split(',')[0]?.trim() || userId
  } catch {
    // allow-silent-catch: When local passwd data is unreadable, use the account name already resolved by NSS.
  }
  return { userId, displayName, uid }
}
