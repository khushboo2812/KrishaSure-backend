// A manager's team-performance numbers: only people who report to them,
// never themselves, with the same figures as the admin view.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const NOW = Date.now()
const day = 24 * 3600 * 1000
const fakePool = {
  query: async (sql) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT id, name, email, managerEmail FROM Agents/i.test(q)) {
      return { rows: [
        { id: 1, name: 'Ann', email: 'ann@x.com', manageremail: 'meera@x.com' },
        { id: 2, name: 'Meera', email: 'meera@x.com', manageremail: null },
        { id: 3, name: 'Tom', email: 'tom@x.com', manageremail: 'ann@x.com' },
        { id: 4, name: 'Zed', email: 'zed@x.com', manageremail: null }
      ] }
    }
    if (/FROM SLARules/i.test(q)) return { rows: [] }
    if (/FROM Tickets t JOIN Agents a/i.test(q)) {
      const t = (assignedto, status, ageDays) => ({ id: Math.random(), assignedto, status, priority: 'High', category: 'x', createdat: new Date(NOW - 5 * day), resolvedat: status === 'Resolved' ? new Date(NOW - ageDays * day) : null })
      return { rows: [t('Ann', 'Resolved', 1), t('Ann', 'Open/Assigned'), t('Tom', 'Pending'), t('Zed', 'Resolved', 1), t('Meera', 'Resolved', 1)] }
    }
    if (/FROM HoursLog/i.test(q)) return { rows: [{ loggedby: 'ann@x.com', totalhours: '2.5' }] }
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
const layer = router.stack.find(l => l.route && l.route.path === '/team-performance')
const handler = layer.route.stack[layer.route.stack.length - 1].handle
async function call(user) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler({ user, query: { days: '90' } }, res)
  return out
}

test('a manager gets their team (direct and indirect), not themselves or outsiders', async () => {
  const r = await call({ role: 'agent', email: 'meera@x.com', name: 'Meera', companyId: 5 })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.map(a => a.name), ['Ann', 'Tom'])
  const ann = r.body[0]
  assert.equal(ann.resolvedCount, 1)
  assert.equal(ann.openCount, 1)
  assert.equal(ann.hoursLogged, 2.5)
  assert.equal(r.body[1].pendingNowCount, 1)
})

test('an agent with nobody reporting to them gets an empty list', async () => {
  const r = await call({ role: 'agent', email: 'zed@x.com', name: 'Zed', companyId: 5 })
  assert.deepEqual(r.body, [])
})

test('only agents use this view', async () => {
  const r = await call({ role: 'superadmin', email: 'boss@x.com', name: 'Boss', companyId: 5 })
  assert.equal(r.status, 403)
})
