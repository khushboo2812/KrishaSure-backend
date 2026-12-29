// Scheduled and repeating work: date rules, the "next occurrence" maths
// (daylight saving, month ends, missed occurrences), creating the next
// ticket, and the 24-hour reminder.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'

let db, emails
function reset() { db = { queries: [], tickets: [], helpers: [], history: [], reminderRows: [] }; emails = [] }
reset()
const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    db.queries.push({ q, params })
    if (/^SELECT 1 FROM Tickets WHERE recurrenceSeriesId/i.test(q)) return { rows: db.openInSeries ? [{}] : [] }
    if (/FROM Companies WHERE id/i.test(q)) return { rows: [{ businessdays: 'Mon,Tue,Wed,Thu,Fri', businesshoursstart: '09:00', businesshoursend: '17:00', timezone: db.tz || 'UTC' }] }
    if (/^SELECT email FROM Agents WHERE name/i.test(q)) { const a = db.agents.find(x => x.name === params[0]); return { rows: a ? [{ email: a.email }] : [] } }
    if (/^SELECT a\.email FROM TicketHelpers h JOIN Agents/i.test(q)) return { rows: db.helperEmails.map(email => ({ email })) }
    if (/^INSERT INTO Tickets /i.test(q)) { db.tickets.push(params); return { rows: [{ id: 501 }] } }
    if (/^INSERT INTO TicketHelpers/i.test(q)) { db.helpers.push(params); return { rows: [] } }
    if (/^INSERT INTO TicketHistory/i.test(q)) { db.history.push(params[1]); return { rows: [] } }
    if (/^UPDATE Tickets SET scheduledReminderSentAt/i.test(q)) return { rows: db.reminderRows }
    if (/FROM ClientOrganizations|FROM SupportEmails|supportEmail/i.test(q)) return { rows: [] }
    throw new Error('unexpected query: ' + q.slice(0, 90))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: (...a) => { emails.push({ to: a[0], subject: a[1], cc: a[3] }) } })
set('./ticketId', { generateTicketId: async () => 'KS-200' })
set('./supportEmail', { getTicketReplyFromAddress: async () => null })
const { parseSchedule, parseEndsAt, nextOccurrence, createNextOccurrence, runScheduledReminders } = require('./scheduledWork')
const { roundStart, activeBusinessHours } = require('./businessHours')

const NOW = new Date('2026-06-01T10:00:00Z')
const WEEK = { every: 1, unit: 'week' }
const MONTH = { every: 1, unit: 'month' }

test('nextOccurrence: custom intervals - every 2 weeks, every 10 days, every 6 months', () => {
  assert.equal(nextOccurrence('2026-01-03T09:00:00Z', { every: 2, unit: 'week' }, 'UTC', new Date('2026-01-04T00:00:00Z')).toISOString(), '2026-01-17T09:00:00.000Z')
  assert.equal(nextOccurrence('2026-01-03T09:00:00Z', { every: 10, unit: 'day' }, 'UTC', new Date('2026-01-04T00:00:00Z')).toISOString(), '2026-01-13T09:00:00.000Z')
  assert.equal(nextOccurrence('2026-01-31T09:00:00Z', { every: 6, unit: 'month' }, 'UTC', new Date('2026-02-01T00:00:00Z')).toISOString(), '2026-07-31T09:00:00.000Z')
  assert.equal(nextOccurrence('2026-08-31T09:00:00Z', { every: 6, unit: 'month' }, 'UTC', new Date('2026-09-01T00:00:00Z')).toISOString(), '2027-02-28T09:00:00.000Z')
})

test('parseSchedule: optional, future, within two years, repeat needs a date', () => {
  assert.deepEqual(parseSchedule({}, NOW), { scheduledFor: null, wantsRepeat: false })
  assert.equal(parseSchedule({ scheduledFor: 'nonsense' }, NOW).error, 'Pick a valid date and time.')
  assert.match(parseSchedule({ scheduledFor: '2026-05-01T10:00:00Z' }, NOW).error, /in the future/)
  assert.match(parseSchedule({ scheduledFor: '2029-01-01T10:00:00Z' }, NOW).error, /within the next 2 years/)
  assert.match(parseSchedule({ repeatOptionId: 3 }, NOW).error, /Pick a date and time/)
  assert.match(parseSchedule({ keepRepeat: true }, NOW).error, /Pick a date and time/)
  const ok = parseSchedule({ scheduledFor: '2026-07-01T10:00:00Z', repeatOptionId: 3 }, NOW)
  assert.equal(ok.scheduledFor.toISOString(), '2026-07-01T10:00:00.000Z')
  assert.equal(ok.wantsRepeat, true)
})

test('nextOccurrence: weekly keeps the local time across the UK clock change', () => {
  const from = '2026-03-21T09:00:00Z' // Saturday 09:00 GMT
  assert.equal(nextOccurrence(from, WEEK, 'Europe/London', new Date('2026-03-22T00:00:00Z')).toISOString(), '2026-03-28T09:00:00.000Z')
  assert.equal(nextOccurrence(from, WEEK, 'Europe/London', new Date('2026-03-29T00:00:00Z')).toISOString(), '2026-04-04T08:00:00.000Z') // 09:00 BST
})

