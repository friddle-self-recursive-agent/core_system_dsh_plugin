// w5drain_notify.ts —— issue #82 宿主/会话优雅关闭前通知桥（纯新增文件，零既有插件文件改动）。
//
// 用途：service 会话命令在退出前（正常退出/SIGTERM/SIGINT/dispose）把**真实退出码 + 完成信号**
// 通知 cored 的 /w5drain/notify 面，并落本地 JSONL 账；cored 重启后 lazy 恢复扫描读同一份事实：
//   - exitCode=0 且无信号且显式 completed=true → 真实完成，恢复面零翻转；
//   - signal=SIGTERM/dispose 或 exitCode≠0 → completed=false，恢复面发「回执缺失」事件。
// 红线：本桥不伪造 ServiceSessionCompleted、不触碰 run 状态；completed 只能由调用方显式声明，
// 且必须同时满足 exitCode=0 + 无信号（disposed 永不冒充 done）。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface W5DrainAnchor {
  workflow: string
  run: number | string
  node: string
  session?: string
}

export interface W5DrainExitFact extends W5DrainAnchor {
  exitCode?: number | null
  signal?: string | null
  completed?: boolean
  reason?: string
  at?: string
}

export interface W5DrainNormalizedFact {
  key: string
  workflow: string
  run: number
  node: string
  session: string
  exitCode: number | null
  signal: string
  completed: boolean
  reason: string
  at: string
}

export interface W5DrainReporterOptions {
  /** cored 排空面通知地址（如 http://127.0.0.1:PORT/w5drain/notify）；空=只落本地账不出站。 */
  notifyUrl?: string
  /** 本地 JSONL 账路径（跨进程幂等；空=只内存去重）。 */
  ledgerPath?: string
  fetchImpl?: typeof fetch
  now?: () => Date
  logger?: (line: string) => void
}

export interface W5DrainReportResult {
  ok: boolean
  key: string
  deduped: boolean
  posted: boolean
  status?: number
  error?: string
  notice: W5DrainNormalizedFact
}

/** 会话账键（与 cored w5drain_ledger.go 的 W5DrainNoticeKey(shutdown,…) 同形）。 */
export function w5drainNoticeKey(anchor: W5DrainAnchor): string {
  const session = String(anchor.session ?? '').trim()
  return `shutdown:${String(anchor.workflow).trim()}:${String(anchor.run).trim()}:${String(anchor.node).trim()}:${session}`
}

/** 归一化+防冒真：completed 仅当显式声明 ∧ exitCode=0 ∧ 无信号；其余一律 false。 */
export function normalizeW5DrainExitFact(raw: W5DrainExitFact, now: Date = new Date()): W5DrainNormalizedFact {
  const workflow = String(raw.workflow ?? '').trim()
  const node = String(raw.node ?? '').trim()
  const run = Number(raw.run)
  if (!workflow || !node || !Number.isInteger(run) || run <= 0) {
    throw new Error(`w5drain 通知三锚不全（需 workflow/run>0/node）：${JSON.stringify(raw)}`)
  }
  const session = String(raw.session ?? '').trim()
  let exitCode: number | null = null
  if (raw.exitCode !== undefined && raw.exitCode !== null) {
    exitCode = Number(raw.exitCode)
    if (!Number.isInteger(exitCode)) throw new Error(`w5drain 退出码非整数：${String(raw.exitCode)}`)
  }
  const signal = String(raw.signal ?? '').trim()
  if (exitCode === null && !signal && !raw.completed) {
    throw new Error('w5drain 通知缺事实载荷（需 exitCode 或 signal 或 completed）')
  }
  const completed = raw.completed === true && exitCode === 0 && signal === ''
  const reason = String(raw.reason ?? '').trim()
  const at = String(raw.at ?? '').trim() || now.toISOString()
  const fact: W5DrainNormalizedFact = { key: '', workflow, run, node, session, exitCode, signal, completed, reason, at }
  fact.key = w5drainNoticeKey(fact)
  return fact
}

/**
 * 优雅关闭通知 reporter：track() 登记在途会话锚；report() 逐条上报真实退出事实；
 * shutdown(signal) 对全部在途会话发「未完成」通知（exitCode=null + signal + completed=false）。
 * 本地账与远端通知都按同一 key 幂等：重复通知不重发、跨进程重开账不重复。
 */
export class W5DrainExitReporter {
  private opts: W5DrainReporterOptions
  private seen: Set<string>
  private tracked: Map<string, W5DrainAnchor>

