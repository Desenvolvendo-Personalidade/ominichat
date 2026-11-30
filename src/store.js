// Persistência em arquivos JSON dentro de DATA_DIR (uso local e testes).
// Mesma interface (assíncrona) da versão no Supabase, que entra na parte 2 da etapa 3.
//
// empresa.json: nome e segurança (alertas de crise) | agentes.json: agentes e seus canais
// state.json: estado das conversas e mensagens vistas | log.jsonl: registro (sem texto de conversa)
//
// Arquivos antigos (settings.json, com um agente só) são convertidos na primeira abertura.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DEFAULT_SETTINGS } from './config.js'

const MAX_SEEN = 2000

export const COMPANY_FIELDS = ['nome', 'alertUserIds', 'crisisTransferUserId']
export const AGENT_FIELDS = ['nome', 'enabled', 'model', 'reasoningEffort', 'systemPrompt', 'handoffMessage', 'fallbackMessage', 'operatorButton', 'lineIds']

export const DEFAULT_COMPANY = {
  nome: 'Desenvolvendo Personalidade',
  alertUserIds: DEFAULT_SETTINGS.alertUserIds,
  crisisTransferUserId: DEFAULT_SETTINGS.crisisTransferUserId,
}

export function newAgent(data = {}) {
  const pick = Object.fromEntries(AGENT_FIELDS.filter(k => data[k] !== undefined).map(k => [k, data[k]]))
  return {
    id: data.id || crypto.randomUUID(),
    nome: 'Atendimento geral',
    enabled: DEFAULT_SETTINGS.enabled,
    model: DEFAULT_SETTINGS.model,
    reasoningEffort: DEFAULT_SETTINGS.reasoningEffort,
    systemPrompt: DEFAULT_SETTINGS.systemPrompt,
    handoffMessage: DEFAULT_SETTINGS.handoffMessage,
    fallbackMessage: DEFAULT_SETTINGS.fallbackMessage,
    operatorButton: DEFAULT_SETTINGS.operatorButton,
    lineIds: [],
    ...pick,
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

function cleanLines(lineIds) {
  return [...new Set((Array.isArray(lineIds) ? lineIds : []).map(String).filter(s => /^\d+$/.test(s)))]
}

// Converte o settings.json antigo (um agente só) em empresa + agente.
export function splitLegacySettings(old) {
  const s = { ...DEFAULT_SETTINGS, ...old }
  const company = { ...DEFAULT_COMPANY, alertUserIds: s.alertUserIds, crisisTransferUserId: s.crisisTransferUserId }
  const agent = newAgent({ ...s, nome: 'Atendimento geral', lineIds: s.lineId ? [String(s.lineId)] : [] })
  return { company, agent }
}

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true })
  const companyFile = path.join(dataDir, 'empresa.json')
  const agentsFile = path.join(dataDir, 'agentes.json')
  const legacyFile = path.join(dataDir, 'settings.json')
  const stateFile = path.join(dataDir, 'state.json')
  const logFile = path.join(dataDir, 'log.jsonl')

  let company = readJson(companyFile, null)
  let agents = readJson(agentsFile, null)
  if (!company || !agents) {
    const { company: c, agent } = splitLegacySettings(readJson(legacyFile, {}))
    company = company || c
    agents = agents || [agent]
    writeJsonAtomic(companyFile, company)
    writeJsonAtomic(agentsFile, agents)
  }
  company = { ...DEFAULT_COMPANY, ...company }
  agents = agents.map(a => newAgent(a))

  const state = readJson(stateFile, { chats: {}, seen: [] })
  state.chats ||= {}
  const seen = new Set(state.seen || [])

  function saveState() {
    state.seen = [...seen].slice(-MAX_SEEN)
    writeJsonAtomic(stateFile, state)
  }

  function saveAgents() {
    writeJsonAtomic(agentsFile, agents)
  }

  // Um canal pertence a no máximo um agente.
  function checkLines(agentId, lineIds) {
    for (const line of lineIds) {
      const other = agents.find(a => a.id !== agentId && a.lineIds.includes(line))
      if (other) {
        const err = new Error(`O canal ${line} já é atendido pelo agente "${other.nome}".`)
        err.code = 'CANAL_EM_USO'
        throw err
      }
    }
  }

  const store = {
    async getCompany() {
      return { ...company }
    },
    async updateCompany(patch) {
      for (const k of COMPANY_FIELDS) if (patch[k] !== undefined) company[k] = String(patch[k])
      writeJsonAtomic(companyFile, company)
      return { ...company }
    },

    async listAgents() {
      return agents.map(a => ({ ...a, lineIds: [...a.lineIds] }))
    },
    async getAgent(id) {
      const a = agents.find(x => x.id === id)
      return a ? { ...a, lineIds: [...a.lineIds] } : null
    },
    async createAgent(data) {
      const agent = newAgent({ ...data, id: undefined })
      agent.lineIds = cleanLines(agent.lineIds)
      checkLines(agent.id, agent.lineIds)
      agents.push(agent)
      saveAgents()
      return { ...agent }
    },
    async updateAgent(id, patch) {
      const i = agents.findIndex(a => a.id === id)
      if (i < 0) return null
      const next = { ...agents[i] }
      for (const k of AGENT_FIELDS) if (patch[k] !== undefined) next[k] = patch[k]
      next.lineIds = cleanLines(next.lineIds)
      next.enabled = Boolean(next.enabled)
      checkLines(id, next.lineIds)
      agents[i] = next
      saveAgents()
      return { ...next, lineIds: [...next.lineIds] }
    },
    async deleteAgent(id) {
      if (agents.length <= 1) throw new Error('A empresa precisa ter pelo menos um agente.')
      const before = agents.length
      agents = agents.filter(a => a.id !== id)
      saveAgents()
      return agents.length < before
    },
    // Agente que atende um canal: o dono do canal, ou o agente "todos os canais" (sem canal definido).
    async agentForLine(lineId) {
      const line = String(lineId || '')
      const a = agents.find(x => x.lineIds.includes(line)) || agents.find(x => x.lineIds.length === 0)
      return a ? { ...a, lineIds: [...a.lineIds] } : null
    },

    // Compatibilidade enquanto o bot e a tela usam um agente só: empresa + primeiro agente.
    async getSettings() {
      const a = agents[0]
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
      if (Object.keys(agentPatch).length) await store.updateAgent(agents[0].id, agentPatch)
      return store.getSettings()
    },

    // Evita processar a mesma mensagem duas vezes (a plataforma não garante entrega única).
    async markSeen(key) {
      if (seen.has(key)) return false
      seen.add(key)
      if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value)
      saveState()
      return true
    },

    async getChat(chatId) {
      return state.chats[chatId] || { mode: 'bot', history: [] }
    },
    async setChat(chatId, chat) {
      state.chats[chatId] = chat
      saveState()
    },

    async appendLog(entry) {
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n')
    },
    async readLog(limit = 200) {
      let lines
      try {
        lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
      } catch {
        return []
      }
      return lines.slice(-limit).map(l => JSON.parse(l)).reverse()
    },
  }
  return store
}
