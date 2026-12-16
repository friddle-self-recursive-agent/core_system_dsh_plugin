// bridges/chatfaces.ts —— 控制台对话通路（2026-11-26 用户裁决：入口永远一个对话框可选
// session；目标是找文档/更新文档）。实现面：
//   POST /core-console/chat-send {sessionId, text, mode} → sessionController.prompt(queue|steer)
//   POST /core-console/chat-stop {sessionId}             → sessionController.cancel（C-02 停止）
//   GET  /core-console/chatfaces.js → 页面端引导（window.__CC.chatFaces send/stop 落此通路）
// 红线：prompt 是 selfheal 桥同款受信通路（宿主判定面不重复校验 subject——栅栏与 cookie
// 门牌已是前置闸）；send 受理=queue|steer 如实落投，回执 requestId+mode 供对话线程锚定；
// 宿主缺席=503 显式缺席（绝不冒充送达/停止）。
import { sendJson, readRequestBody, type HttpReqLike, type HttpResLike } from '../http.ts'

export interface ChatFacesDeps {
  prompt: ((req: { sessionId: string; requestId: string; mode: 'queue' | 'steer'; content: { type: 'text'; text: string }[] }) => Promise<unknown>) | null
}

/** 作答依赖（人机协同·智能体提问）：宿主 userQuestions.answer(agent,callId,{answers}) 真通路。
 * 缺席=503 显式错误，绝不把「普通消息发送」冒充已作答。 */
export interface ChatAnswerDeps {
  answer: ((req: { sessionId: string; callId: string; answers: { id: string; selected?: string[]; custom?: string }[] }) => Promise<unknown>) | null
}

/** 作答回灌处理器：校验载荷 → 宿主 userQuestions.answer → 如实回执。
 * 宿主未注入=503；答案空/题号缺=400；宿主拒绝（题号不匹配/已答/会话非活体）=502 带原因。 */
export function createChatAnswerHandler(opts: {
  deps: ChatAnswerDeps
  reject?: (req: { headers: unknown }) => 401 | 403 | undefined
}) {
  return async function chatAnswerHandler(req: HttpReqLike, res: HttpResLike): Promise<void> {
    if (!opts.reject) { res.statusCode = 401; res.end(); return }
    const rejection = opts.reject({ headers: req.headers })
    if (rejection !== undefined) { res.statusCode = rejection; res.end(); return }
    if ((req.method ?? 'POST') !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'POST')
      res.end()
      return
    }
    if (typeof opts.deps.answer !== 'function') {
      sendJson(res, 503, { error: '宿主 userQuestions.answer 面未就绪——作答未落投（不冒充已回答）' })
      return
    }
    let body: { sessionId?: unknown; callId?: unknown; answers?: unknown }
    try {
      body = JSON.parse((await readRequestBody(req)) || '{}')
    } catch {
      sendJson(res, 400, { error: '答案请求体不是合法 JSON' })
      return
    }
    const sessionId = String(body.sessionId || '').trim()
    const callId = String(body.callId || '').trim()
    const answers = Array.isArray(body.answers) ? body.answers : []
    if (!sessionId || !callId || !answers.length) {
      sendJson(res, 400, { error: 'sessionId、callId 与 answers 均必填' })
      return
    }
    const clean = answers.map((a: any) => ({
      id: String(a?.id || '').trim(),
      selected: Array.isArray(a?.selected) ? a.selected.map((x: unknown) => String(x)) : [],
      ...(a?.custom ? { custom: String(a.custom) } : {}),
    }))
    if (clean.some((a: { id: string }) => !a.id) || clean.length > 50) {
      sendJson(res, 400, { error: '答案题号必填且单次不超过 50 题' })
      return
    }
    try {
      await opts.deps.answer({ sessionId, callId, answers: clean })
      sendJson(res, 200, { ok: true, sessionId, callId })
    } catch (e) {
      sendJson(res, 502, { error: '作答回灌失败: ' + String((e as Error)?.message ?? e) })
    }
  }
}

const CLIENT_JS = `/* chatfaces.js —— 控制台对话通路页面端（window.__CC.chatFaces → 自有对话面数据面）。
 * send=queue/steer 双词形落投（受理词形由调用侧按 state 如实选）；stop=cancel 真通路
 * （会话控制器 cancel 面——面缺席=503 显式缺席）；sessions/transcript/state/create=宿主转录桥。 */
(function () {
  var f = (window.__CC = window.__CC || {}).chatFaces = (window.__CC.chatFaces || {});
  function call(path, opts) {
    return fetch(path, Object.assign({ credentials: 'same-origin' }, opts || {}))
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, data: j }; }); });
  }
  f.send = function (sessionId, text, mode) {
    return call('/core-console/chat-send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: String(sessionId || ''), text: String(text || ''), mode: mode === 'steer' ? 'steer' : 'queue' }),
    });
  };
  f.stop = function (sessionId) {
    return call('/core-console/chat-stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: String(sessionId || '') }),
    });
  };
  /* 图片上传（2026-11-27）：文件 → base64 data url → POST chat-upload → {url}。
   * 发送端把 url 以 ![image](url) 附在文本里，agent prompt 契约保持 text-only。 */
  f.uploadImage = function (file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onerror = function () { reject(new Error('图片读取失败')); };
      r.onload = function () {
        call('/core-console/chat-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image: String(r.result || ''), mime: String(file.type || ''), name: String(file.name || '') }),
        }).then(function (res) {
          if (res.status === 200 && res.data && res.data.ok) resolve(res.data.url);
          else reject(new Error((res.data && res.data.error) || ('上传失败 HTTP ' + res.status)));
        }, reject);
      };
      r.readAsDataURL(file);
    });
  };
  f.sessions = function () { return call('/core-console/chat-sessions'); };
  f.transcript = function (sessionId, max, beforeSeq) {
    var q = '?sessionId=' + encodeURIComponent(String(sessionId || ''));
    if (max) q += '&max=' + Number(max);
    if (beforeSeq) q += '&beforeSeq=' + Number(beforeSeq);
    return call('/core-console/chat-transcript' + q);
  };
  f.state = function (sessionId) {
    return call('/core-console/chat-state?sessionId=' + encodeURIComponent(String(sessionId || '')));
  };
  /* 人机协同·智能体提问作答：宿主 userQuestions.answer 真通路（按 callId 回灌 structured
   * answer，宿主 steer 让会话继续）。宿主面缺席=503 显式错误，不冒充已作答。 */
  f.answerQuestion = function (sessionId, callId, answers) {
    return call('/core-console/chat-answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: String(sessionId || ''), callId: String(callId || ''), answers: answers || [] }),
    });
  };
  f.create = function () {
    return call('/core-console/chat-create', { method: 'POST' });
  };
  f.available = true;
})();
`

