import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const read = file => readFileSync(new URL('../../docs/engineering/' + file, import.meta.url), 'utf8')
const source = read('simulation-decisions.html').split('<script>')[1].split('</script>')[0]
const context = vm.createContext({
  document: { getElementById() { return this }, addEventListener() {} },
  window: { addEventListener() {} }, location: { protocol: 'https:' }, history: {}
})
const run = code => vm.runInContext(code, context)
run(source)
const tasks = run(`examples.map(x => {
  demo = x
  state = { ...x.defaults }
  return testCase()[0]
})`)
const admin = run("siteMode=true;state={};['install','topology','launch','resources'].map(part => testCase(part)[0])")

test('AC 输入给出电路、扫频范围和测量目标，执行方式由 Agent 判断', () => {
  const [ac] = tasks
  assert.match(ac, /RC.*低通|低通.*RC/)
  assert.match(ac, /1 kΩ/)
  assert.match(ac, /1 pF/)
  assert.match(ac, /100 kHz.*100 GHz/)
  assert.match(ac, /截止频率|带宽/)
  assert.doesNotMatch(ac, /集群|本机|草稿|模式|159[.．]/)
})

test('批次、内联网表、Maestro 和历史查询都提供可识别的对象', () => {
  assert.match(tasks[7], /manifest\.json/)
  assert.match(tasks[8], /simulator lang=spectre[\s\S]*vsource[\s\S]*resistor/)
  assert.match(tasks[17], /RC_LPF_AC.*200/)
  assert.match(tasks[29], /\d{8}T\d{6}Z-[a-f0-9]{16}/)
  assert.match(tasks[30], /未开始|还没开始|还没跑/)
  assert.match(tasks[31], /Interactive\.\d/)
})

test('决策树和测试手册提供同一组任务文字，观察点单独展示', () => {
  const all = [...tasks, ...admin, run('bgPrompt[0]')]
  const published = Array.from(read('simulation-test-prompts.md').matchAll(/~~~text\n([\s\S]*?)\n~~~/g), m => m[1])
  assert.equal(all.length, 39)
  for (const task of all) {
    assert.ok(task.trim())
    assert.doesNotMatch(task, /\b(?:spectre_run|spectre_batch|sim_environment|maestro_run|sim_job|scratch|experiment|netlist_content|run\.json|undefined)\b|执行回执|零派发|草稿模式|预检拦截/)
  }
  assert.deepEqual(published, all)
})

test('示例路径包含真实分叉、按序的内部调用、文件与可见回执', () => {
  const paths = run(`catalog.map(x => {
    selectCase(x)
    const graph = buildGraph()
    const active = graph.nodes.filter(n => n.on)
    for (const n of graph.nodes) {
      const d = detail(n)
      if (!d.input || !d.visible || !d.out || !d.steps.length || !evidence(n)[1]) throw Error(n.id)
      if (n.question && graph.edges.filter(e=>e.from===n && e.label).length < 2) throw Error(n.title)
    }
    return active.map(n=>n.key)
  })`)
  assert.equal(paths.length, 39)
  const inOrder = (i, keys) => {
    let at = -1
    for (const key of keys) {
      at = paths[i].indexOf(key, at + 1)
      assert.ok(at >= 0, key)
    }
  }
  inOrder(0, ['goal', 'count', 'request', 'oneSource', 'inline', 'mode', 'scratch', 'execution', 'localArgs', 'local', 'profile', 'freeze', 'publish', 'localRun', 'result', 'waveform'])
  assert.ok(!paths[0].includes('qsub'))
  inOrder(2, ['requestBatch', 'experiment', 'execution', 'program', 'sitePrograms', 'preflight', 'quota', 'selected', 'freeze', 'audit', 'recheck', 'publish', 'qsub'])
  inOrder(7, ['audit', 'blocked'])
  assert.ok(!paths[7].includes('publish'))
  inOrder(17, ['session', 'design', 'feedback', 'inspectAnalysis', 'compare', 'snapshot'])
  assert.ok(!paths[19].includes('ready'))
  assert.ok(!paths[24].includes('callback'))
  assert.ok(!paths[36].includes('publishCluster'))
})

