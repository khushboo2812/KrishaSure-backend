// GET /api/tickets hands an agent only their own and their team's tickets.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
let listParams = null
const fakePool = {
  query: async (sql, params) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT name, email, managerEmail FROM Agents/i.test(q)) {
      return { rows: [
        { name: 'Meera', email: 'meera@x.com', manageremail: null },
        { name: 'Ann', email: 'ann@x.com', manageremail: 'meera@x.com' },
        { name: 'Zed', email: 'zed@x.com', manageremail: null }
      ] }
    }
    if (/^SELECT skills FROM Agents/i.test(q)) return { rows: [] }
    if (/^SELECT t\.\*, p\.name AS clientName, .* FROM Tickets t/i.test(q) && /ORDER BY/i.test(q)) { listParams = params; return { rows: [] } }
    throw new Error('unexpected query: ' + q.slice(0, 80))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: () => {} })
const router = require('./tickets')
const layer = router.stack.find(l => l.route && l.route.path === '/' && l.route.methods.get)
const handler = layer.route.stack[layer.route.stack.length - 1].handle
async function list(user) {
  const out = { body: null }
  await handler({ user }, { json(b) { out.body = b }, status() { return this } })
  return out
}

test('the ticket list is limited to the agent and their team', async () => {
  await list({ role: 'agent', email: 'meera@x.com', name: 'Meera', companyId: 5 })
  assert.deepEqual(listParams[3].sort(), ['Ann', 'Meera'])
  await list({ role: 'agent', email: 'zed@x.com', name: 'Zed', companyId: 5 })
  assert.deepEqual(listParams[3], ['Zed'])
})

test('admins get the whole list (no assignee limit)', async () => {
  await list({ role: 'superadmin', email: 'boss@x.com', name: 'Boss', companyId: 5 })
  assert.equal(listParams[3], null)
})
