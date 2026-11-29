// src/docface.ts —— 会话文档修改留痕桥（issue #35 [docface]）。
// 痛点：dsh edit/write 直改 git 工作树，docsRoot 零回写、事件流零留痕、会话详情页零可见。
// 本桥只做「观测 + 宿主侧注入」，零工具替换零写权限扩张：
//   1. fs/edit-intent / fs/write-intent（waterfall）：透传 next() 不改语义，仅记住 displayPath 兜底；
//   2. session/event（emit）：tool/call 记下 edit/write 的路径与 old/new，tool/result 成功才留痕；
//   3. POST /v1/sessions/<id>/doc-edits（cored 写面门控）：一次请求同时落 SessionDocEdited 事件
//      + 设计仓 DesignDoc 草稿（inbox DocReview 待批；Apply 前 docsRoot 零变更）。
// 失败=warn 不阻断宿主（工具调用已完成，留痕是事后审计面）；老 cored 无该路由（404）=降级
// 通用面 POST /v1/events + /v1/design-docs/draft（source=human，诚实标注降级）。
import { createHash } from 'node:crypto'
import type { FetchLike, ApplySubject } from './http.ts'

/** 宿主会话事件最小形状（cordis session/event：Scoped<Session>, session, event）。 */
interface ToolCall { callId: string; name: string; arguments: string }
interface PendingEdit {
  sessionId: string
  name: string
  path: string
  content: string
  oldLines: number
  newLines: number
  action: 'edit' | 'create'
  summary: string
}

/** 工具名判据（dsh edit/write 工具族；别名兜底——非文档工具零留痕）。 */
export const DOCFACE_TOOLS = new Set(['edit', 'write', 'str_replace_editor', 'write_file', 'edit_file'])

/** 文档后缀判据（与 Go isSessionDocPath 同词形；.metadatainfo=属性调整侧车）。 */
export function isDocFacePath(path: string): boolean {
  return /\.md$/.test(path) || /\.metadatainfo$/.test(path)
}

/** 工具参数 → 文档编辑事实（null=非文档工具/路径缺席/无内容——零留痕）。 */
export function docEditOf(name: string, argsJson: string): Omit<PendingEdit, 'sessionId'> | null {
  if (!DOCFACE_TOOLS.has(name)) return null
  let args: Record<string, unknown>
  try { args = JSON.parse(argsJson || '{}') as Record<string, unknown> } catch { return null }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  const raw = args.file_path ?? args.filePath ?? args.path ?? args.target_file ?? args.target
  if (typeof raw !== 'string' || !isDocFacePath(raw)) return null
  const newRaw = args.new_string ?? args.new_text ?? args.content ?? args.text ?? args.newContent
  const oldRaw = args.old_string ?? args.old_text ?? args.oldContent
  if (typeof newRaw !== 'string') return null
  const lineCount = (s: string) => (s === '' ? 0 : s.split('\n').length)
  const oldLines = typeof oldRaw === 'string' ? lineCount(oldRaw) : 0
  const newLines = lineCount(newRaw)
  const action: 'edit' | 'create' = oldLines > 0 ? 'edit' : 'create'
  const summary = name === 'write' || name === 'write_file'
    ? `${action === 'create' ? '新增' : '重写'} ${raw}（${newLines} 行）`
    : `修改 ${raw}（原 ${oldLines} 行 → 现 ${newLines} 行）`
  return { name, path: raw, content: newRaw, oldLines, newLines, action, summary }
}

/** 绝对路径 → 设计仓键（repo=docrepo 注册名；cwd 前缀优先，路径段兜底；非设计仓=null）。 */
export function designRepoOf(path: string, cwd?: string): { repo: string; path: string } | null {
  const norm = String(path || '').replace(/\\/g, '/')
  const repos = ['core_design', 'core_system_instance']
  if (cwd) {
    const base = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '')
    for (const repo of repos) {
      const root = base.includes('/' + repo + '/') ? base.slice(0, base.indexOf('/' + repo + '/') + repo.length + 1) : ''
      if (!root) continue
      if (norm.startsWith(root + '/')) return { repo, path: norm.slice(root.length + 1) }
    }
  }
  for (const repo of repos) {
    const m = new RegExp('(^|/)' + repo + '/(.+)$').exec(norm)
    if (m) return { repo, path: m[2] }
  }
  return null
}

/** 事件载荷的 involved（与 Go sessionliveness.SessionScope / eventscope 同词形）。 */
export function sessionInvolved(sessionId: string): string {
  return 'Session/cored/' + sessionId
}

/** dedupKey 解析（读面现读归档行的键——UI 用它显示文件路径与变更摘要）。 */
export function parseDocEditDedup(key: string): { repo: string; path: string; hash: string; action: string; delta: string } | null {
  const m = /^sessiondoc:[^:]+:([^:]+):([0-9a-f]{8}):(edit|create):(-?\d+→\d+)$/.exec(String(key || ''))
  if (!m) return null
  const at = m[1].indexOf('/')
  return {
    repo: at > 0 ? m[1].slice(0, at) : 'workspace',
    path: at > 0 ? m[1].slice(at + 1) : m[1],
    hash: m[2], action: m[3], delta: m[4],
  }
}

export interface DocFaceOptions {
  bridge: { url: string }
  subject?: ApplySubject
  fetchImpl?: FetchLike
  /** cored 无专用留痕路由（404）时降级通用面；缺省 true。 */
  fallback?: boolean
  logger?: { warn?: (fmt: string, ...args: unknown[]) => void }
}

