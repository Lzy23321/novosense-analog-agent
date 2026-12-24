import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve, dirname } from 'node:path'
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'

const archive = resolve(process.argv[2] ?? join(import.meta.dirname,'../../.runtime/cache/dsh-genui-dist/changfenhuang-dsh-genui-0.18.2.tgz'))
const dir = mkdtempSync(join(dirname(archive),'.check-'))
const root = join(dir,'package')
const read = file => readFileSync(join(root,file),'utf8')
try {
  execFileSync('tar',['xzf',archive,'-C',dir],{timeout:30000})
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name,'@changfenhuang/dsh-genui')
  assert.equal(pkg.version,'0.18.2')
  assert.equal(pkg.engines.dsh,'^0.2.3-alpha.3')
  assert(!pkg.dependencies && !pkg.peerDependencies && !pkg.scripts)
  assert(read(pkg.dsh.bundle.patch).includes(pkg.name))
  assert.equal(pkg.dsh.client.platform,'web')
  for (const lang of ['zh','en']) assert(JSON.parse(read('locale/'+lang+'.json')).meta.title)
  assert.equal(JSON.parse(read('locale/zh.json')).meta.title,'动态图表与表单')
  const files = readdirSync(root,{recursive:true}).filter(path=>statSync(join(root,path)).isFile())
  const banned = /maplibre|qr-scan|qrcode|achievements?|social-post|linkedin-post|x-post|dsh-go|poster-studio|\bquiz\b|carousel|date-picker|['"` ]schedule['"`:]|jsdelivr|unpkg\.com|fonts\.google|cdnjs\.|raw\.githubusercontent/i
  const removedScene = /scene3d|meshes|mesh_shapes|mountScene|['"`|]three['"`|]|three(?:\.js|\/LICENSE)|WebGLRenderer|SVGRenderer|三维|\b3D\s+(?:视图|场景|器件|scenes?|rendering)/i
  for(const file of files) {
    const content = file+'\n'+read(file)
    const hit = content.match(banned) || content.match(removedScene)
    assert(!hit,file+' includes '+hit?.[0])
  }
  const domains = new Set(['x','www.w3.org','github.com','timdream.org','engelschall.com','en.wikipedia.org','opensource.org','chevrotain.io','jquery.org','langium.org','lodash.com','openjsf.org','tldrlegal.com','underscorejs.org'])
  for (const file of files.filter(f=>f.endsWith('.js'))) {
    for (const [, host] of read(file).matchAll(/https?:\/\/([a-z0-9_.-]+)/ig)) assert(domains.has(host),file+' unreviewed origin '+host)
  }
  const js = read(pkg.exports['./client'])
  assert(!js.includes('@deepseek-ai/'))
  let entry
  runInNewContext(js,{window:{__ModuleLoader__:{load:item=>{entry=item}}}},{timeout:3000})
  assert.equal(entry.id,pkg.name)
  for(const type of 'table echart plot diagram svg visual mermaid stat compare steps timeline diff file-tree callout badge choices checkbox segmented-control gantt submit'.split(' ')) assert(js.includes(type),type)
  const assets = ['echarts-core.js','echarts-full.js','icons.js','mermaid.js']
  assert.deepEqual(readdirSync(join(root,'lib/assets')).sort(),assets)
  for (const [file, key, method] of [['echarts-core.js','echartsCore','createChart'], ['mermaid.js','mermaid','renderMermaid']]) {
    const context = {}
    runInNewContext(read('lib/assets/'+file),context,{timeout:3000})
    assert.equal(typeof context.__GenuiAssets__[key][method],'function')
  }
  assert(!/\bfetch\((?!\))|XMLHttpRequest|sendBeacon|new WebSocket/.test(js+read(pkg.main)))
  assert(js.includes('default-src') && js.includes('sandbox'))
  const host = await import(join(root,pkg.main))
  let section, tool, provider, route
  const events = new Set()
  const ctx = {
    on: name=>events.add(name), reflect:{get:name=>ctx[name]},
    effect: f=>f(), inject:([key],f)=>{if(ctx[key]) f(ctx)},
    tools:{register:t=>{tool=t}}, skills:{registerProvider:f=>{provider=f()}},
    systemPrompt:{getSectionOrder:()=>1,section:s=>{section=s}},
    webServer:{register:r=>{route=r}}
  }
  host.apply(ctx)
  assert.equal(typeof section.text,'string')
  assert.equal(section.interpolate,false)
  assert(events.has('agent/turn-stopping'))
  assert.equal(tool.name,'validate_dsh_ui')
  assert(tool.description.includes('纯校验不渲染') && !tool.description.includes('separate calls'))
  assert(section.text.includes('其他适合用交互图表或可视化卡片辅助解释的场景'))
  assert.equal((await provider.list())[0].name,'genui')
  assert((await provider.get()).content.includes('references/visual-and-layout.md'))
  assert.equal(route.kind,'prefix')
  for (const file of [...assets, 'three.js']) {
    let status, data
    await route.handler({method:'GET',url:route.path+'/'+file,headers:{}},{writeHead:n=>{status=n},end:value=>{data=value}})
    if (file === 'three.js') {
      assert.equal(status,404)
      assert.equal(data,undefined)
    } else {
      assert.equal(status,200)
      assert.equal(data.toString(),read('lib/assets/'+file))
    }
  }
  const unsafe = {items:[{type:'echart',option:{series:[{type:'bar',data:[1],symbol:'image://https://external.invalid/a'}],title:{text:'test',link:'//external.invalid'}}}]}
  const verdict = await tool.execute({spec:JSON.stringify(unsafe)})
  assert(!verdict.includes('external.invalid'))
  const skill = read('SKILL.md')
  assert([...skill].length<=4000)
  const docs = [...skill.matchAll(/\((references\/[\w-]+\.md)\)/g)]
  assert.equal(docs.length,6)
  assert.deepEqual(docs.map(m=>m[1]).sort(),files.filter(file=>file.startsWith('references/')).sort())
  for (const file of ['SKILL.md', ...docs.map(m=>m[1])]) {
    const examples = [...read(file).matchAll(/```(?:json|dsh-ui)\n(.*?)\n```/gs)]
    assert(examples.length && read(file).length<=4000)
    for (const [,spec] of examples) {
      const result = await tool.execute({spec})
      assert(result.includes('status=valid') && result.includes('next=emit_fence'),file+' '+result)
    }
  }
  for(const type of ['map','quiz','x-post','qr-scan','schedule','social-post','carousel','date-picker']) {
    const result = await tool.execute({spec:JSON.stringify({items:[{type}]})})
    assert(!result.includes('status=valid'),type)
  }
  const meshes = [{shape:'box',size:[1,1,1]}]
  for (const item of [{type:'scene3d',meshes}, {meshes}]) {
    const mixed = {type:'card',items:[{type:'stat',label:'电压',value:'1 V'},item]}
    for (const spec of [item, {items:[item]}, {items:[mixed]}]) {
      const result = await tool.execute({spec:JSON.stringify(spec)})
      assert(result.includes('status=invalid') && !result.includes('validated_json'),result)
    }
  }
  console.log({bytes:statSync(archive).size, unpacked:files.reduce((n,f)=>n+statSync(join(root,f)).size,0),skill:[...skill].length, references:docs.length,sha256:createHash('sha256').update(readFileSync(archive)).digest('hex')})
} finally { rmSync(dir,{recursive:true,force:true}) }
