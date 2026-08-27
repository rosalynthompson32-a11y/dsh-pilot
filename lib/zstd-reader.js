// zstd-reader.js — session.jsonl.zstd 增量读取器(零依赖,纯 node:zlib)
// 与 dshtop 同源(同作者,MIT):https://github.com/rosalynthompson32-a11y/dshtop
//
// dsh 的会话文件格式:多个独立 zstd 帧按追加顺序拼接,每帧解压后是若干行 JSONL 事件。
// Node 的 zstdDecompressSync 只解压第一帧并忽略其后的数据,因此本读取器:
//   1. 用魔数(28 B5 2F FD)定位候选帧起点
//   2. 用「二分查找 + 输出长度比对」确定每帧的精确结束偏移(不依赖帧头格式假设,
//      未来 dsh 若改帧布局也能工作)
//   3. 帧尾不完整的字节留到下一次读取,实现增量解析

import { zstdDecompressSync } from 'node:zlib'
import fs from 'node:fs'

export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function decompressAt(buf, idx) {
  try {
    return zstdDecompressSync(buf.subarray(idx))
  } catch {
    return null // 不是合法帧起点或数据损坏
  }
}

// 找到 buf 中从 idx 开始的帧的精确结束偏移。
// refLen 为该帧完整解压后的字节数(先对 buf.subarray(idx) 全量解压得到)。
// 原理:截断的帧解压输出为空(或不足 refLen),所以「输出 >= refLen」的最小 N 即帧尾。
function findFrameEnd(buf, idx, refLen) {
  let hi = buf.length
  // 优先用下一个魔数做上界;若该位置解压不足 refLen,说明魔数是帧内数据(概率极低),
  // 退回到整个缓冲区做上界
  const next = buf.indexOf(ZSTD_MAGIC, idx + 4)
  if (next !== -1) {
    const d = decompressAt(buf.subarray(idx, next))
    if (d && d.length >= refLen) hi = next
  }
  let lo = idx + 8 // 最小可能的帧头长度(magic 4 + 描述符 1 + 窗口 1 + 块头 3 的近似下界)
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const d = decompressAt(buf.subarray(idx, mid))
    if (d && d.length >= refLen) hi = mid
    else lo = mid + 1
  }
  const check = decompressAt(buf.subarray(idx, lo))
  if (!check || check.length < refLen) return -1 // 帧仍不完整
  return lo
}

// 从缓冲区开头尽可能多地解析完整帧,返回事件数组与已消费字节数。
// 尾部不完整帧保持原样,由调用方留到下次拼接。
export function extractEvents(buf) {
  let pos = 0
  const events = []
  while (pos < buf.length) {
    // 帧与帧之间可能存在非魔数字节(如帧尾校验和),从 pos 起继续找下一个魔数即可
    const idx = buf.indexOf(ZSTD_MAGIC, pos)
    if (idx === -1) break
    const ref = decompressAt(buf, idx)
    if (!ref || ref.length === 0) break // 没有完整帧了(尾部残余)
    const end = findFrameEnd(buf, idx, ref.length)
    if (end === -1) break
    for (const line of ref.toString('utf8').split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        events.push(JSON.parse(t))
      } catch {
        // 忽略无法解析的行
      }
    }
    pos = end
  }
  return { events, consumed: pos }
}

// 单个会话文件的增量读取器:只读新追加的字节,跨 tick 保持状态
export class ZstdIncrementalReader {
  constructor(filePath) {
    this.path = filePath
    this.offset = 0
    this.leftover = Buffer.alloc(0)
    this.fileMtime = null // 文件最后修改时间(用于检测「写入者已死」的僵尸会话)
  }

  // 读取新追加内容,返回本次新解析出的事件
  readNew() {
    let size
    let mtimeMs = null
    try {
      const st = fs.statSync(this.path)
      size = st.size
      mtimeMs = st.mtimeMs
    } catch {
      return []
    }
    this.fileMtime = mtimeMs
    if (size < this.offset) {
      // 文件被重写/轮转,从头开始
      this.offset = 0
      this.leftover = Buffer.alloc(0)
    }
    if (size === this.offset) return []
    const fd = fs.openSync(this.path, 'r')
    const chunk = Buffer.alloc(size - this.offset)
    try {
      fs.readSync(fd, chunk, 0, chunk.length, this.offset)
    } finally {
      fs.closeSync(fd)
    }
    const buf = Buffer.concat([this.leftover, chunk])
    const { events, consumed } = extractEvents(buf)
    if (consumed > this.leftover.length) {
      this.offset += consumed - this.leftover.length
      this.leftover = buf.subarray(consumed)
    } else {
      this.leftover = buf // 一个完整帧都没解析出来,全部留着
    }
    return events
  }
}
