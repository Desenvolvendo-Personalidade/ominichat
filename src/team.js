// Equipe: quem tem acesso à tela de configuração de uma empresa.
// Usa a API de administração do Supabase Auth (chave service_role, só no servidor) e a tabela membros.
// Convidar = o Supabase manda o e-mail de convite; a pessoa cria a senha pelo link (login.html).

const PASSWORD_MIN = 8

export function createTeam({ supabaseUrl, serviceKey, empresaId, fetchImpl = fetch }) {
  const enabled = Boolean(supabaseUrl && serviceKey && empresaId)
  const base = String(supabaseUrl || '').replace(/\/$/, '')
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' }

  async function call(path, { method = 'GET', body, auth } = {}) {
    const res = await fetchImpl(base + path, {
      method,
      headers: auth ? { ...headers, Authorization: `Bearer ${auth}` } : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    const json = text ? JSON.parse(text) : null
    if (!res.ok) {
      const err = new Error(json?.msg || json?.message || json?.error_description || `HTTP ${res.status}`)
      err.status = res.status
      err.code = json?.error_code || json?.code
      throw err
    }
    return json
  }

  const emp = `empresa_id=eq.${encodeURIComponent(empresaId)}`

  async function memberIds() {
    return (await call(`/rest/v1/membros?${emp}&select=user_id,criado_em&order=criado_em.asc`)).map(r => r.user_id)
  }

  async function addMember(userId) {
    await fetchImpl(`${base}/rest/v1/membros?on_conflict=user_id,empresa_id`, {
      method: 'POST',
      headers: { ...headers, Prefer: 'resolution=ignore-duplicates' },
      body: JSON.stringify({ user_id: userId, empresa_id: empresaId }),
      signal: AbortSignal.timeout(15_000),
    }).then(r => {
      if (!r.ok) throw new Error(`membros: HTTP ${r.status}`)
    })
  }

  async function findUserByEmail(email) {
    for (let page = 1; page <= 20; page++) {
      const r = await call(`/auth/v1/admin/users?page=${page}&per_page=100`)
      const users = r?.users || []
      const hit = users.find(u => String(u.email).toLowerCase() === email)
      if (hit) return hit
      if (users.length < 100) return null
    }
    return null
  }

  function cleanEmail(email) {
    const e = String(email || '').trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 200) {
      const err = new Error('E-mail inválido.')
      err.status = 400
      throw err
    }
    return e
  }

  const team = {
    enabled,

    async list() {
      const ids = await memberIds()
      const out = []
      for (const id of ids) {
        try {
          const u = await call(`/auth/v1/admin/users/${encodeURIComponent(id)}`)
          out.push({
            id,
            email: u.email,
            situacao: u.last_sign_in_at || u.email_confirmed_at ? 'ativo' : 'pendente',
            ultimoAcesso: u.last_sign_in_at || null,
          })
        } catch {
          out.push({ id, email: '(conta não encontrada)', situacao: 'erro', ultimoAcesso: null })
        }
      }
      return out
    },

    // Convida (ou só dá acesso, se a pessoa já tem conta no Supabase).
    async invite(email, redirectTo) {
      const e = cleanEmail(email)
      const q = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : ''
      let user
      try {
        user = await call(`/auth/v1/invite${q}`, { method: 'POST', body: { email: e } })
      } catch (err) {
        if (err.status !== 422 && err.status !== 400) throw err
        user = await findUserByEmail(e) // já cadastrada: só liga à empresa
        if (!user) throw err
      }
      await addMember(user.id)
      return { id: user.id, email: e }
    },

    // Manda o e-mail com link para criar/redefinir a senha.
    async sendPasswordLink(userId, redirectTo) {
      if (!(await memberIds()).includes(userId)) {
        const err = new Error('Pessoa não encontrada nesta empresa.')
        err.status = 404
        throw err
      }
      const u = await call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`)
      const q = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : ''
      await call(`/auth/v1/recover${q}`, { method: 'POST', body: { email: u.email } })
      return { email: u.email }
    },

    // "Esqueci minha senha": manda o link só se o e-mail for de alguém desta empresa.
    // Não diz se encontrou ou não (quem chama responde sempre igual).
    async forgotPassword(email, redirectTo) {
      let e
      try {
        e = cleanEmail(email)
      } catch {
        return false
      }
      const user = await findUserByEmail(e)
      if (!user || !(await memberIds()).includes(user.id)) return false
      const q = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : ''
      await call(`/auth/v1/recover${q}`, { method: 'POST', body: { email: e } })
      return true
    },

    // Tira o acesso e apaga a conta. Nunca a própria conta nem a última pessoa.
    async remove(userId, currentUserId) {
      const ids = await memberIds()
      const err = (msg, status = 400) => Object.assign(new Error(msg), { status })
      if (!ids.includes(userId)) throw err('Pessoa não encontrada nesta empresa.', 404)
      if (userId === currentUserId) throw err('Você não pode excluir a sua própria conta.')
      if (ids.length <= 1) throw err('A empresa precisa ter pelo menos uma pessoa com acesso.')
      const u = await call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`).catch(() => null)
      await call(`/rest/v1/membros?${emp}&user_id=eq.${encodeURIComponent(userId)}`, { method: 'DELETE' })
      await call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, { method: 'DELETE' }).catch(() => {})
      return { email: u?.email || '' }
    },

    // Link do convite/recuperação: troca a senha com o token do próprio link.
    async setPassword(accessToken, password) {
      if (String(password || '').length < PASSWORD_MIN || String(password).length > 200) {
        throw Object.assign(new Error(`A senha precisa ter pelo menos ${PASSWORD_MIN} caracteres.`), { status: 400 })
      }
      let user
      try {
        user = await call('/auth/v1/user', { auth: accessToken })
      } catch {
        throw Object.assign(new Error('Link vencido ou inválido. Peça um novo ao administrador.'), { status: 401 })
      }
      if (!(await memberIds()).includes(user.id)) {
        throw Object.assign(new Error('Sem acesso a esta empresa.'), { status: 401 })
      }
      await call('/auth/v1/user', { method: 'PUT', auth: accessToken, body: { password: String(password) } })
      return { id: user.id, email: user.email }
    },
  }
  return team
}
