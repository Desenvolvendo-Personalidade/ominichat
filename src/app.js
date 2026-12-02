// Monta o app (store, Bitrix, IA, bot, tela) sem abrir porta.
// Usado pelo main.js (servidor próprio) e pelo api/index.js (Vercel).

import { env } from './config.js'
import { createStore } from './store.js'
import { createSupabaseStore } from './store-supabase.js'
import { createBitrixClient } from './bitrix.js'
import { createOpenAIClient } from './openai.js'
import { createBot } from './bot.js'
import { createWebHandler } from './web.js'
import { createAuth } from './auth.js'
import { createTeam } from './team.js'

// Supabase quando configurado; senão, arquivos em DATA_DIR.
// serverless: sem limpeza por relógio (na Vercel quem chama é o Cron).
function openStore({ serverless }) {
  if (env.supabaseUrl && env.supabaseServiceKey && env.empresaId) {
    const store = createSupabaseStore({ url: env.supabaseUrl, serviceKey: env.supabaseServiceKey, empresaId: env.empresaId })
    if (!serverless) {
      const clean = () => store.cleanup().catch(err => console.error('[limpeza]', err.message))
      clean()
      setInterval(clean, 60 * 60 * 1000).unref()
    }
    console.log('Dados no Supabase.')
    return store
  }
  if (serverless) throw new Error('Na Vercel é obrigatório o Supabase (SUPABASE_URL, SUPABASE_SERVICE_KEY, EMPRESA_ID).')
  if (env.supabaseUrl || env.empresaId) console.warn('Supabase incompleto (falta SUPABASE_URL, SUPABASE_SERVICE_KEY ou EMPRESA_ID): usando arquivos.')
  return createStore(env.dataDir)
}

function openAuth() {
  const auth = createAuth({ supabaseUrl: env.supabaseUrl, serviceKey: env.supabaseServiceKey, empresaId: env.empresaId, secret: env.sessionSecret })
  if (!auth.enabled && env.supabaseUrl && env.empresaId) console.warn('Login desligado: defina SESSION_SECRET (32+ caracteres) para abrir a tela pela internet.')
  return auth
}

function openTeam() {
  return createTeam({ supabaseUrl: env.supabaseUrl, serviceKey: env.supabaseServiceKey, empresaId: env.empresaId })
}

const missing = ['BITRIX_WEBHOOK_URL', 'BOT_TOKEN', 'BOT_ID', 'WEBHOOK_SECRET'].filter(
  k => !{ BITRIX_WEBHOOK_URL: env.bitrixWebhookUrl, BOT_TOKEN: env.botToken, BOT_ID: env.botId, WEBHOOK_SECRET: env.webhookSecret }[k],
)

// Devolve { handler, mode }. mode = 'bot' (recebe mensagens) ou 'preview' (só a tela).
export function buildApp({ serverless = false, waitUntil } = {}) {
  const store = openStore({ serverless })
  const ai = createOpenAIClient({ apiKey: env.openaiApiKey, baseUrl: env.openaiBaseUrl })
  const common = { store, listModels: ai.listModels, ai, auth: openAuth(), team: openTeam(), localBypass: env.localBypass }
  const cron = env.cronSecret ? { secret: env.cronSecret, run: () => store.cleanup?.() } : undefined

  // Sem as credenciais do bot (ex.: no computador local) abre só a visualização.
  if (env.preview || missing.length) {
    if (!env.preview) console.warn(`Faltam ${missing.join(', ')}: iniciando só a visualização da tela, sem receber mensagens.`)
    const bitrix = { listOpenlines: async () => [{ id: 25, name: '0800 - Plantão de Atendimento (exemplo)' }] }
    return { mode: 'preview', handler: createWebHandler({ ...common, vibe: bitrix, status: () => ({ preview: true }), cron }) }
  }

  if (!env.openaiApiKey) console.warn('OPENAI_API_KEY ainda não definida: toda mensagem será transferida para um atendente.')
  const bitrix = createBitrixClient({ webhookUrl: env.bitrixWebhookUrl, botId: env.botId, botToken: env.botToken })
  const bot = createBot({ store, vibe: bitrix, ai })
  const health = { lastEventAt: null, openaiKey: Boolean(env.openaiApiKey) }
  const onEvent = event => {
    health.lastEventAt = new Date().toISOString()
    // Registro técnico, sem texto nem telefone do cliente (o entityId completo contém o número).
    const { chat, message } = event.data || {}
    const linha = String(chat?.entityId || '').split('|')[1] || '?'
    console.log(`[aviso] ${event.type} chat=${chat?.id} tipo=${chat?.entityType} linha=${linha} msg=${message?.id}`)
    return bot.handleEvent(event)
  }
  return {
    mode: 'bot',
    handler: createWebHandler({ ...common, vibe: bitrix, status: () => ({ ...health }), onEvent, webhookSecret: env.webhookSecret, waitUntil, cron }),
  }
}
