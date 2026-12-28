// 走真实 HTTP 请求：jest 里的假 req 复现不了 Node 对 req.destroyed 的行为
const http = require('http')
const express = jest.requireActual('express')
const { initFailover, tryFailover } = require('../src/utils/openaiFailover')

function listen(handler) {
  const app = express()
  app.use(express.json())
  app.post('/', handler)
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function send(server) {
  const req = http.request({
    host: '127.0.0.1',
    port: server.address().port,
    method: 'POST',
    headers: { 'content-type': 'application/json' }
  })
  req.on('error', () => {})
  req.end('{"a":1}')
  return req
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('请求体读完、客户端还连着：允许换号', async () => {
  let server
  const result = await new Promise((resolve) => {
    listen(async (req, res) => {
      initFailover(req)
      await wait(50)
      resolve({ destroyed: req.destroyed, retry: tryFailover(req, res, 'A', {}) })
      res.end()
    }).then((s) => {
      server = s
      send(s)
    })
  })
  server.close()
  expect(result).toEqual({ destroyed: true, retry: true })
})

test('客户端已断开：不换号', async () => {
  let server
  let client
  const retry = await new Promise((resolve) => {
    listen(async (req, res) => {
      initFailover(req)
      client.destroy()
      await wait(100)
      resolve(tryFailover(req, res, 'A', {}))
    }).then((s) => {
      server = s
      client = send(s)
    })
  })
  server.close()
  expect(retry).toBe(false)
})
