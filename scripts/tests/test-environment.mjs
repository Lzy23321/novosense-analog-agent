import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const baseDir = resolve(process.env.NOVOSENSE_BASE_DIR || fileURLToPath(new URL('../../.runtime/base-dist', import.meta.url)));

export function lockedValue(key, section = '', file = fileURLToPath(new URL('../../config/versions.lock.yaml', import.meta.url))) {
  const reader = fileURLToPath(new URL('../version-lock.sh', import.meta.url));
  return execFileSync('bash', [reader, file, key, section], { encoding: 'utf8', timeout: 5000 }).trim();
}

export function hasFixtures(context, ...paths) {
  const missing = paths.filter(file => !existsSync(file));
  if (!missing.length) return true;
  const reason = `缺少测试前提：${missing.join(', ')}`;
  if (process.env.NOVOSENSE_TEST_MODE === 'release') throw new Error(reason);
  // skip-reason: 开发机可能缺少调用方指定的外部测试文件，release 模式缺少任何一项都会失败。
  context.skip(`SKIPPED(dev): ${reason}`);
  return false;
}