test('独立仿真按接口分流，保留案例和本机、集群检查依据', () => {
  const trace = run(`(() => {
    selectCase(catalog[0])
    const graph = buildGraph()
    return Object.fromEntries(graph.nodes.map(n => [n.key, {
      owner: stageOwner(n), refs: sourcesFor(n), samples: examplesFor(n), detail: detail(n)
    }]))
  })()`)
  assert.ok(!trace.analysis && !trace.origin)
  assert.match(trace.count.owner, /AI/)
  assert.match(trace.execution.owner, /程序/)
  assert.match(JSON.stringify(trace.execution.refs), /用户指定了本机\/集群则严格遵守/)
  assert.match(JSON.stringify(trace.execution.refs), /未指定时按规模自判/)
  assert.match(JSON.stringify(trace.execution.refs), /默认本机/)
  assert.match(JSON.stringify(trace.local), /NOVOSENSE_EDA_PROFILES/)
  assert.match(JSON.stringify(trace.profile), /Unknown EDA profile/)
  assert.match(JSON.stringify(trace.program), /mortal/)
  assert.match(JSON.stringify(trace.choose), /cpu_limit_exceeded/)
  assert.match(JSON.stringify(trace.mode), /个人仿真目录/)
  assert.match(JSON.stringify(trace.preflight), /environment.query/)
  assert.match(JSON.stringify(trace.inline), /netlist_content/)
})

test('离线决策图中的技能与工具说明摘录可在标注的源码行找到', () => {
  const quotes = run('Object.values(excerpts)')
  assert.ok(quotes.length > 10)
  for (const [file, line, quote] of quotes) {
    const body = readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
    assert.ok(body.split(/\r?\n/)[line - 1]?.includes(quote), file + ':' + line)
  }
})

test('登记前仅集群超过 15 秒才重查，拒绝、暂停和单项错误不通往成功', () => {
  const inspect = (key, seconds, fault = 0) => run(`(() => {
    selectCase(catalog.find(x=>x.key===${JSON.stringify(key)}), {seconds:${seconds},fault:${fault}})
    const g = buildGraph()
    const active = g.nodes.filter(n=>n.on)
    return {
      path: active.map(n=>n.key),
      labels: g.nodes.find(n=>n.key==='recheck')?.branches?.map(b=>b.label).join('/'),
      last: active.at(-1).key,
      dead: g.nodes.filter(n=>n.error && g.edges.some(e=>e.from===n)).length,
      info: JSON.stringify(detail(active.at(-1)))
    }
  })()`)
  const fast = inspect('batch30', 15)
  assert.equal(fast.labels,'是/否')
  assert.ok(!fast.path.includes('revalidate') && fast.path.includes('qsub'))
  assert.ok(inspect('batch30', 19).path.includes('revalidate'))
  assert.ok(!inspect('sp', 19).path.includes('recheck'))
  for (const [fault, last, text] of [
    [1,'recheckStop',/未派发/], [2,'submitStop',/error/], [3,'uncertain',/unknown/],
    [4,'nodeStop',/qsub.log/], [5,'versionStop',/simulator_version/], [6,'paused',/pending/]
  ]) {
    const r = inspect('batch30',19,fault)
    assert.equal(r.last,last)
    assert.equal(r.dead,0)
    assert.match(r.info,text)
    assert.equal(r.path.includes('qsub'),[3,4,5].includes(fault))
    assert.equal(r.path.includes('publish'),fault!==1)
  }
})

