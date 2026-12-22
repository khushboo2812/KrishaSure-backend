// A manager's team trends: only tickets assigned to people who report to
// them (never themselves or outsiders), same series shape as the admin view.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const seen = []
const fakePool = {
  query: async (sql, params) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT id, name, email, managerEmail FROM Agents/i.test(q)) {
      return { rows: [
        { id: 1, name: 'Ann', email: 'ann@x.com', manageremail: 'meera@x.com' },
        { id: 2, name: 'Meera', email: 'meera@x.com', manageremail: null },
        { id: 3, name: 'Tom', email: 'tom@x.com', manageremail: 'ann@x.com' },
        { id: 4, name: 'Zed', email: 'zed@x.com', manageremail: null }
      ] }
    }
    if (/generate_series/i.test(q)) return { rows: [{ bucket: new Date('2026-12-21T00:00:00Z') }, { bucket: new Date('2026-12-22T00:00:00Z') }] }
    if (/FROM SLARules/i.test(q)) return { rows: [] }
    if (/FROM Tickets/i.test(q)) { seen.push({ q, params }); return { rows: [] } }
    throw new Error('unexpected query: ' + q.slice(0, 80))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../utils/slaData', {
  resolveSlaRule: () => null,
  getCompanyBusinessHours: async () => null,
  getClientOrgBusinessHoursById: async () => ({}),
  getCategoryNameToId: async () => ({})
})
const router = require('./reports')
const handlerFor = (route) => { const l = router.stack.find(x => x.route && x.route.path === route); return l.route.stack[l.route.stack.length - 1].handle }
async function call(route, user) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  seen.length = 0
  await handlerFor(route)({ user, query: { days: '30' } }, res)
  return out
}

test('a manager\'s trends are limited to their team, not themselves or outsiders', async () => {
  const r = await call('/team-trends', { role: 'agent', email: 'meera@x.com', name: 'Meera', companyId: 5 })
  assert.equal(r.status, 200)
  assert.ok(Array.isArray(r.body))
  assert.equal(r.body.length, 2)
  assert.equal(seen.length, 2)
  for (const s of seen) assert.deepEqual(s.params[s.params.length - 1], ['Ann', 'Tom'])
})

test('an agent with nobody reporting to them gets an empty team filter', async () => {
  const r = await call('/team-trends', { role: 'agent', email: 'zed@x.com', name: 'Zed', companyId: 5 })
  assert.equal(r.status, 200)
  for (const s of seen) assert.deepEqual(s.params[s.params.length - 1], [])
})

test('only agents use the team view; admins use the company-wide one', async () => {
  const r = await call('/team-trends', { role: 'superadmin', email: 'boss@x.com', name: 'Boss', companyId: 5 })
  assert.equal(r.status, 403)
})

test('the company-wide trends are not filtered by assignee', async () => {
  const r = await call('/ticket-trends', { role: 'superadmin', email: 'boss@x.com', name: 'Boss', companyId: 5 })
  assert.equal(r.status, 200)
  for (const s of seen) assert.ok(!/assignedTo/i.test(s.q))
})
