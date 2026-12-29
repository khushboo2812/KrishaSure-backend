// Scheduled and repeating work (e.g. planned maintenance). A ticket may
// have a scheduledFor time — its SLA clock starts then, not when it was
// raised — and a recurrence, in which case resolving it creates the next
// one. A reminder goes to the owner and helpers shortly before the start.
const { pool } = require('../config/db')
const { sendEmail } = require('../config/email')
const { getTicketReplyFromAddress } = require('./supportEmail')
const { generateTicketId } = require('./ticketId')
const { getZonedParts, zonedTimeToUtc } = require('./businessHours')
const { EMAIL_LOGO } = require('./emailBranding')
const { escapeHtml } = require('./commentNotifications')
const { notifyClients } = require('./clientNotice')

const { intervalOf } = require('./repeatOptions')
const MAX_YEARS_AHEAD = 2
const MAX_END_YEARS_AHEAD = 10
const REMINDER_HOURS_BEFORE = 24

// Reads scheduledFor off a request body. Optional. `wantsRepeat` says the
// request also asks for a repeat (which needs a date); which repeat it is
// gets looked up by resolveRepeat (utils/repeatOptions.js).
// Returns { error } or { scheduledFor, wantsRepeat }.
function parseSchedule(input, now = new Date()) {
  const rawWhen = input && input.scheduledFor
  const wantsRepeat = !!(input && (input.repeatOptionId || input.keepRepeat || input.recurrence))
  let scheduledFor = null
  if (rawWhen) {
    scheduledFor = new Date(rawWhen)
    if (Number.isNaN(scheduledFor.getTime())) return { error: 'Pick a valid date and time.' }
    if (scheduledFor <= now) return { error: 'The scheduled time must be in the future.' }
    const limit = new Date(now)
    limit.setUTCFullYear(limit.getUTCFullYear() + MAX_YEARS_AHEAD)
    if (scheduledFor > limit) return { error: `Pick a date within the next ${MAX_YEARS_AHEAD} years.` }
  }
  if (wantsRepeat && !scheduledFor) return { error: 'Pick a date and time for the first one before choosing a repeat.' }
  return { scheduledFor, wantsRepeat }
}

// Reads an optional end date for a repeat. Nothing is raised after it, so
// it has to come after the first date. Returns { error } or { endsAt }
// (endsAt is null when none was given).
function parseEndsAt(raw, start, now = new Date()) {
  if (raw === undefined || raw === null || raw === '') return { endsAt: null }
  const endsAt = new Date(raw)
  if (Number.isNaN(endsAt.getTime())) return { error: 'Pick a valid end date.' }
  if (start && endsAt <= new Date(start)) return { error: 'The end date must be after the first one is due.' }
  const limit = new Date(now)
  limit.setUTCFullYear(limit.getUTCFullYear() + MAX_END_YEARS_AHEAD)
  if (endsAt > limit) return { error: `Pick an end date within the next ${MAX_END_YEARS_AHEAD} years.` }
  return { endsAt }
}

// The first occurrence after `now`, counted from the ticket's own date in
// the client's time zone so "9am on the first Saturday" stays 9am across
// daylight-saving changes. Each step is counted from the original date
// (not the previous one) so a month-end doesn't drift: Jan 31 -> Feb 28
// -> Mar 31.
function nextOccurrence(from, interval, timeZone, now = new Date()) {
  const n = interval && Number(interval.every)
  const rule = !n ? null
    : interval.unit === 'day' ? { days: n }
    : interval.unit === 'week' ? { days: 7 * n }
    : interval.unit === 'month' ? { months: n }
    : interval.unit === 'year' ? { months: 12 * n }
    : null
  if (!rule) return null
  const p = getZonedParts(new Date(from), timeZone)
  let next = new Date(from)
  for (let i = 1; i <= 2000; i++) {
    let y = p.year, m = p.month, d = p.day
    if (rule.days) {
      const dt = new Date(Date.UTC(y, m - 1, d + rule.days * i))
      y = dt.getUTCFullYear(); m = dt.getUTCMonth() + 1; d = dt.getUTCDate()
    } else {
      const total = y * 12 + (m - 1) + rule.months * i
      y = Math.floor(total / 12); m = (total % 12) + 1
      d = Math.min(d, new Date(Date.UTC(y, m, 0)).getUTCDate())
    }
    next = zonedTimeToUtc(y, m, d, p.hour, p.minute, timeZone)
    if (next > now) return next
  }
  return next
}

