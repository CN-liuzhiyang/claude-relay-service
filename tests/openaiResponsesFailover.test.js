const { PassThrough } = require('stream')

const mockRouter = { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() }
jest.mock('express', () => ({ Router: () => mockRouter }))
jest.mock('../src/middleware/auth', () => ({ authenticateApiKey: jest.fn() }))
jest.mock('../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  success: jest.fn(),
  security: jest.fn()
}))
jest.mock('../config/config', () => ({ requestTimeout: 1000 }), { virtual: false })
jest.mock('../src/models/redis', () => ({}))
jest.mock('axios', () => ({ post: jest.fn() }))
jest.mock('../src/services/apiKeyService', () => ({ hasPermission: jest.fn(() => true) }))
jest.mock('../src/utils/rateLimitHelper', () => ({ updateRateLimitCounters: jest.fn() }))
jest.mock('../src/services/requestBodyRuleService', () => ({ applyRules: jest.fn((b) => b) }))
jest.mock('../src/services/account/openaiResponsesAccountService', () => ({}))
jest.mock('../src/services/relay/openaiResponsesRelayService', () => ({ handleRequest: jest.fn() }))
jest.mock('../src/services/scheduler/unifiedOpenAIScheduler', () => ({
  selectAccountForApiKey: jest.fn(),
  markAccountRateLimited: jest.fn(),
  isAccountRateLimited: jest.fn().mockResolvedValue(false),
  removeAccountRateLimit: jest.fn()
}))
jest.mock('../src/services/account/openaiAccountService', () => ({
  getAccount: jest.fn(async (id) => ({ id, name: id, accessToken: 'enc', accountId: id })),
  isTokenExpired: jest.fn(() => false),
  decrypt: jest.fn(() => 'tok'),
  extractCodexUsageHeaders: jest.fn(() => null),
  updateCodexUsageSnapshot: jest.fn()
}))

const axios = require('axios')
const scheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
const relay = require('../src/services/relay/openaiResponsesRelayService')
const { handleResponses } = require('../src/routes/openaiRoutes')

function makeRes() {
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    statusCode: 200,
    headers: {},
    chunks: [],
    status(c) {
      this.statusCode = c
      return this
    },
    setHeader(k, v) {
      this.headers[k] = v
    },
    json(b) {
      this.headersSent = true
      this.writableEnded = true
      this.body = b
      return this
    },
    write(c) {
      this.headersSent = true
      this.chunks.push(String(c))
    },
    end() {
      this.writableEnded = true
    },
    on: jest.fn()
  }
  return res
}

function makeReq() {
  return {
    apiKey: { id: 'k', name: 'k', permissions: ['all'] },
    headers: { 'user-agent': 'codex_cli_rs/0.1.0', session_id: 's1' },
    body: { model: 'gpt-5', stream: true, input: [] },
    path: '/responses',
    originalUrl: '/openai/responses',
    destroyed: true, // 真实请求在请求体读完后就是 true
    aborted: false,
    on: jest.fn(),
    once: jest.fn()
  }
}

function limitedUpstream() {
  const s = new PassThrough()
  process.nextTick(() => {
    s.end(JSON.stringify({ error: { type: 'usage_limit_reached', resets_in_seconds: 7200 } }))
  })
  return { status: 429, headers: {}, data: s }
}

beforeEach(() => jest.clearAllMocks())

describe('OpenAI responses 429 failover', () => {
  test('第一个账号 429 时换第二个账号重发，客户端拿不到 429', async () => {
    scheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: 'A', accountType: 'openai' })
      .mockResolvedValueOnce({ accountId: 'B', accountType: 'openai-responses' })
    const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
    openaiResponsesAccountService.getAccount = jest.fn(async (id) => ({
      id,
      name: id,
      apiKey: 'k'
    }))
    axios.post.mockResolvedValueOnce(limitedUpstream())
    relay.handleRequest.mockImplementation(async (_req, res) => {
      res.status(200).json({ ok: true })
    })

    const res = makeRes()
    await handleResponses(makeReq(), res)

    expect(scheduler.markAccountRateLimited).toHaveBeenCalledWith(
      'A',
      'openai',
      expect.anything(),
      7200
    )
    expect(relay.handleRequest).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  test('没有备用账号时，原样返回第一次的 429', async () => {
    scheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: 'A', accountType: 'openai' })
      .mockRejectedValueOnce(
        Object.assign(new Error('No available OpenAI accounts'), { statusCode: 402 })
      )
    axios.post.mockResolvedValueOnce(limitedUpstream())

    const res = makeRes()
    await handleResponses(makeReq(), res)

    expect(res.statusCode).toBe(429)
    expect(res.chunks.join('')).toContain('usage_limit_reached')
  })

  test('调度器又选回同一个账号时不死循环，返回 429', async () => {
    scheduler.selectAccountForApiKey.mockResolvedValue({ accountId: 'A', accountType: 'openai' })
    axios.post.mockResolvedValueOnce(limitedUpstream())

    const res = makeRes()
    await handleResponses(makeReq(), res)

    expect(axios.post).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(429)
  })

  test('OpenAI-Responses 账号 429 也能换账号', async () => {
    scheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: 'R', accountType: 'openai-responses' })
      .mockResolvedValueOnce({ accountId: 'B', accountType: 'openai-responses' })
    const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
    openaiResponsesAccountService.getAccount = jest.fn(async (id) => ({
      id,
      name: id,
      apiKey: 'k'
    }))
    const { tryFailover } = require('../src/utils/openaiFailover')
    relay.handleRequest
      .mockImplementationOnce(async (req, res, account) => {
        tryFailover(req, res, account.id, { sse: false, body: { error: { type: 'rate' } } })
      })
      .mockImplementationOnce(async (_req, res) => {
        res.status(200).json({ ok: 'B' })
      })

    const res = makeRes()
    await handleResponses(makeReq(), res)

    expect(scheduler.selectAccountForApiKey).toHaveBeenCalledTimes(2)
    expect(relay.handleRequest).toHaveBeenCalledTimes(2)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: 'B' })
  })
})