test('nextOccurrence: month ends clamp without drifting', () => {
  const from = '2026-01-31T09:00:00Z'
  assert.equal(nextOccurrence(from, MONTH, 'UTC', new Date('2026-02-01T00:00:00Z')).toISOString(), '2026-02-28T09:00:00.000Z')
  assert.equal(nextOccurrence(from, MONTH, 'UTC', new Date('2026-03-01T00:00:00Z')).toISOString(), '2026-03-31T09:00:00.000Z')
})

test('nextOccurrence: quarterly and yearly, and missed occurrences are skipped', () => {
  assert.equal(nextOccurrence('2026-01-15T08:00:00Z', { every: 3, unit: 'month' }, 'UTC', new Date('2026-01-20T00:00:00Z')).toISOString(), '2026-04-15T08:00:00.000Z')
  assert.equal(nextOccurrence('2026-01-15T08:00:00Z', { every: 1, unit: 'year' }, 'UTC', new Date('2026-01-20T00:00:00Z')).toISOString(), '2027-01-15T08:00:00.000Z')
  // Resolved six weeks late: next is the first Saturday after today, not a pile of overdue ones.
  assert.equal(nextOccurrence('2026-01-03T09:00:00Z', WEEK, 'UTC', new Date('2026-02-10T00:00:00Z')).toISOString(), '2026-02-14T09:00:00.000Z')
  assert.equal(nextOccurrence('2026-01-03T09:00:00Z', { every: 1, unit: 'fortnight' }, 'UTC', NOW), null)
  assert.equal(nextOccurrence('2026-01-03T09:00:00Z', null, 'UTC', NOW), null)
})

test('the SLA clock starts at the scheduled time, not when the ticket was raised', () => {
  const t = { createdat: '2026-06-01T08:00:00Z', scheduledfor: '2026-06-10T09:00:00Z' }
  assert.equal(roundStart(t), '2026-06-10T09:00:00Z')
  assert.equal(roundStart({ ...t, reopenedat: '2026-06-12T08:00:00Z' }), '2026-06-12T08:00:00Z')
  assert.equal(roundStart({ createdat: '2026-06-01T08:00:00Z' }), '2026-06-01T08:00:00Z')
  const hours = { businessDays: 'Mon,Tue,Wed,Thu,Fri', businessHoursStart: '09:00', businessHoursEnd: '17:00', timezone: 'UTC' }
  // Nine days after it was raised, but only two hours after it was meant to start.
  assert.equal(activeBusinessHours(t, new Date('2026-06-10T11:00:00Z'), hours), 2)
  // Before the planned start nothing has elapsed, so it can't be late.
  assert.equal(activeBusinessHours(t, new Date('2026-06-05T10:00:00Z'), hours), 0)
})

const base = () => ({ id: 7, ticketid: 'KS-007', title: 'Monthly server check', description: 'Check', category: 'General', priority: 'Medium', assignedto: 'Ann', clientemail: 'c@x.com', clientorgid: null, companyid: 5, recurrence: 'Every month', recurrenceevery: 1, recurrenceunit: 'month', scheduledfor: '2026-06-06T09:00:00Z', recurrenceseriesid: 7 })

test('resolving a repeating ticket creates the next one with owner, helpers and an email', async () => {
  reset(); db.agents = [{ name: 'Ann', email: 'ann@x.com' }]; db.helperEmails = ['tom@x.com']
  const next = await createNextOccurrence(base(), NOW)
  assert.equal(next.ticketId, 'KS-200')
  assert.equal(next.scheduledFor.toISOString(), '2026-07-06T09:00:00.000Z')
  const p = db.tickets[0]
  assert.equal(p[0], 'KS-200'); assert.equal(p[5], 'Ann'); assert.equal(p[9], 'Open/Assigned')
  assert.equal(p[10].toISOString(), '2026-07-06T09:00:00.000Z'); assert.equal(p[11], 'Every month'); assert.equal(p[12], 7); assert.equal(p[13], 1); assert.equal(p[14], 'month')
  assert.equal(db.helpers.length, 1)
  assert.match(db.history[0], /next occurrence of KS-007 \(Every month\)/)
  assert.equal(emails.length, 1); assert.equal(emails[0].to, 'ann@x.com'); assert.equal(emails[0].cc, 'tom@x.com')
})

test('next occurrence: nothing for one-off tickets or when one in the series is still open; unassigned if the owner left', async () => {
  reset(); db.agents = []; db.helperEmails = []
  assert.equal(await createNextOccurrence({ ...base(), recurrence: null }, NOW), null)
  assert.equal(await createNextOccurrence({ ...base(), recurrence: 'Every blue moon', recurrenceevery: null, recurrenceunit: null }, NOW), null)
  assert.equal(await createNextOccurrence({ ...base(), scheduledfor: null }, NOW), null)
  db.openInSeries = true
  assert.equal(await createNextOccurrence(base(), NOW), null)
  assert.equal(db.tickets.length, 0)
  db.openInSeries = false
  await createNextOccurrence(base(), NOW)
  assert.equal(db.tickets[0][5], null); assert.equal(db.tickets[0][9], 'Open/Unassigned')
})

