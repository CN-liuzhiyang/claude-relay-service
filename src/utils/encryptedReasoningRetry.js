// Codex 会把模型的思考过程（reasoning.encrypted_content）以密文存进历史，每轮原样带回。
// 密文只有生成它的那一方能解：会话换到另一类上游后，新上游会报 400 invalid_encrypted_content，
// 而且坏密文一直在历史里，客户端怎么重试都会失败。
// 这里在收到该错误时去掉历史里的思考条目，用同一个账号重发一次；对话和工具记录不受影响。

const crypto = require('crypto')
const { Readable } = require('stream')
const LRUCache = require('./lruCache')
const logger = require('./logger')

const REJECTED_TTL_MS = 24 * 60 * 60 * 1000
const READ_TIMEOUT_MS = 5000

// 某账号解不开的密文（只存摘要）：客户端下一轮还会带上来，提前去掉，免得每轮都先失败一次
const rejected = new LRUCache(20000)

// 思考条目去掉后，这些条目若仍带 id，上游可能报“缺少配套的 reasoning item”
const ID_OPTIONAL_TYPES = new Set(['message', 'function_call', 'custom_tool_call'])

function rejectedKey(accountId, item) {
  const digest = crypto.createHash('sha256').update(item.encrypted_content).digest('base64')
  return `${accountId}:${digest}`
}

function isEncryptedReasoning(item) {
  return item?.type === 'reasoning' && typeof item.encrypted_content === 'string'
}

// 就地修改 body.input，返回去掉的条目数。
// 压缩摘要（compaction）同样是密文，但它是整段上下文，不能悄悄丢，保留并让上游报错。
function removeReasoning(body, shouldRemove) {
  if (!Array.isArray(body?.input)) {
    return 0
  }
  const kept = body.input.filter((item) => !(isEncryptedReasoning(item) && shouldRemove(item)))
  const removed = body.input.length - kept.length
  if (removed > 0) {
    body.input = kept.map((item) => {
      if (item?.id && ID_OPTIONAL_TYPES.has(item.type || 'message')) {
        const { id: _id, ...rest } = item
        return rest
      }
      return item
    })
  }
  return removed
}

function isInvalidEncryptedContent(text) {
  return /invalid_encrypted_content|encrypted content[\s\S]{0,200}could not be (verified|decrypted)/i.test(
    text
  )
}

// 读出错误正文；流式响应读完后换成等价的新流，调用方仍可照常转发
async function readErrorText(response) {
  const { data } = response
  if (!data || typeof data.on !== 'function') {
    return typeof data === 'string' ? data : JSON.stringify(data ?? '')
  }
  const chunks = []
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, READ_TIMEOUT_MS)
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    data.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    data.once('end', done)
    data.once('close', done)
    data.on('error', done)
  })
  const buffer = Buffer.concat(chunks)
  response.data = Readable.from(buffer.length ? [buffer] : [])
  return buffer.toString()
}

// send：用当前 req.body 发一次上游请求。最多重发一次。
async function sendWithEncryptedReasoningRetry(req, res, accountId, send) {
  const known = removeReasoning(req.body, (item) => rejected.get(rejectedKey(accountId, item)))
  if (known > 0) {
    logger.info(`🧠 Dropped ${known} reasoning items known to be undecryptable by ${accountId}`)
  }

  const response = await send()
  if (response.status !== 400 || !isInvalidEncryptedContent(await readErrorText(response))) {
    return response
  }

  if (res.headersSent || res.writableEnded || req.aborted || res.destroyed) {
    return response
  }

  const removed = removeReasoning(req.body, (item) => {
    rejected.set(rejectedKey(accountId, item), true, REJECTED_TTL_MS)
    return true
  })
  if (removed === 0) {
    logger.warn(
      `🧠 Account ${accountId} returned invalid_encrypted_content but no reasoning items to drop`
    )
    return response
  }

  logger.warn(
    `🧠 Account ${accountId} returned invalid_encrypted_content, retrying without ${removed} reasoning items`
  )
  const retried = await send()
  logger.info(`🧠 Retry without reasoning items finished with status ${retried.status}`)
  return retried
}

module.exports = { sendWithEncryptedReasoningRetry }
