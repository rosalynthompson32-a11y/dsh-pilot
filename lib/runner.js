// runner.js — 任务运行器:串行跑队列,每任务有 token 预算护栏 + 超时控制
//
// 执行流程(每个任务):
//   spawn dsh(headless) → 匹配新增会话文件 → 每 intervalMs 巡检:
//     用量超预算 → taskkill 进程树,记 budget-exceeded
//     运行超时   → taskkill 进程树,记 timeout
//     外部 stop 标记 → taskkill,记 stopped,后续任务全部跳过
//   进程退出 → 排干会话事件 → 按退出码/原因定状态 → 写输出文件 → 持久化
// 全部结束 → 汇总报告;settings.stopWeb 时停掉 dsh web 服务

import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { Queue } from './queue.js'
import { findSessionFile, UsageTracker } from './session-monitor.js'

// dsh 可执行文件探测:显式设置 > $DSH_BIN > 常见安装位置。
// 返回可直接 spawn 的形态 { command, prefix, shell }——优先解析出 shim 背后的真实 .js
// 入口用 node 直启(shell:true 时 child.pid 是秒退的 cmd.exe,杀不到真正的 dsh 进程;
// 且参数拼接有注入风险)。shell:false + node <entry> 则 pid 就是 dsh 本身。
function resolveDshSpawn(explicit) {
  const candidates = [explicit, process.env.DSH_BIN, 'D:\\DeepSeek-Harness\\node_modules\\.bin\\dsh']
  for (const c of candidates) {
    if (!c) continue
    if (c.endsWith('.js')) {
      return { command: process.execPath, prefix: [c], shell: false } // node <c>
    }
    let shim = null
    try {
      if (fs.existsSync(c)) shim = c
      else if (fs.existsSync(c + '.cmd')) shim = c + '.cmd'
    } catch {
      // 继续尝试下一个
    }
    if (shim) {
      // npm shim 两种格式:
      //   sh:  exec node  "$basedir/../<pkg>/lib/bin.js" "$@"
      //   cmd: node  "%~dp0\..\<pkg>\lib\bin.js" %*
      const text = fs.readFileSync(shim, 'utf8')
      const m = text.match(/node\s+"([^"]+\.js)"/) ?? text.match(/%~dp0\\\.\.([^"]+\.js)"/)
      if (m) {
        let entry = m[1]
          .replace(/^\$basedir/, path.dirname(shim))
          .replace(/^[\\/]+/, '') // cmd 格式捕获组可能带开头反斜杠,会破坏 path.resolve
        if (!path.isAbsolute(entry)) entry = path.resolve(path.dirname(shim), entry)
        if (fs.existsSync(entry)) return { command: process.execPath, prefix: [entry], shell: false }
      }
      continue // shim 解析失败,试下一个候选
    }
  }
  // 兜底:PATH 里的 dsh,只能走 shell(少见环境)
  return { command: 'dsh', prefix: [], shell: true }
}

// win32 子进程输出常是 GBK:utf8 解码出现乱码时改用 gbk
function dec(buf) {
  const s = buf.toString('utf8')
  return s.includes('\uFFFD') ? new TextDecoder('gbk').decode(buf) : s
}

export function killPid(pid) {
  if (!pid) return '(无 pid,跳过杀进程)'
  const r =
    process.platform === 'win32'
      ? spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'buffer', windowsHide: true })
      : spawnSync('kill', ['-TERM', String(pid)], { encoding: 'utf8' })
  const out = (r.stderr?.length ? dec(r.stderr) : dec(r.stdout ?? Buffer.alloc(0))).trim()
  return r.status === 0 ? `已杀进程树 PID ${pid}` : `杀 PID ${pid} 失败: ${out || '(无输出)'}`
}

