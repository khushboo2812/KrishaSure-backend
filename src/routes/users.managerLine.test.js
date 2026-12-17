// Setting who an agent reports to, via PUT /:id/agent-details, with a
// fake database.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const writes = []
// personId -> {name,email,role}
const people = {
  1: { name: 'Meera', email: 'meera@x.com', role: 'agent' },
  2: { name: 'Ann', email: 'ann@x.com', role: 'agent' },
  3: { name: 'Tom', email: 'tom@x.com', role: 'agent' },
  4: { name: 'Sup', email: 'sup@x.com', role: 'supplier' }
}
// Meera manages Ann, Ann manages Tom
const agentsRows = [
  { email: 'meera@x.com', manageremail: null },
  { email: 'ann@x.com', manageremail: 'meera@x.com' },
  { email: 'tom@x.com', manageremail: 'ann@x.com' }
]
const fakePool = {
  query: async (sql, params) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT p\.name, p\.email, m\.role FROM Memberships/i.test(q)) return { rows: people[params[0]] ? [people[params[0]]] : [] }
    if (/^SELECT p\.name FROM Memberships m JOIN People p .* LOWER\(p\.email\) = \$1/i.test(q)) {
      const hit = Object.values(people).find(p => p.email === params[0] && p.role === 'agent')
      return { rows: hit ? [{ name: hit.name }] : [] }
    }
    if (/^SELECT t\.ticketId, t\.category FROM Tickets/i.test(q)) return { rows: [] }
    if (/^SELECT email, managerEmail FROM Agents/i.test(q)) return { rows: agentsRows }
    if (/^SELECT id FROM Agents WHERE email/i.test(q)) return { rows: [{ id: 1 }] }
    if (/^UPDATE Agents SET level/i.test(q)) { writes.push({ kind: 'level' }); return { rows: [] } }
    if (/^UPDATE Agents SET managerEmail = \$1/i.test(q)) { writes.push({ kind: 'manager', value: params[0], who: params[1] }); return { rows: [] } }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: () => {} })
set('../utils/agentLevels', { resolveLevelName: async (_c, l) => l || 'Junior' })
const router = require('./users')

const layer = router.stack.find(l => l.route && l.route.path === '/:id/agent-details' && l.route.methods.put)
const handler = layer.route.stack[layer.route.stack.length - 1].handle
async function call(id, body, user = { companyId: 5, role: 'superadmin' }) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler({ params: { id: String(id) }, body, user }, res)
  return out
}

test('an agent can be told to report to another active agent', async () => {
  writes.length = 0
  const r = await call(3, { level: 'Junior', skills: '', managerEmail: 'Meera@x.com' })
  assert.equal(r.status, 200)
  assert.deepEqual(writes.find(w => w.kind === 'manager'), { kind: 'manager', value: 'meera@x.com', who: 'tom@x.com' })
})

test('leaving managerEmail out changes nothing; empty clears it', async () => {
  writes.length = 0
  await call(3, { level: 'Junior', skills: '' })
  assert.equal(writes.some(w => w.kind === 'manager'), false)
  await call(3, { level: 'Junior', skills: '', managerEmail: '' })
  assert.deepEqual(writes.find(w => w.kind === 'manager').value, null)
})

test('nobody can report to themselves or to someone below them', async () => {
  writes.length = 0
  let r = await call(2, { level: 'Junior', managerEmail: 'ann@x.com' })
  assert.equal(r.status, 400)
  r = await call(1, { level: 'Junior', managerEmail: 'tom@x.com' })
  assert.equal(r.status, 400); assert.match(r.body.error, /already reports/)
  assert.equal(writes.length, 0)
})

test('the manager must be an agent of the company, and suppliers have no manager', async () => {
  let r = await call(3, { level: 'Junior', managerEmail: 'nobody@x.com' })
  assert.equal(r.status, 400)
  r = await call(4, { level: 'Junior', managerEmail: 'meera@x.com' })
  assert.equal(r.status, 400)
})

test('only admins can set reporting lines', async () => {
  const r = await call(3, { level: 'Junior', managerEmail: 'meera@x.com' }, { companyId: 5, role: 'agent' })
  assert.equal(r.status, 403)
})