/** 页面端引导脚本（无状态常量——no-store 防陈旧）。 */
export function createChatFacesClientHandler(opts: {
  reject?: (req: { headers: unknown }) => 401 | 403 | undefined
}) {
  return function chatFacesClientHandler(req: HttpReqLike, res: HttpResLike): void {
    if (!opts.reject) { res.statusCode = 401; res.end(); return }
    const rejection = opts.reject({ headers: req.headers })
    if (rejection !== undefined) { res.statusCode = rejection; res.end(); return }
    res.statusCode = 200
    res.setHeader('content-type', 'application/javascript; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(CLIENT_JS)
  }
}

/** 发送通路：sessionController.prompt(queue|steer)——受理回执 requestId+mode；缺席/失败=显式错误词形。
 * mode 语义（C 批 C-01）：queue=排队受理（空闲/收尾投递）、steer=立即注入运行中会话——
 * 两者都是宿主真通路受理词形，由调用侧按 state 如实选，桥不改判（state 判别是 UI 的事）。 */
export function createChatSendHandler(opts: {
  deps: ChatFacesDeps
  reject?: (req: { headers: unknown }) => 401 | 403 | undefined
}) {
  return async function chatSendHandler(req: HttpReqLike, res: HttpResLike): Promise<void> {
    if (!opts.reject) { res.statusCode = 401; res.end(); return }
    const rejection = opts.reject({ headers: req.headers })
    if (rejection !== undefined) { res.statusCode = rejection; res.end(); return }
    if ((req.method ?? 'POST') !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'POST')
      res.end()
      return
    }
    if (!opts.deps.prompt) {
      sendJson(res, 503, { error: '宿主 prompt 面未就绪（sessionController 缺席——绝不冒充送达）' })
      return
    }
    let body: { sessionId?: unknown; text?: unknown; mode?: unknown }
    try {
      body = JSON.parse((await readRequestBody(req)) || '{}')
    } catch {
      sendJson(res, 400, { error: '请求体不可解析（需 JSON 对象）' })
      return
    }
    const sessionId = String(body.sessionId || '').trim()
    const text = String(body.text || '').trim()
    const mode = body.mode === 'steer' ? 'steer' as const : 'queue' as const
    if (!sessionId || !text) {
      sendJson(res, 400, { error: 'sessionId 与 text 均必填' })
      return
    }
    if (sessionId.length > 200 || text.length > 20000) {
      sendJson(res, 413, { error: '载荷超限（sessionId≤200 text≤20000）' })
      return
    }
    const requestId = 'cc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    try {
      await opts.deps.prompt({
        sessionId,
        requestId,
        mode,
        content: [{ type: 'text', text }],
      })
      sendJson(res, 200, { ok: true, sessionId, requestId, mode })
    } catch (e) {
      sendJson(res, 502, { error: 'prompt 落投失败: ' + String((e as Error)?.message ?? e) })
    }
  }
}

/** 停止通路（C-02）：sessionController.cancel({sessionId})——运行中回合打断真通路；
 * 面缺席=503 显式缺席不冒充（sessionController 注入缺 cancel 面=未装配词形）。 */
export function createChatStopHandler(opts: {
  deps: ChatFacesDeps & { cancel?: ((req: { sessionId: string }) => unknown) | null }
  reject?: (req: { headers: unknown }) => 401 | 403 | undefined
}) {
  return async function chatStopHandler(req: HttpReqLike, res: HttpResLike): Promise<void> {
    if (!opts.reject) { res.statusCode = 401; res.end(); return }
    const rejection = opts.reject({ headers: req.headers })
    if (rejection !== undefined) { res.statusCode = rejection; res.end(); return }
    if ((req.method ?? 'POST') !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'POST')
      res.end()
      return
    }
    const cancel = opts.deps.cancel
    if (typeof cancel !== 'function') {
      sendJson(res, 503, { error: '宿主 cancel 面未就绪（sessionController.cancel 缺席——不冒充停止）' })
      return
    }
    let body: { sessionId?: unknown }
    try {
      body = JSON.parse((await readRequestBody(req)) || '{}')
    } catch {
      sendJson(res, 400, { error: '请求体不可解析（需 JSON 对象）' })
      return
    }
    const sessionId = String(body.sessionId || '').trim()
    if (!sessionId) {
      sendJson(res, 400, { error: 'sessionId 必填' })
      return
    }
    if (sessionId.length > 200) {
      sendJson(res, 413, { error: '载荷超限（sessionId≤200）' })
      return
    }
    try {
      await cancel({ sessionId })
      sendJson(res, 200, { ok: true, sessionId })
    } catch (e) {
      sendJson(res, 502, { error: 'cancel 落投失败: ' + String((e as Error)?.message ?? e) })
    }
  }
}
