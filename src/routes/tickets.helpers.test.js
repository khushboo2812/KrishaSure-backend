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
let jobInserts, failJobInsert, ticketRestores, ticket, helpers, hours, history, emails, subjects, created, seriesUpdates, scheduleUpdates
function reset() {
  ticket = { id: 7, ticketid: 'KS-007', title: 'Server room', category: 'General', assignedto: 'Ann', status: 'Open/Assigned', clientemail: 'c@x.com', clientorgid: null, companyid: 5 }
  helpers = []
  hours = []
  history = []
  emails = []
  subjects = []
  jobInserts = []
  failJobInsert = false
  ticketRestores = []
  created = []
  seriesUpdates = []
  scheduleUpdates = []
}
const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT t\.\*, p\.name AS clientName/i.test(q) && /WHERE t\.id = \$1/i.test(q)) return { rows: String(params[0]) === '7' ? [{ ...ticket, helpers: [...helpers] }] : [] }
    if (/^SELECT \* FROM Tickets WHERE id = \$1 AND companyId = \$2/i.test(q)) return { rows: String(params[0]) === '7' ? [{ ...ticket }] : [] }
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
    if (/^UPDATE Tickets SET recurrenceSeriesId = id/i.test(q)) { seriesUpdates.push(params[0]); return { rows: [] } }
    if (/^UPDATE Tickets SET scheduledFor/i.test(q)) { scheduleUpdates.push(params); return { rows: [] } }
    if (/^UPDATE Tickets SET status/i.test(q)) return { rows: [] }
    if (/^SELECT 1 FROM Tickets WHERE recurrenceSeriesId/i.test(q)) return { rows: [] }
    if (/^SELECT a\.email FROM TicketHelpers h JOIN Agents/i.test(q)) return { rows: [] }
    if (/FROM Companies WHERE id/i.test(q)) return { rows: [{ businessdays: 'Mon,Tue,Wed,Thu,Fri', businesshoursstart: '09:00', businesshoursend: '17:00', timezone: 'Africa/Nairobi' }] }
    if (/FROM RepeatOptions WHERE id/i.test(q)) return { rows: String(params[0]) === '3' ? [{ name: 'Every 2 weeks', everyn: 2, unit: 'week' }] : [] }
    if (/^INSERT INTO Tickets /i.test(q)) { created.push(params); return { rows: [{ id: 99 }] } }
    if (/FROM Memberships m JOIN People p/i.test(q)) return { rows: [] }
    if (/^SELECT 1 FROM Categories/i.test(q)) return { rows: params[0] === 'General' ? [{}] : [] }
    if (/^SELECT name FROM Agents WHERE name = ANY/i.test(q)) return { rows: agents.filter(x => params[0].includes(x.name)) }
    if (/^UPDATE Tickets SET recurrence = NULL/i.test(q)) {
      if (!ticket.recurrence) return { rows: [] }
      ticket.recurrence = null; ticket.recurrenceevery = null; ticket.recurrenceunit = null; ticket.recurrenceendsat = null; ticket.recurrenceseriesid = null
      return { rows: [{ id: ticket.id }] }
    }
    if (/^UPDATE Tickets SET recurrence = \$1/i.test(q)) { ticketRestores.push(params); ticket.recurrence = params[0]; return { rows: [] } }
    if (/^INSERT INTO RecurringJobs/i.test(q)) { if (failJobInsert) throw new Error('db down'); jobInserts.push(params); return { rows: [{ id: 42 }] } }
    if (/^UPDATE Tickets SET recurringJobId/i.test(q)) { ticket.recurringjobid = params[0]; return { rows: [] } }
    if (/^SELECT email FROM Agents WHERE name/i.test(q)) { const a = agents.find(x => x.name === params[0]); return { rows: a ? [{ email: a.email }] : [] } }
    if (/FROM ClientOrganizations|FROM SupportEmails|supportEmail/i.test(q)) return { rows: [] }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: (...a) => { emails.push(a[0]); subjects.push(a[1]) } })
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

