// Setting up, editing, pausing and stopping recurring jobs.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'

let jobs, inserted
const inDays = n => new Date(Date.now() + n * 864e5)
const stored = (extra = {}) => ({ id: 1, companyid: 5, title: 'Monthly server check', description: 'Check', category: 'General', priority: 'Medium', clientemail: 'boss@x.com', clientorgid: null, assignedto: 'Ann', helpers: ['Tom'], repeatname: 'Every month', repeatevery: 1, repeatunit: 'month', firstrunat: inDays(10), nextrunat: inDays(10), leaddays: 3, isactive: true, ...extra })
function reset() { jobs = [stored(), stored({ id: 2, companyid: 6 })]; inserted = [] }
reset()
const agents = [{ name: 'Ann' }, { name: 'Tom' }, { name: 'Zed' }, { name: 'Sup' }]
const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT 1 FROM Categories/i.test(q)) return { rows: params[0] === 'General' ? [{}] : [] }
    if (/^SELECT id FROM ClientOrganizations/i.test(q)) return { rows: params[0] === 7 && params[1] === 5 ? [{ id: 7 }] : [] }
    if (/^SELECT name FROM Agents WHERE name = ANY/i.test(q)) return { rows: agents.filter(a => params[0].includes(a.name)) }
    if (/FROM Agents a JOIN People p/i.test(q)) return { rows: params[0] === 'Sup' ? [{ skills: 'Network', role: 'supplier' }] : [] }
    if (/FROM RepeatOptions WHERE id/i.test(q)) return { rows: String(params[0]) === '3' ? [{ name: 'Every 2 weeks', everyn: 2, unit: 'week' }] : [] }
    if (/FROM Companies WHERE id/i.test(q)) return { rows: [{ timezone: 'UTC' }] }
    if (/^SELECT \* FROM RecurringJobs WHERE id/i.test(q)) return { rows: jobs.filter(j => String(j.id) === String(params[0]) && j.companyid === params[1]) }
    if (/^SELECT j\.\* FROM RecurringJobs j/i.test(q) || /^SELECT j\.\*, o\.name/i.test(q)) return { rows: jobs.filter(j => j.companyid === params[0]) }
    if (/^INSERT INTO RecurringJobs/i.test(q)) { inserted.push(params); return { rows: [stored({ id: 50, title: params[1], repeatname: params[9], repeatevery: params[10], repeatunit: params[11], firstrunat: params[12], nextrunat: params[12], leaddays: params[13], endsat: params[15], notifyemails: params[16] })] } }
    if (/^UPDATE RecurringJobs SET title/i.test(q)) { const j = jobs.find(x => x.id === params[15]); Object.assign(j, { title: params[0], repeatname: params[8], repeatevery: params[9], repeatunit: params[10], firstrunat: params[11], nextrunat: params[12], endsat: params[13], notifyemails: params[14] }); return { rows: [j] } }
    if (/^UPDATE RecurringJobs SET isActive = false/i.test(q)) { const j = jobs.find(x => x.id === params[0]); j.isactive = false; return { rows: [j] } }
    if (/^UPDATE RecurringJobs SET isActive = true/i.test(q)) { const j = jobs.find(x => x.id === params[1]); Object.assign(j, { isactive: true, nextrunat: params[0] }); return { rows: [j] } }
    if (/^DELETE FROM RecurringJobs/i.test(q)) { const before = jobs.length; jobs = jobs.filter(j => !(String(j.id) === String(params[0]) && j.companyid === params[1])); return { rowCount: before - jobs.length } }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: () => {} })
set('../utils/ticketId', { generateTicketId: async () => 'KS-1' })
set('../utils/supportEmail', { getTicketReplyFromAddress: async () => null })
const router = require('./recurringJobs')
const handler = (method, route) => {
  const l = router.stack.find(x => x.route && x.route.path === route && x.route.methods[method])
  return l.route.stack[l.route.stack.length - 1].handle
}
async function call(method, route, { params = {}, body = {} } = {}) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler(method, route)({ user: { role: 'superadmin', companyId: 5, email: 'boss@x.com', name: 'Boss' }, params, body }, res)
  return out
}
const good = (extra = {}) => ({ title: 'Monthly server check', description: 'Check the racks', category: 'General', priority: 'Medium', assignedTo: 'Ann', helpers: ['Tom'], firstRunAt: inDays(5).toISOString(), repeatOptionId: 3, leadDays: 5, ...extra })

