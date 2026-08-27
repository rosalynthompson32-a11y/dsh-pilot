# dsh-pilot — DeepSeek Harness 的任务队列调度器

> ⚠️ **已并入 [dsh-suite](https://github.com/rosalynthompson32-a11y/dsh-suite)**（2026-08-27）：本仓库保留为归档，后续维护与文档（含新的 `run --watch` 看板联动）都在 dsh-suite。

> 排队跑 headless 任务 · token 预算护栏 · 超时控制 · 完成后自动清场 · 汇总报告
> 与 [dshtop](https://github.com/rosalynthompson32-a11y/dshtop)（监视）组成系列：dsh-pilot 负责调度。

[English version](#english)

## 它解决什么问题

手工派 dsh headless 任务有三个痛点：

1. **串行排队靠人肉** —— 一个任务跑完才能派下一个，得一直盯着
2. **token 失控没护栏** —— 任务跑飞了烧钱停不下来
3. **结束不留档** —— 每个任务用了多少 token、耗时多久、为什么失败，没有汇总

dsh-pilot 把任务写进一个 JSON 队列，一条命令全部搞定。

## 快速开始

要求 Node.js ≥ 22.19（**零 npm 依赖**，只用内置模块）。

```bash
# 1. 写队列(参考 examples/tasks.example.json)
# 2. 开跑
npx dsh-pilot run tasks.json
# 3. 看进度(运行中任务带实时 token 用量)
npx dsh-pilot status tasks.json
# 4. 想停就停(断点保留,重跑自动跳过已完成)
npx dsh-pilot stop tasks.json
# 5. 生成汇总报告
npx dsh-pilot report tasks.json
```

## 队列文件格式

```jsonc
{
  "settings": {
    "dshBin": null,            // dsh 可执行文件(默认探测 D:\DeepSeek-Harness\node_modules\.bin\dsh 或 $DSH_BIN)
    "patch": null,             // headless 补丁文件路径(可选)
    "profile": "headless",
    "stopWeb": false,          // 全部完成后自动停掉 dsh web 服务(默认端口 3080)
    "stopWebPort": 3080,
    "intervalMs": 2000         // 预算/进度巡检间隔
  },
  "tasks": [
    {
      "id": "t1",
      "name": "任务名",
      "prompt": "任务描述",
      "cwd": "D:\\工作目录",
      "budget": { "tokens": 300000, "minutes": 30 }
    }
  ]
}
```

## 预算护栏语义

- 每任务设 `budget.tokens`（总上限）与 `budget.minutes`（超时），任一超限即 `taskkill` 杀进程树
- **总 token = input + output + cacheRead + reasoning**——cache 读取同样计费，按 1:1 计入（保守起见）
- 每 `intervalMs` 巡检一次会话文件（**不依赖 dsh 进程状态**，进程假死也能拦）
- 实测参考：单次响应 cache 就 8k–16k，完整小任务 4–5 万，复杂任务 50 万+，默认上限 30 万

## 状态机

```
pending → running → done | failed | budget-exceeded | timeout | stopped
```

- `--retry-failed`：把失败/超限/超时任务重置为 pending 重跑
- `--fail-fast`：任一任务未成功即停止，剩余任务标记 skipped
- 状态持久化在队列文件里：运行中断后重跑，已完成任务自动跳过（断点续跑）

## 工作原理

```
队列文件 tasks.json ──▶ runner 串行执行
                          │  spawn: node <dsh真实入口> --profile headless --patch <补丁> <任务描述>
                          │  (解析 npm shim 拿到真实 .js 入口,shell:false,pid 即 dsh 本身)
                          ▼
                    会话匹配:文件创建时间 + 任务描述指纹(双条件)
                          ▼
                    每 2 秒读 session.jsonl.zstd 增量帧
                          ├─ 用量超 budget.tokens  → taskkill /T /F,记 budget-exceeded
                          ├─ 运行超 budget.minutes → taskkill,记 timeout
                          └─ stdout 全部落盘 outputs/<id>.stdout.txt
                          ▼
                    全部结束:汇总 report.md + 可选停 dsh web 服务
```

## 技术亮点

- **零依赖**：只用 `node:zlib` / `node:fs` / `node:child_process` 内置模块
- **会话匹配双条件**（实测踩坑）：仅按文件创建时间匹配，会误抓上一任务遗留的会话文件（token 统计全错）；加上「事件流包含任务描述指纹」后唯一锁定
- **直启真实入口**：`shell:true` 时 `child.pid` 是秒退的 cmd.exe，杀不到真正的 dsh 进程；解析 npm shim 拿到真实 `.js` 入口后用 node 直启，无参数注入风险，杀进程树一击命中
- **GBK 输出解码**：Windows 下 taskkill/netstat 输出是 GBK，乱码时自动切换解码

## English

**dsh-pilot** is a task-queue orchestrator for DeepSeek Harness (dsh). It runs headless tasks sequentially with token-budget guardrails and timeout control, then produces a summary report. It pairs with [dshtop](https://github.com/rosalynthompson32-a11y/dshtop) (the monitor) — dsh-pilot is the scheduler half.

- **Queue** — define tasks in a JSON file; run them all with one command
- **Budget guardrail** — total tokens (input+output+cacheRead+reasoning, cache counted 1:1) and wall-clock minutes per task; the runner watches the session file every 2 s and `taskkill`s the process tree the moment a limit is crossed — no dependency on dsh process state
- **Resume & retry** — status persists in the queue file; re-runs skip finished tasks; `--retry-failed` resets failures
- **Auto cleanup & reports** — optional auto-stop of the dsh web service when all tasks finish; markdown summary with per-task tokens/duration/reason

Requires Node.js ≥ 22.19. Zero npm dependencies.

```bash
npx dsh-pilot run tasks.json      # run the queue
npx dsh-pilot status tasks.json   # live status with token usage
npx dsh-pilot stop tasks.json     # stop current task, keep progress
npx dsh-pilot report tasks.json   # regenerate summary report
```

### Status machine

```
pending → running → done | failed | budget-exceeded | timeout | stopped
```

### Highlights

- Zero dependencies (node built-ins only)
- Session matching by dual conditions: file birth time + prompt fingerprint in the event stream (time alone mismatches leftover sessions from previous tasks — a real bug found in e2e testing)
- Spawns the real dsh entry via node (npm-shim resolved), so `child.pid` IS the dsh process — killing works, and args pass without shell injection risk

## License

MIT
