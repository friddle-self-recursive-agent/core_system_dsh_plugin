// w5drain_notify.test.ts —— issue #82 优雅关闭前通知桥单测：
// 真实退出码+完成信号随载荷；disposed/SIGTERM 永不冒充 completed；本地账+远端双幂等。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  W5DrainExitReporter,
  normalizeW5DrainExitFact,
  w5drainNoticeKey,
  type W5DrainAnchor,
  type W5DrainNormalizedFact,
} from '../src/bridges/w5drain_notify.ts'

const anchor: W5DrainAnchor = {
  workflow: 'core-system-developer-loop', run: 253, node: 'developer-system',
  session: 'session-01874a3f',
}

function fakeFetch(sink: Array<{ url: string; body: W5DrainNormalizedFact }>, status = 201) {
  return (async (url: string, init: any) => {
    sink.push({ url: String(url), body: JSON.parse(String(init.body)) as W5DrainNormalizedFact })
    return { status } as Response
  }) as any
}

function tempLedger(): string {
  const p = join(tmpdir(), `w5drain-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`)
  rmSync(p, { force: true })
  return p
}

test('归一化：completed 仅 exitCode=0 且无信号且显式声明；SIGTERM/dispose 恒 false', () => {
  const done = normalizeW5DrainExitFact({ ...anchor, exitCode: 0, completed: true })
  assert.equal(done.completed, true, '真实自然退出+显式完成=completed')
  assert.equal(done.exitCode, 0)

  const term = normalizeW5DrainExitFact({ ...anchor, exitCode: 0, signal: 'SIGTERM', completed: true })
  assert.equal(term.completed, false, '带 SIGTERM 的假完成必须降为未完成')
  assert.equal(term.signal, 'SIGTERM')

  const disposed = normalizeW5DrainExitFact({ ...anchor, signal: 'disposed' })
  assert.equal(disposed.completed, false)
  assert.equal(disposed.exitCode, null, '宿主 dispose 无真实退出码——不猜 0')

  assert.throws(() => normalizeW5DrainExitFact({ ...anchor, run: 0, exitCode: 0 }), /三锚不全/)
  assert.throws(() => normalizeW5DrainExitFact({ workflow: 'wf', node: 'n', run: 1 }), /缺事实载荷/)
  assert.equal(w5drainNoticeKey(anchor), `shutdown:${anchor.workflow}:253:${anchor.node}:${anchor.session}`)
})

test('report：退出码+完成信号随载荷 POST；同 key 重复=幂等；本地账跨实例续接', async () => {
  const p = tempLedger()
  const sink: Array<{ url: string; body: W5DrainNormalizedFact }> = []
  try {
    const r = new W5DrainExitReporter({
      notifyUrl: 'http://127.0.0.1:9/w5drain/notify',
      ledgerPath: p, fetchImpl: fakeFetch(sink), logger: () => {},
    })
    const first = await r.report({ ...anchor, exitCode: 0, completed: true, reason: 'natural-exit' })
    assert.equal(first.ok, true)
    assert.equal(first.posted, true)
    assert.equal(first.deduped, false)
    assert.equal(sink.length, 1)
    assert.equal(sink[0].body.exitCode, 0, '真实退出码随载荷')
    assert.equal(sink[0].body.completed, true)

    const second = await r.report({ ...anchor, exitCode: 0, completed: true })
    assert.equal(second.deduped, true)
    assert.equal(sink.length, 1, '同 key 不重发')

    assert.equal(existsSync(p), true, '本地留痕账落盘')
    const lines = readFileSync(p, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1, '账本按 key 幂等（一行）')

    // 新实例（模拟宿主重启）读同账——同 key 仍幂等。
    const r2 = new W5DrainExitReporter({
      notifyUrl: 'http://127.0.0.1:9/w5drain/notify',
      ledgerPath: p, fetchImpl: fakeFetch(sink), logger: () => {},
    })
    const third = await r2.report({ ...anchor, exitCode: 0, completed: true })
    assert.equal(third.deduped, true, '跨进程重开账仍幂等')
    assert.equal(sink.length, 1)
  } finally {
    rmSync(p, { force: true })
  }
})

test('shutdown：全部在途会话发未完成通知（signal 在、exitCode 空、completed=false）', async () => {
  const p = tempLedger()
  const sink: Array<{ url: string; body: W5DrainNormalizedFact }> = []
  try {
    const r = new W5DrainExitReporter({
      notifyUrl: 'http://127.0.0.1:9/w5drain/notify',
      ledgerPath: p, fetchImpl: fakeFetch(sink), logger: () => {},
    })
    r.track(anchor)
    r.track({ ...anchor, run: 254, node: 'acceptance', session: 'session-99172030' })
    assert.equal(r.trackedAnchors().length, 2)
    const out = await r.shutdown('SIGTERM')
    assert.equal(out.length, 2)
    for (const o of out) {
      assert.equal(o.ok, true)
      assert.equal(o.notice.signal, 'SIGTERM')
      assert.equal(o.notice.exitCode, null, 'SIGTERM 打断无真实退出码')
      assert.equal(o.notice.completed, false, 'disposed 不冒充完成')
    }
    assert.equal(sink.length, 2)
    // 重复 shutdown 幂等（信号处理可能被多次触发）。
    const again = await r.shutdown('SIGTERM')
    assert.equal(again.every((x) => x.deduped), true)
    assert.equal(sink.length, 2)
  } finally {
    rmSync(p, { force: true })
  }
})

test('优雅降级：notifyUrl 缺席只留账；远端失败留账不重试风暴', async () => {
  const p = tempLedger()
  try {
    const offline = new W5DrainExitReporter({ ledgerPath: p, logger: () => {} })
    const r1 = await offline.report({ ...anchor, signal: 'disposed', reason: 'host-restart' })
    assert.equal(r1.ok, true)
    assert.equal(r1.posted, false, '无 URL=只留本地账，缺口由 cored 恢复扫描可见')

    const p2 = tempLedger()
    const failing = new W5DrainExitReporter({
      ledgerPath: p2, notifyUrl: 'http://127.0.0.1:9/w5drain/notify',
      fetchImpl: (async () => { throw new Error('ECONNREFUSED') }) as any, logger: () => {},
    })
    const r2 = await failing.report({ ...anchor, run: 262, signal: 'SIGINT' })
    assert.equal(r2.ok, false)
    assert.equal(r2.posted, false)
    assert.match(String(r2.error), /ECONNREFUSED/)
    const r3 = await failing.report({ ...anchor, run: 262, signal: 'SIGINT' })
    assert.equal(r3.deduped, true, '远端失败也留账——不重试风暴')
    rmSync(p2, { force: true })
  } finally {
    rmSync(p, { force: true })
  }
})