// ---- Scheduled and repeating work ---------------------------------------
const inDays = n => new Date(Date.now() + n * 864e5).toISOString()

test('an agent or admin can schedule a ticket and make it repeat', async () => {
  reset()
  const r = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: inDays(10), repeatOptionId: 3 }) })
  assert.equal(r.status, 201)
  const p = created[0]
  assert.ok(p[11] instanceof Date && p[11] > new Date())
  assert.deepEqual([p[12], p[13], p[14]], ['Every 2 weeks', 2, 'week']) // the choice's interval is copied onto the ticket
  assert.deepEqual(seriesUpdates, [99]) // the first ticket names its own series
  reset()
  assert.equal((await call('post', '/', admin, { body: newTicket({ scheduledFor: inDays(3) }) })).status, 201)
  assert.equal(seriesUpdates.length, 0) // a one-off has no series
  assert.equal(created[0][12], null)
  // The first release's words still work.
  reset()
  await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: inDays(10), recurrence: 'monthly' }) })
  assert.deepEqual([created[0][12], created[0][13], created[0][14]], ['Every month', 1, 'month'])
})

test('scheduling rules at creation: staff only, future date, a repeat needs a date', async () => {
  reset()
  assert.equal((await call('post', '/', U('Cli', 'client'), { body: newTicket({ assignedTo: undefined, scheduledFor: inDays(3) }) })).status, 403)
  const past = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: inDays(-1) }) })
  assert.equal(past.status, 400); assert.match(past.body.error, /future/)
  const noDate = await call('post', '/', U('Meera'), { body: newTicket({ repeatOptionId: 3 }) })
  assert.equal(noDate.status, 400)
  const gone = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: inDays(3), repeatOptionId: 99 }) })
  assert.equal(gone.status, 404); assert.match(gone.body.error, /no longer exists/)
  assert.equal(created.length, 0)
  // An ordinary ticket is untouched.
  assert.equal((await call('post', '/', U('Meera'), { body: newTicket() })).status, 201)
  assert.equal(created[0][11], null)
})

test('the owner can reschedule, stop the repeat or clear the schedule; others cannot', async () => {
  reset()
  const when = inDays(20)
  const r = await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, repeatOptionId: 3 } })
  assert.equal(r.status, 200)
  assert.deepEqual(scheduleUpdates[0].slice(1, 5), ['Every 2 weeks', 2, 'week', 7]) // series id falls back to the ticket
  assert.match(history[0], /Scheduled for .*repeats: Every 2 weeks/)
  // Moving the date but keeping the repeat the ticket already has (even if its choice was later deleted).
  ticket.recurrence = 'Every 6 months'; ticket.recurrenceevery = 6; ticket.recurrenceunit = 'month'
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, keepRepeat: true } })
  assert.deepEqual(scheduleUpdates[1].slice(1, 4), ['Every 6 months', 6, 'month'])
  assert.equal((await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, repeatOptionId: 99 } })).status, 404)
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when } })
  assert.equal(scheduleUpdates[2][1], null) // repeat stopped, date kept
  await call('put', '/:id/schedule', admin, { body: {} })
  assert.deepEqual(scheduleUpdates[3].slice(0, 4), [null, null, null, null])
  assert.equal(history[history.length - 1], 'Schedule removed')
  helpers = ['Tom'] // a helper can reach the ticket but not change its schedule
  assert.equal((await call('put', '/:id/schedule', U('Tom'), { body: { scheduledFor: when } })).status, 403)
  assert.equal((await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: inDays(-2) } })).status, 400)
  ticket.status = 'Resolved'
  assert.equal((await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when } })).status, 400)
})

