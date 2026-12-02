import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createWebHandler } from '../src/web.js'

async function serve(opts) {
  const server = http.createServer(createWebHandler({ store: {}, vibe: {}, status: () => ({}), logger: { error() {} }, ...opts }))
  await new Promise(r => server.listen(0, r))
  return { url: `http://localhost:${server.address().port}`, close: () => server.close() }
}

test('webhook com waitUntil: responde e entrega o trabalho à Vercel', async () => {
  const pend = []
  let handled = 0
  const s = await serve({ webhookSecret: 'seg', onEvent: async () => { handled++ }, waitUntil: p => pend.push(p) })
  const res = await fetch(`${s.url}/bitrix/eventos?s=seg`, { method: 'POST', body: 'event=ONIMBOTV2MESSAGEADD' })
  assert.equal(res.status, 200)
  assert.equal(pend.length, 1)
  await pend[0]
  assert.equal(handled, 1)
  s.close()
})

test('cron de limpeza só com o segredo', async () => {
  let runs = 0
  const s = await serve({ cron: { secret: 'c'.repeat(32), run: async () => { runs++ } } })
  assert.equal((await fetch(`${s.url}/api/cron/limpeza`)).status, 403)
  assert.equal((await fetch(`${s.url}/api/cron/limpeza`, { headers: { Authorization: 'Bearer errado' } })).status, 403)
  assert.equal((await fetch(`${s.url}/api/cron/limpeza`, { headers: { Authorization: 'Bearer ' + 'c'.repeat(32) } })).status, 200)
  assert.equal(runs, 1)
  s.close()
})

test('cron sem segredo configurado fica fechado', async () => {
  const s = await serve({})
  assert.equal((await fetch(`${s.url}/api/cron/limpeza`)).status, 403)
  s.close()
})