test('lists only this company\'s jobs', async () => {
  reset()
  const r = await call('get', '/')
  assert.deepEqual(r.body.map(j => j.id), [1])
  assert.equal(r.body[0].repeatName, 'Every month')
})

test('setting up a job stores a copy of the repeat choice and starts at the first date', async () => {
  reset()
  const r = await call('post', '/', { body: good({ clientOrgId: 7 }) })
  assert.equal(r.status, 201)
  const p = inserted[0]
  assert.deepEqual([p[9], p[10], p[11]], ['Every 2 weeks', 2, 'week'])
  assert.equal(p[5], 'boss@x.com'); assert.equal(p[6], 7); assert.deepEqual(p[8], ['Tom']); assert.equal(p[13], 5)
  assert.equal(r.body.nextRunAt.getTime(), r.body.firstRunAt.getTime())
})

test('setup validation', async () => {
  reset()
  const bad = async (extra, code, re) => { const r = await call('post', '/', { body: good(extra) }); assert.equal(r.status, code, JSON.stringify(extra)); assert.match(r.body.error, re) }
  await bad({ title: ' ' }, 400, /title/)
  await bad({ description: '' }, 400, /Describe/)
  await bad({ priority: 'Whenever' }, 400, /priority/)
  await bad({ category: 'Nope' }, 400, /categories/)
  await bad({ clientOrgId: 99 }, 404, /client/)
  await bad({ assignedTo: null }, 400, /owner before/)
  await bad({ assignedTo: 'Tom', helpers: ['Tom'] }, 400, /can't also be a helper/)
  await bad({ helpers: ['Nobody'] }, 404, /isn't on your team/)
  await bad({ assignedTo: 'Sup', helpers: [] }, 400, /supplier who doesn't cover/)
  await bad({ leadDays: 31 }, 400, /0 to 30/)
  await bad({ firstRunAt: undefined }, 400, /first one is due/)
  await bad({ firstRunAt: inDays(-1).toISOString() }, 400, /future/)
  await bad({ repeatOptionId: undefined }, 400, /repeat choices/)
  await bad({ repeatOptionId: 99 }, 404, /no longer exists/)
  assert.equal(inserted.length, 0)
})

test('editing details leaves the schedule alone; changing the date or repeat re-bases it', async () => {
  reset()
  const before = jobs[0].nextrunat
  const same = await call('put', '/:id', { params: { id: '1' }, body: good({ title: 'Renamed', firstRunAt: before.toISOString(), repeatOptionId: undefined }) })
  assert.equal(same.status, 200); assert.equal(same.body.title, 'Renamed')
  assert.equal(same.body.nextRunAt.getTime(), before.getTime()); assert.equal(same.body.repeatName, 'Every month')
  const newDate = inDays(20)
  const moved = await call('put', '/:id', { params: { id: '1' }, body: good({ firstRunAt: newDate.toISOString(), repeatOptionId: 3 }) })
  assert.equal(moved.body.nextRunAt.getTime(), newDate.getTime()); assert.equal(moved.body.firstRunAt.getTime(), newDate.getTime())
  assert.equal(moved.body.repeatName, 'Every 2 weeks')
  assert.equal((await call('put', '/:id', { params: { id: '1' }, body: good({ firstRunAt: inDays(-2).toISOString() }) })).status, 400)
  assert.equal((await call('put', '/:id', { params: { id: '2' }, body: good() })).status, 404) // another company's job
})

test('pausing, resuming (past dates move on, nothing is raised for the pause) and stopping', async () => {
  reset()
  assert.equal((await call('post', '/:id/pause', { params: { id: '1' } })).body.isActive, false)
  jobs[0].nextrunat = inDays(-40); jobs[0].firstrunat = inDays(-70)
  const resumed = await call('post', '/:id/resume', { params: { id: '1' } })
  assert.equal(resumed.body.isActive, true)
  assert.ok(resumed.body.nextRunAt > new Date()) // jumped to a future occurrence
  assert.equal((await call('post', '/:id/pause', { params: { id: '2' } })).status, 404)
  assert.equal((await call('delete', '/:id', { params: { id: '2' } })).status, 404)
  assert.equal((await call('delete', '/:id', { params: { id: '1' } })).status, 200)
  assert.equal(jobs.filter(j => j.companyid === 5).length, 0)
})

test('end date: saved, validated, kept when not sent, changed or removed; the list shows ended and upcoming dates', async () => {
  reset()
  const end = inDays(120)
  const made = await call('post', '/', { body: good({ endsAt: end.toISOString() }) })
  assert.equal(made.status, 201)
  assert.equal(inserted[0][15].getTime(), end.getTime())
  assert.equal(made.body.endsAt.getTime(), end.getTime()); assert.equal(made.body.ended, false)
  const bad = async (extra, re) => { const r = await call('post', '/', { body: good(extra) }); assert.equal(r.status, 400); assert.match(r.body.error, re) }
  await bad({ endsAt: 'nope' }, /valid end date/)
  await bad({ endsAt: inDays(2).toISOString() }, /after the first one/) // good() starts in 5 days
  await bad({ endsAt: inDays(5000).toISOString() }, /within the next 10 years/)
  assert.equal(inserted.length, 1)

  // Editing without mentioning the end date keeps it; null removes it; a new date replaces it.
  jobs[0].endsat = end
  const keep = await call('put', '/:id', { params: { id: '1' }, body: good({ firstRunAt: jobs[0].nextrunat.toISOString(), repeatOptionId: undefined, title: 'Kept' }) })
  assert.equal(keep.body.endsAt.getTime(), end.getTime())
  const cleared = await call('put', '/:id', { params: { id: '1' }, body: good({ firstRunAt: jobs[0].nextrunat.toISOString(), repeatOptionId: undefined, endsAt: null }) })
  assert.equal(cleared.body.endsAt, null)
  const later = inDays(300)
  const moved = await call('put', '/:id', { params: { id: '1' }, body: good({ firstRunAt: jobs[0].nextrunat.toISOString(), repeatOptionId: undefined, endsAt: later.toISOString() }) })
  assert.equal(moved.body.endsAt.getTime(), later.getTime())
  // Moving the next due date past the end date is refused rather than silently ending the job.
  jobs[0].endsat = inDays(30)
  const past = await call('put', '/:id', { params: { id: '1' }, body: good({ firstRunAt: inDays(40).toISOString(), repeatOptionId: undefined }) })
  assert.equal(past.status, 400); assert.match(past.body.error, /after the first one/)

  // The list: the next three due dates; an ended job has none and says so.
  jobs[0].endsat = null; jobs[0].firstrunat = jobs[0].nextrunat
  const listed = await call('get', '/')
  assert.equal(listed.body[0].upcoming.length, 3); assert.equal(listed.body[0].ended, false)
  assert.ok(listed.body[0].upcoming[1] > listed.body[0].upcoming[0])
  jobs[0].endsat = new Date(jobs[0].nextrunat.getTime() + 40 * 864e5) // monthly: this one and the next fit, a third doesn't
  assert.equal((await call('get', '/')).body[0].upcoming.length, 2)
  jobs[0].nextrunat = inDays(-1); jobs[0].endsat = inDays(-2)
  const ended = (await call('get', '/')).body[0]
  assert.equal(ended.ended, true)
})

test('notify client: saved as a clean list, validated, kept when not sent, changed or cleared', async () => {
  reset()
  const made = await call('post', '/', { body: good({ notifyClient: 'Ops@Globex.com; ops@globex.com, it@globex.com' }) })
  assert.equal(made.status, 201)
  assert.equal(inserted[0][16], 'ops@globex.com,it@globex.com') // lower-cased, no duplicates
  assert.deepEqual(made.body.notifyClient, ['ops@globex.com', 'it@globex.com'])
  const none = await call('post', '/', { body: good() })
  assert.equal(inserted[1][16], null); assert.deepEqual(none.body.notifyClient, [])
  const bad = await call('post', '/', { body: good({ notifyClient: 'not-an-email' }) })
  assert.equal(bad.status, 400); assert.match(bad.body.error, /doesn't look like an email/)
  const many = await call('post', '/', { body: good({ notifyClient: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com'] }) })
  assert.equal(many.status, 400); assert.match(many.body.error, /up to 5/)
  assert.equal(inserted.length, 2)

  jobs[0].notifyemails = 'ops@globex.com'
  const same = { firstRunAt: jobs[0].nextrunat.toISOString(), repeatOptionId: undefined }
  assert.equal((await call('put', '/:id', { params: { id: '1' }, body: good(same) })).body.notifyClient[0], 'ops@globex.com') // not mentioned: kept
  assert.deepEqual((await call('put', '/:id', { params: { id: '1' }, body: good({ ...same, notifyClient: 'new@globex.com' }) })).body.notifyClient, ['new@globex.com'])
  assert.deepEqual((await call('put', '/:id', { params: { id: '1' }, body: good({ ...same, notifyClient: '' }) })).body.notifyClient, [])
})