test('resolving a repeating ticket creates the next one and says so', async () => {
  reset()
  ticket.recurrence = 'Every week'; ticket.recurrenceevery = 1; ticket.recurrenceunit = 'week'; ticket.scheduledfor = inDays(-3); ticket.recurrenceseriesid = 7; ticket.description = 'd'; ticket.priority = 'Low'
  const r = await call('put', '/:id', U('Ann'), { body: { status: 'Resolved', assignedTo: 'Ann', resolvedAt: new Date().toISOString() } })
  assert.equal(r.status, 200)
  assert.equal(r.body.nextTicket.ticketId, 'KS-100')
  assert.equal(created.length, 1)
  assert.equal(created[0][11], 'Every week')
  assert.ok(created[0][10] > new Date()) // the next one is in the future
  // An ordinary ticket resolves exactly as before.
  reset()
  const plain = await call('put', '/:id', U('Ann'), { body: { status: 'Resolved', assignedTo: 'Ann', resolvedAt: new Date().toISOString() } })
  assert.equal(plain.status, 200); assert.equal(plain.body.nextTicket, undefined); assert.equal(created.length, 0)
})

test('repeat end date: saved on create and on the schedule, validated, kept when not sent, cleared with null', async () => {
  reset()
  const first = inDays(3), end = inDays(60)
  const ok = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: first, repeatOptionId: 3, repeatEndsAt: end }) })
  assert.equal(ok.status, 201)
  assert.equal(new Date(created[0][15]).getTime(), new Date(end).getTime())
  const before = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: first, repeatOptionId: 3, repeatEndsAt: inDays(2) }) })
  assert.equal(before.status, 400); assert.match(before.body.error, /after the first one/)
  const noRepeat = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: first, repeatEndsAt: end }) })
  assert.equal(noRepeat.status, 400); assert.match(noRepeat.body.error, /Choose a repeat before/)
  assert.equal(created.length, 1)

  const when = inDays(20)
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, repeatOptionId: 3, repeatEndsAt: end } })
  assert.equal(new Date(scheduleUpdates[0][5]).getTime(), new Date(end).getTime())
  // Moving the date without mentioning the end date keeps the one it has.
  ticket.recurrence = 'Every 2 weeks'; ticket.recurrenceevery = 2; ticket.recurrenceunit = 'week'; ticket.recurrenceendsat = end
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, keepRepeat: true } })
  assert.equal(new Date(scheduleUpdates[1][5]).getTime(), new Date(end).getTime())
  // ...unless the new date is past it.
  const late = await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: inDays(90), keepRepeat: true } })
  assert.equal(late.status, 400); assert.match(late.body.error, /after the first one/)
  // null removes it; no repeat means no end date.
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, keepRepeat: true, repeatEndsAt: null } })
  assert.equal(scheduleUpdates[2][5], null)
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when } })
  assert.equal(scheduleUpdates[3][5], null)
  assert.equal((await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, repeatEndsAt: end } })).status, 400)
})

test('notify client on a scheduled ticket: saved, emailed, and only for staff with a date', async () => {
  reset()
  const ok = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: inDays(3), notifyClient: 'Ops@Globex.com, it@globex.com' }) })
  assert.equal(ok.status, 201)
  assert.equal(created[0][16], 'ops@globex.com,it@globex.com')
  assert.ok(emails.includes('ops@globex.com') && emails.includes('it@globex.com'))
  const noDate = await call('post', '/', U('Meera'), { body: newTicket({ notifyClient: 'ops@globex.com' }) })
  assert.equal(noDate.status, 400); assert.match(noDate.body.error, /Pick a scheduled time/)
  const bad = await call('post', '/', U('Meera'), { body: newTicket({ scheduledFor: inDays(3), notifyClient: 'nope' }) })
  assert.equal(bad.status, 400)
  const client = await call('post', '/', U('Clara', 'client'), { body: newTicket({ notifyClient: 'ops@globex.com' }) })
  assert.equal(client.status, 403)
  assert.equal(created.length, 1)
  await call('post', '/', U('Meera'), { body: newTicket() })
  assert.equal(created[1][16], null)
})

