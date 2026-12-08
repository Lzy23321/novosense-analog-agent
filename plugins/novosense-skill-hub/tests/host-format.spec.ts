import { describe, expect, it } from 'vitest'
import { gzipSync, gunzipSync } from 'node:zlib'
import { MAX_BODY_CHARS, MAX_DESCRIPTION_CHARS, MAX_PACKAGE_BYTES } from '../src/shared/constants'
import { formatFrontmatter, parseFrontmatter, rewrite } from '../src/host/frontmatter'
import { lintTree } from '../src/host/linter'
import { pack, unpack } from '../src/host/tarball'

const raw = (name = 'test', description = '说明', body = '正文') => formatFrontmatter({ name, description }, body)
const tree = (text = raw()) => new Map([['SKILL.md', text]])
describe('YAML 文件头和质检', () => {
  it('解析完整 YAML，包括嵌套、别名、引号、块字符串、注释和调用标识', () => {
    const input = [
      '---', 'name: test', 'description: >-', '  芯片', '  检验', 'disable-model-invocation: true', 'user-invocable: false',
      'notes: &notes ["a: b", "a # kept"]', 'metadata: {title: "电路: A", category: eda-tool, version: "1.0", author: 陈, tags: *notes}',
      'extra: |-', '  内容一', '  内容二', '---', '正文',
    ].join('\r\n')
    const p = parseFrontmatter(input)
    expect(p.data).toMatchObject({ description: '芯片 检验', 'disable-model-invocation': true, 'user-invocable': false,
      extra: '内容一\n内容二' })
    expect(p.metadata).toMatchObject({ title: '电路: A', category: 'eda-tool', version: '1.0', tags: ['a: b','a # kept'] })
    expect(parseFrontmatter(rewrite(input, 'ns-test', { tier: 'core' })).body).toBe('正文')
    expect(() => parseFrontmatter('---\nname: a\nname: b\n---\n')).toThrow()
    expect(() => parseFrontmatter('x\n' + input)).toThrow()
  })
  it('以 Unicode 码点计算边界，区分参考资料和私有路径提醒与硬错误', () => {
    const files = tree(raw('test', '😀'.repeat(MAX_DESCRIPTION_CHARS), '😀'.repeat(MAX_BODY_CHARS)))
    files.set('references/check.md', '/home/ns123/check\n' + '字'.repeat(8001))
    let report = lintTree(files, 'project', 'test')
    expect(report).toMatchObject({ ok: true, descriptionLength: 450, bodyLength: 6000 })
    expect(report.issues.map(i => i.code)).toEqual(['long-reference','personal-path'])
    files.set('SKILL.md', raw('ns-test', '😀'.repeat(451), '😀'.repeat(6001)))
    files.set('scripts/check.vbs', '\u0000')
    files.set('references/check.md', '[正常](../SKILL.md)\n[越界](../../other.md)\napi_key = "abcef0123456789"')
    report = lintTree(files, 'project')
    expect(report.ok).toBe(false)
    expect(report.issues.map(i => i.code)).toEqual(expect.arrayContaining(['namespace','description','body','binary','script-extension','external-reference','secret']))
  })
  it('接受 DSH 原生布尔写法，识别指向树外的中文文件名', () => {
    expect(parseFrontmatter('---\nname: one\nuser-invocable: "off"\n---\n').data['user-invocable']).toBe(false)
    expect(lintTree(tree(raw('test', '说明', '[参考](../同事/资料.md)')), 'project').issues.map(i=>i.code)).toContain('external-reference')
  })
  it('公司、项目与个人名称分别校验', () => {
    for (const scope of ['global-personal','workspace-personal','project'] as const)
      expect(lintTree(tree(raw('ns-company')), scope).ok).toBe(false)
    expect(lintTree(tree(raw()), 'corporate').ok).toBe(false)
    expect(lintTree(tree(raw('bad--name')), 'project').ok).toBe(false)
  })
})
describe('标准 ustar 离线包', () => {
  const archive = () => pack(tree()).toString('base64')
  function headerEdit(fn: (bytes: Buffer) => void) {
    const tar = gunzipSync(Buffer.from(archive(), 'base64'))
    fn(tar)
    tar.fill(32, 148, 156)
    const sum = tar.subarray(0,512).reduce((a,b) => a+b,0)
    tar.write(sum.toString(8).padStart(6,'0') + '\0 ',148)
    return gzipSync(tar).toString('base64')
  }
  it('支持中文文件、长路径、空文件和前导封包文件夹', () => {
    const files = tree()
    files.set('references/' + 'a'.repeat(90) + '/路径.md', '方法😀')
    files.set('scripts/a.py', '')
    expect(unpack(pack(files).toString('base64'))).toEqual(files)
    expect(unpack(headerEdit(buf => { buf.fill(0,0,100); buf.write('test/SKILL.md') }))).toEqual(tree())
  })
  it.each(['../out', '/abs', 'a/../../escape', 'C:\\bad', './dir/../bad'])('拒绝无效归档路径 %s', p => {
    expect(() => unpack(headerEdit(buf => { buf.fill(0,0,100); buf.write(p) }))).toThrow()
  })
  it.each(['1','2','3','4','6','x','L'])('不接受链接、设备和扩展类型 %s', t => {
    expect(() => unpack(headerEdit(buf => buf.write(t,156)))).toThrow()
  })
  it('拒绝损坏的校验和、NUL、缺失的结束块及压缩炸弹', () => {
    const tar = gunzipSync(Buffer.from(archive(), 'base64'))
    const bad = Buffer.from(tar); bad[0] ^= 1
    expect(() => unpack(gzipSync(bad).toString('base64'))).toThrow(/校验/)
    expect(() => unpack(headerEdit(buf => { buf[512] = 0 }))).toThrow(/二进制/)
    expect(() => unpack(gzipSync(tar.subarray(0,-512)).toString('base64'))).toThrow()
    expect(() => unpack(gzipSync(Buffer.alloc(4 * MAX_PACKAGE_BYTES)).toString('base64'))).toThrow()
  })
})

