// "Reports to" chosen while adding a new agent (POST /api/users).
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const agentInserts = []
let anyInsert = false
const fakePool = {
  query: async (sql, params) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/FROM Memberships m JOIN People p ON m\.personId = p\.id WHERE LOWER\(p\.email\) = \$1/i.test(q)) {
      return { rows: params[0] === 'meera@x.com' ? [{ id: 1 }] : [] }
    }
    if (/^SELECT id, name, email FROM People/i.test(q)) return { rows: [] }
    if (/^INSERT INTO People/i.test(q)) { anyInsert = true; return { rows: [{ id: 50 }] } }
    if (/^INSERT INTO Memberships/i.test(q)) return { rows: [] }
    if (/^INSERT INTO Agents/i.test(q)) { agentInserts.push(params); return { rows: [] } }
    throw new Error('unexpected query: ' + q.slice(0, 80))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: () => {} })
set('../utils/agentLevels', { resolveLevelName: async (_c, l) => l || 'Junior' })
set('../utils/usageLimits', { checkUserLimit: async () => ({ allowed: true }) })
set('../utils/overLimitTracking', { checkAndTrackOverLimit: async () => {} })
const router = require('./users')
const layer = router.stack.find(l => l.route && l.route.path === '/' && l.route.methods.post)
const handler = layer.route.stack[layer.route.stack.length - 1].handle
async function add(body) {
  agentInserts.length = 0; anyInsert = false
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler({ user: { companyId: 5, role: 'superadmin' }, body: { name: 'New Person', email: 'new@x.com', level: 'Junior', skills: '', ...body } }, res)
  return out
}

test('a new agent can be added reporting to an active agent', async () => {
  const r = await add({ role: 'agent', managerEmail: 'Meera@x.com' })
  assert.equal(r.status, 201)
  assert.equal(agentInserts[0][5], 'meera@x.com')
})

test('with no manager chosen the new agent reports to nobody', async () => {
  const r = await add({ role: 'agent' })
  assert.equal(r.status, 201)
  assert.equal(agentInserts[0][5], null)
})

test('an unknown manager is refused before anything is created', async () => {
  const r = await add({ role: 'agent', managerEmail: 'ghost@x.com' })
  assert.equal(r.status, 400)
  assert.equal(anyInsert, false)
})

test('only agents can be given a manager', async () => {
  const r = await add({ role: 'supplier', managerEmail: 'meera@x.com' })
  assert.equal(r.status, 400)
  assert.equal(anyInsert, false)
})
