// session-monitor.js — 定位并跟踪一个 headless 任务的会话文件,实时统计 token 用量
//
// 思路(与 dshtop 同源但更专注):
//   - 队列串行执行,任务启动后 ~/.dsh/sessions 下只会新增一个会话文件
//   - 用文件创建时间(birthtime)匹配「本任务启动之后才出生」的会话文件
//   - 增量读取该文件,累加 assistant/message 事件里的 usage(input/output/cacheRead/reasoning)

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ZstdIncrementalReader, extractEvents } from './zstd-reader.js'

export function sessionsDir(home = null) {
  return path.join(home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
}

function* walkFiles(dir) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) yield* walkFiles(full)
    else if (ent.isFile() && ent.name.endsWith('.zstd')) yield full
  }
}

// 找到「sinceMs 之后创建(birthtime)、且事件流里包含 promptKey」的会话文件。
// 双条件缺一不可:仅按时间会误匹配上一任务遗留的会话(实测踩坑:t2 匹配到了 t1 的
// 会话文件,token 统计全是错的)。串行队列下满足条件的文件唯一;找不到返回 null。
export function findSessionFile(sinceMs, promptKey, home = null) {
  let best = null
  let bestBirth = 0
  for (const file of walkFiles(sessionsDir(home))) {
    let birth
    try {
      birth = fs.statSync(file).birthtimeMs
    } catch {
      continue
    }
    if (birth < sinceMs) continue
    if (promptKey) {
      try {
        const { events } = extractEvents(fs.readFileSync(file))
        // JSON.stringify 会把反斜杠转义,先还原再比对
        const hit = events.some((e) => JSON.stringify(e.data ?? {}).replace(/\\\\/g, '\\').includes(promptKey))
        if (!hit) continue
      } catch {
        continue
      }
    }
    if (birth > bestBirth) {
      bestBirth = birth
      best = file
    }
  }
  return best
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, reasoning: 0 }

// 一个会话文件的用量跟踪器:增量读取,累加 usage 与步骤数
export class UsageTracker {
  constructor(file) {
    this.file = file
    this.reader = new ZstdIncrementalReader(file)
    this.usage = { ...ZERO_USAGE }
    this.steps = 0
    this.lastEventType = null
    this.lastAction = ''
  }

  // 返回自上次调用以来新增的事件数;同步更新累计用量
  read() {
    const events = this.reader.readNew()
    for (const e of events) {
      this.lastEventType = e.type
      if (e.type === 'assistant/message') {
        const u = e.data?.usage
        if (u) {
          this.usage.input += u.inputTokens ?? 0
          this.usage.output += u.outputTokens ?? 0
          this.usage.cacheRead += u.cacheReadTokens ?? 0
          this.usage.reasoning += u.reasoningTokens ?? 0
        }
        const text = e.data?.message?.content?.find?.((b) => b.type === 'text')?.text
        if (text) this.lastAction = text.trim().slice(0, 80)
      } else if (e.type === 'step/start') {
        this.steps++
        this.lastAction = `步骤 ${e.data?.step ?? this.steps} 开始`
      } else if (e.type === 'session/end-seed') {
        this.lastAction = '会话完成'
      }
    }
    return events.length
  }

  // 四项用量之和(预算护栏按总数算:cache 读取同样计费)
  get total() {
    return this.usage.input + this.usage.output + this.usage.cacheRead + this.usage.reasoning
  }

  // 文件是否已停笔(写入者结束):mtime 超过 quietMs 未更新
  silent(now = Date.now(), quietMs = 30_000) {
    return this.reader.fileMtime != null && now - this.reader.fileMtime > quietMs
  }

  snapshot() {
    return {
      file: this.file,
      usage: { ...this.usage },
      total: this.total,
      steps: this.steps,
      lastEventType: this.lastEventType,
      lastAction: this.lastAction,
      fileMtime: this.reader.fileMtime
    }
  }
}
