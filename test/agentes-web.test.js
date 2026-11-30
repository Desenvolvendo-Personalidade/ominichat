import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWebServer } from '../src/web.js'
import { tempStore, fakeVibe, fakeAI, ANSWER } from './helpers.js'

async function start() {
  const store = tempStore()
  const ai = fakeAI(ANSWER)
  const server = createWebServer({ store, vibe: fakeVibe(), status: () => ({}), ai, logger: { error() {} } })
  await new Promise(r => server.listen(0, r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, json: await res.json() }
  }
  return { store, ai, server, base, post }
}

test('cria agente desligado e sem canal, a partir de um modelo', async () => {
  const { store, server, post } = await start()
  try {
    const r = await post('/api/agentes/criar', { nome: 'Comercial', modelo: 'comercial' })
    assert.equal(r.status, 200)
    assert.equal(r.json.agente.enabled, false)
    assert.deepEqual(r.json.agente.lineIds, [])
    assert.match(r.json.agente.systemPrompt, /comercial/i)
    assert.equal((await store.listAgents()).length, 2)
    assert.equal((await post('/api/agentes/criar', { nome: '' })).status, 400)
  } finally {
    server.close()
  }
})

test('salva campos e canais de um agente; canal de outro agente dá 409', async () => {
  const { store, server, post } = await start()
  try {
    const [geral] = await store.listAgents()
    const { json } = await post('/api/agentes/criar', { nome: 'Comercial' })
    const id = json.agente.id
    const ok = await post('/api/settings', { agentId: id, nome: 'Comercial B2B', lineIds: ['59'], model: 'x/y', alertUserIds: '5' })
    assert.equal(ok.status, 200)
    const saved = await store.getAgent(id)
    assert.equal(saved.nome, 'Comercial B2B')
    assert.deepEqual(saved.lineIds, ['59'])
    assert.equal(saved.model, 'x/y')
    assert.equal((await store.getCompany()).alertUserIds, '5')
    assert.equal((await store.getAgent(geral.id)).model, geral.model)
    assert.equal((await post('/api/settings', { agentId: geral.id, lineIds: ['59'] })).status, 409)
    assert.equal((await post('/api/settings', { agentId: id, lineIds: ['abc'] })).status, 400)
  } finally {
    server.close()
  }
})

test('liga/desliga e exclui por agente; não exclui o último', async () => {
  const { store, server, post } = await start()
  try {
    const [geral] = await store.listAgents()
    const { json } = await post('/api/agentes/criar', { nome: 'Teste' })
    assert.equal((await post('/api/enabled', { agentId: json.agente.id, enabled: true })).status, 200)
    assert.equal((await store.getAgent(json.agente.id)).enabled, true)
    assert.equal((await store.getAgent(geral.id)).enabled, true)
    assert.equal((await post('/api/agentes/excluir', { agentId: json.agente.id })).status, 200)
    assert.equal((await post('/api/agentes/excluir', { agentId: geral.id })).status, 400)
  } finally {
    server.close()
  }
})

test('Teste sua IA usa o agente escolhido', async () => {
  const { ai, server, post } = await start()
  try {
    const { json } = await post('/api/agentes/criar', { nome: 'Acolhimento', modelo: 'acolhimento' })
    await post('/api/testar', { texto: 'oi', agentId: json.agente.id })
    assert.match(ai.calls[0].systemPrompt, /acolhimento/i)
  } finally {
    server.close()
  }
})

test('estado traz empresa, agentes e modelos de agente', async () => {
  const { server, base } = await start()
  try {
    const s = await (await fetch(base + '/api/state')).json()
    assert.equal(s.agentes.length, 1)
    assert.ok(s.empresa)
    assert.deepEqual(s.modelosAgente.map(m => m.id), ['triagem', 'comercial', 'acolhimento'])
  } finally {
    server.close()
  }
})
