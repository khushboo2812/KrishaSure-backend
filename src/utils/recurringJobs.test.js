// The background run that raises tickets for recurring jobs.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'

let db, emails
function reset() { db = { jobs: [], tickets: [], helpers: [], history: [], updates: [], claimFails: false, failInsert: false, agents: [{ name: 'Ann', email: 'ann@x.com' }, { name: 'Tom', email: 'tom@x.com' }] }; emails = [] }
reset()
const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (/^SELECT \* FROM RecurringJobs/i.test(q)) return { rows: db.jobs }
    if (/FROM Companies WHERE id/i.test(q)) return { rows: [{ businessdays: 'Mon,Tue,Wed,Thu,Fri', businesshoursstart: '09:00', businesshoursend: '17:00', timezone: 'UTC' }] }
    if (/^UPDATE RecurringJobs SET nextRunAt = \$1, lastRaisedAt/i.test(q)) { db.updates.push({ next: params[0], id: params[1], raisedNow: params[3] }); return { rows: db.claimFails ? [] : [{ id: params[1] }] } }
    if (/^UPDATE RecurringJobs SET nextRunAt = \$1 WHERE id/i.test(q)) { db.updates.push({ restored: params[0] }); return { rows: [] } }
    if (/^SELECT email FROM Agents WHERE name/i.test(q)) { const a = db.agents.find(x => x.name === params[0]); return { rows: a ? [{ email: a.email }] : [] } }
    if (/^SELECT name, email FROM Agents WHERE name = ANY/i.test(q)) return { rows: db.agents.filter(a => params[0].includes(a.name)) }
    if (/^INSERT INTO Tickets /i.test(q)) { if (db.failInsert) throw new Error('db down'); db.tickets.push(params); return { rows: [{ id: 700 }] } }
    if (/^INSERT INTO TicketHelpers/i.test(q)) { db.helpers.push(params[1]); return { rows: [] } }
    if (/^INSERT INTO TicketHistory/i.test(q)) { db.history.push(params[1]); return { rows: [] } }
    if (/FROM ClientOrganizations|FROM SupportEmails|supportEmail/i.test(q)) return { rows: [] }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: (...a) => { emails.push({ to: a[0], subject: a[1], cc: a[3] }) } })
set('./ticketId', { generateTicketId: async () => 'KS-300' })
set('./supportEmail', { getTicketReplyFromAddress: async () => null })
const { runRecurringJobs } = require('./recurringJobs')

const NOW = new Date('2026-06-01T10:00:00Z')
const job = (extra = {}) => ({
  id: 4, companyid: 5, title: 'Monthly server check', description: 'Check the racks', category: 'General', priority: 'Medium',
  clientemail: 'boss@x.com', clientorgid: null, assignedto: 'Ann', helpers: ['Tom'],
  repeatname: 'Every month', repeatevery: 1, repeatunit: 'month',
  firstrunat: new Date('2026-01-03T09:00:00Z'), nextrunat: new Date('2026-06-03T09:00:00Z'), leaddays: 3, isactive: true, ...extra
})

test('raises the ticket for the due time, moves the job on, and tells the owner', async () => {
  reset(); db.jobs = [job()]
  const raised = await runRecurringJobs(NOW)
  assert.equal(raised.length, 1)
  const p = db.tickets[0]
  assert.equal(p[0], 'KS-300'); assert.equal(p[5], 'Ann'); assert.equal(p[9], 'Open/Assigned')
  assert.equal(p[10].toISOString(), '2026-06-03T09:00:00.000Z') // the ticket is scheduled for the due time
  assert.equal(p[11], 4) // and remembers which job raised it
  assert.equal(p.length, 13) // no repeat of its own: the job repeats, not the ticket
  assert.equal(p[12], null) // and nobody to notify unless the job names someone
  assert.equal(db.updates[0].next.toISOString(), '2026-07-03T09:00:00.000Z')
  assert.deepEqual(db.helpers, ['Tom'])
  assert.match(db.history[0], /Raised automatically by the recurring job "Monthly server check"/)
  assert.equal(emails.length, 1); assert.equal(emails[0].to, 'ann@x.com'); assert.equal(emails[0].cc, 'tom@x.com')
})

test('month ends never drift: counted from the original start', async () => {
  reset(); db.jobs = [job({ firstrunat: new Date('2026-01-31T09:00:00Z'), nextrunat: new Date('2026-02-28T09:00:00Z') })]
  await runRecurringJobs(new Date('2026-02-26T10:00:00Z'))
  assert.equal(db.updates[0].next.toISOString(), '2026-03-31T09:00:00.000Z')
})

test('two runs at once raise the occurrence only once', async () => {
  reset(); db.jobs = [job()]; db.claimFails = true // someone else already moved the date
  assert.equal((await runRecurringJobs(NOW)).length, 0)
  assert.equal(db.tickets.length, 0)
})

test('an occurrence whose time has passed is skipped, not raised in the past', async () => {
  reset(); db.jobs = [job({ nextrunat: new Date('2026-05-03T09:00:00Z') })]
  assert.equal((await runRecurringJobs(NOW)).length, 0)
  assert.equal(db.tickets.length, 0)
  assert.equal(db.updates[0].next.toISOString(), '2026-06-03T09:00:00.000Z') // first one after the missed date
  assert.equal(db.updates[0].raisedNow, false)
})

test('if the owner has left the team the ticket is raised unassigned; helpers who left are skipped', async () => {
  reset(); db.agents = [{ name: 'Tom', email: 'tom@x.com' }]; db.jobs = [job()]
  await runRecurringJobs(NOW)
  assert.equal(db.tickets[0][5], null); assert.equal(db.tickets[0][9], 'Open/Unassigned')
  assert.deepEqual(db.helpers, []) // helpers only make sense with an owner
  assert.equal(emails.length, 0)
})

test('if raising fails the date is put back so the next run tries again', async () => {
  reset(); db.jobs = [job()]; db.failInsert = true
  assert.equal((await runRecurringJobs(NOW)).length, 0)
  assert.equal(db.updates[1].restored.toISOString(), '2026-06-03T09:00:00.000Z')
})

test('a job already past its end date raises nothing', async () => {
  reset(); db.jobs = [job({ endsat: new Date('2026-06-02T00:00:00Z') })] // next due 3 June, ended 2 June
  assert.equal((await runRecurringJobs(NOW)).length, 0)
  assert.equal(db.tickets.length, 0); assert.equal(db.updates.length, 0)
  reset(); db.jobs = [job({ endsat: new Date('2026-06-03T09:00:00Z') })] // the end date is the last one
  assert.equal((await runRecurringJobs(NOW)).length, 1)
})

test('notify client: each address gets its own email, the owner and helpers are told as usual', async () => {
  reset(); db.jobs = [job({ notifyemails: 'ops@globex.com,it@globex.com' })]
  await runRecurringJobs(NOW)
  assert.equal(db.tickets[0][12], 'ops@globex.com,it@globex.com') // kept on the ticket for the reminder
  assert.deepEqual(emails.map(e => e.to).sort(), ['ann@x.com', 'it@globex.com', 'ops@globex.com'])
  const client = emails.find(e => e.to === 'ops@globex.com')
  assert.match(client.subject, /Planned work scheduled - Monthly server check/)
  assert.equal(client.cc, null) // clients never see each other's addresses, or the team's
})