export interface DocFaceHandle {
  /** 当前在途编辑数（测试可观测；成功留痕后递减）。 */
  pendingCount: () => number
  /** 已成功投递的留痕数（含降级路径）。 */
  delivered: () => number
}

function subjectHeaders(subject: ApplySubject | undefined): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' }
  if (subject) h['X-Core-Subject'] = JSON.stringify(subject)
  return h
}

/**
 * 挂载会话文档留痕面。ctx.on 缺席（非 cordis 宿主/旧构建）=零行为面变化；
 * 监听器永不抛错（session/event 是 post-commit fire-and-forget，fs waterfall 抛错会 fail 工具调用）。
 */
export function mountDocFace(ctx: any, opts: DocFaceOptions): DocFaceHandle {
  const fetchImpl = opts.fetchImpl ?? fetch
  const pending = new Map<string, PendingEdit>()
  let delivered = 0
  let lastTarget = ''
  if (typeof ctx?.on !== 'function' || !opts.bridge?.url) {
    return { pendingCount: () => pending.size, delivered: () => delivered }
  }
  const post = async (sessionId: string, edit: PendingEdit, cwd: string) => {
    const repo = designRepoOf(edit.path, cwd)
    const base = opts.bridge.url.replace(/\/+$/, '')
    const body = {
      repo: repo ? repo.repo : '', path: repo ? repo.path : edit.path,
      tool: edit.name, action: edit.action, content: edit.content,
      summary: edit.summary, oldLines: edit.oldLines, newLines: edit.newLines,
    }
    try {
      let res = await fetchImpl(base + '/v1/sessions/' + encodeURIComponent(sessionId) + '/doc-edits', {
        method: 'POST', headers: subjectHeaders(opts.subject), body: JSON.stringify(body),
      })
      if (res?.status === 404 && opts.fallback !== false) {
        // 老 cored：退回通用注入面（source 由服务侧判定 human——降级事实如实留日志）。
        const digest8 = createHash('sha256').update(edit.content).digest('hex').slice(0, 8)
        const fallbackKey = 'sessiondoc:' + sessionId + ':' +
          (repo ? repo.repo + '/' + repo.path : 'workspace/' + edit.path) +
          ':' + digest8 + ':' + edit.action + ':' + edit.oldLines + '→' + edit.newLines
        const fallbackBody = {
          type: 'SessionDocEdited', involved: sessionInvolved(sessionId),
          dedupKey: fallbackKey,
          data: { origin: 'docface-fallback', tool: edit.name, ...body },
        }
        res = await fetchImpl(base + '/v1/events', {
          method: 'POST', headers: subjectHeaders(opts.subject), body: JSON.stringify(fallbackBody),
        })
        if (repo) {
          await fetchImpl(base + '/v1/design-docs/draft', {
            method: 'POST', headers: subjectHeaders(opts.subject),
            body: JSON.stringify({ ...body, sessionId, planConfirmed: true,
              fieldManager: 'session:docface:' + sessionId }),
          })
        }
        opts.logger?.warn?.('[docface] 专用留痕面缺席（404）——已降级通用事件面（source=human）')
      }
      if (!res?.ok) {
        opts.logger?.warn?.('[docface] 留痕投递失败 %s: %s', sessionId, String(res?.status ?? '传输失败'))
        return
      }
      delivered++
    } catch (e) {
      opts.logger?.warn?.('[docface] 留痕投递异常 %s: %s', sessionId, String((e as Error)?.message ?? e))
    }
  }

  // fs waterfall：零语义变化（恒透传 next()；首监听器返回的 guard 决定实际写入）。
  // 仅记住 displayPath——tool/call 参数路径是绝对路径但工作区已从 cwd 切走的兜底。
  ctx.on('fs/edit-intent', async (_target: any, _actor: any, next: () => any) => {
    try { lastTarget = String(_target?.displayPath || '') } catch {}
    return await next()
  })
  ctx.on('fs/write-intent', async (_target: any, _actor: any, next: () => any) => {
    try { lastTarget = String(_target?.displayPath || '') } catch {}
    return await next()
  })

  ctx.on('session/event', function onSessionDocEvent(_scope: any, session: any, event: any) {
    try {
      const sid = String(session?.id ?? _scope?.session?.id ?? '')
      const type = String(event?.type ?? '')
      const data = event?.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
      if (type === 'tool/call') {
        const name = String(data.name ?? '')
        const callId = String(data.callId ?? '')
        if (!callId || !DOCFACE_TOOLS.has(name)) return
        const fact = docEditOf(name, String(data.arguments ?? ''))
        if (!fact) return
        pending.set(callId, { ...fact, sessionId: sid })
        return
      }
      if (type !== 'tool/result') return
      const callId = String(data.callId ?? (data.message as { toolCallId?: string } | undefined)?.toolCallId ?? '')
      const edit = pending.get(callId)
      if (!edit) return
      pending.delete(callId)
      const message = data.message as { isError?: boolean } | undefined
      const error = data.error as { name?: string; code?: string } | undefined
      if (message?.isError === true || error) return // 失败调用零留痕（只记成功事实）
      if (!edit.sessionId || !sid) return // 会话锚缺席=不编造 involved
      if (!edit.path && lastTarget) edit.path = lastTarget
      const cwd = String(session?.header?.cwd ?? '')
      void post(edit.sessionId, edit, cwd)
    } catch {
      // 观测面失败绝不阻断会话（post-commit fire-and-forget 纪律）
    }
  })
  return { pendingCount: () => pending.size, delivered: () => delivered }
}

export default mountDocFace
