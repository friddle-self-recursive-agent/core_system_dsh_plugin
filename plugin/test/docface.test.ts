// test/docface.test.ts —— issue #35 工具调用桥：edit/write 成功→SessionDocEdited 留痕
// + 设计仓草稿回填；非文档/失败调用零留痕；老 cored 404 降级通用面。零部署锚点（假 HTTP 服务）。
// 运行：node --test test/docface.test.ts（Node ≥24 原生 strip-types）。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  isDocFacePath, docEditOf, designRepoOf, sessionInvolved, parseDocEditDedup, mountDocFace,
} from '../src/docface.ts'

type Seen = { path: string; method: string; body: any; headers: http.IncomingHttpHeaders }
function fakeServer(handler?: (u: URL, path: string) => { status: number; body?: unknown }): Promise<{ server: http.Server; url: string; seen: Seen[] }> {
  return new Promise((resolve) => {
    const seen: Seen[] = []
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x')
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        let body: any = null
        try { body = raw ? JSON.parse(raw) : null } catch { body = raw }
        seen.push({ path: u.pathname, method: req.method ?? '', body, headers: req.headers })
        const out = handler ? handler(u, u.pathname) : { status: 200, body: { ok: true } }
        res.writeHead(out.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out.body ?? {}))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      server.unref()
      resolve({ server, url: `http://127.0.0.1:${(server.address() as any).port}`, seen })
    })
  })
}

function fakeCtx() {
  const handlers: Record<string, Function[]> = {}
  const warns: string[] = []
  return {
    handlers, warns,
    on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn) },
    logger: { warn: (fmt: string, ...args: unknown[]) => warns.push(fmt + ' ' + args.join(' ')) },
  }
}

const SID = 'session-8b71065f-4a6b-4e5b-b38d-840ecb608f65'
const CWD = '/home/friddle/Project/agent/clones/core_system_workservice'

function fire(ctx: ReturnType<typeof fakeCtx>, session: any, event: any) {
  for (const fn of ctx.handlers['session/event'] ?? []) fn({}, session, event)
}
async function waitUntil(fn: () => boolean, ms = 3000) {
  const t0 = Date.now()
  while (!fn() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10))
}

test('docface：文档后缀与工具参数归一（edit/write、create、行数摘要）', () => {
  assert.equal(isDocFacePath('core_design/rule/rule.md'), true)
  assert.equal(isDocFacePath('x/foo.metadatainfo'), true)
  assert.equal(isDocFacePath('src/index.ts'), false)
  assert.equal(docEditOf('bash', '{}'), null)
  assert.equal(docEditOf('edit', '{bad json'), null)
  assert.equal(docEditOf('edit', JSON.stringify({ file_path: 'x.ts', new_string: 'a' })), null)
  const edit = docEditOf('edit', JSON.stringify({ file_path: CWD + '/core_design/rule/rule.md', old_string: 'a\nb', new_string: 'a\nb\nc' }))
  assert.ok(edit)
  assert.equal(edit!.action, 'edit')
  assert.equal(edit!.oldLines, 2)
  assert.equal(edit!.newLines, 3)
  assert.match(edit!.summary, /修改 .*rule\.md/)
  const create = docEditOf('write', JSON.stringify({ path: CWD + '/core_design/rule/new.md', content: 'l1\nl2\nl3' }))
  assert.equal(create!.action, 'create')
  assert.equal(create!.newLines, 3)
})

test('docface：设计仓定位（cwd 前缀优先/路径段兜底）+ involved/dedup 解析', () => {
  assert.deepEqual(designRepoOf(CWD + '/core_design/rule/rule.md', CWD), { repo: 'core_design', path: 'rule/rule.md' })
  assert.deepEqual(designRepoOf('/x/core_system_instance/runtime/a.md'), { repo: 'core_system_instance', path: 'runtime/a.md' })
  assert.equal(designRepoOf(CWD + '/src/index.ts', CWD), null)
  assert.equal(sessionInvolved(SID), 'Session/cored/' + SID)
  const parsed = parseDocEditDedup('sessiondoc:' + SID + ':core_design/rule/rule.md:abcd1234:edit:0→12')
  assert.deepEqual(parsed, { repo: 'core_design', path: 'rule/rule.md', hash: 'abcd1234', action: 'edit', delta: '0→12' })
  assert.equal(parseDocEditDedup('garbage'), null)
})

