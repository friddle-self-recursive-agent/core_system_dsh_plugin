// bridges/ctxpack.ts —— issue #37 第一段真装配包的宿主侧消费面（P/plugin/src 独占新文件）。
//
// 两段职责，全部基于宿主既有软出现面，零改 dsh 内核：
//   ① 面板读真包：createConsoleApiHandler 对 GET /v1/sessions/{id}/context 的响应做同源合并——
//      cored ctx37 回环面给出 ContextPack（degraded=false、带 revision），既有 G-14 契约面的
//      session/override/policy/writeGate 原样保留，sessionctx.js 零改动即读到真实装配包。
//   ② 会话真注入：createCtx37PromptDecorator 包 sessionController.prompt——会话首个 prompt 前
//      注入 prefix+delta 背景文本段；后续轮次不重复注入（前缀在会话历史里逐字复用，保 KV Cache）。
//
// 诚实纪律：ctx37 面缺席/fetch 失败/返回 degraded 包 → 一律回退原 G-14 诚实降级面，绝不冒充真包。
import type { CoreSystemBridge } from '../bridge.ts'
import { sendJson, readRequestBody, type HttpReqLike, type HttpResLike } from '../http.ts'

export interface Ctx37Pack {
  apiVersion?: string
  kind?: string
  sessionId?: string
  revision?: number
  degraded?: boolean
  degradedReason?: string
  tagSig?: Array<{ tagType: string; tag: string; tagKey: string; weight: number }>
  tagSigSource?: string
  baseCommands?: Array<{ name: string; kind: string; desc: string }>
  index?: { count: number; version: number; docs: unknown[] }
  shardsHit?: string[]
  deltaSearched?: string[]
  shards?: unknown[]
  chunks?: Array<Record<string, unknown>>
  prefix?: string
  delta?: string
  tokens?: number
  takeBudget?: number
  cacheKey?: string
  provenance?: Record<string, unknown>
}

