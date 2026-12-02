import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAuth, sign, verify } from '../src/auth.js'
import { createWebServer } from '../src/web.js'
import { tempStore, fakeVibe } from './helpers.js'

const SECRET = 'x'.repeat(40)

// Supabase falso: um usuário (ana@ex.com / certa); só "u1" é membro da empresa "emp".
function fakeSupabase({ members = ['u1'] } = {}) {
  const calls = []
  return {
    calls,
    async fetchImpl(url, opts = {}) {
      calls.push(url)
      const u = new URL(url)
      if (u.pathname === '/auth/v1/token') {
        const { email, password } = JSON.parse(opts.body)
        if (email === 'ana@ex.com' && password === 'certa') return new Response(JSON.stringify({ user: { id: 'u1', email } }))
        if (email === 'bia@ex.com' && password === 'certa') return new Response(JSON.stringify({ user: { id: 'u2', email } }))
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
      }
      if (u.pathname === '/rest/v1/membros') {
        const uid = u.searchParams.get('user_id').slice(3)
        const emp = u.searchParams.get('empresa_id').slice(3)
        return new Response(JSON.stringify(members.includes(uid) && emp === 'emp' ? [{ user_id: uid }] : []))
      }
      return new Response('{}', { status: 404 })
    },
  }
}

function auth(fake, extra = {}) {
  return createAuth({ supabaseUrl: 'https://x.supabase.co', serviceKey: 'k', empresaId: 'emp', secret: SECRET, fetchImpl: fake.fetchImpl, ...extra })
}

test('cookie assinado: aceita o certo, recusa alterado ou vencido', () => {
  const t = sign({ uid: 'u1', exp: Date.now() + 1000 }, SECRET)
  assert.equal(verify(t, SECRET).uid, 'u1')
  assert.equal(verify(t, 'y'.repeat(40)), null)
  assert.equal(verify(t.slice(0, -2) + 'aa', SECRET), null)
  assert.equal(verify(sign({ uid: 'u1', exp: Date.now() - 1 }, SECRET), SECRET), null)
})

test('sem segredo forte o login fica desligado', () => {
  assert.equal(auth(fakeSupabase(), { secret: 'curto' }).enabled, false)
})

// Servidor como se estivesse na internet (Host diferente de localhost).
function remote(port, path, { method = 'GET', body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: 'bot.exemplo.com' }
    if (body) headers['Content-Type'] = 'application/json'
    if (cookie) headers.Cookie = cookie
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let data = ''
      res.on('data', c => (data += c))
      res.on('end', () => resolve({ status: res.statusCode, body: data, setCookie: res.headers['set-cookie']?.[0] || '' }))
    })
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}

async function start(fake, opts = {}) {
  const store = tempStore()
  const server = createWebServer({ store, vibe: fakeVibe(), status: () => ({}), auth: auth(fake), logger: { error() {} }, ...opts })
  await new Promise(r => server.listen(0, r))
  return { store, server, port: server.address().port }
}

test('pela internet: sem login vê a página de entrada e a API responde 401', async () => {
  const { server, port } = await start(fakeSupabase())
  try {
    const page = await remote(port, '/')
    assert.equal(page.status, 200)
    assert.match(page.body, /Entrar/)
    assert.equal((await remote(port, '/api/state')).status, 401)
  } finally {
    server.close()
  }
})

test('login certo dá acesso; senha errada e não-membro são recusados com a mesma mensagem', async () => {
  const { store, server, port } = await start(fakeSupabase())
  try {
    const bad = await remote(port, '/api/login', { method: 'POST', body: { email: 'ana@ex.com', senha: 'errada' } })
    const notMember = await remote(port, '/api/login', { method: 'POST', body: { email: 'bia@ex.com', senha: 'certa' } })
    assert.equal(bad.status, 401)
    assert.equal(notMember.status, 401)
    assert.equal(JSON.parse(bad.body).erro, JSON.parse(notMember.body).erro)

    const ok = await remote(port, '/api/login', { method: 'POST', body: { email: 'ANA@ex.com', senha: 'certa' } })
    assert.equal(ok.status, 200)
    assert.match(ok.setCookie, /HttpOnly/)
    assert.match(ok.setCookie, /Secure/)
    assert.match(ok.setCookie, /SameSite=Lax/)
    const cookie = ok.setCookie.split(';')[0]

    const state = await remote(port, '/api/state', { cookie })
    assert.equal(state.status, 200)
    assert.equal(JSON.parse(state.body).usuario.email, 'ana@ex.com')
    assert.equal((await remote(port, '/', { cookie })).body.includes('Montar o agente'), true)

    // Alteração registra quem fez.
    await remote(port, '/api/settings', { method: 'POST', body: { model: 'x/y' }, cookie })
    const [entry] = await store.readLog()
    assert.equal(entry.por, 'ana@ex.com')

    const out = await remote(port, '/api/sair', { method: 'POST', body: {} })
    assert.match(out.setCookie, /Max-Age=0/)
  } finally {
    server.close()
  }
})

test('quem sai da tabela membros perde o acesso', async () => {
  const fake = fakeSupabase()
  let t = 0
  const a = createAuth({ supabaseUrl: 'https://x.supabase.co', serviceKey: 'k', empresaId: 'emp', secret: SECRET, fetchImpl: fake.fetchImpl, now: () => t })
  const r = await a.login({ headers: {} }, 'ana@ex.com', 'certa')
  const req = { headers: { cookie: r.setCookie.split(';')[0] } }
  assert.equal((await a.user(req)).email, 'ana@ex.com')
  fake.fetchImpl = fakeSupabase({ members: [] }).fetchImpl
  const b = createAuth({ supabaseUrl: 'https://x.supabase.co', serviceKey: 'k', empresaId: 'emp', secret: SECRET, fetchImpl: fake.fetchImpl, now: () => t })
  assert.equal(await b.user(req), null)
  t += 61_000
})

test('muitas tentativas de login seguidas são bloqueadas', async () => {
  const a = auth(fakeSupabase())
  const req = { headers: { 'x-forwarded-for': '1.2.3.4' } }
  for (let i = 0; i < 10; i++) await a.login(req, 'ana@ex.com', 'errada')
  assert.equal((await a.login(req, 'ana@ex.com', 'certa')).status, 429)
})

test('na Vercel (sem acesso local) até localhost exige login', async () => {
  const { server, port } = await start(fakeSupabase(), { localBypass: false })
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`)).status, 401)
  } finally {
    server.close()
  }
})
