// 上游用真实 HTTP + axios 流，覆盖“错误正文读完后还能继续转发”
const http = require('http')
const axios = jest.requireActual('axios')
jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn() }))
const { sendWithEncryptedReasoningRetry } = require('../src/utils/encryptedReasoningRetry')

const invalid = JSON.stringify({ error: { code: 'invalid_encrypted_content', message: 'x' } })
let server
let bodies
let reply

beforeEach(async () => {
  bodies = []
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      const [status, text] = reply(bodies[bodies.length - 1])
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(text)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
})
afterEach(() => new Promise((r) => server.close(r)))

const reasoning = (c) => ({ type: 'reasoning', id: `rs_${c}`, summary: [], encrypted_content: c })
const user = { type: 'message', role: 'user', content: 'hi' }
const call = { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'sh', arguments: '{}' }
const output = { type: 'function_call_output', call_id: 'c1', output: 'ok' }

async function run(accountId, input, { stream = true, res = {} } = {}) {
  const req = { body: { model: 'm', input }, aborted: false }
  const response = await sendWithEncryptedReasoningRetry(req, res, accountId, () =>
    axios.post(`http://127.0.0.1:${server.address().port}`, req.body, {
      proxy: false,
      validateStatus: () => true,
      responseType: stream ? 'stream' : 'json'
    })
  )
  let text = response.data
  if (stream) {
    text = ''
    for await (const c of response.data) {
      text += c
    }
  }
  return { status: response.status, text }
}

const rejectForeign = (body) =>
  body.input.some((i) => i.encrypted_content?.startsWith('foreign')) ? [400, invalid] : [200, 'ok']

test.each([true, false])('去掉思考后重发成功，对话和工具记录保留（stream=%s）', async (stream) => {
  reply = rejectForeign
  const r = await run(`A${stream}`, [user, reasoning('foreign1'), call, output], { stream })
  expect(r).toEqual({ status: 200, text: 'ok' })
  const { id: _id, ...callWithoutId } = call
  expect(bodies).toHaveLength(2)
  expect(bodies[1].input).toEqual([user, callWithoutId, output])
})

test('下一轮提前去掉坏密文，保留新的思考，且不影响别的账号', async () => {
  reply = rejectForeign
  await run('B', [user, reasoning('foreign2')])
  bodies.length = 0
  expect((await run('B', [user, reasoning('foreign2'), reasoning('own')])).status).toBe(200)
  expect(bodies).toHaveLength(1)
  expect(bodies[0].input).toEqual([user, reasoning('own')])
  bodies.length = 0
  reply = () => [200, 'ok']
  await run('C', [user, reasoning('foreign2')])
  expect(bodies[0].input).toHaveLength(2)
})

test('其他 400 不重发，错误正文原样可读', async () => {
  reply = () => [400, '{"error":{"code":"other"}}']
  const r = await run('D', [user, reasoning('x')])
  expect(r).toEqual({ status: 400, text: '{"error":{"code":"other"}}' })
  expect(bodies).toHaveLength(1)
})

test('重发仍失败时只重发一次，返回上游错误', async () => {
  reply = () => [400, invalid]
  expect(await run('E', [user, reasoning('x')])).toEqual({ status: 400, text: invalid })
  expect(bodies).toHaveLength(2)
})

test('只有压缩摘要解不开时不丢上下文，原样报错', async () => {
  reply = () => [400, invalid]
  const r = await run('F', [{ type: 'compaction', encrypted_content: 'foreign' }, user])
  expect(r.text).toBe(invalid)
  expect(bodies).toHaveLength(1)
})

test('客户端已断开时不重发', async () => {
  reply = () => [400, invalid]
  await run('G', [user, reasoning('x')], { res: { destroyed: true } })
  expect(bodies).toHaveLength(1)
})