function findListenerPid(port) {
  if (process.platform === 'win32') {
    const r = spawnSync('netstat', ['-ano'], { encoding: 'buffer', windowsHide: true })
    if (r.status !== 0) return null
    for (const line of dec(r.stdout).split('\n')) {
      if (line.includes('LISTENING') && new RegExp(`:${port}\\s`).test(line)) {
        const pid = line.trim().split(/\s+/).pop()
        if (/^\d+$/.test(pid)) return pid
      }
    }
  } else {
    const r = spawnSync('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8' })
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split('\n')[0]
  }
  return null
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function fmtMs(ms) {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  const h = Math.floor(m / 60)
  return `${h}h${String(m % 60).padStart(2, '0')}m`
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 执行单个任务;返回最终状态字符串
async function runTask(queue, task, opts, log) {
  const s = queue.data.settings
  const startedAt = Date.now()
  task.status = 'running'
  task.startedAt = startedAt
  task.pid = null
  task.sessionFile = null
  task.exitCode = null
  task.reason = null
  task.usage = { input: 0, output: 0, cacheRead: 0, reasoning: 0 }
  queue.save()

  const resolved = resolveDshSpawn(s.dshBin)
  const args = [...resolved.prefix, '--profile', s.profile]
  if (s.patch) args.push('--patch', s.patch)
  args.push(task.prompt) // shell:false 下整段作为单个参数,无需转义
  log(`▶ [${task.id}] 派活: ${task.name}`)
  log(`  命令: ${resolved.command === process.execPath ? 'node' : resolved.command} ${[...args.slice(0, -1), '"<任务描述>"'].join(' ')}`)
  log(`  cwd: ${task.cwd || process.cwd()}`)
  log(`  预算: ${fmtTokens(task.budget.tokens)} tokens / ${task.budget.minutes} 分钟`)

  const outDir = path.join(path.dirname(queue.file), 'outputs')
  fs.mkdirSync(outDir, { recursive: true })
  const outFile = path.join(outDir, `${task.id}.stdout.txt`)
  const outChunks = []
  let tracker = null

  const child = spawn(resolved.command, args, {
    cwd: task.cwd || process.cwd(),
    shell: resolved.shell ?? false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  task.pid = child.pid
  child.stdout.on('data', (c) => outChunks.push(c))
  child.stderr.on('data', (c) => outChunks.push(c))

  // 等会话文件出现(最多 30 秒)
  const promptKey = task.prompt.replace(/\s+/g, ' ').trim().slice(0, 16)
  for (let i = 0; i < 15 && !tracker; i++) {
    await sleep(1000)
    const f = findSessionFile(startedAt, promptKey, s.home)
    if (f) {
      tracker = new UsageTracker(f)
      task.sessionFile = f
      task.sessionId = path.basename(path.dirname(f))
    }
    if (child.exitCode != null && !tracker) break // dsh 秒退(配置错误等)
  }
  if (tracker) log(`  会话文件已匹配: ${path.basename(task.sessionFile)}`)

  // 主巡检循环
  const intervalMs = s.intervalMs || 2000
  let killedReason = null
  let lastProgress = ''
  while (child.exitCode == null) {
    await sleep(intervalMs)
    const now = Date.now()

    if (queue.stopping) {
      killedReason = 'stopped'
      log(`⏹ [${task.id}] 收到停止指令,杀进程树`)
      break
    }
    const elapsed = now - startedAt
    if (elapsed > task.budget.minutes * 60_000) {
      killedReason = 'timeout'
      log(`⏰ [${task.id}] 超时(>${task.budget.minutes} 分钟),杀进程树`)
      break
    }
    if (tracker) {
      tracker.read()
      if (tracker.total > task.budget.tokens) {
        killedReason = 'budget-exceeded'
        log(`💰 [${task.id}] token 预算超限:已用 ${fmtTokens(tracker.total)} > 上限 ${fmtTokens(task.budget.tokens)},杀进程树`)
        break
      }
      // 进度播报(每次有变化时打一行)
      const prog = `${tracker.steps}步 ${fmtTokens(tracker.total)}tok`
      if (prog !== lastProgress) {
        lastProgress = prog
        log(`  [${task.id}] ${prog} · ${tracker.lastAction || '…'}`)
      }
    }
  }

  // 杀进程树(预算/超时/停止)或等自然退出
  if (killedReason) {
    log(`  ${killPid(child.pid)}`)
    // 等子进程完全退出
    for (let i = 0; i < 10 && child.exitCode == null; i++) await sleep(500)
  } else if (child.exitCode == null) {
    await new Promise((resolve) => child.once('exit', resolve))
  }

  // 排干会话事件(结束前的最后写入)
  if (tracker) tracker.read()

  task.finishedAt = Date.now()
  task.exitCode = child.exitCode
  task.outputFile = outFile
  const stdoutText = Buffer.concat(outChunks).toString('utf8')
  fs.writeFileSync(outFile, stdoutText, 'utf8')
  task.outputTail = stdoutText.trim().slice(-400)

  // 定状态
  if (killedReason) {
    task.status = killedReason
    task.reason = {
      'budget-exceeded': `token 用量超预算(上限 ${fmtTokens(task.budget.tokens)})`,
      timeout: `运行超过 ${task.budget.minutes} 分钟`,
      stopped: '外部停止指令'
    }[killedReason]
  } else if (child.exitCode === 0) {
    task.status = 'done'
  } else {
    task.status = 'failed'
    task.reason = `dsh 退出码 ${child.exitCode}`
  }
  if (tracker) {
    task.usage = { ...tracker.usage }
    task.steps = tracker.steps
  }
  queue.save()
  const mark = task.status === 'done' ? '✓' : task.status === 'failed' ? '✗' : '⚠'
  log(`${mark} [${task.id}] ${task.name} → ${task.status}` +
    (tracker ? ` (${fmtTokens(tracker.total)} tok / ${fmtMs(task.finishedAt - startedAt)})` : '') +
    (task.reason ? ` — ${task.reason}` : ''))
  return task.status
}

// 串行跑完整个队列;返回 { allDone, failFastStopped }
export async function runQueue(queue, opts, log = console.log) {
  const failFast = !!opts.failFast
  let aborted = false
  while (!aborted) {
    const task = queue.nextPending()
    if (!task) break
    const status = await runTask(queue, task, opts, log)
    if (status === 'stopped' || (failFast && status !== 'done')) {
      aborted = true
      if (failFast && status !== 'stopped') {
        log(`⏹ --fail-fast:任务「${task.name}」未成功,跳过剩余 ${queue.remaining()} 个任务`)
        for (const t of queue.data.tasks) if (t.status === 'pending') t.status = 'skipped'
        queue.save()
      }
    }
  }
  // 全部结束:清场
  const s = queue.data.settings
  if (s.stopWeb) {
    const pid = findListenerPid(s.stopWebPort)
    if (pid) {
      log(`🧹 全部任务结束,停掉端口 ${s.stopWebPort} 的 dsh web 服务(PID ${pid})`)
      log(`  ${killPid(pid)}`)
    } else {
      log(`🧹 全部任务结束,端口 ${s.stopWebPort} 无监听进程`)
    }
  }
  return aborted
}

// 从队列数据生成 Markdown 汇总报告
export function buildReport(queue, log = console.log) {
  const tasks = queue.data.tasks
  const lines = []
  lines.push(`# dsh-pilot 汇总报告`)
  lines.push('')
  lines.push(`- 生成时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`)
  lines.push(`- 任务总数: ${tasks.length}`)
  const counts = queue.summarize()
  lines.push(`- 结果: 完成 ${counts.done} · 失败 ${counts.failed} · 预算超限 ${counts['budget-exceeded']} · 超时 ${counts.timeout} · 停止 ${counts.stopped} · 跳过 ${counts.skipped ?? 0}`)
  const total = tasks.reduce((a, t) => {
    a.input += t.usage?.input ?? 0
    a.output += t.usage?.output ?? 0
    a.cacheRead += t.usage?.cacheRead ?? 0
    a.reasoning += t.usage?.reasoning ?? 0
    return a
  }, { input: 0, output: 0, cacheRead: 0, reasoning: 0 })
  lines.push(`- token 合计: 入 ${fmtTokens(total.input)} / 出 ${fmtTokens(total.output)} / cache ${fmtTokens(total.cacheRead)} / reasoning ${fmtTokens(total.reasoning)}`)
  lines.push('')
  lines.push('| 任务 | 状态 | tokens(总) | 耗时 | 说明 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const t of tasks) {
    const dur = t.startedAt && t.finishedAt ? fmtMs(t.finishedAt - t.startedAt) : '-'
    const tok = t.usage ? fmtTokens(t.usage.input + t.usage.output + t.usage.cacheRead + t.usage.reasoning) : '-'
    lines.push(`| ${t.name} | ${t.status} | ${tok} | ${dur} | ${t.reason ?? ''} |`)
  }
  lines.push('')
  lines.push('## 各任务输出摘要')
  lines.push('')
  for (const t of tasks) {
    lines.push(`### ${t.id} ${t.name} — ${t.status}`)
    lines.push('')
    lines.push('```')
    lines.push((t.outputTail || '(无输出)').slice(-400))
    lines.push('```')
    lines.push('')
  }
  const reportPath = path.join(path.dirname(queue.file), 'report.md')
  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8')
  log(`📊 报告已生成: ${reportPath}`)
  return reportPath
}
