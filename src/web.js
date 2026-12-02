// Tela de configuração, endpoint de saúde e recepção dos avisos do Bitrix24.
// Acesso à tela: pelo próprio computador (localhost) abre direto; pela internet exige login
// (auth.js: Supabase Auth + tabela membros). Sem login configurado, a internet recebe 403.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFormBody, toBotEvent, validSecret } from './webhook.js'
import { simulate } from './simulate.js'
import { HISTORY_LIMIT } from './config.js'
import { redactPII } from './detect.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PAGE = fs.readFileSync(path.join(HERE, 'page.html'), 'utf8')
const LOGIN_PAGE = fs.readFileSync(path.join(HERE, 'login.html'), 'utf8')

const EDITABLE = {
  model: v => /^[\w.\-:/]{2,80}$/.test(v),
  reasoningEffort: v => ['', 'none', 'minimal', 'low', 'medium', 'high'].includes(v),
  systemPrompt: v => v.trim().length >= 20 && v.length <= 20000,
  lineId: v => v === '' || /^\d+$/.test(v),
  alertUserIds: v => /^[\d,;\s]*$/.test(v),
  crisisTransferUserId: v => v === '' || /^\d+$/.test(v),
  handoffMessage: v => v.trim().length > 0 && v.length <= 1000,
  fallbackMessage: v => v.trim().length > 0 && v.length <= 1000,
  operatorButton: v => v.trim().length > 0 && v.length <= 50,
}

const COMPANY_KEYS = ['alertUserIds', 'crisisTransferUserId']

// Modelos para começar um agente novo. O dono ajusta o texto depois.
const AGENT_TEMPLATES = {
  triagem: {
    nome: 'Triagem',
    systemPrompt: [
      'Você é o assistente virtual da Desenvolvendo Personalidade. Faça o primeiro atendimento:',
      'entenda em poucas palavras o que a pessoa procura e encaminhe para o setor certo.',
      'Respostas curtas (no máximo 2 frases) e uma pergunta por mensagem. Apresente-se só uma vez.',
      'Trate apenas de assuntos administrativos. Nunca invente preços, horários ou vagas.',
    ].join('\n'),
  },
  comercial: {
    nome: 'Comercial',
    systemPrompt: [
      'Você é o assistente comercial da Desenvolvendo Personalidade para empresas e órgãos públicos.',
      'Entenda o que a empresa procura (programas de saúde emocional, NR-1, benefícios) fazendo uma pergunta',
      'por vez: segmento, número de colaboradores e objetivo. Não informe valores nem prazos: diga que a',
      'equipe comercial monta uma proposta e transfira quando a pessoa quiser avançar.',
    ].join('\n'),
  },
  acolhimento: {
    nome: 'Acolhimento',
    systemPrompt: [
      'Você é o assistente virtual do canal de acolhimento da Desenvolvendo Personalidade.',
      'Seja acolhedor, calmo e breve. Seu papel é só administrativo: explicar como funciona o atendimento e',
      'encaminhar para a equipe. Nunca faça orientação psicológica. Se a pessoa estiver em sofrimento,',
      'diga que vai chamar alguém da equipe e transfira.',
    ].join('\n'),
  },
}

const TEST_FIELDS = ['systemPrompt', 'model', 'reasoningEffort', 'handoffMessage', 'fallbackMessage', 'operatorButton']

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    ...extra,
  })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

async function readRaw(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 1_000_000) throw new Error('corpo grande demais')
  }
  return raw
}

async function readBody(req) {
  return JSON.parse((await readRaw(req)) || '{}')
}

// Tela acessada no próprio computador (http://localhost:PORTA).
function isLocalHost(req) {
  const host = String(req.headers.host || '').toLowerCase()
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
}

function summarize(entries) {
  const total = { mensagens: 0, tokens: 0, transferencias: 0, crises: 0, falhas: 0 }
  for (const e of entries) {
    if (!e.chat) continue
    total.mensagens++
    total.tokens += e.tokens?.total || 0
    if (e.transferido) total.transferencias++
    if (e.motivo === 'crise') total.crises++
    if (e.erro) total.falhas++
  }
  return total
}

const MODELS_TTL = 60 * 60 * 1000

// vibe: cliente da API do Bitrix (bitrix.js). onEvent: processa um aviso do Bitrix.
// ai: cliente de IA (openai.js), usado pelo "Teste sua IA".
// listModels: busca os modelos do provedor de IA (openai.js); guardados por 1 hora.
// auth: login (auth.js). team: equipe (team.js). localBypass: localhost abre sem login (desligar na Vercel).
// waitUntil: na Vercel, mantém a função viva para terminar o aviso depois da resposta.
// cron: { secret, run } — limpeza chamada pela Vercel Cron (Authorization: Bearer <secret>).
export function createWebServer(opts) {
  return http.createServer(createWebHandler(opts))
}

