// Persistência no Supabase pela API REST (PostgREST), com a chave service_role do servidor.
// Mesma interface assíncrona do store.js (arquivos). Uma instância = uma empresa (EMPRESA_ID).
// Tabelas: supabase/migrations/001_inicial.sql.

import { COMPANY_FIELDS, AGENT_FIELDS, newAgent } from './store.js'

const LOG_MAX = 5000

const AGENT_COLS = {
  nome: 'nome',
  enabled: 'ativo',
  model: 'modelo',
  reasoningEffort: 'raciocinio',
  systemPrompt: 'comportamento',
  handoffMessage: 'msg_transferencia',
  fallbackMessage: 'msg_falha',
  operatorButton: 'texto_botao',
}
const COMPANY_COLS = { nome: 'nome', alertUserIds: 'alert_user_ids', crisisTransferUserId: 'crisis_transfer_user_id' }

function agentFromRow(row, lines) {
  const a = { id: row.id, lineIds: lines.filter(l => l.agente_id === row.id).map(l => l.linha_id) }
  for (const [k, col] of Object.entries(AGENT_COLS)) a[k] = row[col]
  return a
}

function agentToRow(a) {
  const row = {}
  for (const [k, col] of Object.entries(AGENT_COLS)) if (a[k] !== undefined) row[col] = k === 'enabled' ? Boolean(a[k]) : String(a[k])
  return row
}

function cleanLines(lineIds) {
  return [...new Set((Array.isArray(lineIds) ? lineIds : []).map(String).filter(s => /^\d+$/.test(s)))]
}