export type Ctx37Fetch = (input: string, init?: { method?: string; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
  text(): Promise<string>
}>

/** 装配面基址：spawn 路径由 CORED_CTX37_READY 填入 bridge.ctx37Url；attach 路径可显式 env。 */
export function ctx37Base(bridge: { ctx37Url?: string }): string {
  const fromBridge = String(bridge.ctx37Url || '').replace(/\/+$/, '')
  if (fromBridge) return fromBridge
  const env = String(process.env.CORE_SYSTEM_CTX37_ADDR || '').trim()
  if (!env || /:\s*0$/.test(env)) return ''
  return /^https?:\/\//.test(env) ? env.replace(/\/+$/, '') : 'http://' + env
}

/** 真包读取（配额/显式 tags 优先；失败=返回 null 由调用方诚实降级）。 */
export async function fetchCtx37Pack(opts: {
  bridge: { ctx37Url?: string }
  sessionId: string
  q?: string
  tags?: string[]
  budget?: number
  reset?: boolean
  fetchImpl?: Ctx37Fetch
  signal?: AbortSignal
}): Promise<Ctx37Pack | null> {
  const base = ctx37Base(opts.bridge)
  if (!base || !opts.sessionId) return null
  const q = new URLSearchParams({ session: opts.sessionId })
  if (opts.q) q.set('q', opts.q)
  if (opts.tags?.length) q.set('tags', opts.tags.join(','))
  if (opts.budget) q.set('budget', String(opts.budget))
  if (opts.reset) q.set('reset', '1')
  try {
    const res = await (opts.fetchImpl ?? fetch)(base + '/ctx37/pack?' + q.toString(), { signal: opts.signal })
    if (!res.ok) return null
    const pack = (await res.json()) as Ctx37Pack
    if (!pack || pack.degraded !== false || pack.kind !== 'ContextPack') return null
    return pack
  } catch {
    return null // 面缺席/超时/坏载荷=显式无真包，绝不伪造
  }
}

/** 读既有 G-14 契约面的 tagSig/takeBudget（用户面板覆盖优先——真包按同一策略装配）。 */
export async function readCtxPolicy(opts: {
  bridge: { url: string }
  sessionId: string
  fetchImpl?: Ctx37Fetch
  signal?: AbortSignal
}): Promise<{ tags: string[]; budget: number }> {
  const base = String(opts.bridge.url || '').replace(/\/+$/, '')
  if (!base || !opts.sessionId) return { tags: [], budget: 0 }
  try {
    const res = await (opts.fetchImpl ?? fetch)(base + '/v1/sessions/' + encodeURIComponent(opts.sessionId) + '/context', { signal: opts.signal })
    if (!res.ok) return { tags: [], budget: 0 }
    const body = (await res.json()) as { pack?: { tagSig?: unknown; takeBudget?: number; tagSigSource?: string } }
    const rows = Array.isArray(body?.pack?.tagSig) ? body.pack.tagSig : []
    const tags = rows.map((r: any) => String((r && typeof r === 'object' ? r.tagKey : r) || '')).filter(Boolean)
    // 覆盖词形才作为显式 tagSig；derived/none=让装配器从 query 派生（不把派生结果回灌成覆盖）。
    if (body?.pack?.tagSigSource !== 'override') return { tags: [], budget: Number(body?.pack?.takeBudget) || 0 }
    return { tags, budget: Number(body?.pack?.takeBudget) || 0 }
  } catch {
    return { tags: [], budget: 0 }
  }
}

/** 面板载荷同源合并：保留 G-14 全部键，只把 pack/shards 换成真实装配包投影。 */
export function mergeCtx37Payload(base: any, pack: Ctx37Pack | null, source: 'ctx37' | 'fallback'): { payload: any; real: boolean } {
  if (!pack || pack.degraded !== false) return { payload: base, real: false }
  const prev = base && typeof base === 'object' ? base : {}
  const prevPack = prev.pack && typeof prev.pack === 'object' ? prev.pack : {}
  const chunks = (Array.isArray(pack.chunks) ? pack.chunks : []).map((c) => ({
    kind: String(c.kind || ''), scope: String(c.scope || 'global'), name: String(c.name || ''),
    ref: String(c.ref || ''), hash: String(c.hash || ''), why: String(c.why || ''),
    score: Number(c.score) || 0, tokens: Number(c.tokens) || 0,
  }))
  const payload = {
    ...prev,
    pack: {
      takeBudget: Number(pack.takeBudget) || Number(prevPack.takeBudget) || 30000,
      takeBudgetDefault: Number(prevPack.takeBudgetDefault) || 30000,
      tagSig: Array.isArray(pack.tagSig) ? pack.tagSig : [],
      tagSigSource: String(pack.tagSigSource || 'derived'),
      chunks,
      tokens: Number(pack.tokens) || 0,
      degraded: false,
      degradedReason: '',
      revision: Number(pack.revision) || 0,
      prefixRevision: Number(pack.prefixRevision) || 0,
      baseCommands: Array.isArray(pack.baseCommands) ? pack.baseCommands : [],
      index: pack.index || null,
      shardsHit: Array.isArray(pack.shardsHit) ? pack.shardsHit : [],
      deltaSearched: Array.isArray(pack.deltaSearched) ? pack.deltaSearched : [],
      prefixChars: String(pack.prefix || '').length,
      cacheKey: String(pack.cacheKey || ''),
    },
    shards: Array.isArray(pack.shards) ? pack.shards : prev.shards,
    shardsStats: {
      ...(prev.shardsStats && typeof prev.shardsStats === 'object' ? prev.shardsStats : {}),
      packIndexVersion: Number(pack.index?.version) || 0,
    },
    assembly: {
      source: 'ctx37:v1', via: source, revision: Number(pack.revision) || 0,
      prefixRevision: Number(pack.prefixRevision) || 0,
      provenance: pack.provenance || null,
      note: '第一段真实装配包（基础命令+Index+差量 TagCtxShard）；第二段 prefix 逐字复用',
    },
    generatedAt: new Date().toISOString(),
  }
  return { payload, real: true }
}

export type Ctx37Prompt = (req: {
  sessionId: string
  requestId?: string
  mode?: 'queue' | 'steer'
  content: Array<{ type: 'text'; text: string }>
}, signal?: AbortSignal) => Promise<unknown>

/** 第二段真注入装饰器：同会话只注入一次背景前缀；其后轮次零重复（KV prefix 稳定）。 */
export function createCtx37PromptDecorator(opts: {
  bridge: CoreSystemBridge
  fetchImpl?: Ctx37Fetch
  logger?: { warn?: (fmt: string, ...args: any[]) => void }
}): (base: Ctx37Prompt) => Ctx37Prompt {
  const injected = new Map<string, number>()
  return (base: Ctx37Prompt): Ctx37Prompt => async (req, signal) => {
    const sid = String(req?.sessionId || '').trim()
    if (!sid || injected.has(sid) || !Array.isArray(req?.content)) return base(req, signal)
    const text = req.content.map((p) => String(p?.text || '')).join('\n')
    try {
      const policy = await readCtxPolicy({ bridge: opts.bridge, sessionId: sid, fetchImpl: opts.fetchImpl, signal })
      const pack = await fetchCtx37Pack({
        bridge: opts.bridge, sessionId: sid, q: text || sid,
        tags: policy.tags, budget: policy.budget, fetchImpl: opts.fetchImpl, signal,
      })
      if (!pack) return base(req, signal) // 装配面缺席=原样投递（诚实不冒充注入）
      const intro = [
        '【系统装配背景·ContextPack rev=' + String(pack.revision || 0) + '】',
        String(pack.prefix || '').trim(),
        String(pack.delta || '').trim(),
        '（只读背景；本会话只做文档预更新，不执行写操作。）',
      ].filter(Boolean).join('\n')
      injected.set(sid, Number(pack.revision) || 0)
      return base({ ...req, content: [{ type: 'text', text: intro }, ...req.content] }, signal)
    } catch (e) {
      opts.logger?.warn?.('core-system: ctx37 首轮背景注入失败（原样投递）: %s', String((e as Error)?.message ?? e))
      return base(req, signal)
    }
  }
}

/** 第三段 partial 回灌候选（可见但不自动 apply；写权威仍走 draft→apply 人审闸）。 */
export async function postCtx37Recap(opts: {
  bridge: CoreSystemBridge
  sessionId: string
  summary: string
  attrs?: unknown[]
  trigger?: string
  fetchImpl?: Ctx37Fetch
}): Promise<boolean> {
  const base = ctx37Base(opts.bridge)
  if (!base || !opts.sessionId || !opts.summary) return false
  try {
    const res = await (opts.fetchImpl ?? fetch)(base + '/ctx37/recap', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: opts.sessionId, summary: opts.summary,
        attrs: opts.attrs || [], trigger: opts.trigger || 'chat-close',
      }),
    })
    return !!res.ok
  } catch {
    return false
  }
}

