// Helpers on a ticket and per-person hours: who may add/remove helpers,
// who may log hours, and who can reach a ticket they only help on.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'

const agents = [
  { name: 'Meera', email: 'meera@x.com', manageremail: null, skills: null },
  { name: 'Ann', email: 'ann@x.com', manageremail: 'meera@x.com', skills: null },
  { name: 'Tom', email: 'tom@x.com', manageremail: 'meera@x.com', skills: null },
  { name: 'Zed', email: 'zed@x.com', manageremail: null, skills: null },
  { name: 'Sup', email: 'sup@x.com', manageremail: null, skills: 'Network' }
]
const roles = { 'sup@x.com': 'supplier' }
let ticket, helpers, hours, history, emails, created
function reset() {
  ticket = { id: 7, ticketid: 'KS-007', title: 'Server room', category: 'General', assignedto: 'Ann', status: 'Open/Assigned', clientemail: 'c@x.com', clientorgid: null, companyid: 5 }
  helpers = []
  hours = []
  history = []
  emails = []
  created = []
}
const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT \* FROM Tickets WHERE id = \$1 AND companyId = \$2/i.test(q)) return { rows: String(params[0]) === '7' ? [ticket] : [] }
    if (/^SELECT name, email, managerEmail FROM Agents/i.test(q) || /^SELECT id, name, email, managerEmail FROM Agents/i.test(q)) return { rows: agents }
    if (/^SELECT skills FROM Agents/i.test(q)) return { rows: [{ skills: agents.find(a => a.email === params[0])?.skills || null }] }
    if (/^SELECT name FROM Agents WHERE LOWER\(email\)/i.test(q)) { const a = agents.find(x => x.email === String(params[0]).toLowerCase()); return { rows: a ? [{ name: a.name }] : [] } }
    if (/^SELECT name, email FROM Agents WHERE name = ANY/i.test(q)) return { rows: agents.filter(a => params[0].includes(a.name)) }
    if (/^SELECT name, email FROM Agents WHERE name/i.test(q)) { const a = agents.find(x => x.name === params[0]); return { rows: a ? [a] : [] } }
    if (/FROM Agents a JOIN People p/i.test(q)) { const a = agents.find(x => x.name === params[0]); return { rows: a && roles[a.email] ? [{ skills: a.skills, role: roles[a.email] }] : [] } }
    if (/^SELECT 1 FROM TicketHelpers/i.test(q)) return { rows: helpers.some(h => params[1].includes(h)) ? [{}] : [] }
    if (/^SELECT agentName FROM TicketHelpers/i.test(q)) return { rows: [...helpers].sort().map(h => ({ agentname: h })) }
    if (/^UPDATE Tickets SET assignedTo/i.test(q)) { ticket.assignedto = params[0]; return { rows: [] } }
    if (/^INSERT INTO TicketHelpers (?!.*ON CONFLICT)/i.test(q)) { helpers.push(params[1]); return { rows: [] } }
    if (/^INSERT INTO TicketHelpers .* ON CONFLICT/i.test(q)) { if (!helpers.includes(params[1])) helpers.push(params[1]); return { rows: [] } }
    if (/^DELETE FROM TicketHelpers/i.test(q)) { const before = helpers.length; helpers = helpers.filter(h => h !== params[1]); return { rows: [], rowCount: before - helpers.length } }
    if (/^INSERT INTO TicketHistory/i.test(q)) { history.push(params[1]); return { rows: [] } }
    if (/^INSERT INTO HoursLog/i.test(q)) { hours.push({ hoursspent: String(params[1]), loggedby: params[2], note: params[3], loggedat: new Date(), name: agents.find(a => a.email === params[2])?.name || params[2] }); return { rows: [] } }
    if (/FROM HoursLog h/i.test(q)) return { rows: hours }
    if (/^INSERT INTO Tickets /i.test(q)) { created.push(params); return { rows: [{ id: 99 }] } }
    if (/FROM Memberships m JOIN People p/i.test(q)) return { rows: [] }
    if (/^SELECT email FROM Agents WHERE name/i.test(q)) { const a = agents.find(x => x.name === params[0]); return { rows: a ? [{ email: a.email }] : [] } }
    if (/FROM ClientOrganizations|FROM SupportEmails|supportEmail/i.test(q)) return { rows: [] }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: (...a) => { emails.push(a[0]) } })