export function createSupabaseClient({ url, serviceKey, fetchImpl = fetch }) {
  const base = String(url || '').replace(/\/$/, '') + '/rest/v1'
  return async function rest(path, { method = 'GET', body, prefer } = {}) {
    const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' }
    if (prefer) headers.Prefer = prefer
    const res = await fetchImpl(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    const json = text ? JSON.parse(text) : null
    if (!res.ok) {
      const err = new Error(`Supabase ${res.status}: ${json?.message || 'erro'}`)
      err.status = res.status
      err.pgCode = json?.code
      throw err
    }
    return json
  }
}

export function createSupabaseStore({ url, serviceKey, empresaId, fetchImpl }) {
  if (!url || !serviceKey || !empresaId) throw new Error('Supabase: faltam SUPABASE_URL, SUPABASE_SERVICE_KEY ou EMPRESA_ID')
  const rest = createSupabaseClient({ url, serviceKey, fetchImpl })
  const emp = `empresa_id=eq.${encodeURIComponent(empresaId)}`

  async function lines() {
    return rest(`/agente_canais?${emp}&select=linha_id,agente_id`)
  }

  async function checkLines(agentId, lineIds) {
    for (const l of await lines()) {
      if (l.agente_id !== agentId && lineIds.includes(l.linha_id)) {
        const [other] = await rest(`/agentes?id=eq.${l.agente_id}&select=nome`)
        const err = new Error(`O canal ${l.linha_id} já é atendido pelo agente "${other?.nome || '?'}".`)
        err.code = 'CANAL_EM_USO'
        throw err
      }
    }
  }

  async function setLines(agentId, lineIds) {
    await rest(`/agente_canais?${emp}&agente_id=eq.${agentId}`, { method: 'DELETE' })
    if (lineIds.length) {
      await rest('/agente_canais', { method: 'POST', body: lineIds.map(linha_id => ({ empresa_id: empresaId, linha_id, agente_id: agentId })) })
    }
  }

  const store = {
    async getCompany() {
      const [row] = await rest(`/empresas?id=eq.${encodeURIComponent(empresaId)}&select=*`)
      if (!row) throw new Error('Supabase: empresa não encontrada (confira EMPRESA_ID)')
      return Object.fromEntries(Object.entries(COMPANY_COLS).map(([k, col]) => [k, row[col] ?? '']))
    },
    async updateCompany(patch) {
      const row = {}
      for (const k of COMPANY_FIELDS) if (patch[k] !== undefined) row[COMPANY_COLS[k]] = String(patch[k])
      if (Object.keys(row).length) {
        await rest(`/empresas?id=eq.${encodeURIComponent(empresaId)}`, { method: 'PATCH', body: { ...row, atualizado_em: new Date().toISOString() } })
      }
      return store.getCompany()
    },

    async listAgents() {
      const [rows, ls] = await Promise.all([rest(`/agentes?${emp}&select=*&order=criado_em.asc,id.asc`), lines()])
      return rows.map(r => agentFromRow(r, ls))
    },
    async getAgent(id) {
      return (await store.listAgents()).find(a => a.id === id) || null
    },
    async createAgent(data) {
      const agent = newAgent({ ...data, id: undefined })
      const lineIds = cleanLines(agent.lineIds)
      await checkLines(null, lineIds)
      const [row] = await rest('/agentes', { method: 'POST', prefer: 'return=representation', body: { empresa_id: empresaId, ...agentToRow(agent) } })
      await setLines(row.id, lineIds)
      return store.getAgent(row.id)
    },
    async updateAgent(id, patch) {
      const current = await store.getAgent(id)
      if (!current) return null
      const next = { ...current }
      for (const k of AGENT_FIELDS) if (patch[k] !== undefined) next[k] = patch[k]
      next.lineIds = cleanLines(next.lineIds)
      await checkLines(id, next.lineIds)
      await rest(`/agentes?id=eq.${id}&${emp}`, { method: 'PATCH', body: { ...agentToRow(next), atualizado_em: new Date().toISOString() } })
      if (patch.lineIds !== undefined) await setLines(id, next.lineIds)
      return store.getAgent(id)
    },
    async deleteAgent(id) {
      if ((await store.listAgents()).length <= 1) throw new Error('A empresa precisa ter pelo menos um agente.')
      const rows = await rest(`/agentes?id=eq.${id}&${emp}`, { method: 'DELETE', prefer: 'return=representation' })
      return rows.length > 0
    },
    async agentForLine(lineId) {
      const line = String(lineId || '')
      const agents = await store.listAgents()
      return agents.find(a => a.lineIds.includes(line)) || agents.find(a => a.lineIds.length === 0) || null
    },

    // Compatibilidade: empresa + primeiro agente (igual ao store.js).
    async getSettings() {
      const [company, agents] = await Promise.all([store.getCompany(), store.listAgents()])
      const a = agents[0]
      if (!a) throw new Error('Supabase: a empresa não tem nenhum agente')
      return {
        ...company,
        enabled: a.enabled,
        model: a.model,
        reasoningEffort: a.reasoningEffort,
        systemPrompt: a.systemPrompt,
        handoffMessage: a.handoffMessage,
        fallbackMessage: a.fallbackMessage,
        operatorButton: a.operatorButton,
        lineId: a.lineIds[0] || '',
        agentId: a.id,
      }
    },
    async updateSettings(patch) {
      const companyPatch = {}
      const agentPatch = {}
      for (const [k, v] of Object.entries(patch)) {
        if (COMPANY_FIELDS.includes(k)) companyPatch[k] = v
        else if (k === 'lineId') agentPatch.lineIds = v ? [String(v)] : []
        else if (AGENT_FIELDS.includes(k)) agentPatch[k] = v
      }
      if (Object.keys(companyPatch).length) await store.updateCompany(companyPatch)
      if (Object.keys(agentPatch).length) {
        const [first] = await store.listAgents()
        await store.updateAgent(first.id, agentPatch)
      }
      return store.getSettings()
    },

    // Grava a chave; se ela já existia, o Supabase não devolve nada (= mensagem repetida).
    async markSeen(key) {
      const rows = await rest('/mensagens_vistas?on_conflict=empresa_id,chave', {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: { empresa_id: empresaId, chave: String(key) },
      })
      return Array.isArray(rows) && rows.length > 0
    },

    async getChat(chatId) {
      const [row] = await rest(`/conversas?${emp}&chat_id=eq.${encodeURIComponent(chatId)}&select=*`)
      if (!row) return { mode: 'bot', history: [] }
      const chat = { mode: row.modo, history: row.historico || [] }
      if (row.desde) chat.since = row.desde
      if (row.crise_em) chat.crisisAt = row.crise_em
      if (row.agente_id) chat.agentId = row.agente_id
      return chat
    },
    async setChat(chatId, chat) {
      await rest('/conversas?on_conflict=empresa_id,chat_id', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates',
        body: {
          empresa_id: empresaId,
          chat_id: String(chatId),
          agente_id: chat.agentId || null,
          modo: chat.mode,
          historico: chat.history || [],
          desde: chat.since || null,
          crise_em: chat.crisisAt || null,
          atualizado_em: new Date().toISOString(),
        },
      })
    },

    async appendLog(entry) {
      await rest('/registro', { method: 'POST', body: { empresa_id: empresaId, agente_id: entry.agentId || null, data: entry.data || new Date().toISOString(), dados: entry } })
    },
    async readLog(limit = 200) {
      const n = Math.min(Number.isFinite(limit) ? limit : LOG_MAX, LOG_MAX)
      const rows = await rest(`/registro?${emp}&select=dados&order=data.desc,id.desc&limit=${n}`)
      return rows.map(r => r.dados)
    },

    // Apaga mensagens vistas antigas e históricos parados (função limpar_dados do SQL).
    async cleanup() {
      await rest('/rpc/limpar_dados', { method: 'POST', body: {} })
    },
  }
  return store
}