test('notify client on an existing ticket: add, change, clear; new addresses told now, others if the time moves', async () => {
  reset()
  const when = inDays(20)
  // Adding addresses to a ticket that had none: they're told straight away.
  const added = await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, notifyClient: 'Ops@Globex.com, it@globex.com' } })
  assert.equal(added.status, 200); assert.deepEqual(added.body.notifyClient, ['ops@globex.com', 'it@globex.com'])
  assert.equal(scheduleUpdates[0][6], 'ops@globex.com,it@globex.com')
  assert.deepEqual(emails, ['ops@globex.com', 'it@globex.com'])
  assert.match(subjects[0], /Planned work scheduled/)
  assert.match(history[history.length - 1], /Client notified: ops@globex.com, it@globex.com/)

  // Same list, same time: nobody is emailed again. Not mentioning the list keeps it.
  ticket.scheduledfor = when; ticket.notifyemails = 'ops@globex.com,it@globex.com'
  emails.length = 0; subjects.length = 0
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when } })
  assert.equal(scheduleUpdates[1][6], 'ops@globex.com,it@globex.com'); assert.equal(emails.length, 0)

  // The time moves: everyone already on the list hears about it; a new address hears it as new.
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: inDays(25), notifyClient: 'ops@globex.com,new@globex.com' } })
  assert.deepEqual(emails.sort(), ['new@globex.com', 'ops@globex.com'])
  assert.match(subjects[emails.indexOf('ops@globex.com')], /rescheduled/); assert.match(subjects[emails.indexOf('new@globex.com')], /Planned work scheduled/)
  assert.equal(scheduleUpdates[2][6], 'ops@globex.com,new@globex.com') // it@ was removed, and isn't emailed

  // Clearing the list, and removing the schedule clears it too.
  emails.length = 0
  await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, notifyClient: '' } })
  assert.equal(scheduleUpdates[3][6], null); assert.equal(emails.length, 0)
  await call('put', '/:id/schedule', U('Ann'), { body: {} })
  assert.equal(scheduleUpdates[4][6], null)
  assert.equal((await call('put', '/:id/schedule', U('Ann'), { body: { scheduledFor: when, notifyClient: 'nope' } })).status, 400)
  assert.equal((await call('put', '/:id/schedule', U('Ann'), { body: { notifyClient: 'ops@globex.com' } })).status, 400) // no date
})

test('email the client now: to everyone listed, only by those who manage the schedule, only on open scheduled tickets', async () => {
  reset()
  ticket.scheduledfor = inDays(5); ticket.notifyemails = 'ops@globex.com,it@globex.com'
  const ok = await call('post', '/:id/notify-client', U('Ann'))
  assert.equal(ok.status, 200); assert.deepEqual(ok.body.notified, ['ops@globex.com', 'it@globex.com'])
  assert.deepEqual(emails, ['ops@globex.com', 'it@globex.com'])
  assert.match(history[history.length - 1], /Client notified: ops@globex.com, it@globex.com/)
  helpers = ['Tom']
  assert.equal((await call('post', '/:id/notify-client', U('Tom'))).status, 403)
  ticket.notifyemails = null
  const none = await call('post', '/:id/notify-client', U('Ann')); assert.equal(none.status, 400); assert.match(none.body.error, /client email address/)
  ticket.notifyemails = 'ops@globex.com'; ticket.status = 'Resolved'
  assert.equal((await call('post', '/:id/notify-client', U('Ann'))).status, 400)
})

const repeating = () => Object.assign(ticket, { scheduledfor: inDays(10), recurrence: 'Every 6 months', recurrenceevery: 6, recurrenceunit: 'month', description: 'Check PCs', priority: 'Low', notifyemails: 'ops@globex.com', recurrenceseriesid: 7 })

test('next due: shown for an open repeating ticket, empty once the end date has passed or with no repeat', async () => {
  reset(); repeating()
  const r = await call('get', '/:id/next-due', U('Ann'))
  assert.equal(r.body.repeats, true)
  const first = new Date(ticket.scheduledfor)
  assert.ok(r.body.nextDue > first && r.body.nextDue.getUTCMonth() === (first.getUTCMonth() + 6) % 12)
  ticket.recurrenceendsat = inDays(30) // ends before the next one
  const ended = await call('get', '/:id/next-due', U('Ann'))
  assert.equal(ended.body.repeats, true); assert.equal(ended.body.nextDue, null)
  reset(); assert.deepEqual((await call('get', '/:id/next-due', U('Ann'))).body, { repeats: false, nextDue: null })
  repeating(); ticket.status = 'Resolved'
  assert.equal((await call('get', '/:id/next-due', U('Ann'))).body.repeats, false)
})

