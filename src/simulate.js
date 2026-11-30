// "Teste sua IA": simula uma resposta do bot com a configuração da tela (mesmo antes de salvar).
// Segue a mesma ordem de decisão do bot.js, mas não envia nada ao WhatsApp/Bitrix, não muda o
// estado das conversas e não grava no registro. Gasta tokens de verdade no provedor de IA.

import { CRISIS_MESSAGE, HISTORY_LIMIT } from './config.js'
import { isCrisis, isHumanRequest, redactPII } from './detect.js'

// settings: { systemPrompt, model, reasoningEffort, handoffMessage, fallbackMessage, operatorButton }
// history: mensagens anteriores do teste [{ role: 'user'|'assistant', content }] (já mascaradas)
export async function simulate({ ai, settings, history = [], text }) {
  const enviado = redactPII(text)
  const base = { enviado, mascarado: enviado !== text }

  if (isCrisis(text)) {
    return { ...base, etapa: 'crise_local', acao: 'crise', motivo: 'crise', resposta: CRISIS_MESSAGE, historico: [] }
  }
  if (isHumanRequest(text)) {
    return { ...base, etapa: 'pedido_atendente', acao: 'transferir', motivo: 'pedido_cliente', resposta: settings.handoffMessage, historico: [] }
  }

  const msgs = [...history, { role: 'user', content: enviado }].slice(-HISTORY_LIMIT)
  let result
  try {
    result = await ai.decide({
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
      systemPrompt: settings.systemPrompt,
      history: msgs,
    })
  } catch (err) {
    return {
      ...base,
      etapa: 'falha_ia',
      acao: 'transferir',
      motivo: 'falha_openai',
      resposta: settings.fallbackMessage,
      erro: String(err.message || err).slice(0, 300),
      historico: [],
    }
  }

  const { decision, usage } = result
  if (decision.motivo === 'crise') {
    return { ...base, etapa: 'crise_ia', acao: 'crise', motivo: 'crise', resposta: CRISIS_MESSAGE, tokens: usage, historico: [] }
  }
  if (decision.acao === 'transferir') {
    return { ...base, etapa: 'ia', acao: 'transferir', motivo: decision.motivo, resposta: decision.resposta || settings.handoffMessage, tokens: usage, historico: [] }
  }
  return {
    ...base,
    etapa: 'ia',
    acao: 'responder',
    motivo: 'nenhum',
    resposta: decision.resposta,
    botao: settings.operatorButton,
    tokens: usage,
    historico: [...msgs, { role: 'assistant', content: decision.resposta }].slice(-HISTORY_LIMIT),
  }
}
