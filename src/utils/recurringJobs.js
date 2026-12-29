// Recurring jobs: a template (title, client, category, owner, helpers...)
// plus a start time and a repeat choice. A background run raises each
// ticket a few days before it is due, scheduled for the due time, so the
// usual scheduled-work behaviour applies (SLA clock from the start, a
// 24-hour reminder). The tickets it raises don't repeat by themselves;
// the job does, whether or not the last ticket was resolved.
const { pool } = require('../config/db')
const { sendEmail } = require('../config/email')
const { getTicketReplyFromAddress } = require('./supportEmail')
const { generateTicketId } = require('./ticketId')
const { PRIORITIES } = require('./classifyTicket')
const { MAX_HELPERS } = require('./ticketHelpers')
const { getAssigneeSupplierCategories, supplierCanSeeCategory } = require('./suppliers')
const { nextOccurrence, formatWhen } = require('./scheduledWork')
const { EMAIL_LOGO } = require('./emailBranding')
const { escapeHtml } = require('./commentNotifications')
const { parseNotifyEmails, notifyClients, toText } = require('./clientNotice')

const MAX_TITLE = 200
const MAX_LEAD_DAYS = 30
const DEFAULT_LEAD_DAYS = 3

async function timeZoneFor(companyId, clientOrgId) {
  const { getTicketBusinessHours } = require('./pendingTickets') // lazy: avoids a require cycle
  const hours = await getTicketBusinessHours({ companyid: companyId, clientorgid: clientOrgId || null })
  return (hours && hours.timezone) || 'UTC'
}

// The first occurrence after `after`, counted from the job's original
// start so month-ends never make it drift.
function occurrenceAfter(job, after, timeZone) {
  return nextOccurrence(job.firstrunat, { every: job.repeatevery, unit: job.repeatunit }, timeZone, after)
}

// The next few due dates of a job (starting with the one coming up),
// stopping at its end date. Empty for a paused or ended job.
const UPCOMING_COUNT = 3
function upcomingDates(job, timeZone, count = UPCOMING_COUNT) {
  if (!job.isactive || !job.nextrunat) return []
  const endsAt = job.endsat ? new Date(job.endsat) : null
  const dates = []
  let current = new Date(job.nextrunat)
  while (dates.length < count && (!endsAt || current <= endsAt)) {
    dates.push(current)
    const next = occurrenceAfter(job, current, timeZone)
    if (!next || next <= current) break
    current = next
  }
  return dates
}

// Checks the fields of a job from a request body against the company's
// own data. Returns { error, status } or { values } ready to store.
async function validateJobInput(companyId, body) {
  const title = String(body.title || '').trim()
  if (!title) return { error: 'Give the job a title.', status: 400 }
  if (title.length > MAX_TITLE) return { error: `Keep the title under ${MAX_TITLE} characters.`, status: 400 }
  const description = String(body.description || '').trim()
  if (!description) return { error: 'Describe what needs doing each time.', status: 400 }
  if (!PRIORITIES.includes(body.priority)) return { error: 'Pick a priority.', status: 400 }

  const cat = await pool.query('SELECT 1 FROM Categories WHERE name = $1 AND companyId = $2', [body.category, companyId])
  if (cat.rows.length === 0) return { error: 'Pick one of your categories.', status: 400 }

  let clientOrgId = null
  if (body.clientOrgId) {
    const org = await pool.query('SELECT id FROM ClientOrganizations WHERE id = $1 AND companyId = $2', [body.clientOrgId, companyId])
    if (org.rows.length === 0) return { error: 'That client isn\'t on your account.', status: 404 }
    clientOrgId = org.rows[0].id
  }

  const assignedTo = body.assignedTo ? String(body.assignedTo) : null
  const helperNames = Array.isArray(body.helpers) ? [...new Set(body.helpers.map(h => String(h).trim()).filter(Boolean))] : []
  if (helperNames.length > 0 && !assignedTo) return { error: 'Choose an owner before adding helpers.', status: 400 }
  if (helperNames.length > MAX_HELPERS) return { error: `A job can have up to ${MAX_HELPERS} helpers.`, status: 400 }
  if (assignedTo && helperNames.includes(assignedTo)) return { error: `${assignedTo} is the owner, so can't also be a helper.`, status: 400 }
  const names = [assignedTo, ...helperNames].filter(Boolean)
  if (names.length > 0) {
    const found = await pool.query('SELECT name FROM Agents WHERE name = ANY($1::text[]) AND companyId = $2', [names, companyId])
    if (found.rows.length !== names.length) return { error: 'One of the people you picked isn\'t on your team.', status: 404 }
    for (const n of names) {
      const cats = await getAssigneeSupplierCategories(pool, n, companyId)
      if (!supplierCanSeeCategory(cats, body.category)) return { error: `${n} is a supplier who doesn't cover the ${body.category} category.`, status: 400 }
    }
  }

  // Not sending notifyClient leaves it as it is (undefined); sending an empty one clears it.
  let notifyEmails
  if (body.notifyClient !== undefined) {
    const parsed = parseNotifyEmails(body.notifyClient)
    if (parsed.error) return { error: parsed.error, status: 400 }
    notifyEmails = toText(parsed.emails)
  }

  let leadDays = DEFAULT_LEAD_DAYS
  if (body.leadDays !== undefined && body.leadDays !== null && body.leadDays !== '') {
    leadDays = Number(body.leadDays)
    if (!Number.isInteger(leadDays) || leadDays < 0 || leadDays > MAX_LEAD_DAYS) return { error: `Raise the ticket 0 to ${MAX_LEAD_DAYS} days ahead.`, status: 400 }
  }
  return { values: { title, description, category: body.category, priority: body.priority, clientOrgId, assignedTo, helpers: helperNames, leadDays, notifyEmails } }
}

