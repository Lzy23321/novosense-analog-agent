import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname, '../..')
const base = resolve(process.env.NOVOSENSE_BASE_DIR || join(root,'.runtime/base-dist'))
const archive = resolve(process.argv[2] || join(root,'.runtime/cache/dsh-genui-dist/changfenhuang-dsh-genui-0.18.2.tgz'))
const home = mkdtempSync(join(root,'.runtime/cache/dsh-genui-dist/.profile-'))
const env = {
  HOME: home, DSH_HOME: home, XDG_CACHE_HOME: join(home,'cache'),
  PATH: [join(base,'runtime/pnpm/bin'),join(base,'runtime/node/bin'),'/usr/bin','/bin'].join(':'),
  npm_config_offline:'true', npm_config_registry:'http://127.0.0.1:1/', LANG:'C.UTF-8'
}
function dsh(...args) {
  return execFileSync(join(base,'dsh/node_modules/.bin/dsh'), args, {
    cwd:home, env, timeout:60000, encoding:'utf8', maxBuffer:8*1024*1024
  })
}
try {
  dsh('plugin','--profile','web','add','--offline','--ignore-scripts',archive)
  const config = dsh('web','--dump-config')
  assert.match(config,/id: genui\s+name: ['"]?@changfenhuang\/dsh-genui/)
  const pkg = join(home,'profiles/web/node_modules/@changfenhuang/dsh-genui')
  assert.equal(JSON.parse(readFileSync(join(pkg,'package.json'))).version,'0.18.2')
  assert.equal(typeof (await import(join(pkg,'lib/index.js'))).apply, 'function')
  console.log('DSH offline install and Web profile composition passed')
} finally { rmSync(home,{recursive:true,force:true}) }