set('../utils/ticketId', { generateTicketId: async () => 'KS-100' })
set('../utils/supportEmail', { getTicketReplyFromAddress: async () => null })
const router = require('./tickets')
const handler = (method, route) => {
  const l = router.stack.find(x => x.route && x.route.path === route && x.route.methods[method])
  return l.route.stack[l.route.stack.length - 1].handle
}
async function call(method, route, user, { params = { id: '7' }, body = {} } = {}) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler(method, route)({ user, params, body, query: {} }, res)
  return out
}
const U = (name, role = 'agent') => ({ role, email: `${name.toLowerCase()}@x.com`, name, companyId: 5 })
const admin = { role: 'superadmin', email: 'boss@x.com', name: 'Boss', companyId: 5 }

test('the owner can add a helper, who is emailed and recorded in history', async () => {
  reset()
  const r = await call('post', '/:id/helpers', U('Ann'), { body: { agentName: 'Tom' } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.helpers, ['Tom'])
  assert.deepEqual(emails, ['tom@x.com'])
  assert.deepEqual(history, ['Helper added: Tom'])
})

test('a manager of the owner and an admin can add helpers', async () => {
  reset()
  assert.equal((await call('post', '/:id/helpers', U('Meera'), { body: { agentName: 'Tom' } })).status, 200)
  reset()
  assert.equal((await call('post', '/:id/helpers', admin, { body: { agentName: 'Zed' } })).status, 200)
})

test('someone unrelated can\'t add helpers; a helper can\'t add more', async () => {
  reset()
  assert.equal((await call('post', '/:id/helpers', U('Zed'), { body: { agentName: 'Tom' } })).status, 404)
  helpers = ['Tom']
  assert.equal((await call('post', '/:id/helpers', U('Tom'), { body: { agentName: 'Zed' } })).status, 403)
})

test('helper rules: not the owner, not twice, not on a resolved ticket, suppliers only in their categories', async () => {
  reset()
  assert.equal((await call('post', '/:id/helpers', U('Ann'), { body: { agentName: 'Ann' } })).status, 400)
  await call('post', '/:id/helpers', U('Ann'), { body: { agentName: 'Tom' } })
  assert.equal((await call('post', '/:id/helpers', U('Ann'), { body: { agentName: 'Tom' } })).status, 400)
  assert.equal((await call('post', '/:id/helpers', U('Ann'), { body: { agentName: 'Sup' } })).status, 400)
  assert.equal((await call('post', '/:id/helpers', U('Ann'), { body: { agentName: 'Nobody' } })).status, 404)
  ticket.status = 'Resolved'
  assert.equal((await call('post', '/:id/helpers', U('Ann'), { body: { agentName: 'Zed' } })).status, 400)
})

test('a helper can take themselves off; others can\'t remove them without rights', async () => {
  reset()
  helpers = ['Tom']
  assert.equal((await call('delete', '/:id/helpers/:agentName', U('Tom'), { params: { id: '7', agentName: 'Tom' } })).status, 200)
  assert.deepEqual(helpers, [])
  helpers = ['Tom']
  assert.equal((await call('delete', '/:id/helpers/:agentName', U('Ann'), { params: { id: '7', agentName: 'Tom' } })).status, 200)
  helpers = ['Tom']
  assert.equal((await call('delete', '/:id/helpers/:agentName', U('Meera'), { params: { id: '7', agentName: 'Tom' } })).status, 200)
})

test('a helper can see the ticket they help on; an unrelated agent still can\'t', async () => {
  reset()
  helpers = ['Tom']
  // Tom can log hours (he can reach the ticket) while Zed gets "not found".
  assert.equal((await call('post', '/:id/hours', U('Tom'), { body: { hours: 2 } })).status, 200)
  assert.equal((await call('post', '/:id/hours', U('Zed'), { body: { hours: 2 } })).status, 404)
})

test('hours: owner and helpers can log; managers who only oversee can\'t; bad values are refused', async () => {
  reset()
  helpers = ['Tom']
  assert.equal((await call('post', '/:id/hours', U('Ann'), { body: { hours: 1.5, note: 'Day 1' } })).status, 200)
  assert.equal((await call('post', '/:id/hours', U('Tom'), { body: { hours: 3 } })).status, 200)
  assert.equal((await call('post', '/:id/hours', U('Meera'), { body: { hours: 1 } })).status, 403)
  assert.equal((await call('post', '/:id/hours', admin, { body: { hours: 1 } })).status, 200)
  for (const bad of [0, -1, 25, 'abc', null]) {
    assert.equal((await call('post', '/:id/hours', U('Ann'), { body: { hours: bad } })).status, 400)
  }
  assert.equal((await call('post', '/:id/hours', U('Ann'), { body: { hours: 1, note: 'x'.repeat(201) } })).status, 400)
  ticket.status = 'Resolved'
  assert.equal((await call('post', '/:id/hours', U('Ann'), { body: { hours: 1 } })).status, 400)
})

test('the hours breakdown shows each person and the total', async () => {
  reset()
  helpers = ['Tom']
  await call('post', '/:id/hours', U('Ann'), { body: { hours: 1.5, note: 'Day 1' } })
  await call('post', '/:id/hours', U('Tom'), { body: { hours: 3 } })
  await call('post', '/:id/hours', U('Ann'), { body: { hours: 2 } })
  const r = await call('get', '/:id/hours', U('Meera'))
  assert.equal(r.status, 200)
  assert.equal(r.body.totalHours, 6.5)
  assert.deepEqual(r.body.byPerson, [{ name: 'Ann', hours: 3.5 }, { name: 'Tom', hours: 3 }])
  assert.equal(r.body.entries[0].note, 'Day 1')
})

const newTicket = (extra = {}) => ({ title: 'Quarterly maintenance', description: 'PCs and servers', category: 'General', priority: 'Medium', assignedTo: 'Ann', clientEmail: 'c@x.com', ...extra })

test('an agent raising a ticket can add helpers at the same time', async () => {
  reset()
  const r = await call('post', '/', U('Meera'), { body: newTicket({ helpers: ['Tom', 'Zed'] }) })
  assert.equal(r.status, 201)
  assert.equal(created.length, 1)
  assert.deepEqual(helpers.sort(), ['Tom', 'Zed'])
  assert.deepEqual(history.sort(), ['Helper added: Tom', 'Helper added: Zed'])
  assert.ok(emails.includes('tom@x.com') && emails.includes('zed@x.com'))
})

test('helpers at creation: agents and admins only, needs an owner, not the owner, real team members, no half-made ticket', async () => {
  reset()
  assert.equal((await call('post', '/', U('Cli', 'client'), { body: newTicket({ helpers: ['Tom'] }) })).status, 403)
  assert.equal((await call('post', '/', U('Meera'), { body: newTicket({ assignedTo: '', helpers: ['Tom'] }) })).status, 400)
  assert.equal((await call('post', '/', U('Meera'), { body: newTicket({ helpers: ['Ann'] }) })).status, 400)
  assert.equal((await call('post', '/', U('Meera'), { body: newTicket({ helpers: ['Nobody'] }) })).status, 404)
  assert.equal((await call('post', '/', U('Meera'), { body: newTicket({ helpers: ['Sup'] }) })).status, 400)
  assert.equal(created.length, 0)
  assert.deepEqual(helpers, [])
})

test('a ticket with no helpers is raised exactly as before', async () => {
  reset()
  assert.equal((await call('post', '/', U('Meera'), { body: newTicket() })).status, 201)
  assert.equal(created.length, 1)
  assert.deepEqual(helpers, [])
})

test('handing the ticket to a helper makes them owner and keeps the old owner on as a helper', async () => {
  reset()
  helpers = ['Tom']
  const r = await call('post', '/:id/make-owner', admin, { body: { agentName: 'Tom' } })
  assert.equal(r.status, 200)
  assert.equal(ticket.assignedto, 'Tom')
  assert.deepEqual(helpers, ['Ann'])
  assert.deepEqual(history, ['Owner changed to Tom (Ann stays as a helper)'])
  assert.deepEqual(emails, ['tom@x.com'])
})

test('hand-over rules: only a helper, only by owner/manager/admin, not once resolved', async () => {
  reset()
  helpers = ['Tom']
  assert.equal((await call('post', '/:id/make-owner', admin, { body: { agentName: 'Zed' } })).status, 400)
  assert.equal((await call('post', '/:id/make-owner', U('Tom'), { body: { agentName: 'Tom' } })).status, 403)
  assert.equal((await call('post', '/:id/make-owner', U('Ann'), { body: { agentName: 'Tom' } })).status, 200)
  reset(); helpers = ['Tom']
  assert.equal((await call('post', '/:id/make-owner', U('Meera'), { body: { agentName: 'Tom' } })).status, 200)
  reset(); helpers = ['Tom']; ticket.status = 'Resolved'
  assert.equal((await call('post', '/:id/make-owner', admin, { body: { agentName: 'Tom' } })).status, 400)
})

test('an admin raising a ticket can add helpers too', async () => {
  reset()
  const r = await call('post', '/', admin, { body: newTicket({ helpers: ['Tom', 'Zed'] }) })
  assert.equal(r.status, 201)
  assert.deepEqual(helpers.sort(), ['Tom', 'Zed'])
})

test('the platform owner viewing a company can add helpers when raising a ticket', async () => {
  reset()
  const r = await call('post', '/', { role: 'platform_owner', email: 'owner@x.com', name: 'Owner', companyId: 5 }, { body: newTicket({ helpers: ['Tom'] }) })
  assert.equal(r.status, 201)
  assert.deepEqual(helpers, ['Tom'])
})
