// A manager can see their team's tickets but cannot resolve them.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const ticket = { id: 9, ticketid: 'T-9', status: 'Open/Assigned', assignedto: 'Ann', category: 'x', clientemail: 'c@x.com', companyid: 5 }
const writes = []
const fakePool = {
  query: async (sql) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT \* FROM Tickets WHERE id/i.test(q)) return { rows: [ticket] }
    if (/^SELECT name, email, managerEmail FROM Agents/i.test(q)) {
      return { rows: [
        { name: 'Meera', email: 'meera@x.com', manageremail: null },
        { name: 'Ann', email: 'ann@x.com', manageremail: 'meera@x.com' }
      ] }
    }
    if (/^SELECT skills FROM Agents/i.test(q)) return { rows: [] }
    if (/^UPDATE Tickets SET status/i.test(q)) { writes.push(q); throw new Error('stop here — guard passed') }
    throw new Error('unexpected query: ' + q.slice(0, 80))
  }
}
// The agent-name lookup depends on the query's parameter, so wrap it here.
const realQuery = fakePool.query
fakePool.query = function (sql, params) {
  const q = sql.replace(/\s+/g, ' ').trim()
  if (/^SELECT name FROM Agents WHERE LOWER\(email\)/i.test(q)) {
    return Promise.resolve({ rows: [{ name: params[0] === 'meera@x.com' ? 'Meera' : 'Ann' }] })
  }
  return realQuery(sql, params)
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: () => {} })
const router = require('./tickets')
const layer = router.stack.find(l => l.route && l.route.path === '/:id' && l.route.methods.put)
const handler = layer.route.stack[layer.route.stack.length - 1].handle
async function resolveAs(user, status = 'Resolved') {
  writes.length = 0
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler({ params: { id: '9' }, body: { status, assignedTo: 'Ann', resolvedAt: new Date().toISOString() }, user }, res)
  return out
}

test('a manager cannot resolve a ticket assigned to someone on their team', async () => {
  const r = await resolveAs({ role: 'agent', email: 'meera@x.com', name: 'Meera', companyId: 5 })
  assert.equal(r.status, 403)
  assert.match(r.body.error, /Only Ann can resolve/)
  assert.equal(writes.length, 0)
})

test('the assigned agent can still resolve their own ticket', async () => {
  const r = await resolveAs({ role: 'agent', email: 'ann@x.com', name: 'Ann', companyId: 5 })
  assert.notEqual(r.status, 403)
  assert.equal(writes.length, 1)
})

test('admins can resolve any ticket', async () => {
  const r = await resolveAs({ role: 'superadmin', email: 'boss@x.com', name: 'Boss', companyId: 5 })
  assert.notEqual(r.status, 403)
})

test('a manager can still do other things to a team ticket, like reassign it', async () => {
  const r = await resolveAs({ role: 'agent', email: 'meera@x.com', name: 'Meera', companyId: 5 }, 'Open/Assigned')
  assert.notEqual(r.status, 403)
})