// Raises the ticket for one occurrence of a job.
async function raiseTicketForJob(job, when) {
  const ownerRow = job.assignedto
    ? (await pool.query('SELECT email FROM Agents WHERE name = $1 AND companyId = $2', [job.assignedto, job.companyid])).rows[0]
    : null
  const assignedTo = ownerRow ? job.assignedto : null
  const ticketId = await generateTicketId(pool)
  const inserted = await pool.query(
    `INSERT INTO Tickets (ticketId, title, description, category, priority, assignedTo, clientEmail, companyId, clientOrgId, status, scheduledFor, recurringJobId, notifyEmails)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [ticketId, job.title, job.description, job.category, job.priority, assignedTo, job.clientemail, job.companyid, job.clientorgid || null,
     assignedTo ? 'Open/Assigned' : 'Open/Unassigned', when, job.id, job.notifyemails || null]
  )
  const id = inserted.rows[0].id

  const helperEmails = []
  if (assignedTo && job.helpers && job.helpers.length > 0) {
    const found = await pool.query('SELECT name, email FROM Agents WHERE name = ANY($1::text[]) AND companyId = $2', [job.helpers, job.companyid])
    for (const h of found.rows) {
      if (h.name === assignedTo) continue
      await pool.query('INSERT INTO TicketHelpers (ticketId, agentName, addedBy) VALUES ($1, $2, $3) ON CONFLICT (ticketId, agentName) DO NOTHING', [id, h.name, 'KrishaSure'])
      if (h.email) helperEmails.push(h.email)
    }
  }
  await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)', [id, `Raised automatically by the recurring job "${job.title}"`, 'KrishaSure'])

  const tz = await timeZoneFor(job.companyid, job.clientorgid)
  await notifyClients(pool, { notifyEmails: job.notifyemails, ticketId, title: job.title, whenText: formatWhen(when, tz), companyId: job.companyid, clientOrgId: job.clientorgid, kind: 'planned' })

  if (ownerRow && ownerRow.email) {
    const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId: job.companyid, clientOrgId: job.clientorgid })
    sendEmail(
      ownerRow.email,
      `Scheduled job raised - ${ticketId} (${formatWhen(when, tz)})`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">A scheduled job has been raised for you</h1>
          <p>This is raised automatically by the recurring job <strong>${escapeHtml(job.title)}</strong> (${escapeHtml(job.repeatname)}).</p>
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticketId}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Scheduled for</strong></td><td style="padding: 8px;">${formatWhen(when, tz)}</td></tr>
          </table>
          <br/>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `,
      helperEmails.join(',') || null,
      replyFromAddress
    )
  }
  return { id, ticketId }
}

// Raises the ticket for every active job that is inside its lead window,
// then moves the job on to its next occurrence. The job's date is moved
// first, only if nobody else has already moved it (UPDATE ... WHERE
// nextRunAt = the value we read), so two overlapping runs can't both
// raise the same occurrence. If raising fails the date is put back and
// the next run tries again. An occurrence whose time has already passed
// (the server was down for longer than the lead time, or a paused job
// was resumed late) is skipped rather than raised in the past.
async function runRecurringJobs(now = new Date()) {
  const due = await pool.query(
    `SELECT * FROM RecurringJobs
     WHERE isActive = true AND (endsAt IS NULL OR nextRunAt <= endsAt)
       AND nextRunAt <= $1::timestamptz + (leadDays || ' days')::interval
     ORDER BY nextRunAt`,
    [now]
  )
  const raised = []
  for (const job of due.rows) {
    try {
      const timeZone = await timeZoneFor(job.companyid, job.clientorgid)
      const occurrence = new Date(job.nextrunat)
      if (job.endsat && occurrence > new Date(job.endsat)) continue // already past its end date
      const following = occurrenceAfter(job, occurrence, timeZone)
      const claimed = await pool.query(
        'UPDATE RecurringJobs SET nextRunAt = $1, lastRaisedAt = CASE WHEN $4 THEN NOW() ELSE lastRaisedAt END WHERE id = $2 AND date_trunc(\'milliseconds\', nextRunAt) = date_trunc(\'milliseconds\', $3::timestamptz) AND isActive = true RETURNING id',
        [following, job.id, job.nextrunat, occurrence > now]
      )
      if (claimed.rows.length === 0) continue
      if (!(occurrence > now)) {
        console.error(`Recurring job ${job.id} ("${job.title}") missed ${occurrence.toISOString()}; skipped to ${following.toISOString()}`)
        continue
      }
      try {
        raised.push(await raiseTicketForJob(job, occurrence))
      } catch (err) {
        await pool.query('UPDATE RecurringJobs SET nextRunAt = $1 WHERE id = $2', [job.nextrunat, job.id])
        throw err
      }
    } catch (err) {
      console.error(`Recurring job ${job.id} failed:`, err.message)
    }
  }
  return raised
}

module.exports = { MAX_LEAD_DAYS, DEFAULT_LEAD_DAYS, validateJobInput, raiseTicketForJob, runRecurringJobs, occurrenceAfter, upcomingDates, timeZoneFor }