function formatWhen(date, timeZone = 'UTC') {
  const text = new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(date))
  return `${text} (${timeZone})`
}

async function ticketTimeZone(ticket) {
  const { getTicketBusinessHours } = require('./pendingTickets') // lazy: pendingTickets uses this module too
  const hours = await getTicketBusinessHours(ticket)
  return (hours && hours.timezone) || 'UTC'
}

function wrap(title, bodyHtml) {
  return `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      ${EMAIL_LOGO}
      <h1 style="color: #0A2540;">${title}</h1>
      ${bodyHtml}
      <br/>
      <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
    </div>
  `
}

async function ownerAndHelperEmails(ticket) {
  const owner = ticket.assignedto
    ? (await pool.query('SELECT email FROM Agents WHERE name = $1 AND companyId = $2', [ticket.assignedto, ticket.companyid])).rows[0]?.email
    : null
  const helpers = await pool.query(
    'SELECT a.email FROM TicketHelpers h JOIN Agents a ON a.name = h.agentName AND a.companyId = $2 WHERE h.ticketId = $1',
    [ticket.id, ticket.companyid]
  )
  return { owner: owner || null, helpers: helpers.rows.map(r => r.email).filter(Boolean) }
}

// Called when a repeating ticket is resolved. Creates the next one with
// the same details, owner (if still on the team) and helpers. Does
// nothing if another ticket in the series is still open, so resolving,
// reopening and resolving again never doubles it up.
async function createNextOccurrence(ticket, now = new Date()) {
  const interval = intervalOf(ticket)
  if (!interval || !ticket.scheduledfor) return null
  const seriesId = ticket.recurrenceseriesid || ticket.id
  const stillOpen = await pool.query(
    "SELECT 1 FROM Tickets WHERE recurrenceSeriesId = $1 AND status <> 'Resolved' AND id <> $2 LIMIT 1",
    [seriesId, ticket.id]
  )
  if (stillOpen.rows.length > 0) return null

  const timeZone = await ticketTimeZone(ticket)
  const when = nextOccurrence(ticket.scheduledfor, interval, timeZone, now)
  // The repeat has run its course: nothing is raised after its end date.
  if (ticket.recurrenceendsat && when > new Date(ticket.recurrenceendsat)) return null
  const ownerStillHere = ticket.assignedto
    ? (await pool.query('SELECT email FROM Agents WHERE name = $1 AND companyId = $2', [ticket.assignedto, ticket.companyid])).rows.length > 0
    : false
  const assignedTo = ownerStillHere ? ticket.assignedto : null
  const newTicketId = await generateTicketId(pool)
  const inserted = await pool.query(
    `INSERT INTO Tickets (ticketId, title, description, category, priority, assignedTo, clientEmail, companyId, clientOrgId, status, scheduledFor, recurrence, recurrenceSeriesId, recurrenceEvery, recurrenceUnit, recurrenceEndsAt, notifyEmails)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
    [newTicketId, ticket.title, ticket.description, ticket.category, ticket.priority, assignedTo, ticket.clientemail, ticket.companyid, ticket.clientorgid || null,
     assignedTo ? 'Open/Assigned' : 'Open/Unassigned', when, ticket.recurrence, seriesId, interval.every, interval.unit, ticket.recurrenceendsat || null, ticket.notifyemails || null]
  )
  const newId = inserted.rows[0].id
  await pool.query(
    `INSERT INTO TicketHelpers (ticketId, agentName, addedBy)
     SELECT $1, h.agentName, 'KrishaSure' FROM TicketHelpers h
     JOIN Agents a ON a.name = h.agentName AND a.companyId = $3
     WHERE h.ticketId = $2 AND h.agentName <> $4
     ON CONFLICT (ticketId, agentName) DO NOTHING`,
    [newId, ticket.id, ticket.companyid, assignedTo || '']
  )
  await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)',
    [newId, `Created automatically as the next occurrence of ${ticket.ticketid} (${ticket.recurrence})`, 'KrishaSure'])

  const next = { id: newId, ticketId: newTicketId, scheduledFor: when }
  await notifyClients(pool, { notifyEmails: ticket.notifyemails, ticketId: newTicketId, title: ticket.title, whenText: formatWhen(when, timeZone), companyId: ticket.companyid, clientOrgId: ticket.clientorgid, kind: 'planned' })
  const { owner, helpers } = await ownerAndHelperEmails({ ...ticket, id: newId, assignedto: assignedTo })
  if (owner) {
    const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId: ticket.companyid, clientOrgId: ticket.clientorgid })
    sendEmail(
      owner,
      `Next scheduled ticket - ${newTicketId} (${formatWhen(when, timeZone)})`,
      wrap('The next scheduled job is ready', `
        <p>${escapeHtml(ticket.ticketid)} was resolved, so the next one in the repeat (${escapeHtml(ticket.recurrence)}) has been created for you.</p>
        <table style="width: 100%; border-collapse: collapse;">
          <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${newTicketId}</td></tr>
          <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Title</strong></td><td style="padding: 8px;">${escapeHtml(ticket.title)}</td></tr>
          <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Scheduled for</strong></td><td style="padding: 8px;">${formatWhen(when, timeZone)}</td></tr>
        </table>
      `),
      helpers.join(',') || null,
      replyFromAddress
    )
  }
  return next
}

// "Starts within 24 hours" reminder to the owner and helpers. The row is
// marked first (UPDATE ... RETURNING only returns rows it changed), so
// two overlapping runs can't both send it.
async function runScheduledReminders() {
  const due = await pool.query(
    `UPDATE Tickets SET scheduledReminderSentAt = NOW()
     WHERE status <> 'Resolved' AND scheduledFor IS NOT NULL AND scheduledReminderSentAt IS NULL
       AND scheduledFor > NOW() AND scheduledFor <= NOW() + ($1 || ' hours')::interval
     RETURNING *`,
    [String(REMINDER_HOURS_BEFORE)]
  )
  for (const ticket of due.rows) {
    try {
      const { owner, helpers } = await ownerAndHelperEmails(ticket)
      const timeZone = await ticketTimeZone(ticket)
      await notifyClients(pool, { notifyEmails: ticket.notifyemails, ticketId: ticket.ticketid, title: ticket.title, whenText: formatWhen(ticket.scheduledfor, timeZone), companyId: ticket.companyid, clientOrgId: ticket.clientorgid, kind: 'reminder' })
      if (!owner && helpers.length === 0) continue
      const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId: ticket.companyid, clientOrgId: ticket.clientorgid })
      const to = owner || helpers[0]
      const cc = owner ? helpers.join(',') || null : helpers.slice(1).join(',') || null
      sendEmail(
        to,
        `Reminder: ${ticket.ticketid} starts ${formatWhen(ticket.scheduledfor, timeZone)}`,
        wrap('Scheduled work starts soon', `
          <p>This is planned to start within the next 24 hours.</p>
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticket.ticketid}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Title</strong></td><td style="padding: 8px;">${escapeHtml(ticket.title)}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Starts</strong></td><td style="padding: 8px;">${formatWhen(ticket.scheduledfor, timeZone)}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Owner</strong></td><td style="padding: 8px;">${escapeHtml(ticket.assignedto || 'Unassigned')}</td></tr>
          </table>
        `),
        cc,
        replyFromAddress
      )
    } catch (err) {
      console.error(`Scheduled reminder failed for ticket ${ticket.id}:`, err.message)
    }
  }
}

module.exports = { parseSchedule, parseEndsAt, nextOccurrence, formatWhen, createNextOccurrence, runScheduledReminders }