test('每个案例都有独立的 AI 输入输出示例，卡片不遮挡节点或改变分支', () => {
  const issues = run('(' + (() => {
    const issues = []
    for (const item of catalog) {
      selectCase(item)
      showAI = true
      const g = buildGraph()
      const active = g.nodes.filter(n => n.on && n.ai && n.ai.when !== '仅出错时')
      if (!active.length) issues.push(item.key + ' 缺少 AI 说明')
      const boxes = g.nodes.map(n => ({ x: n.x - n.w / 2, y: n.y, w: n.w, h: n.h }))
      for (const n of g.nodes) {
        if (n.error && !n.ai) issues.push(item.key + ' ' + n.key + ' 错误无说明')
        if (!n.ai) continue
        const r = n.box
        if (!n.ai.input || !n.ai.output || !n.ai.when || !n.ai.label || JSON.stringify(n.ai).includes('undefined'))
          issues.push(item.key + ' ' + n.key + ' 缺少信息')
        if (!r || r.x < 0 || r.x + r.w > g.width || r.y < 0 || r.y + r.h > g.height ||
            boxes.some(b => r.x < b.x+b.w && b.x < r.x+r.w && r.y < b.y+b.h && b.y < r.y+r.h))
          issues.push(item.key + ' ' + n.key + ' 卡片位置异常')
        boxes.push(r)
      }
      showAI = false
      const plain = buildGraph()
      if (plain.nodes.some((n,i) => n.box || n.on !== g.nodes[i].on || n.key !== g.nodes[i].key))
        issues.push(item.key + ' 隐藏卡片改变了流程')
    }
    showAI = true
    return issues
  }).toString() + ')()')
  assert.deepEqual(Array.from(issues), [])
})

test('线程、点标签、日志失败和异步通知有不同来源及可见时间', () => {
  const lookup = (key, fault = 0) => run('(' + ((key, fault) => {
    selectCase(catalog.find(item => item.key === key), { fault })
    const nodes = buildGraph().nodes.filter(n => n.on)
    return Object.fromEntries(nodes.map(n => [n.key, { ai: n.ai, detail: detail(n) }]))
  }).toString() + ')(' + JSON.stringify(key) + ',' + fault + ')')
  const normal = lookup('sp')
  assert.match(normal.goal.ai.output, /Rval=1k Cval=1p/)
  assert.equal(normal.threadCheck.ai.when, '仅出错时')
  assert.match(JSON.stringify(normal.threadCheck.detail), /extra_args/)
  assert.match(JSON.stringify(normal.pointCheck.detail), /default.*1,201/)
  assert.equal(normal.runner.ai, null)
  assert.match(JSON.stringify(normal.solve.detail), /pdk_warning_count/)
  const failed = lookup('sp', 8)
  assert.match(failed.solveStop.ai.input, /failed/)
  assert.ok(!failed.waveform && !failed.deliver)
  assert.equal(lookup('single', 8).solveStop.ai.when, '查询后得知')
  assert.match(lookup('batch30', 4).nodeStop.ai.input, /scheduler_log/)
})

test('本机按配置选脚本，名称无效时停止，集群不走此分支', () => {
  const path = opts => run(`selectCase(catalog[0],${JSON.stringify(opts)});buildGraph().nodes.filter(n=>n.on).map(n=>n.key)`)
  assert.ok(path({}).includes('defaultEnv'))
  assert.ok(path({env: 1}).includes('launchPlan'))
  const invalid = path({env: 2})
  assert.equal(invalid.at(-1), 'profileError')
  assert.ok(!invalid.includes('freeze'))
  assert.ok(!path({env: 2, remote: 1}).includes('profile'))
  assert.match(run("selectCase(catalog[0], {env: 1});environmentPanel({key:'count'})"), /ic251、ic261.*默认环境为 ic261/)
  assert.match(run("selectCase(catalog[0], {env: 2});evidence({key:'mode'})[1]"), /本次没有生成/)
})

test('BG 分模块复用测试网表，首轮未达标与复测通过分开', () => {
  const inspect = revised => run(`selectCase(catalog.find(x=>x.key==='bg'), {revised:${revised}});buildGraph().nodes.filter(n=>n.on).map(n=>[n.key,evidence(n)[2]])`)
  const first = inspect(0)
  assert.equal(first.at(-1)[0], 'bgRevise')
  assert.match(JSON.stringify(first.at(-1)[1]), /复测启动 run_id.*复测温扫 run_id/)
  assert.match(JSON.stringify(first), /bg_core.scs.*ota.scs.*tb_start.scs.*tb_temp.scs/)
  assert.equal(inspect(1).at(-1)[0], 'bgReport')
})
