// chat-answer.test.ts —— 人机协同·智能体提问作答回灌通路验收：
// ① 503：宿主 userQuestions.answer 面缺席（不冒充已回答）；
// ② 400：callId/answers 缺席、题号空；
// ③ 200：答案清洗后落投宿主 answer（sessionId+callId+answers 原样透传）；
// ④ 502：宿主 answer 抛错（如题号不匹配/会话非活体）——错误词形透传；
// ⑤ chatFaces client 面补 answerQuestion（window.__CC.chatFaces.answerQuestion 在册）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createChatAnswerHandler } from '../src/bridges/chatfaces.ts'
import { CONSOLE_CHAT_ANSWER_PATH } from '../src/config.ts'

function fakeReqRes(url: string, method = 'POST', body?: unknown): {
  req: any; res: any
} {
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) { this.headers[k] = v },
    end(b?: unknown) { if (b !== undefined) this.body = String(b); this.done = true },
    body: '', done: false,
  }
  const req: any = {
    url, method, headers: { 'x-fake-auth': '1' } as Record<string, string>,
    body: body === undefined ? undefined : JSON.stringify(body),
  }
  return { req, res }
}

const auth = () => undefined

test('config: 作答路由词形在册', () => {
  assert.equal(CONSOLE_CHAT_ANSWER_PATH, '/core-console/chat-answer')
})

test('503：宿主 answer 面缺席=显式未就绪', async () => {
  const handler = createChatAnswerHandler({ deps: { answer: null }, reject: auth })
  const { req, res } = fakeReqRes('/core-console/chat-answer', 'POST', { sessionId: 's', callId: 'c', answers: [{ id: 'q' }] })
  await handler(req, res)
  assert.equal(res.statusCode, 503)
  assert.match(res.body, /userQuestions\.answer 面未就绪/)
})

test('400：载荷缺席拒绝', async () => {
  const handler = createChatAnswerHandler({ deps: { answer: async () => { throw new Error('不应被调用') } }, reject: auth })
  for (const body of [{ sessionId: '', callId: 'c', answers: [{ id: 'q' }] }, { sessionId: 's', callId: '', answers: [{ id: 'q' }] }, { sessionId: 's', callId: 'c', answers: [] }]) {
    const { req, res } = fakeReqRes('/core-console/chat-answer', 'POST', body)
    await handler(req, res)
    assert.equal(res.statusCode, 400, JSON.stringify(body))
  }
})

test('200：答案清洗后落投宿主 answer', async () => {
  let seen: any = null
  const handler = createChatAnswerHandler({ deps: { answer: async (r) => { seen = r; return true } }, reject: auth })
  const { req, res } = fakeReqRes('/core-console/chat-answer', 'POST', {
    sessionId: 'session-1', callId: 'call-9',
    answers: [{ id: 'q1', selected: ['A', 'B'], custom: '补充' }, { id: 'q2' }],
  })
  await handler(req, res)
  assert.equal(res.statusCode, 200)
  assert.equal(seen.sessionId, 'session-1')
  assert.equal(seen.callId, 'call-9')
  assert.deepEqual(seen.answers, [
    { id: 'q1', selected: ['A', 'B'], custom: '补充' },
    { id: 'q2', selected: [] },
  ])
})

test('502：宿主拒绝=错误词形透传', async () => {
  const handler = createChatAnswerHandler({ deps: { answer: async () => { throw new Error('REPLY_QUEUED') } }, reject: auth })
  const { req, res } = fakeReqRes('/core-console/chat-answer', 'POST', { sessionId: 's', callId: 'c', answers: [{ id: 'q' }] })
  await handler(req, res)
  assert.equal(res.statusCode, 502)
  assert.match(res.body, /REPLY_QUEUED/)
})

test('client 面补 answerQuestion（loadable 词形校验）', async () => {
  const src = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/bridges/chatfaces.ts', import.meta.url), 'utf8'))
  assert.match(src, /f\.answerQuestion = function/, 'CLIENT_JS 必须暴露 answerQuestion')
  assert.match(src, /\/core-console\/chat-answer/)
})