test('docface：成功 edit → 一次留痕写（事件+草稿同拍），失败/非文档零留痕', async () => {
  const { server, url, seen } = await fakeServer()
  const ctx = fakeCtx()
  const handle = mountDocFace(ctx, { bridge: { url }, subject: { id: 'admin', roles: ['admin'] }, fetchImpl: fetch, logger: ctx.logger })
  const session = { id: SID, header: { cwd: CWD } }
  fire(ctx, session, { type: 'tool/call', data: { callId: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: CWD + '/core_design/rule/rule.md', old_string: 'a\nb', new_string: 'a\nb\nc' }) } })
  assert.equal(handle.pendingCount(), 1)
  // harness 真实契约：tool/result.data 无 callId——锚在 message.toolCallId（SessionEventMap）
  fire(ctx, session, { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1' } } })
  await waitUntil(() => seen.length >= 1)
  assert.equal(handle.pendingCount(), 0)
  assert.equal(handle.delivered(), 1)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].path, '/v1/sessions/' + SID + '/doc-edits')
  assert.equal(seen[0].body.repo, 'core_design')
  assert.equal(seen[0].body.path, 'rule/rule.md')
  assert.equal(seen[0].body.tool, 'edit')
  assert.equal(seen[0].body.oldLines, 2)
  assert.equal(seen[0].body.newLines, 3)
  assert.match(seen[0].body.summary, /rule\.md/)
  assert.ok(seen[0].headers['x-core-subject'], '主体由宿主注入（浏览器不携带）')

  // 失败结果与自身失败调用零留痕
  fire(ctx, session, { type: 'tool/call', data: { callId: 'c2', name: 'edit', arguments: JSON.stringify({ file_path: 'x.md', old_string: 'a', new_string: 'b' }) } })
  fire(ctx, session, { type: 'tool/result', data: { callId: 'c2', message: { isError: true }, error: { code: 'E' } } })
  fire(ctx, session, { type: 'tool/call', data: { callId: 'c3', name: 'read', arguments: JSON.stringify({ file_path: 'x.md' }) } })
  fire(ctx, session, { type: 'tool/result', data: { callId: 'c3', message: {} } })
  await waitUntil(() => handle.pendingCount() === 0)
  assert.equal(seen.length, 1, '失败/非文档工具零留痕')
  server.close()
})

test('docface：.metadatainfo 属性调整同类留痕（侧车路径进草稿）', async () => {
  const { server, url, seen } = await fakeServer()
  const ctx = fakeCtx()
  mountDocFace(ctx, { bridge: { url }, fetchImpl: fetch, logger: ctx.logger })
  const session = { id: SID, header: { cwd: CWD } }
  fire(ctx, session, { type: 'tool/call', data: { callId: 'm1', name: 'edit', arguments: JSON.stringify({ file_path: CWD + '/core_design/rule/rule.md.metadatainfo', old_string: 'importance: 40', new_string: 'importance: 45' }) } })
  fire(ctx, session, { type: 'tool/result', data: { message: { toolCallId: 'm1' } } })
  await waitUntil(() => seen.length >= 1)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].body.path, 'rule/rule.md.metadatainfo')
  assert.equal(seen[0].body.repo, 'core_design')
  server.close()
})

test('docface：fs waterfall 恒透传 next()（零行为面变化）', async () => {
  const { server, url } = await fakeServer()
  const ctx = fakeCtx()
  mountDocFace(ctx, { bridge: { url }, fetchImpl: fetch, logger: ctx.logger })
  const marker = { version: 'v1' }
  for (const name of ['fs/edit-intent', 'fs/write-intent']) {
    const fn = ctx.handlers[name]?.[0]
    assert.ok(fn, name + ' 监听器在场')
    assert.equal(await fn({ targetKey: 'k', displayPath: 'x.md' }, {}, async () => marker), marker)
  }
  server.close()
})

test('docface：老 cored 404 → 降级通用事件面+草稿面（诚实标注）', async () => {
  const { server, url, seen } = await fakeServer((_u, path) => (
    path.endsWith('/doc-edits') ? { status: 404, body: { error: 'not found' } } : { status: 200, body: { ok: true } }))
  const ctx = fakeCtx()
  const handle = mountDocFace(ctx, { bridge: { url }, fetchImpl: fetch, logger: ctx.logger })
  const session = { id: SID, header: { cwd: CWD } }
  fire(ctx, session, { type: 'tool/call', data: { callId: 'f1', name: 'write', arguments: JSON.stringify({ file_path: CWD + '/core_design/rule/rule.md', content: 'x\n' }) } })
  fire(ctx, session, { type: 'tool/result', data: { message: { toolCallId: 'f1' } } })
  await waitUntil(() => seen.length >= 3)
  assert.deepEqual(seen.map((x) => x.path), [
    '/v1/sessions/' + SID + '/doc-edits', '/v1/events', '/v1/design-docs/draft',
  ])
  assert.equal(seen[1].body.type, 'SessionDocEdited')
  assert.equal(seen[1].body.involved, sessionInvolved(SID))
  assert.match(seen[1].body.dedupKey, /^sessiondoc:/)
  assert.equal(seen[2].body.planConfirmed, true)
  assert.ok(ctx.warns.some((w) => w.includes('降级通用事件面')), '降级事实如实留日志')
  assert.equal(handle.delivered(), 1)
  server.close()
})
