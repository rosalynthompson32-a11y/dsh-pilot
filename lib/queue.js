// queue.js — 任务队列:状态机 + 持久化 + 断点续跑
//
// 队列文件为 JSON(示例见 examples/tasks.example.json):
// {
//   "settings": { "dshBin", "patch", "profile", "home", "stopWeb", "stopWebPort", "intervalMs" },
//   "tasks": [
//     { "id", "name", "prompt", "cwd", "budget": { "tokens", "minutes" }, "status": "pending" }
//   ]
// }
//
// 状态机: pending → running → done | failed | budget-exceeded | timeout | stopped
// 运行时字段(startedAt/finishedAt/usage/reason/exitCode/sessionFile/pid/outputFile)
// 由 runner 写回并持久化,run 中断后重跑自动跳过已完成任务。

import fs from 'node:fs'
import path from 'node:path'

export const STATUSES = ['pending', 'running', 'done', 'failed', 'budget-exceeded', 'timeout', 'stopped']

const DEFAULT_SETTINGS = {
  dshBin: null, // 为空时 runner 按常见位置探测,或取 $DSH_BIN
  patch: null,
  profile: 'headless',
  home: null, // dsh 数据目录,默认 ~/.dsh
  stopWeb: false, // 全部完成后自动停掉 dsh web 服务
  stopWebPort: 3080,
  intervalMs: 2000 // 预算/进度巡检间隔
}

// 默认预算:总 token = input+output+cacheRead+reasoning(cache 读取同样计费,计入护栏)。
// 简单任务实测单次响应 cache 就 3 万左右,默认 30 万;复杂任务请按需上调。
const DEFAULT_BUDGET = { tokens: 300_000, minutes: 60 }

export class Queue {
  constructor(file) {
    this.file = path.resolve(file)
    this.data = null
    this.stopping = false // stop 子命令写入的终止标记
  }

  load() {
    if (fs.existsSync(this.file)) {
      try {
        this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      } catch (e) {
        throw new Error(`队列文件 ${this.file} 不是合法 JSON: ${e.message}(注意 Windows 路径里的反斜杠要写成 \\\\)`)
      }
    } else {
      this.data = { settings: {}, tasks: [] }
    }
    this.data.settings = { ...DEFAULT_SETTINGS, ...(this.data.settings ?? {}) }
    this.data.tasks ??= []
    for (const t of this.data.tasks) {
      t.status ??= 'pending'
      t.budget = { ...DEFAULT_BUDGET, ...(t.budget ?? {}) }
    }
    this.stopping = !!this.data.stopping
    return this
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2) + '\n', 'utf8')
    return this
  }

  nextPending() {
    return this.data.tasks.find((t) => t.status === 'pending')
  }

  // 剩余待跑/运行中的任务数
  remaining() {
    return this.data.tasks.filter((t) => t.status === 'pending' || t.status === 'running').length
  }

  runningTask() {
    return this.data.tasks.find((t) => t.status === 'running')
  }

  summarize() {
    const counts = {}
    for (const s of STATUSES) counts[s] = 0
    for (const t of this.data.tasks) counts[t.status]++
    return counts
  }
}
