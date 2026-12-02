// Login da tela de configuração (etapa 4).
//
// - A senha é conferida pelo Supabase Auth (o nosso código nunca guarda senha).
// - Só entra quem está na tabela `membros` da empresa (EMPRESA_ID).
// - A sessão é um cookie HttpOnly assinado com SESSION_SECRET (HMAC-SHA256), válido por 12 h.
//   A cada pedido o vínculo em `membros` é conferido de novo (com cache de 1 min), então
//   tirar alguém da tabela corta o acesso na hora.

import crypto from 'node:crypto'

const COOKIE = 'omc_sessao'
const SESSION_MS = 12 * 60 * 60 * 1000
const MEMBER_CACHE_MS = 60 * 1000
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX = 10

function b64url(buf) {
  return Buffer.from(buf).toString('base64url')
}

export function sign(payload, secret) {
  const body = b64url(JSON.stringify(payload))
  const mac = b64url(crypto.createHmac('sha256', secret).update(body).digest())
  return `${body}.${mac}`
}

export function verify(token, secret, now = Date.now()) {
  const [body, mac] = String(token || '').split('.')
  if (!body || !mac) return null
  const expected = b64url(crypto.createHmac('sha256', secret).update(body).digest())
  const a = Buffer.from(mac)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (!payload.exp || payload.exp < now) return null
    return payload
  } catch {
    return null
  }
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return ''
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '?'
}

// supabaseUrl/serviceKey/empresaId: mesmos do store. secret: SESSION_SECRET (>= 32 caracteres).
export function createAuth({ supabaseUrl, serviceKey, empresaId, secret, secureCookie = true, fetchImpl = fetch, now = () => Date.now() }) {
  const enabled = Boolean(supabaseUrl && serviceKey && empresaId && secret && secret.length >= 32)
  const base = String(supabaseUrl || '').replace(/\/$/, '')
  const memberCache = new Map()
  const attempts = new Map()

  async function isMember(userId) {
    const hit = memberCache.get(userId)
    if (hit && now() - hit.at < MEMBER_CACHE_MS) return hit.ok
    const res = await fetchImpl(
      `${base}/rest/v1/membros?user_id=eq.${encodeURIComponent(userId)}&empresa_id=eq.${encodeURIComponent(empresaId)}&select=user_id`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }, signal: AbortSignal.timeout(10_000) },
    )
    if (!res.ok) throw new Error(`membros: HTTP ${res.status}`)
    const ok = (await res.json()).length > 0
    memberCache.set(userId, { ok, at: now() })
    return ok
  }

  function cookie(value, maxAgeSec) {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookie ? '; Secure' : ''}`
  }

  return {
    enabled,

    // Devolve { email, userId } do usuário logado, ou null.
    async user(req) {
      if (!enabled) return null
      const payload = verify(readCookie(req, COOKIE), secret, now())
      if (!payload) return null
      if (!(await isMember(payload.uid))) return null
      return { email: payload.email, userId: payload.uid }
    },

    // Conta uma tentativa (login ou "esqueci a senha") por endereço; true = passou do limite.
    tooMany(req) {
      const ip = clientIp(req)
      const list = (attempts.get(ip) || []).filter(t => now() - t < LOGIN_WINDOW_MS)
      list.push(now())
      attempts.set(ip, list)
      return list.length > LOGIN_MAX
    },

    // Confere a senha no Supabase Auth e o vínculo com a empresa. Devolve { ok, status, erro, setCookie }.
    async login(req, email, password) {
      if (!enabled) return { ok: false, status: 503, erro: 'Login não configurado neste servidor.' }
      const ip = clientIp(req)
      const list = (attempts.get(ip) || []).filter(t => now() - t < LOGIN_WINDOW_MS)
      if (list.length >= LOGIN_MAX) return { ok: false, status: 429, erro: 'Muitas tentativas. Espere 15 minutos.' }
      list.push(now())
      attempts.set(ip, list)

      email = String(email || '').trim().toLowerCase()
      if (!email || !password || email.length > 200 || String(password).length > 200) {
        return { ok: false, status: 400, erro: 'Informe e-mail e senha.' }
      }
      const res = await fetchImpl(`${base}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: serviceKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: String(password) }),
        signal: AbortSignal.timeout(10_000),
      })
      const json = await res.json().catch(() => ({}))
      const userId = json.user?.id
      // Mesma mensagem para e-mail inexistente, senha errada ou sem acesso (não revela quem existe).
      const denied = { ok: false, status: 401, erro: 'E-mail ou senha incorretos, ou sem acesso a esta empresa.' }
      if (!res.ok || !userId) return denied
      memberCache.delete(userId)
      if (!(await isMember(userId))) return denied
      attempts.delete(ip)
      const token = sign({ uid: userId, email: json.user.email || email, exp: now() + SESSION_MS }, secret)
      return { ok: true, email: json.user.email || email, setCookie: cookie(token, SESSION_MS / 1000) }
    },

    // Sessão para quem acabou de criar a senha pelo link (já conferido em team.setPassword).
    issue(userId, email) {
      memberCache.delete(userId)
      return cookie(sign({ uid: userId, email, exp: now() + SESSION_MS }, secret), SESSION_MS / 1000)
    },

    logoutCookie() {
      return cookie('', 0)
    },
  }
}
