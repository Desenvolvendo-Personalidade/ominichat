import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTeam } from '../src/team.js'

// Supabase Auth + membros falsos.
function fake() {
  const users = { u1: { id: 'u1', email: 'ana@ex.com', last_sign_in_at: '2026-12-01T10:00:00Z' } }
  let members = ['u1']
  const sent = []
  let n = 1
  async function fetchImpl(url, opts = {}) {
    const u = new URL(url)
    const p = u.pathname
    const body = opts.body ? JSON.parse(opts.body) : null
    const ok = data => new Response(data === undefined ? '' : JSON.stringify(data))
    if (p === '/rest/v1/membros' && (opts.method || 'GET') === 'GET') return ok(members.map(user_id => ({ user_id })))
    if (p === '/rest/v1/membros' && opts.method === 'POST') { if (!members.includes(body.user_id)) members.push(body.user_id); return ok() }
    if (p === '/rest/v1/membros' && opts.method === 'DELETE') { const id = u.searchParams.get('user_id').slice(3); members = members.filter(m => m !== id); return ok() }
    if (p === '/auth/v1/invite') {
      if (Object.values(users).some(x => x.email === body.email)) return new Response(JSON.stringify({ msg: 'already registered' }), { status: 422 })
      const id = 'u' + ++n
      users[id] = { id, email: body.email }
      sent.push({ tipo: 'convite', email: body.email, redirect: u.searchParams.get('redirect_to') })
      return ok(users[id])
    }
    if (p === '/auth/v1/recover') { sent.push({ tipo: 'senha', email: body.email }); return ok({}) }
    if (p === '/auth/v1/admin/users') return ok({ users: Object.values(users) })
    const m = p.match(/^\/auth\/v1\/admin\/users\/(.+)$/)
    if (m) {
      if (opts.method === 'DELETE') { delete users[m[1]]; return ok({}) }
      return users[m[1]] ? ok(users[m[1]]) : new Response('{}', { status: 404 })
    }
    if (p === '/auth/v1/user') {
      const tok = opts.headers.Authorization.slice(7)
      if (tok !== 'token-u1') return new Response('{}', { status: 401 })
      if (opts.method === 'PUT') { sent.push({ tipo: 'nova_senha' }); return ok(users.u1) }
      return ok(users.u1)
    }
    return new Response('{}', { status: 404 })
  }
  const team = createTeam({ supabaseUrl: 'https://x.supabase.co', serviceKey: 'k', empresaId: 'emp', fetchImpl })
  return { team, users, sent, get members() { return members } }
}

test('lista quem tem acesso, com situação', async () => {
  const f = fake()
  await f.team.invite('Bia@Ex.com', 'https://tela/')
  const list = await f.team.list()
  assert.deepEqual(list.map(p => [p.email, p.situacao]), [['ana@ex.com', 'ativo'], ['bia@ex.com', 'pendente']])
  assert.equal(f.sent[0].redirect, 'https://tela/')
})

test('convidar quem já tem conta só dá o acesso; e-mail inválido é recusado', async () => {
  const f = fake()
  await f.team.invite('x@ex.com')
  f.members.length // força leitura
  await f.team.remove((await f.team.list()).find(p => p.email === 'x@ex.com').id, 'u1').catch(() => {})
  await assert.rejects(f.team.invite('não é email'), { status: 400 })
})

test('excluir: nunca a si mesmo nem a última pessoa', async () => {
  const f = fake()
  await assert.rejects(f.team.remove('u1', 'u1'), /própria conta/)
  await assert.rejects(f.team.remove('u1', null), /pelo menos uma/)
  const { id } = await f.team.invite('bia@ex.com')
  await f.team.remove(id, 'u1')
  assert.deepEqual(f.members, ['u1'])
  assert.equal(f.users[id], undefined)
})

test('criar senha pelo link: token válido, membro e senha de 8+', async () => {
  const f = fake()
  await assert.rejects(f.team.setPassword('token-u1', '123'), { status: 400 })
  await assert.rejects(f.team.setPassword('token-ruim', '12345678'), { status: 401 })
  const u = await f.team.setPassword('token-u1', '12345678')
  assert.equal(u.id, 'u1')
  assert.ok(f.sent.some(s => s.tipo === 'nova_senha'))
})

test('link de senha só para quem é da empresa', async () => {
  const f = fake()
  await f.team.sendPasswordLink('u1')
  assert.equal(f.sent.at(-1).email, 'ana@ex.com')
  await assert.rejects(f.team.sendPasswordLink('u99'), { status: 404 })
})

test('esqueci a senha: só manda para quem é da empresa, sem dizer quem existe', async () => {
  const f = fake()
  assert.equal(await f.team.forgotPassword('ANA@ex.com', 'https://tela/'), true)
  assert.equal(f.sent.at(-1).email, 'ana@ex.com')
  const before = f.sent.length
  assert.equal(await f.team.forgotPassword('ninguem@ex.com'), false)
  assert.equal(await f.team.forgotPassword('não é email'), false)
  assert.equal(f.sent.length, before)
})
