// OpenAI / Codex 请求的透明故障转移：上游返回 429（账号额度用完）且还没向客户端写任何内容时，
// 账号已被标记为限流，调度器会换下一个可用账号，同一个请求重发一次，客户端不会看到 429。
// 只有“没有别的账号可用”时，才把第一次的 429 原样返回给客户端。

const DEFAULT_MAX_ATTEMPTS = 3

function initFailover(req, maxAttempts = DEFAULT_MAX_ATTEMPTS) {
  req._failover = {
    max: maxAttempts,
    attempts: 0, // 已经重发的次数
    retry: false, // 本轮是否要求外层重发
    tried: new Set(), // 已经 429 的账号，不再重复选
    saved: null // 第一次 429 的响应，没有备用账号时原样返回
  }
  return req._failover
}

// 返回 true 表示已登记“请重发”，调用方必须直接 return，不能再写响应
function tryFailover(req, res, accountId, saved) {
  const failover = req && req._failover
  if (!failover) {
    return false
  }
  // 不能用 req.destroyed：Node 16+ 请求体读完后它就是 true，会把正常请求误判成客户端断开
  if (res.headersSent || res.writableEnded || req.aborted || res.destroyed) {
    return false
  }
  if (failover.attempts >= failover.max) {
    return false
  }
  if (accountId) {
    failover.tried.add(accountId)
  }
  if (!failover.saved) {
    failover.saved = saved
  }
  failover.retry = true
  return true
}

function sendSavedRateLimit(res, saved) {
  if (res.headersSent || res.writableEnded) {
    return
  }
  if (saved.sse) {
    res.status(429)
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.write(`data: ${JSON.stringify(saved.body)}\n\n`)
    res.end()
  } else {
    res.status(429).json(saved.body)
  }
}

module.exports = { initFailover, tryFailover, sendSavedRateLimit, DEFAULT_MAX_ATTEMPTS }