/** 宿主侧第三段候选回灌路由（partial：候选可见，写权威仍走 draft→apply 人审闸）。 */
export function createCtx37RecapHandler(opts: {
  bridge: CoreSystemBridge
  reject?: (req: { headers: unknown }) => 401 | 403 | undefined
  fetchImpl?: Ctx37Fetch
}) {
  return async function ctx37RecapHandler(req: HttpReqLike, res: HttpResLike): Promise<void> {
    if (opts.reject) {
      const status = opts.reject({ headers: req.headers })
      if (status !== undefined) { res.statusCode = status; res.end(); return }
    }
    if ((req.method ?? 'POST') !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'POST')
      res.end()
      return
    }
    let body: { sessionId?: unknown; summary?: unknown; attrs?: unknown; trigger?: unknown }
    try {
      body = JSON.parse((await readRequestBody(req)) || '{}')
    } catch {
      sendJson(res, 400, { error: '请求体不可解析（需 JSON 对象）' })
      return
    }
    const sessionId = String(body.sessionId || '').trim()
    const summary = String(body.summary || '').trim()
    if (!sessionId || !summary) {
      sendJson(res, 400, { error: 'sessionId 与 summary 必填' })
      return
    }
    const ok = await postCtx37Recap({
      bridge: opts.bridge, sessionId, summary,
      attrs: Array.isArray(body.attrs) ? body.attrs : [],
      trigger: String(body.trigger || 'chat-close'),
      fetchImpl: opts.fetchImpl,
    })
    if (!ok) {
      sendJson(res, 503, { error: 'ctx37 装配面缺席（候选未落账——不冒充回整完成）' })
      return
    }
    sendJson(res, 200, { ok: true, sessionId, applied: false, note: '属性回整候选已可见；权威写入仍走 draft→apply 人审闸' })
  }
}
