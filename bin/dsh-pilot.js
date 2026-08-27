#!/usr/bin/env node
// dsh-pilot — dsh 任务队列调度器
// 用法:
//   dsh-pilot run [队列文件]     按序执行队列(--fail-fast 遇错即停;--retry-failed 重跑失败任务)
//   dsh-pilot status [队列文件]  查看队列状态(运行中任务带实时用量)
//   dsh-pilot stop [队列文件]    停止当前任务,终止队列
//   dsh-pilot report [队列文件]  从队列数据生成汇总报告

import fs from 'node:fs'
import path from 'node:path'
import { Queue } from '../lib/queue.js'
import { runQueue, buildReport, killPid } from '../lib/runner.js'
import { UsageTracker } from '../lib/session-monitor.js'

const HELP = `
dsh-pilot — dsh 任务队列调度器
排队跑 headless 任务 · token 预算护栏 · 超时控制 · 完成后自动清场 · 汇总报告

用法:
  dsh-pilot run [队列文件]      按序执行队列(默认 ./tasks.json)
  dsh-pilot status [队列文件]   查看队列状态(运行中任务带实时用量)
  dsh-pilot stop [队列文件]     停止当前任务并终止队列(断点保留)
  dsh-pilot report [队列文件]   从队列数据生成汇总报告

run 选项:
  --fail-fast     任一任务未成功即停止,剩余任务标记 skipped
  --retry-failed  把 failed / budget-exceeded / timeout 的任务重置为 pending 后执行

队列文件格式(JSON)见 examples/tasks.example.json:
  settings.dshBin    dsh 可执行文件(默认探测 D:\\DeepSeek-Harness\\node_modules\\.bin\\dsh 或 $DSH_BIN)
  settings.patch     headless 补丁文件路径(可选)
  settings.profile   默认 headless
  settings.stopWeb   全部完成后自动停掉 dsh web 服务(默认端口 3080)
  每任务: id / name / prompt / cwd / budget{tokens, minutes}
`

function parseArgs(argv) {
  const opts = { failFast: false, retryFailed: false }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--fail-fast') opts.failFast = true
    else if (a === '--retry-failed') opts.retryFailed = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (!a.startsWith('-')) positional.push(a)
  }
  return { opts, positional }
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function loadQueue(file) {
  const q = new Queue(file).load()
  if (q.data.tasks.length === 0) {
    console.error(`队列文件 ${file} 不存在或没有任务。先创建队列(参考 examples/tasks.example.json),或指定队列文件路径。`)
    process.exit(1)
  }
  return q
}

const STATUS_MARK = { pending: '·', running: '●', done: '✓', failed: '✗', 'budget-exceeded': '💰', timeout: '⏰', stopped: '⏹', skipped: '⤼' }

function printStatus(q) {
  console.log(`队列: ${q.file}  (共 ${q.data.tasks.length} 任务)`)
  for (const t of q.data.tasks) {
    const line = ` ${STATUS_MARK[t.status] ?? '?'} ${t.status.padEnd(15)} ${t.id}  ${t.name}` +
      (t.usage ? `  [${fmtTokens(t.usage.input)}入/${fmtTokens(t.usage.output)}出/${fmtTokens(t.usage.cacheRead)}cache]` : '') +
      (t.reason ? ` — ${t.reason}` : '')
    console.log(line)
  }
  const running = q.runningTask()
  if (running?.sessionFile && fs.existsSync(running.sessionFile)) {
    const tracker = new UsageTracker(running.sessionFile)
    tracker.read()
    console.log(`\n实时: [${running.id}] ${tracker.steps}步 ${fmtTokens(tracker.total)}tok · ${tracker.lastAction || '…'}`)
  }
}

// ---------- 子命令 ----------

function cmdRun(file, opts) {
  const q = loadQueue(file)
  if (opts.retryFailed) {
    let n = 0
    for (const t of q.data.tasks) {
      if (['failed', 'budget-exceeded', 'timeout'].includes(t.status)) {
        t.status = 'pending'
        n++
      }
    }
    if (n) console.log(`↺ 已重置 ${n} 个失败任务`)
  }
  if (q.nextPending()) {
    console.log(`待跑任务: ${q.data.tasks.filter((t) => t.status === 'pending').map((t) => t.id).join(', ')}`)
  } else {
    console.log('没有待跑任务。用 --retry-failed 重跑失败任务。')
    return
  }
  runQueue(q, opts).then(() => {
    buildReport(q)
    process.exit(0)
  })
}

function cmdStop(file) {
  const q = new Queue(file).load()
  const running = q.runningTask()
  if (!running) {
    console.log('没有运行中的任务。')
    return
  }
  q.data.stopping = true
  q.save()
  console.log(`⏹ 已向队列写入停止标记;正在杀 [${running.id}] 进程树...`)
  if (running.pid) console.log(`  ${killPid(running.pid)}`)
}

// ---------- 入口 ----------

const { opts, positional } = parseArgs(process.argv.slice(2))
if (opts.help) {
  console.log(HELP)
  process.exit(0)
}

const cmd = positional[0] ?? 'run'
const queueFile = positional[1] ?? 'tasks.json'

switch (cmd) {
  case 'run':
    cmdRun(queueFile, opts)
    break
  case 'status':
    printStatus(loadQueue(queueFile))
    break
  case 'stop':
    cmdStop(queueFile)
    break
  case 'report':
    buildReport(loadQueue(queueFile))
    break
  default:
    console.log(HELP)
    process.exit(1)
}
