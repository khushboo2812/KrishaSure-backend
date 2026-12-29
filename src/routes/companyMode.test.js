// What an internal-only company sees: client features hidden unless the
// company is an MSP or is already using one.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const { clientFeaturesFor } = require('../utils/companyMode')

test('internal companies hide client features; MSPs show them', () => {
  assert.equal(clientFeaturesFor({ companyType: 'internal' }).showClientFeatures, false)
  assert.equal(clientFeaturesFor({ companyType: 'msp' }).showClientFeatures, true)
  assert.equal(clientFeaturesFor({ companyType: 'msp', clientOrgCount: 0, notifyCount: 0 }).showClientFeatures, true)
})

test('an internal company already using client features keeps them (nothing vanishes)', () => {
  assert.equal(clientFeaturesFor({ companyType: 'internal', clientOrgCount: 2 }).showClientFeatures, true)
  assert.equal(clientFeaturesFor({ companyType: 'internal', clientOrgCount: 2 }).reason, 'has_client_orgs')
  assert.equal(clientFeaturesFor({ companyType: 'internal', notifyCount: 1 }).showClientFeatures, true)
  assert.equal(clientFeaturesFor({ companyType: 'internal', notifyCount: 1 }).reason, 'has_notify_lists')
})

let company, orgs, notifies, typeUpdates
const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT companyType FROM Companies WHERE id/i.test(q)) return { rows: String(params[0]) === '5' ? [{ companytype: company }] : [] }
    if (/FROM ClientOrganizations WHERE companyId = \$1\) AS orgs/i.test(q)) return { rows: [{ orgs, notifies }] }
    if (/^UPDATE Companies SET companyType/i.test(q)) {
      if (String(params[1]) !== '5') return { rows: [] }
      typeUpdates.push(params); company = params[0]; return { rows: [{ id: 5, name: 'Acme', companytype: params[0] }] }
    }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: () => {} })
set('../middleware/auth', { authenticateToken: (r, s, n) => n(), requirePlatformOwner: (r, s, n) => n() })
const router = require('./companies')
const handler = (method, route) => {
  const l = router.stack.find(x => x.route && x.route.path === route && x.route.methods[method])
  return l.route.stack[l.route.stack.length - 1].handle
}
async function call(method, route, user, { params = {}, body = {} } = {}) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler(method, route)({ user, params, body, query: {} }, res)
  return out
}
const admin = { role: 'superadmin', companyId: 5 }

test('GET /mine tells the caller whether to show client features', async () => {
  company = 'internal'; orgs = '0'; notifies = '0'
  let r = await call('get', '/mine', admin)
  assert.equal(r.status, 200); assert.equal(r.body.showClientFeatures, false)
  orgs = '1'
  r = await call('get', '/mine', admin); assert.equal(r.body.showClientFeatures, true)
  orgs = '0'; notifies = '3'
  r = await call('get', '/mine', admin); assert.equal(r.body.showClientFeatures, true)
  company = 'msp'; notifies = '0'
  r = await call('get', '/mine', admin); assert.equal(r.body.showClientFeatures, true)
  r = await call('get', '/mine', { role: 'superadmin', companyId: 99 }); assert.equal(r.status, 404)
})

test('platform owner can switch a company between internal and msp, nothing else', async () => {
  typeUpdates = []; company = 'internal'
  let r = await call('put', '/:id/type', { role: 'platform_owner' }, { params: { id: '5' }, body: { companyType: 'msp' } })
  assert.equal(r.status, 200); assert.equal(company, 'msp'); assert.match(r.body.message, /MSP/)
  r = await call('put', '/:id/type', { role: 'platform_owner' }, { params: { id: '5' }, body: { companyType: 'enterprise' } })
  assert.equal(r.status, 400); assert.equal(typeUpdates.length, 1)
  r = await call('put', '/:id/type', { role: 'platform_owner' }, { params: { id: '404' }, body: { companyType: 'internal' } })
  assert.equal(r.status, 404)
})