test('make a recurring job from a repeating ticket: the job takes over, the ticket stays as the first run', async () => {
  reset(); repeating(); helpers = ['Tom']; ticket.recurrenceendsat = inDays(900)
  const first = ticket.scheduledfor, ends = ticket.recurrenceendsat
  const r = await call('post', '/:id/make-recurring-job', admin)
  assert.equal(r.status, 201); assert.equal(r.body.jobId, 42)
  const p = jobInserts[0]
  assert.equal(p[1], 'Server room'); assert.equal(p[7], 'Ann'); assert.deepEqual(p[8], ['Tom'])
  assert.deepEqual([p[9], p[10], p[11]], ['Every 6 months', 6, 'month'])
  assert.equal(p[12], first) // counted from the ticket's own date, so no drift
  assert.ok(new Date(p[13]) > new Date(first)) // the next one, not the ticket itself
  assert.equal(p[16], ends); assert.equal(p[17], 'ops@globex.com')
  assert.equal(ticket.recurrence, null); assert.equal(ticket.recurringjobid, 42) // its own repeat is off, and it knows its job
  assert.match(history[history.length - 1], /Made a recurring job \(Every 6 months\)/)
  // A second click doesn't make another job.
  assert.equal((await call('post', '/:id/make-recurring-job', admin)).status, 400)
  assert.equal(jobInserts.length, 1)
})

test('make a recurring job: admins only, needs a repeat, not resolved, not past the end date, put back if saving fails', async () => {
  reset(); repeating()
  assert.equal((await call('post', '/:id/make-recurring-job', U('Ann'))).status, 403)
  ticket.recurrenceendsat = inDays(30)
  const past = await call('post', '/:id/make-recurring-job', admin)
  assert.equal(past.status, 400); assert.match(past.body.error, /nothing left to repeat/)
  assert.equal(ticket.recurrence, 'Every 6 months') // untouched
  reset(); repeating(); ticket.status = 'Resolved'
  assert.equal((await call('post', '/:id/make-recurring-job', admin)).status, 400)
  reset(); repeating(); ticket.recurrence = null; ticket.recurrenceevery = null; ticket.recurrenceunit = null
  assert.equal((await call('post', '/:id/make-recurring-job', admin)).status, 400)
  reset(); repeating(); failJobInsert = true
  assert.equal((await call('post', '/:id/make-recurring-job', admin)).status, 500)
  assert.equal(ticket.recurrence, 'Every 6 months'); assert.equal(ticketRestores.length, 1) // the repeat was put back
  reset(); repeating(); ticket.category = 'Gone'
  const bad = await call('post', '/:id/make-recurring-job', admin)
  assert.equal(bad.status, 400); assert.equal(ticket.recurrence, 'Every 6 months')
})

test('a notified client can open the ticket, without the staffing or the other addresses; a stranger cannot', async () => {
  reset(); helpers = ['Tom']
  Object.assign(ticket, { clientemail: 'boss@x.com', notifyemails: 'ops@globex.com,it@globex.com' })
  const client = e => ({ role: 'client', email: e, name: 'Client', companyId: 5 })
  const ok = await call('get', '/:id', client('ops@globex.com'))
  assert.equal(ok.status, 200); assert.equal(ok.body.ticketid, 'KS-007')
  assert.deepEqual(ok.body.helpers, []); assert.equal(ok.body.notifyemails, null) // nothing internal, and no one else's address
  const stranger = await call('get', '/:id', client('other@globex.com'))
  assert.equal(stranger.status, 404)
  // Staff still see it all.
  const staff = await call('get', '/:id', admin)
  assert.deepEqual(staff.body.helpers, ['Tom']); assert.equal(staff.body.notifyemails, 'ops@globex.com,it@globex.com')
})
