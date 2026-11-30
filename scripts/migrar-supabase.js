// Leva os dados de DATA_DIR (arquivos) para o Supabase. Rodar uma vez, depois do SQL
// supabase/migrations/001_inicial.sql: npm run migrar
//
// Cria a empresa, os agentes e seus canais, o estado das conversas (inclui a trava de 30 dias
// após crise) e o registro. Não mostra texto de conversa. No fim, imprime o EMPRESA_ID para o .env.

import { env } from '../src/config.js'
import { createStore } from '../src/store.js'
import { createSupabaseClient } from '../src/store-supabase.js'

if (!env.supabaseUrl || !env.supabaseServiceKey) {
  console.error('Defina SUPABASE_URL e SUPABASE_SERVICE_KEY no .env.')
  process.exit(1)
}
if (env.empresaId) {
  console.error('EMPRESA_ID já está no .env: a migração parece já ter sido feita. Nada foi alterado.')
  process.exit(1)
}

const rest = createSupabaseClient({ url: env.supabaseUrl, serviceKey: env.supabaseServiceKey })
const files = createStore(env.dataDir)
const company = await files.getCompany()
const agents = await files.listAgents()
const state = (await import('node:fs')).default
const statePath = (await import('node:path')).default.join(env.dataDir, 'state.json')
const chats = state.existsSync(statePath) ? JSON.parse(state.readFileSync(statePath, 'utf8')).chats || {} : {}
const log = await files.readLog(Infinity)

const [emp] = await rest('/empresas', {
  method: 'POST',
  prefer: 'return=representation',
  body: { nome: company.nome, alert_user_ids: company.alertUserIds, crisis_transfer_user_id: company.crisisTransferUserId },
})
console.log('Empresa criada.')

const idMap = {}
for (const a of agents) {
  const [row] = await rest('/agentes', {
    method: 'POST',
    prefer: 'return=representation',
    body: {
      empresa_id: emp.id,
      nome: a.nome,
      ativo: Boolean(a.enabled),
      modelo: a.model,
      raciocinio: a.reasoningEffort || '',
      comportamento: a.systemPrompt,
      msg_transferencia: a.handoffMessage,
      msg_falha: a.fallbackMessage,
      texto_botao: a.operatorButton,
    },
  })
  idMap[a.id] = row.id
  if (a.lineIds.length) {
    await rest('/agente_canais', { method: 'POST', body: a.lineIds.map(linha_id => ({ empresa_id: emp.id, linha_id, agente_id: row.id })) })
  }
}
console.log(`Agentes criados: ${agents.length}.`)

const chatRows = Object.entries(chats).map(([chatId, c]) => ({
  empresa_id: emp.id,
  chat_id: String(chatId),
  modo: ['bot', 'human', 'crisis'].includes(c.mode) ? c.mode : 'bot',
  historico: [], // o histórico curto não é levado: a conversa recomeça
  desde: c.since || null,
  crise_em: c.crisisAt || null,
}))
if (chatRows.length) await rest('/conversas', { method: 'POST', body: chatRows })
console.log(`Conversas: ${chatRows.length} (em crise: ${chatRows.filter(c => c.modo === 'crisis').length}).`)

const logRows = log.reverse().map(e => ({ empresa_id: emp.id, data: e.data || new Date().toISOString(), dados: e }))
for (let i = 0; i < logRows.length; i += 500) await rest('/registro', { method: 'POST', body: logRows.slice(i, i + 500) })
console.log(`Registro: ${logRows.length} linhas.`)

console.log(`\nPronto. Acrescente ao .env:\nEMPRESA_ID=${emp.id}\n\nOs arquivos em ${env.dataDir} não foram apagados.`)
