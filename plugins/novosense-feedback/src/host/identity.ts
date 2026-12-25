import { readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import type { Identity } from '../shared/types.ts'
import { accountName } from './admin-group.ts'

export async function currentIdentity(warn?: (message: string) => void): Promise<Identity> {
  const { username, uid } = userInfo()
  if (!accountName.test(username)) {
    throw new Error('Linux 账号名不受支持')
  }
  let displayName = username
  try {
    const passwd = await readFile('/etc/passwd', 'utf8')
    const record = passwd
      .split('\n')
      .map(line => line.split(':'))
      .find(fields => fields[0] === username && Number(fields[2]) === uid)
    displayName = record?.[4]?.split(',')[0]?.trim() || username
  } catch (error) {
    warn?.('读取 /etc/passwd 失败，回退使用系统账号名：' + String(error))
  }
  return { username, displayName, uid }
}