test('the 24-hour reminder goes to the owner with helpers copied', async () => {
  reset(); db.agents = [{ name: 'Ann', email: 'ann@x.com' }]; db.helperEmails = ['tom@x.com', 'zed@x.com']; db.tz = 'Africa/Nairobi'
  db.reminderRows = [{ ...base(), scheduledfor: '2026-06-02T06:00:00Z' }]
  await runScheduledReminders()
  assert.equal(emails.length, 1)
  assert.equal(emails[0].to, 'ann@x.com'); assert.equal(emails[0].cc, 'tom@x.com,zed@x.com')
  assert.match(emails[0].subject, /Reminder: KS-007 starts .*09:00/) // 06:00Z is 09:00 in Nairobi
  reset(); db.reminderRows = []; await runScheduledReminders(); assert.equal(emails.length, 0)
})

test('a job started under the first release (a plain word, no stored interval) still repeats', async () => {
  reset(); db.agents = [{ name: 'Ann', email: 'ann@x.com' }]; db.helperEmails = []
  await createNextOccurrence({ ...base(), recurrence: 'quarterly', recurrenceevery: null, recurrenceunit: null, scheduledfor: '2026-06-06T09:00:00Z' }, NOW)
  const p = db.tickets[0]
  assert.equal(p[10].toISOString(), '2026-09-06T09:00:00.000Z'); assert.equal(p[13], 3); assert.equal(p[14], 'month')
})

test('end date: the next one is made only while it falls on or before the end date', async () => {
  reset(); db.agents = [{ name: 'Ann', email: 'ann@x.com' }]; db.helperEmails = []
  // Monthly from 6 June: the next is 6 July. An end date of 6 July (any time that day) still allows it...
  const next = await createNextOccurrence({ ...base(), recurrenceendsat: '2026-07-06T09:00:00Z' }, NOW)
  assert.equal(next.scheduledFor.toISOString(), '2026-07-06T09:00:00.000Z')
  assert.equal(db.tickets[0][15].toISOString ? db.tickets[0][15].toISOString() : db.tickets[0][15], '2026-07-06T09:00:00Z') // and carries the end date on
  // ...but one day earlier means the series is over.
  reset(); db.agents = [{ name: 'Ann', email: 'ann@x.com' }]; db.helperEmails = []
  assert.equal(await createNextOccurrence({ ...base(), recurrenceendsat: '2026-07-05T23:59:00Z' }, NOW), null)
  assert.equal(db.tickets.length, 0); assert.equal(emails.length, 0)
  // No end date keeps going, with null stored.
  reset(); db.agents = [{ name: 'Ann', email: 'ann@x.com' }]; db.helperEmails = []
  await createNextOccurrence(base(), NOW)
  assert.equal(db.tickets[0][15], null)
})

test('parseEndsAt: optional, must be a date after the first one, within ten years', () => {
  const now = new Date('2026-06-01T10:00:00Z')
  assert.deepEqual(parseEndsAt(undefined, '2026-06-10T09:00:00Z', now), { endsAt: null })
  assert.deepEqual(parseEndsAt('', '2026-06-10T09:00:00Z', now), { endsAt: null })
  assert.deepEqual(parseEndsAt(null, '2026-06-10T09:00:00Z', now), { endsAt: null })
  assert.equal(parseEndsAt('2026-12-31T21:00:00Z', '2026-06-10T09:00:00Z', now).endsAt.toISOString(), '2026-12-31T21:00:00.000Z')
  assert.match(parseEndsAt('nope', '2026-06-10T09:00:00Z', now).error, /valid end date/)
  assert.match(parseEndsAt('2026-06-10T09:00:00Z', '2026-06-10T09:00:00Z', now).error, /after the first one/)
  assert.match(parseEndsAt('2040-01-01T00:00:00Z', '2026-06-10T09:00:00Z', now).error, /within the next 10 years/)
})

test('notify client: carried to the next occurrence and told; told again with the 24-hour reminder', async () => {
  reset(); db.agents = [{ name: 'Ann', email: 'ann@x.com' }]; db.helperEmails = []
  await createNextOccurrence({ ...base(), notifyemails: 'ops@globex.com' }, NOW)
  assert.equal(db.tickets[0][16], 'ops@globex.com')
  assert.deepEqual(emails.map(e => e.to).sort(), ['ann@x.com', 'ops@globex.com'])
  assert.match(emails.find(e => e.to === 'ops@globex.com').subject, /Planned work scheduled/)
  reset(); db.agents = []; db.helperEmails = []; db.tz = 'Africa/Nairobi'
  db.reminderRows = [{ ...base(), assignedto: null, scheduledfor: '2026-06-02T06:00:00Z', notifyemails: 'ops@globex.com,it@globex.com' }]
  await runScheduledReminders()
  // The client is told even when there is no owner or helper to remind.
  assert.deepEqual(emails.map(e => e.to).sort(), ['it@globex.com', 'ops@globex.com'])
  assert.match(emails[0].subject, /Reminder: planned work starts .*09:00/)
})