export function createWebHandler({ store, vibe, status, onEvent, webhookSecret, listModels, ai, auth, team, localBypass = true, waitUntil, cron, logger = console }) {
  let linesCache = null
  let modelsCache = null

  return async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local')

      if (url.pathname === '/health') return send(res, 200, { ok: true, ...status() })

      // Aviso do Bitrix: responde OK na hora e processa em seguida.
      if (req.method === 'POST' && url.pathname === '/bitrix/eventos') {
        if (!onEvent || !validSecret(url.searchParams.get('s'), webhookSecret)) return send(res, 403, { erro: 'não autorizado' })
        const event = toBotEvent(parseFormBody(await readRaw(req)))
        const work = Promise.resolve()
          .then(() => onEvent(event))
          .catch(err => logger.error(`[evento ${event.type}]`, err.message))
        if (waitUntil) waitUntil(work)
        send(res, 200, { ok: true })
        if (!waitUntil) await work
        return
      }

      if (url.pathname === '/api/cron/limpeza') {
        if (!cron?.secret || !validSecret(String(req.headers.authorization || '').replace(/^Bearer /, ''), cron.secret)) {
          return send(res, 403, { erro: 'não autorizado' })
        }
        await cron.run()
        return send(res, 200, { ok: true })
      }

      const isJson = (req.headers['content-type'] || '').startsWith('application/json')

      if (req.method === 'POST' && url.pathname === '/api/login') {
        if (!isJson) return send(res, 415, { erro: 'formato inválido' })
        if (!auth?.enabled) return send(res, 503, { erro: 'Login não configurado neste servidor.' })
        const body = await readBody(req)
        const r = await auth.login(req, body.email, body.senha)
        if (!r.ok) return send(res, r.status, { erro: r.erro })
        await store.appendLog({ data: new Date().toISOString(), evento: 'login', por: r.email })
        return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': r.setCookie })
      }
      // Link de convite ou "esqueci a senha": cria a senha com o token do link e já entra.
      if (req.method === 'POST' && url.pathname === '/api/definir-senha') {
        if (!isJson) return send(res, 415, { erro: 'formato inválido' })
        if (!auth?.enabled || !team?.enabled) return send(res, 503, { erro: 'Login não configurado neste servidor.' })
        const body = await readBody(req)
        try {
          const u = await team.setPassword(String(body.token || ''), body.senha)
          await store.appendLog({ data: new Date().toISOString(), evento: 'senha_definida', por: u.email })
          return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': auth.issue(u.id, u.email) })
        } catch (err) {
          return send(res, err.status || 500, { erro: err.status ? err.message : 'Não foi possível salvar a senha.' })
        }
      }
      // "Esqueci minha senha": resposta sempre igual, para não revelar quais e-mails existem.
      if (req.method === 'POST' && url.pathname === '/api/esqueci-senha') {
        if (!isJson) return send(res, 415, { erro: 'formato inválido' })
        if (!auth?.enabled || !team?.enabled) return send(res, 503, { erro: 'Login não configurado neste servidor.' })
        if (auth.tooMany(req)) return send(res, 429, { erro: 'Muitas tentativas. Espere 15 minutos.' })
        const body = await readBody(req)
        const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0] || (isLocalHost(req) ? 'http' : 'https')
        try {
          if (await team.forgotPassword(body.email, `${proto}://${req.headers.host}/`)) {
            await store.appendLog({ data: new Date().toISOString(), evento: 'link_senha_enviado', alvo: String(body.email).trim().toLowerCase(), por: 'esqueci a senha' })
          }
        } catch (err) {
          logger.error('[esqueci-senha]', err.message)
        }
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/sair') {
        return send(res, 200, { ok: true }, undefined, auth ? { 'Set-Cookie': auth.logoutCookie() } : {})
      }

      const local = localBypass && isLocalHost(req)
      const usuario = local ? null : auth?.enabled ? await auth.user(req) : null
      if (!local && !usuario) {
        if (req.method === 'GET' && url.pathname === '/') {
          if (auth?.enabled) return send(res, 200, LOGIN_PAGE, 'text/html; charset=utf-8')
          return send(res, 403, '<p style="font-family:sans-serif">Tela de configuração disponível só no computador do servidor (login não configurado).</p>', 'text/html; charset=utf-8')
        }
        return send(res, auth?.enabled ? 401 : 403, { erro: 'Faça login.' })
      }
      const who = usuario ? usuario.email : 'acesso local'

      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, PAGE, 'text/html; charset=utf-8')

      if (req.method === 'GET' && url.pathname === '/api/state') {
        const all = await store.readLog(Infinity)
        if (!linesCache) {
          linesCache = await vibe.listOpenlines().catch(() => null)
        }
        return send(res, 200, {
          settings: await store.getSettings(),
          empresa: await store.getCompany(),
          agentes: await store.listAgents(),
          modelosAgente: Object.entries(AGENT_TEMPLATES).map(([id, t]) => ({ id, nome: t.nome })),
          resumo: summarize(all),
          log: all.slice(0, 200),
          linhas: (linesCache || []).map(l => ({ id: String(l.id), nome: l.lineName || l.name || `Linha ${l.id}` })),
          status: status(),
          usuario: usuario ? { email: usuario.email } : { local: true },
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/equipe') {
        if (!team?.enabled) return send(res, 200, { pessoas: [], erro: 'A equipe precisa do Supabase configurado.' })
        const pessoas = await team.list()
        return send(res, 200, { pessoas: pessoas.map(p => ({ ...p, voce: p.id === usuario?.userId })) })
      }

      if (req.method === 'GET' && url.pathname === '/api/modelos') {
        if (!listModels) return send(res, 200, { modelos: [], erro: 'Lista de modelos indisponível.' })
        const refresh = url.searchParams.get('atualizar') === '1'
        if (refresh || !modelsCache || Date.now() - modelsCache.em > MODELS_TTL) {
          try {
            modelsCache = { em: Date.now(), modelos: await listModels() }
          } catch (err) {
            logger.error('[modelos]', err.message)
            if (!modelsCache) return send(res, 200, { modelos: [], erro: 'Não foi possível buscar a lista de modelos agora.' })
          }
        }
        return send(res, 200, { modelos: modelsCache.modelos, atualizadoEm: new Date(modelsCache.em).toISOString() })
      }

      if (req.method === 'POST' && isJson) {
        const body = await readBody(req)

        if (url.pathname === '/api/enabled' && body.agentId) {
          const enabled = Boolean(body.enabled)
          const agent = await store.updateAgent(String(body.agentId), { enabled })
          if (!agent) return send(res, 404, { erro: 'Agente não encontrado.' })
          await store.appendLog({ data: new Date().toISOString(), evento: enabled ? 'bot_ligado' : 'bot_desligado', agentId: agent.id, agente: agent.nome, por: who })
          return send(res, 200, { agente: agent })
        }

        if (url.pathname.startsWith('/api/equipe/')) {
          if (!team?.enabled) return send(res, 503, { erro: 'A equipe precisa do Supabase configurado.' })
          // Endereço desta tela, para o link do e-mail voltar para cá (precisa estar liberado no Supabase).
          const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0] || (local ? 'http' : 'https')
          const back = `${proto}://${req.headers.host}/`
          try {
            if (url.pathname === '/api/equipe/convidar') {
              const p = await team.invite(body.email, back)
              await store.appendLog({ data: new Date().toISOString(), evento: 'pessoa_convidada', alvo: p.email, por: who })
              return send(res, 200, { ok: true })
            }
            if (url.pathname === '/api/equipe/link') {
              const p = await team.sendPasswordLink(String(body.userId || ''), back)
              await store.appendLog({ data: new Date().toISOString(), evento: 'link_senha_enviado', alvo: p.email, por: who })
              return send(res, 200, { ok: true })
            }
            if (url.pathname === '/api/equipe/excluir') {
              const p = await team.remove(String(body.userId || ''), usuario?.userId)
              await store.appendLog({ data: new Date().toISOString(), evento: 'pessoa_excluida', alvo: p.email, por: who })
              return send(res, 200, { ok: true })
            }
          } catch (err) {
            if (err.status && err.status < 500) return send(res, err.status, { erro: err.message })
            logger.error('[equipe]', err.message)
            return send(res, 502, { erro: 'O Supabase não respondeu como esperado. Tente de novo.' })
          }
        }

        if (url.pathname === '/api/agentes/criar') {
          const nome = String(body.nome || '').trim()
          if (!nome || nome.length > 60) return send(res, 400, { erro: 'Dê um nome ao agente (até 60 caracteres).' })
          const base = AGENT_TEMPLATES[body.modelo] || {}
          const current = await store.getSettings()
          // Nasce desligado e sem canal: o dono escolhe o canal e liga quando estiver pronto.
          const agent = await store.createAgent({
            nome,
            enabled: false,
            model: current.model,
            reasoningEffort: current.reasoningEffort,
            ...(base.systemPrompt ? { systemPrompt: base.systemPrompt } : {}),
            lineIds: [],
          })
          await store.appendLog({ data: new Date().toISOString(), evento: 'agente_criado', agentId: agent.id, agente: agent.nome, por: who })
          return send(res, 200, { agente: agent })
        }

        if (url.pathname === '/api/agentes/excluir') {
          const agent = await store.getAgent(String(body.agentId || ''))
          if (!agent) return send(res, 404, { erro: 'Agente não encontrado.' })
          try {
            await store.deleteAgent(agent.id)
          } catch (err) {
            return send(res, 400, { erro: err.message })
          }
          await store.appendLog({ data: new Date().toISOString(), evento: 'agente_excluido', agente: agent.nome, por: who })
          return send(res, 200, { ok: true })
        }

        if (url.pathname === '/api/enabled') {
          const settings = await store.updateSettings({ enabled: Boolean(body.enabled) })
          await store.appendLog({ data: new Date().toISOString(), evento: settings.enabled ? 'bot_ligado' : 'bot_desligado', por: who })
          return send(res, 200, { settings })
        }

        // Teste sua IA: usa a configuração enviada pela tela (pode não estar salva).
        if (url.pathname === '/api/testar') {
          if (!ai) return send(res, 503, { erro: 'IA indisponível neste modo.' })
          const text = String(body.texto || '').trim()
          if (!text || text.length > 4000) return send(res, 400, { erro: 'Escreva uma mensagem (até 4.000 caracteres).' })
          let settings = { ...(await store.getSettings()) }
          if (body.agentId) {
            const agent = await store.getAgent(String(body.agentId))
            if (!agent) return send(res, 404, { erro: 'Agente não encontrado.' })
            settings = { ...settings, ...agent }
          }
          for (const key of TEST_FIELDS) {
            if (body.config?.[key] === undefined) continue
            const value = String(body.config[key])
            if (!EDITABLE[key](value)) return send(res, 400, { erro: `Valor inválido em "${key}"` })
            settings[key] = value
          }
          const history = (Array.isArray(body.historico) ? body.historico : [])
            .filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
            .slice(-HISTORY_LIMIT)
            .map(m => ({ role: m.role, content: redactPII(m.content.slice(0, 4000)) }))
          return send(res, 200, await simulate({ ai, settings, history, text }))
        }

        if (url.pathname === '/api/settings') {
          const patch = {}
          for (const [key, valid] of Object.entries(EDITABLE)) {
            if (body[key] === undefined) continue
            const value = String(body[key])
            if (!valid(value)) return send(res, 400, { erro: `Valor inválido em "${key}"` })
            patch[key] = value
          }
          if (body.agentId) {
            const agent = await store.getAgent(String(body.agentId))
            if (!agent) return send(res, 404, { erro: 'Agente não encontrado.' })
            const agentPatch = {}
            const companyPatch = {}
            for (const [k, v] of Object.entries(patch)) {
              if (COMPANY_KEYS.includes(k)) companyPatch[k] = v
              else if (k !== 'lineId') agentPatch[k] = v
            }
            if (body.nome !== undefined) {
              const nome = String(body.nome).trim()
              if (!nome || nome.length > 60) return send(res, 400, { erro: 'Dê um nome ao agente (até 60 caracteres).' })
              agentPatch.nome = nome
            }
            if (body.lineIds !== undefined) {
              if (!Array.isArray(body.lineIds) || !body.lineIds.every(l => /^\d+$/.test(String(l)))) return send(res, 400, { erro: 'Canais inválidos.' })
              agentPatch.lineIds = body.lineIds.map(String)
            }
            try {
              if (Object.keys(companyPatch).length) await store.updateCompany(companyPatch)
              const saved = await store.updateAgent(agent.id, agentPatch)
              await store.appendLog({ data: new Date().toISOString(), evento: 'configuracao_alterada', agentId: agent.id, agente: saved.nome, campos: [...Object.keys(companyPatch), ...Object.keys(agentPatch)], por: who })
              return send(res, 200, { agente: saved })
            } catch (err) {
              if (err.code === 'CANAL_EM_USO') return send(res, 409, { erro: err.message })
              throw err
            }
          }
          const settings = await store.updateSettings(patch)
          await store.appendLog({ data: new Date().toISOString(), evento: 'configuracao_alterada', campos: Object.keys(patch), por: who })
          return send(res, 200, { settings })
        }
      }

      send(res, 404, { erro: 'não encontrado' })
    } catch (err) {
      console.error('[web]', err.message)
      send(res, 500, { erro: 'erro interno' })
    }
  }
}
