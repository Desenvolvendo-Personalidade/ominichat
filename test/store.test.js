import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../src/store.js'

function dir(legacy) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'olstore-'))
  if (legacy) fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify(legacy))
  return d
}

test('converte o settings.json antigo em empresa + agente, sem apagar o arquivo', async () => {
  const d = dir({ systemPrompt: 'Prompt antigo da clínica para teste', lineId: '25', alertUserIds: '7', enabled: false })
  const store = createStore(d)
  const company = await store.getCompany()
  const [agent, ...rest] = await store.listAgents()
  assert.equal(rest.length, 0)
  assert.equal(company.alertUserIds, '7')
  assert.equal(agent.systemPrompt, 'Prompt antigo da clínica para teste')
  assert.deepEqual(agent.lineIds, ['25'])
  assert.equal(agent.enabled, false)
  assert.ok(fs.existsSync(path.join(d, 'settings.json')))
  // Reabrir mantém o mesmo agente.
  assert.equal((await createStore(d).listAgents())[0].id, agent.id)
})

test('vários agentes: cada canal tem um dono e canal sem dono não tem agente', async () => {
  const store = createStore(dir())
  const [geral] = await store.listAgents()
  const comercial = await store.createAgent({ nome: 'Comercial', lineIds: ['59', '59', 'x'] })
  assert.deepEqual(comercial.lineIds, ['59'])
  assert.equal((await store.agentForLine('59')).id, comercial.id)
  assert.equal(await store.agentForLine('25'), null)
  assert.equal(geral.lineIds.length, 0)
  await assert.rejects(store.updateAgent(geral.id, { lineIds: ['59'] }), { code: 'CANAL_EM_USO' })
  assert.equal(await store.deleteAgent(comercial.id), true)
  await assert.rejects(store.deleteAgent(geral.id))
})

test('getSettings/updateSettings continuam funcionando com o primeiro agente', async () => {
  const store = createStore(dir())
  await store.updateSettings({ model: 'x/y', lineId: '3', alertUserIds: '1, 2' })
  const s = await store.getSettings()
  assert.equal(s.model, 'x/y')
  assert.equal(s.lineId, '3')
  assert.equal(s.alertUserIds, '1, 2')
  assert.deepEqual((await store.listAgents())[0].lineIds, ['3'])
})
