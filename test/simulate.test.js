import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { simulate } from '../src/simulate.js'
import { createWebServer } from '../src/web.js'
import { CRISIS_MESSAGE } from '../src/config.js'
import { fakeAI, fakeVibe, tempStore, ANSWER } from './helpers.js'

const SETTINGS = { systemPrompt: 'x'.repeat(30), model: 'm', reasoningEffort: '', handoffMessage: 'Vou passar para a equipe.', fallbackMessage: 'Falhou.', operatorButton: 'Atendente' }

test('crise por palavra-chave não chama a IA', async () => {
  const ai = fakeAI(ANSWER)
  const r = await simulate({ ai, settings: SETTINGS, text: 'quero me matar' })
  assert.equal(r.acao, 'crise')
  assert.equal(r.etapa, 'crise_local')
  assert.equal(r.resposta, CRISIS_MESSAGE)
  assert.equal(ai.calls.length, 0)
})

test('crise apontada pela IA usa a mensagem fixa', async () => {
  const r = await simulate({ ai: fakeAI({ resposta: 'x', acao: 'transferir', motivo: 'crise' }), settings: SETTINGS, text: 'estou mal' })
  assert.equal(r.etapa, 'crise_ia')
  assert.equal(r.resposta, CRISIS_MESSAGE)
})

test('pedido de atendente usa a mensagem de transferência', async () => {
  const r = await simulate({ ai: fakeAI(ANSWER), settings: SETTINGS, text: 'quero falar com um atendente' })
  assert.equal(r.acao, 'transferir')
  assert.equal(r.resposta, SETTINGS.handoffMessage)
})

test('resposta normal devolve histórico e mascara dados pessoais', async () => {
  const ai = fakeAI(ANSWER)
  const r = await simulate({ ai, settings: SETTINGS, text: 'meu email é a@b.com' })
  assert.equal(r.acao, 'responder')
  assert.equal(r.mascarado, true)
  assert.ok(!ai.calls[0].history.at(-1).content.includes('a@b.com'))
  assert.equal(r.historico.length, 2)
  assert.equal(r.tokens.total, 120)
})

test('falha da IA devolve a mensagem de falha', async () => {
  const r = await simulate({ ai: fakeAI(new Error('fora do ar')), settings: SETTINGS, text: 'oi' })
  assert.equal(r.etapa, 'falha_ia')
  assert.equal(r.resposta, SETTINGS.fallbackMessage)
})

test('/api/testar usa a configuração da tela sem salvar nem registrar', async () => {
  const store = tempStore()
  const ai = fakeAI(ANSWER)
  const server = createWebServer({ store, vibe: fakeVibe(), status: () => ({}), ai, logger: { error() {} } })
  await new Promise(r => server.listen(0, r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const before = (await store.getSettings()).systemPrompt
    const res = await fetch(base + '/api/testar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texto: 'oi', config: { systemPrompt: 'Prompt de rascunho para teste da tela' }, historico: [] }),
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).acao, 'responder')
    assert.equal(ai.calls[0].systemPrompt, 'Prompt de rascunho para teste da tela')
    assert.equal((await store.getSettings()).systemPrompt, before)
    assert.equal((await store.readLog(Infinity)).length, 0)

    const bad = await fetch(base + '/api/testar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ texto: '' }) })
    assert.equal(bad.status, 400)

    // Pela internet continua bloqueado.
    const remote = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/testar', method: 'POST', headers: { Host: 'bot.exemplo.com', 'Content-Type': 'application/json' } }, r => resolve(r.statusCode))
      req.on('error', reject)
      req.end('{"texto":"oi"}')
    })
    assert.equal(remote, 403)
    assert.equal(ai.calls.length, 1)
  } finally {
    server.close()
  }
})
