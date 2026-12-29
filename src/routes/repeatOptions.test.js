// The company's repeat choices: validation, duplicates, the cap, and
// company isolation.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'

let rows
function reset() { rows = [{ id: 1, companyid: 5, name: 'Every week', everyn: 1, unit: 'week', sortorder: 1 }, { id: 2, companyid: 5, name: 'Every month', everyn: 1, unit: 'month', sortorder: 2 }, { id: 9, companyid: 6, name: 'Other co', everyn: 2, unit: 'week', sortorder: 1 }] }
reset()
const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT id, name, everyN, unit FROM RepeatOptions WHERE companyId/i.test(q)) return { rows: rows.filter(r => r.companyid === params[0]).sort((a, b) => a.sortorder - b.sortorder) }
    if (/^SELECT COUNT\(\*\)/i.test(q)) return { rows: [{ n: String(rows.filter(r => r.companyid === params[0]).length) }] }
    if (/^SELECT id FROM RepeatOptions WHERE companyId = \$1 AND LOWER\(name\)/i.test(q)) return { rows: rows.filter(r => r.companyid === params[0] && r.name.toLowerCase() === params[1].toLowerCase() && (params[2] == null || r.id !== Number(params[2]))) }
    if (/^INSERT INTO RepeatOptions/i.test(q)) { const r = { id: 100 + rows.length, companyid: params[0], name: params[1], everyn: params[2], unit: params[3], sortorder: 99 }; rows.push(r); return { rows: [r] } }
    if (/^UPDATE RepeatOptions/i.test(q)) { const r = rows.find(x => x.id === Number(params[3]) && x.companyid === params[4]); if (!r) return { rows: [] }; Object.assign(r, { name: params[0], everyn: params[1], unit: params[2] }); return { rows: [r] } }
    if (/^DELETE FROM RepeatOptions/i.test(q)) { const before = rows.length; rows = rows.filter(r => !(r.id === Number(params[0]) && r.companyid === params[1])); return { rowCount: before - rows.length } }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
const router = require('./repeatOptions')
const handler = (method, route) => {
  const l = router.stack.find(x => x.route && x.route.path === route && x.route.methods[method])
  return l.route.stack[l.route.stack.length - 1].handle
}
async function call(method, route, { params = {}, body = {} } = {}) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler(method, route)({ user: { role: 'superadmin', companyId: 5 }, params, body }, res)
  return out
}

test('lists only this company\'s choices, in order, with plain field names', async () => {
  reset()
  const r = await call('get', '/')
  assert.deepEqual(r.body, [{ id: 1, name: 'Every week', every: 1, unit: 'week' }, { id: 2, name: 'Every month', every: 1, unit: 'month' }])
})

test('adding a choice: custom intervals work, names are tidied', async () => {
  reset()
  const r = await call('post', '/', { body: { name: '  Every   6 months ', every: 6, unit: 'month' } })
  assert.equal(r.status, 201)
  assert.deepEqual([r.body.name, r.body.every, r.body.unit], ['Every 6 months', 6, 'month'])
})

test('adding a choice: validation', async () => {
  reset()
  const bad = async body => (await call('post', '/', { body }))
  assert.match((await bad({ name: '', every: 1, unit: 'week' })).body.error, /name/)
  assert.match((await bad({ name: 'x'.repeat(41), every: 1, unit: 'week' })).body.error, /under 40/)
  assert.match((await bad({ name: 'A', every: 1, unit: 'fortnight' })).body.error, /days, weeks, months or years/)
  assert.match((await bad({ name: 'A', every: 0, unit: 'week' })).body.error, /whole number/)
  assert.match((await bad({ name: 'A', every: 1.5, unit: 'week' })).body.error, /whole number/)
  assert.match((await bad({ name: 'A', every: 6, unit: 'year' })).body.error, /too long/)
  assert.equal((await bad({ name: 'every week', every: 1, unit: 'week' })).status, 409) // same name, any capitals
  assert.equal(rows.length, 3)
})

test('at most 20 choices per company', async () => {
  reset()
  for (let i = 0; i < 18; i++) rows.push({ id: 200 + i, companyid: 5, name: `Filler ${i}`, everyn: 1, unit: 'day', sortorder: 50 + i })
  assert.equal((await call('post', '/', { body: { name: 'Twentieth?', every: 1, unit: 'day' } })).status, 400)
})

test('editing and deleting stay inside the company', async () => {
  reset()
  const edited = await call('put', '/:id', { params: { id: '1' }, body: { name: 'Every 2 weeks', every: 2, unit: 'week' } })
  assert.equal(edited.status, 200); assert.equal(edited.body.every, 2)
  assert.equal((await call('put', '/:id', { params: { id: '9' }, body: { name: 'Hijack', every: 1, unit: 'day' } })).status, 404)
  assert.equal((await call('put', '/:id', { params: { id: '1' }, body: { name: 'Every month', every: 1, unit: 'week' } })).status, 409)
  assert.equal((await call('delete', '/:id', { params: { id: '9' } })).status, 404)
  assert.equal((await call('delete', '/:id', { params: { id: '2' } })).status, 200)
  assert.deepEqual(rows.filter(r => r.companyid === 5).map(r => r.id), [1])
})
