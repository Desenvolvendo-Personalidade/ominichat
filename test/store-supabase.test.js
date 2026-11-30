import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createSupabaseStore } from '../src/store-supabase.js'

// Mini PostgREST em memória: filtros "col=eq.valor", on_conflict, Prefer e order por criado_em.
function fakeSupabase() {
  const db = { empresas: [], agentes: [], agente_canais: [], conversas: [], mensagens_vistas: [], registro: [] }
  const keys = { agente_canais: ['empresa_id', 'linha_id'], conversas: ['empresa_id', 'chat_id'], mensagens_vistas: ['empresa_id', 'chave'] }
  const calls = []
  let seq = 0
  async function fetchImpl(url, opts) {
    calls.push({ url, opts })
    const u = new URL(url)
    const table = u.pathname.replace('/rest/v1/', '')
    if (table.startsWith('rpc/')) return new Response('')
    const filters = [...u.searchParams].filter(([, v]) => v.startsWith('eq.')).map(([k, v]) => [k, v.slice(3)])
    const match = r => filters.every(([k, v]) => String(r[k]) === v)
    const prefer = opts.headers.Prefer || ''
    const body = opts.body ? JSON.parse(opts.body) : null
    const rows = db[table]
    const out = data => new Response(JSON.stringify(data), { status: 200 })
    if (opts.method === 'GET') return out(rows.filter(match).sort((a, b) => (a._n || 0) - (b._n || 0)))
    if (opts.method === 'DELETE') {
      const gone = rows.filter(match)
      db[table] = rows.filter(r => !match(r))
      return out(prefer.includes('return=representation') ? gone : null)
    }
    if (opts.method === 'PATCH') {
      for (const r of rows.filter(match)) Object.assign(r, body)
      return out(null)
    }
    const inserted = []
    for (const item of Array.isArray(body) ? body : [body]) {
      const pk = keys[table]
      const existing = pk && rows.find(r => pk.every(k => r[k] === item[k]))
      if (existing) {
        if (prefer.includes('ignore-duplicates')) continue
        if (prefer.includes('merge-duplicates')) { Object.assign(existing, item); continue }
        return new Response(JSON.stringify({ code: '23505', message: 'duplicate' }), { status: 409 })
      }
      const row = { id: crypto.randomUUID(), _n: ++seq, ...item }
      rows.push(row)
      inserted.push(row)
    }
    return out(prefer.includes('return=representation') ? inserted : null)
  }
  return { db, calls, fetchImpl }
}

async function setup() {
  const fake = fakeSupabase()
  fake.db.empresas.push({ id: 'emp1', nome: 'Clínica', alert_user_ids: '7', crisis_transfer_user_id: '' })
  const store = createSupabaseStore({ url: 'https://x.supabase.co', serviceKey: 'chave-teste', empresaId: 'emp1', fetchImpl: fake.fetchImpl })
  const geral = await store.createAgent({ nome: 'Geral', lineIds: ['25'] })
  return { fake, store, geral }
}

test('envia a chave do servidor e lê empresa + primeiro agente', async () => {
  const { fake, store, geral } = await setup()
  const s = await store.getSettings()
  assert.equal(s.alertUserIds, '7')
  assert.equal(s.agentId, geral.id)
  assert.equal(s.lineId, '25')
  assert.equal(fake.calls[0].opts.headers.apikey, 'chave-teste')
})

test('mensagem repetida é reconhecida', async () => {
  const { store } = await setup()
  assert.equal(await store.markSeen('m:1'), true)
  assert.equal(await store.markSeen('m:1'), false)
})

test('estado da conversa vai e volta (inclui crise)', async () => {
  const { store } = await setup()
  assert.deepEqual(await store.getChat('55'), { mode: 'bot', history: [] })
  await store.setChat('55', { mode: 'crisis', history: [], crisisAt: '2026-11-30T10:00:00.000Z' })
  const c = await store.getChat('55')
  assert.equal(c.mode, 'crisis')
  assert.equal(c.crisisAt, '2026-11-30T10:00:00.000Z')
})

test('canal já usado por outro agente é recusado; agente sem canal atende o resto', async () => {
  const { store, geral } = await setup()
  const com = await store.createAgent({ nome: 'Comercial' })
  await assert.rejects(store.updateAgent(com.id, { lineIds: ['25'] }), { code: 'CANAL_EM_USO' })
  assert.equal((await store.agentForLine('25')).id, geral.id)
  assert.equal((await store.agentForLine('99')).id, com.id)
})

test('updateSettings separa empresa e agente; registro fica sem texto e em ordem', async () => {
  const { fake, store } = await setup()
  await store.updateSettings({ model: 'x/y', alertUserIds: '1, 2', lineId: '59' })
  const s = await store.getSettings()
  assert.equal(s.model, 'x/y')
  assert.equal(s.alertUserIds, '1, 2')
  assert.equal(s.lineId, '59')
  await store.appendLog({ data: '2026-11-30T10:00:00Z', chat: '55', motivo: 'nenhum' })
  assert.equal(fake.db.registro[0].dados.motivo, 'nenhum')
  assert.equal((await store.readLog(Infinity)).length, 1)
})