  constructor(opts: W5DrainReporterOptions = {}) {
    this.opts = opts
    this.seen = new Set<string>()
    this.tracked = new Map<string, W5DrainAnchor>()
    const p = String(opts.ledgerPath ?? '').trim()
    if (p) {
      try {
        if (existsSync(p)) {
          for (const line of readFileSync(p, 'utf8').split('\n')) {
            const s = line.trim()
            if (!s) continue
            const row = JSON.parse(s) as { key?: string }
            if (row?.key) this.seen.add(row.key)
          }
        }
      } catch (e) {
        this.log(`w5drain 本地账读取失败（按内存去重）: ${String((e as Error)?.message ?? e)}`)
      }
    }
  }

  private log(line: string): void {
    if (this.opts.logger) this.opts.logger(`[core-system-diag] ${line}`)
    else console.error('[core-system-diag] %s', line)
  }

  /** 登记一条在途会话锚（同 key 覆盖；后续 shutdown 逐条上报）。 */
  track(anchor: W5DrainAnchor): void {
    const key = w5drainNoticeKey(anchor)
    this.tracked.set(key, { ...anchor, session: String(anchor.session ?? '').trim() })
  }

  untrack(anchor: W5DrainAnchor): void {
    this.tracked.delete(w5drainNoticeKey(anchor))
  }

  trackedAnchors(): W5DrainAnchor[] {
    return Array.from(this.tracked.values())
  }

  /** 上报一次真实退出事实（幂等；POST 失败仍留本地账——恢复面按 shutdown 事实收口，不静默重试风暴）。 */
  async report(fact: W5DrainExitFact): Promise<W5DrainReportResult> {
    const notice = normalizeW5DrainExitFact(fact, (this.opts.now ?? (() => new Date()))())
    if (this.seen.has(notice.key)) {
      return { ok: true, key: notice.key, deduped: true, posted: false, notice }
    }
    const p = String(this.opts.ledgerPath ?? '').trim()
    if (p) {
      try {
        // 二次核对（另一个 reporter 实例刚写入）——跨进程同 key 幂等。
        if (existsSync(p)) {
          for (const line of readFileSync(p, 'utf8').split('\n')) {
            const s = line.trim()
            if (!s) continue
            const row = JSON.parse(s) as { key?: string }
            if (row?.key === notice.key) {
              this.seen.add(notice.key)
              return { ok: true, key: notice.key, deduped: true, posted: false, notice }
            }
          }
        }
        const dir = dirname(p)
        if (dir && dir !== '.') mkdirSync(dir, { recursive: true, mode: 0o700 })
        appendFileSync(p, JSON.stringify(notice) + '\n', { mode: 0o600 })
      } catch (e) {
        this.log(`w5drain 本地账写入失败（仍尝试远端通知）: ${String((e as Error)?.message ?? e)}`)
      }
    }
    this.seen.add(notice.key) // 留账后即去重（远端失败不重试风暴；缺口由恢复面可见）

    const url = String(this.opts.notifyUrl ?? '').trim()
    if (!url) {
      this.log(`w5drain 通知已留账未出站（notifyUrl 缺席）key=${notice.key}`)
      return { ok: true, key: notice.key, deduped: false, posted: false, notice }
    }
    try {
      const fetchImpl = this.opts.fetchImpl ?? fetch
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(notice),
      })
      if (resp.status >= 300) {
        return { ok: false, key: notice.key, deduped: false, posted: true, status: resp.status,
          error: `cored 排空面 HTTP ${resp.status}`, notice }
      }
      return { ok: true, key: notice.key, deduped: false, posted: true, status: resp.status, notice }
    } catch (e) {
      return { ok: false, key: notice.key, deduped: false, posted: false,
        error: String((e as Error)?.message ?? e), notice }
    }
  }

  /** 优雅关闭前通知：所有在途会话一律 completed=false（SIGTERM/dispose 不是 done）。 */
  async shutdown(signal: string): Promise<W5DrainReportResult[]> {
    const anchors = this.trackedAnchors()
    const out: W5DrainReportResult[] = []
    for (const a of anchors) {
      out.push(await this.report({ ...a, exitCode: null, signal, completed: false,
        reason: 'graceful-shutdown-before-dispose' }))
    }
    return out
  }

  /**
   * 注册进程信号处理器（只通知、不 process.exit——退场权归宿主）。
   * 返回卸载函数；未调用本方法=零全局副作用（宿主装配方可自主选择接入时机）。
   */
  install(signals: string[] = ['SIGTERM', 'SIGINT']): () => void {
    const handlers: Array<[string, () => void]> = []
    for (const sig of signals) {
      const h = () => { void this.shutdown(sig) }
      process.once(sig as NodeJS.Signals, h)
      handlers.push([sig, h])
    }
    return () => {
      for (const [sig, h] of handlers) process.removeListener(sig as NodeJS.Signals, h)
    }
  }
}
