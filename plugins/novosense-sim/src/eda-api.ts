import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { spawnManaged } from './process.ts'
import { probeVirtuosoConnection } from './virtuoso-guard.ts'

const worker = fileURLToPath(new URL('../templates/eda_api.py', import.meta.url))
const name = z.string().trim().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/)
const input = z.strictObject({
  product: z.enum(['virtuoso', 'spectre', 'bridge']),
  action: z.enum(['versions', 'describe', 'search']),
  version: z.string().regex(/^[a-zA-Z0-9][\w.+-]{0,63}$/).optional(),
  instance_id: name.optional(),
  symbol: name.optional(),
  query: name.optional(),
  limit: z.number().int().min(1).max(8).default(4),
})

const requiredText = { type: 'string', required: true } as const

export function createEdaApiTool(instanceIds: (id: string) => string[]): ToolDefinition {
  return defineTool({
    name: 'eda_api',
    description: '只读查询离线 EDA 手册、SKILL 函数和已交付的 Python Bridge 签名。按安装版本严格选库，缺库不换版。仅显式指定实例时连接已有 CIW 核对版本。',
    isConcurrencySafe: () => true,
    timeoutMs: 24000,
    parameters: {
      action: { type: 'string', required: true, enum: ['versions', 'describe', 'search'], description: '列出版本、精确查符号或按关键词搜索。' },
      product: { type: 'string', required: true, enum: ['virtuoso', 'spectre', 'bridge'], description: '分别对应 IC 使用指南和 SKILL、独立 Spectre 手册、底座 Python SDK。' },
      version: { type: 'string', description: '精确安装标签或包版本，如 IC261、SPECTRE251。多版本时请指定。' },
      instance_id: { type: 'string', description: '仅 virtuoso 可选，按现有实例的安装根与版本核验。' },
      symbol: { type: 'string', description: 'describe 的函数名、手册标题或限定方法名，如 client.maestro.set_analysis。' },
      query: { type: 'string', description: 'search 的手册关键词，优先英文，如 AC analysis Points Per Decade。' },
      limit: { type: 'integer', description: '最多返回 1 至 8 项，默认 4。' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          product: requiredText, status: requiredText,
          versions: { type: 'array', required: true, items: { type: 'string' } },
          version: { type: 'string' }, generation: { type: 'string' },
          install_root: { type: 'string' }, sub_version: { type: 'string' }, isr: { type: 'string' },
          hits: { type: 'array', required: true, items: {
            type: 'object', additionalProperties: false,
            properties: { kind: requiredText, source: requiredText, title: requiredText, text: requiredText },
          } },
        },
      },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute(args, exec) {
      const { action, product, instance_id, symbol, query, limit, version } = input.parse(args)
      if ((action === 'describe') !== !!symbol || (action === 'search') !== !!query)
        throw Error('describe 仅接受 symbol，search 仅接受 query，versions 无需关键词')
      const req: Record<string, unknown> = { action, product, term: symbol ?? query, limit, version }
      if (instance_id) {
        if (product !== 'virtuoso') throw Error('请按产品独立查询版本，不能从 Virtuoso 推断其他产品版本')
        const allowedManagedIds = new Set(instanceIds(exec.agent?.session?.id ?? 'default'))
        const probe = await probeVirtuosoConnection({ instanceId: instance_id, allowedManagedIds, signal: exec.signal })
        const v = probe.observed
        if (!probe.connected || probe.instance_id !== instance_id || !v?.ic)
          throw Error('无法核验指定 Virtuoso 实例和安装版本')
        if (version && version.split(/[._-]/, 1)[0] !== v.ic) throw Error('指定版本与实际 Virtuoso 实例冲突')
        const build = v.version.match(/\bIC[\d.]+-\d+b\.[0-9A-Za-z._-]+/i)?.[0]
        Object.assign(req, { release: v.ic, install_root: v.installRoot, isr: v.isr, build })
      }
      const env = { ...process.env }
      delete env.LD_LIBRARY_PATH
      delete env.LD_PRELOAD
      const python = env.NOVOSENSE_BASE_DIR ? join(env.NOVOSENSE_BASE_DIR, 'runtime/python/bin/python3') : 'python3.11'
      const result = await spawnManaged(python, ['-I', '-B', worker, JSON.stringify(req)], {
        env, cwd: dirname(worker), signal: exec.signal, maxWallTimeoutMs: 12000, stdoutLimit: 128 * 1024,
      }).promise
      if (result.exitCode !== 0 || result.stopReason) throw Error('离线资料查询未完成，请核对底座运行时和索引')
      return { product, ...JSON.parse(result.stdoutTail) }
    },
  })
}
