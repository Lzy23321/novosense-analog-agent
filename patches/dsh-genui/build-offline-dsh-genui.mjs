import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { parseArgs } from 'node:util'

const here = import.meta.dirname
const cache = resolve(here, '../../.runtime/cache')
const revision = '23b5a282e8b3a7cedbd459eb71bba4efdf1976b6'
const { values } = parseArgs({ options: {
  src: { type: 'string', default: join(cache, 'dsh-genui-src') },
  offline: { type: 'boolean' }, out: { type: 'string', default: join(cache, 'dsh-genui-dist') },
  pnpm: { type: 'string', default: process.env.NOVOSENSE_PNPM_BIN || 'pnpm' }
}})
const src = resolve(values.src)
const out = resolve(values.out)
const env = { ...process.env, TZ: 'UTC', LC_ALL: 'C', NODE_ENV: 'production' }
delete env.LD_LIBRARY_PATH
function run(cwd, cmd, args, opts = {}) {
  return execFileSync(cmd, args, { env, cwd, stdio: 'inherit', timeout: 600000, ...opts })
}
if (run(src, 'git', ['rev-parse','HEAD'], { stdio: 'pipe' }).toString().trim() !== revision) throw Error('Expected v0.18.2 at '+revision)
mkdirSync(out, { recursive:true })
const stage = mkdtempSync(join(out,'.build-'))
const pkg = join(stage,'package')
const name = 'changfenhuang-dsh-genui-0.18.2.tgz'
try {
  run(src,'git',['archive','--output='+join(stage,'src.tar'),revision,'src','tsconfig.json','tsdown.config.ts','pnpm-lock.yaml','pnpm-workspace.yaml','package.json','assets/genui-icon.svg','LICENSE','THIRD_PARTY_NOTICES.md','cordis.patch.yml'])
  run(stage,'tar',['xf','src.tar'])
  run(stage,process.execPath,[join(here,'prepare.mjs')])
  const install = ['install','--frozen-lockfile','--ignore-scripts','--fetch-timeout=300000',...(values.offline ? ['--offline','--registry=http://127.0.0.1:1/','--fetch-retries=0'] : ['--prefer-offline'])]
  const script = /\.[cm]?js$/.test(values.pnpm)
  run(stage,script ? process.execPath : values.pnpm,script ? [resolve(values.pnpm),...install] : install,{env:{...env,NODE_ENV:'development'}})
  run(stage,process.execPath,[join(here,'prune.mjs')])
  run(stage,'node_modules/.bin/tsdown',[])
  cpSync(join(here,'skill'),pkg,{recursive:true})
  for (const file of ['lib','LICENSE','assets/genui-icon.svg','cordis.patch.yml']) cpSync(join(stage,file),join(pkg,file),{recursive:true})
  const notices = readFileSync(join(stage,'THIRD_PARTY_NOTICES.md'),'utf8').split('## KaTeX')[0]
    + ['three/LICENSE','mermaid/LICENSE','echarts/LICENSE','echarts/NOTICE','katex/LICENSE','@floating-ui/react/LICENSE','mdast-util-from-markdown/license']
      .map(path => '\n## '+path+'\n\n'+readFileSync(join(stage,'node_modules',path),'utf8')).join('\n')
  writeFileSync(join(pkg,'THIRD_PARTY_NOTICES.md'),notices)
  const manifest = JSON.parse(readFileSync(join(stage,'package.json')))
  const icon = './assets/genui-icon.svg'
  const patch = './cordis.patch.yml'
  writeFileSync(join(pkg,'package.json'),JSON.stringify({
    name:manifest.name, version:manifest.version, description:'NovaLab 离线动态图表、表单与 3D 视图', license:'MIT',
    type:'module', icon, main:'./lib/index.js', engines:{dsh:'^0.2.3-alpha.3'},
    dsh:{manifestVersion:1,bundle:{patch},client:{platform:'web',inject:['@deepseek-ai/dsh-client-ui-slots','@deepseek-ai/dsh-client-ui-session']}},
    exports:{'.':'./lib/index.js','./client':'./lib/client.js','./icon':icon,'./skill':'./SKILL.md','./package.json':'./package.json','./locale/*.json':'./locale/*.json'},
    files:['lib','assets','SKILL.md','references','locale','LICENSE','THIRD_PARTY_NOTICES.md','cordis.patch.yml'],
    novosense:{revision,fenceSection:'minimal',usageStats:false,fenceFeedback:true}
  },null,2)+'\n')
  mkdirSync(join(pkg,'locale'))
  for (const [lang,title,description] of [['zh','动态图表与 3D 视图','在对话中展示交互式动态图表、表单与 3D 视图。'],['en','Engineering graphics','Interactive charts, forms and 3D scenes in chat.']])
    writeFileSync(join(pkg,'locale',lang+'.json'),JSON.stringify({meta:{title,description}}))
  run(stage,'tar',['--sort=name','--mtime=@0','--owner=0','--group=0','--numeric-owner','--mode=u+rwX,go+rX,go-w','-cf','package.tar','package'])
  writeFileSync(join(stage,name), gzipSync(readFileSync(join(stage,'package.tar'))))
  run(stage,process.execPath,[join(here,'verify.mjs'),join(stage,name)])
  renameSync(join(stage,name),join(out,name))
  console.log(join(out,name))
} finally { rmSync(stage,{recursive:true,force:true}) }
