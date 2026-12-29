const express = require('express')
const router = express.Router()
const { pool } = require('../config/db')
const { sendEmail } = require('../config/email')
const { authenticateToken, requireNotClient } = require('../middleware/auth')
const { generateTicketId } = require('../utils/ticketId')
const { getTicketReplyFromAddress } = require('../utils/supportEmail')
const { PRIORITIES } = require('../utils/classifyTicket')
const { markPending, resumeFromPending, currentPendingHours } = require('../utils/pendingTickets')
const { getAgentTicketScope, isAssignedToAgent } = require('../utils/agentScope')
const { getSupplierCategories, supplierCanSeeCategory, getAssigneeSupplierCategories, userCanSeeTicket } = require('../utils/suppliers')
const { EMAIL_LOGO } = require('../utils/emailBranding')
const { reopenEligibility, reopenTicket } = require('../utils/reopenTicket')
const { MAX_HELPERS, listHelpers, actorAgentName, parseHours } = require('../utils/ticketHelpers')
const { parseSchedule, parseEndsAt, formatWhen, createNextOccurrence, nextOccurrence } = require('../utils/scheduledWork')
const { resolveRepeat, intervalOf } = require('../utils/repeatOptions')
const { validateJobInput, occurrenceAfter } = require('../utils/recurringJobs')
const { parseNotifyEmails, notifyClients, toText, fromText } = require('../utils/clientNotice')
const { getTicketBusinessHours } = require('../utils/pendingTickets')

// A supplier only reaches tickets in their own categories and a client
// only their own tickets; anything else answers 404, same as a ticket
// from another company.
async function hiddenFromUser(user, ticket) {
  return !(await userCanSeeTicket(pool, user, ticket))
}

// The names of the ticket's helpers, as an array on every row. Staffing
// is internal, so clients never see it (forViewer).
const HELPERS_COLUMN = `COALESCE((SELECT array_agg(h.agentName ORDER BY h.agentName) FROM TicketHelpers h WHERE h.ticketId = t.id), ARRAY[]::text[]) AS helpers`
function forViewer(user, row) {
  // Clients don't see staffing, or the other addresses on the notify list.
  return user.role === 'client' ? { ...row, helpers: [], notifyemails: null } : row
}

// A ticket may only be handed to a supplier whose categories include
// its category — otherwise they'd hold a ticket they can't open.
async function assigneeCanTake(agentName, companyId, category) {
  const categories = await getAssigneeSupplierCategories(pool, agentName, companyId)
  return supplierCanSeeCategory(categories, category)
}

// Tickets only stores clientEmail (a ticket can come in from someone
// with no People row at all, historically, or a typo'd address), so
// the requester's name is resolved live via a LEFT JOIN rather than
// stored on the ticket — this also means a rename in People shows up
// immediately on old tickets instead of freezing whatever name existed
// at creation time. clientName is null when no matching person exists;
// callers fall back to showing the raw email.
router.get('/', authenticateToken, async (req, res) => {
  try {
    const { companyId } = req.user
    const supplierCategories = await getSupplierCategories(pool, req.user)
    const ownEmailOnly = req.user.role === 'client' ? req.user.email : null
    const agentAssignees = await getAgentTicketScope(pool, req.user)
    const result = await pool.query(
      `SELECT t.*, p.name AS clientName, ${HELPERS_COLUMN}
       FROM Tickets t
       LEFT JOIN People p ON LOWER(p.email) = LOWER(t.clientEmail)
       WHERE t.companyId = $1
         AND ($2::text[] IS NULL OR t.category = ANY($2::text[]))
         AND ($3::text IS NULL OR LOWER(t.clientEmail) = LOWER($3::text)
              OR LOWER($3::text) = ANY(string_to_array(LOWER(COALESCE(t.notifyEmails, '')), ',')))
         AND ($4::text[] IS NULL OR t.assignedTo = ANY($4::text[])
              OR EXISTS (SELECT 1 FROM TicketHelpers hh WHERE hh.ticketId = t.id AND hh.agentName = ANY($4::text[])))
       ORDER BY t.createdAt DESC`,
      [companyId, supplierCategories, ownEmailOnly, agentAssignees]
    )
    res.json(result.rows.map(r => forViewer(req.user, r)))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId } = req.user
    const result = await pool.query(
      `SELECT t.*, p.name AS clientName, ${HELPERS_COLUMN}
       FROM Tickets t
       LEFT JOIN People p ON LOWER(p.email) = LOWER(t.clientEmail)
       WHERE t.id = $1 AND t.companyId = $2`,
      [id, companyId]
    )
    if (result.rows.length === 0 || await hiddenFromUser(req.user, result.rows[0])) {
      return res.status(404).json({ error: 'Ticket not found' })
    }
    res.json(forViewer(req.user, result.rows[0]))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/', authenticateToken, async (req, res) => {
  try {
    const { companyId } = req.user
    if (req.user.role === 'supplier') {
      return res.status(403).json({ error: 'Suppliers can\'t raise tickets' })
    }
    const { title, description, category, priority, assignedTo, clientEmail, clientOrgId, aiConversation } = req.body

    if (assignedTo && !(await assigneeCanTake(assignedTo, companyId, category))) {
      return res.status(400).json({ error: `${assignedTo} is a supplier who doesn't cover the ${category} category` })
    }

    // An agent or admin raising a ticket can name the owner and also bring in
    // helpers straight away (e.g. a maintenance job with several
    // engineers). Everything is checked before the ticket is created, so
    // a bad name never leaves a half-set-up ticket behind.
    const helperNames = Array.isArray(req.body.helpers)
      ? [...new Set(req.body.helpers.map(h => String(h).trim()).filter(Boolean))]
      : []
    let helperAgents = []
    if (helperNames.length > 0) {
      // The platform owner acts as an admin when viewing a company (View My Company).
      if (req.user.role !== 'agent' && req.user.role !== 'superadmin' && req.user.role !== 'platform_owner') {
        return res.status(403).json({ error: 'Only agents and admins can add helpers when raising a ticket.' })
      }
      if (!assignedTo) {
        return res.status(400).json({ error: 'Choose an owner before adding helpers.' })
      }
      if (helperNames.length > MAX_HELPERS) {
        return res.status(400).json({ error: `A ticket can have up to ${MAX_HELPERS} helpers.` })
      }
      if (helperNames.includes(assignedTo)) {
        return res.status(400).json({ error: `${assignedTo} owns this ticket, so can't also be a helper.` })
      }
      const found = await pool.query('SELECT name, email FROM Agents WHERE name = ANY($1::text[]) AND companyId = $2', [helperNames, companyId])
      helperAgents = found.rows
      if (helperAgents.length !== helperNames.length) {
        return res.status(404).json({ error: 'One of the helpers isn\'t on your team.' })
      }
      for (const h of helperAgents) {
        if (!(await assigneeCanTake(h.name, companyId, category))) {
          return res.status(400).json({ error: `${h.name} is a supplier who doesn't cover the ${category} category` })
        }
      }
    }

    // Planned work: an optional start time (the SLA clock starts then) and
    // an optional repeat. Staff only — it's work the team plans, not
    // something a client sets.
    let schedule = { scheduledFor: null }
    let repeat = null
    let repeatEndsAt = null
    let notify = []
    if (req.body.scheduledFor || req.body.recurrence || req.body.repeatOptionId || req.body.notifyClient) {
      if (req.user.role !== 'agent' && req.user.role !== 'superadmin' && req.user.role !== 'platform_owner') {
        return res.status(403).json({ error: 'Only agents and admins can schedule work.' })
      }
      schedule = parseSchedule(req.body)
      if (schedule.error) return res.status(400).json({ error: schedule.error })
      if (schedule.wantsRepeat) {
        const picked = await resolveRepeat(pool, companyId, req.body, null)
        if (picked.error) return res.status(picked.status || 400).json({ error: picked.error })
        repeat = picked.repeat
        const end = parseEndsAt(req.body.repeatEndsAt, schedule.scheduledFor)
        if (end.error) return res.status(400).json({ error: end.error })
        repeatEndsAt = end.endsAt
      } else if (req.body.repeatEndsAt) {
        return res.status(400).json({ error: 'Choose a repeat before setting an end date.' })
      }
      const parsedNotify = parseNotifyEmails(req.body.notifyClient)
      if (parsedNotify.error) return res.status(400).json({ error: parsedNotify.error })
      if (parsedNotify.emails.length > 0 && !schedule.scheduledFor) return res.status(400).json({ error: 'Pick a scheduled time before choosing who to notify.' })
      notify = parsedNotify.emails
    }

    const ticketId = await generateTicketId(pool)
const initialStatus = assignedTo ? 'Open/Assigned' : 'Open/Unassigned'

// aiConversation is [{role: 'user'|'model', text}], text only (see
// sql/add_ticket_ai_conversation.sql) — whatever the client discussed
// with the AI suggestion feature before submitting, if anything, so
// whoever picks up the ticket isn't starting from zero. Stored as-is;
// an empty/absent conversation is just null, nothing to validate.
const insertResult = await pool.query(
  'INSERT INTO Tickets (ticketId, title, description, category, priority, assignedTo, clientEmail, companyId, clientOrgId, status, aiConversation, scheduledFor, recurrence, recurrenceEvery, recurrenceUnit, recurrenceEndsAt, notifyEmails) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id',
  [ticketId, title, description, category, priority, assignedTo, clientEmail, companyId, clientOrgId || null, initialStatus, aiConversation && aiConversation.length > 0 ? JSON.stringify(aiConversation) : null, schedule.scheduledFor, repeat ? repeat.name : null, repeat ? repeat.every : null, repeat ? repeat.unit : null, repeatEndsAt, toText(notify)]
)
const newTicketDbId = insertResult.rows[0].id
if (repeat) {
  // The first ticket names the series; each next one carries it on.
  await pool.query('UPDATE Tickets SET recurrenceSeriesId = id WHERE id = $1', [newTicketDbId])
}
const scheduleTimeZone = schedule.scheduledFor
  ? ((await getTicketBusinessHours({ companyid: companyId, clientorgid: clientOrgId || null }))?.timezone || 'UTC')
  : null
const scheduledRow = schedule.scheduledFor
  ? `<tr><td style="padding: 8px; background: #f4f7fb;"><strong>Scheduled for</strong></td><td style="padding: 8px;">${formatWhen(schedule.scheduledFor, scheduleTimeZone)}</td></tr>`
  : ''

    for (const helper of helperAgents) {
      await addHelperToTicket({
        ticket: { id: newTicketDbId, ticketid: ticketId, title, assignedto: assignedTo, clientorgid: clientOrgId || null },
        agent: helper, byName: req.user.name, companyId
      })
    }

    const admins = await pool.query("SELECT p.email FROM Memberships m JOIN People p ON m.personId = p.id WHERE m.role = 'superadmin' AND m.companyId = $1", [companyId])
    const adminEmails = admins.rows.map(a => a.email).join(',')

    const agentResult = await pool.query('SELECT email FROM Agents WHERE name = $1 AND companyId = $2', [assignedTo, companyId])
const agentEmail = agentResult.rows[0]?.email

    const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId, clientOrgId })

    sendEmail(
      clientEmail,
      `Ticket ${ticketId} Created - ${title}`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Ticket Created Successfully!!</h1>
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticketId}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Title</strong></td><td style="padding: 8px;">${title}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Assigned To</strong></td><td style="padding: 8px;">${assignedTo}</td></tr>
            ${scheduledRow}
          </table>
          <p style="color: #64748B; font-size: 12px;">⏱️ Response/resolution timers only count business hours — time outside the support team's working hours doesn't count against your SLA.</p>
          <br/>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `,
      adminEmails,
      replyFromAddress
    )

    if (notify.length > 0) {
      await notifyClients(pool, { notifyEmails: toText(notify), ticketId, title, whenText: formatWhen(schedule.scheduledFor, scheduleTimeZone), companyId, clientOrgId: clientOrgId || null, kind: 'planned' })
    }

    if (agentEmail) {
      const hadAiConversation = aiConversation && aiConversation.length > 0
      sendEmail(
        agentEmail,
        `New Ticket Assigned - ${ticketId}`,
        `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
            <h1 style="color: #0A2540;">New Ticket Assigned to You!!</h1>
            <table style="width: 100%; border-collapse: collapse;">
              <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticketId}</td></tr>
              <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Client</strong></td><td style="padding: 8px;">${clientEmail}</td></tr>
              ${scheduledRow}
            </table>
            ${hadAiConversation ? '<p style="color: #7C3AED; font-size: 13px; font-weight: 600;">✨ This client already spoke with the AI assistant before filing this ticket and didn\'t get a fix — that conversation is saved on the ticket for you to review.</p>' : ''}
            <br/>
            <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
          </div>
        `,
        adminEmails,
        replyFromAddress
      )
    }

    res.status(201).json({ message: 'Ticket created successfully!!', ticketId, id: newTicketDbId })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.put('/:id', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, email, name } = req.user
    const { status, assignedTo, resolvedAt, hoursSpent } = req.body

    const ticketResult = await pool.query('SELECT * FROM Tickets WHERE id = $1 AND companyId = $2', [id, companyId])
    const ticket = ticketResult.rows[0]

    if (!ticket || await hiddenFromUser(req.user, ticket)) {
      return res.status(404).json({ error: 'Ticket not found' })
    }

    // A manager can see and work their team's tickets, but closing one
    // is for the person it's assigned to.
    if (req.user.role === 'agent' && status === 'Resolved' && ticket.status !== 'Resolved' &&
        !(await isAssignedToAgent(pool, req.user, ticket))) {
      return res.status(403).json({ error: `Only ${ticket.assignedto || 'the assigned agent'} can resolve this ticket.` })
    }

    const assigneeChanging = (assignedTo || null) !== (ticket.assignedto || null)
    if (assigneeChanging && req.user.role === 'supplier') {
      return res.status(403).json({ error: 'Suppliers can\'t reassign tickets' })
    }
    if (assigneeChanging && assignedTo && !(await assigneeCanTake(assignedTo, companyId, ticket.category))) {
      return res.status(400).json({ error: `${assignedTo} is a supplier who doesn't cover the ${ticket.category} category` })
    }

    // Going Pending needs a note for the client and starts the SLA
    // pause, so it only happens through POST /:id/pending.
    if (status === 'Pending' && ticket.status !== 'Pending') {
      return res.status(400).json({ error: 'Use "Mark as Pending" to put a ticket on hold for the client.' })
    }

    // Leaving Pending here (resolving it, or moving it on) banks the
    // time it spent waiting so the SLA clock skips it.
    if (ticket.status === 'Pending' && status !== 'Pending') {
      const pausedHours = await currentPendingHours(ticket)
      await pool.query(
        'UPDATE Tickets SET pausedBusinessHours = pausedBusinessHours + $1, pendingSince = NULL, pendingReminderSentAt = NULL WHERE id = $2 AND companyId = $3',
        [pausedHours, id, companyId]
      )
    }

    let nextScheduled = null
    await pool.query(
      'UPDATE Tickets SET status = $1, assignedTo = $2, resolvedAt = $3 WHERE id = $4 AND companyId = $5',
      [status, assignedTo, resolvedAt, id, companyId]
    )

    // Whoever becomes the owner stops being a helper on the same ticket.
    if (assigneeChanging && assignedTo) {
      await pool.query('DELETE FROM TicketHelpers WHERE ticketId = $1 AND agentName = $2', [id, assignedTo])
    }

    if (status === "Resolved" && hoursSpent) {
      await pool.query(
        'INSERT INTO HoursLog (ticketId, hoursSpent, loggedBy) VALUES ($1, $2, $3)',
        [id, hoursSpent, email]
      )
    }

    // Only 'Reopened' was ever logged here (see POST /:id/reopen below)
    // — logging 'Resolved' too means the full created -> resolved ->
    // reopened -> resolved... sequence is preserved permanently, even
    // though reopenedAt (below) only tracks the most recent round for
    // the live timers/SLA math.
    if (status === "Resolved" && ticket.status !== "Resolved") {
      await pool.query(
        'INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)',
        [id, 'Resolved', name]
      )
      // A repeating job creates its next occurrence when this one is done.
      // A failure here must never undo the resolve itself.
      try {
        nextScheduled = await createNextOccurrence(ticket)
      } catch (err) {
        console.error('Next scheduled ticket failed:', err.message)
      }
    }

    const admins = await pool.query("SELECT p.email FROM Memberships m JOIN People p ON m.personId = p.id WHERE m.role = 'superadmin' AND m.companyId = $1", [companyId])
    const adminEmails = admins.rows.map(a => a.email).join(',')

    const replyFromAddress = ticket ? await getTicketReplyFromAddress(pool, { companyId, clientOrgId: ticket.clientorgid }) : null

    if (status === "Resolved" && ticket) {
      sendEmail(
        ticket.clientemail,
        `Ticket ${ticket.ticketid} Resolved!! ✅`,
        `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
            <h1 style="color: #16A34A;">Your Ticket has been Resolved!!</h1>
            <table style="width: 100%; border-collapse: collapse;">
              <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticket.ticketid}</td></tr>
              <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Resolved By</strong></td><td style="padding: 8px;">${ticket.assignedto}</td></tr>
            </table>
            <br/>
            <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
          </div>
        `,
        adminEmails,
        replyFromAddress
      )
    }

    // A ticket reassigned to a different agent (not the create-time
    // assignment, which POST / already notifies about, and not a resolve
    // — resolving always resends the ticket's current, unchanged
    // assignedTo) never told the newly assigned agent anything landed on
    // their desk.
    if (ticket && assignedTo && assignedTo !== ticket.assignedto) {
      const agentResult = await pool.query('SELECT email FROM Agents WHERE name = $1 AND companyId = $2', [assignedTo, companyId])
      const agentEmail = agentResult.rows[0]?.email
      if (agentEmail) {
        sendEmail(
          agentEmail,
          `Ticket Assigned to You - ${ticket.ticketid}`,
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
              <h1 style="color: #0A2540;">A Ticket Has Been Assigned to You</h1>
              <table style="width: 100%; border-collapse: collapse;">
                <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticket.ticketid}</td></tr>
                <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Title</strong></td><td style="padding: 8px;">${ticket.title}</td></tr>
                <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Client</strong></td><td style="padding: 8px;">${ticket.clientemail}</td></tr>
              </table>
              <br/>
              <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
            </div>
          `,
          adminEmails,
          replyFromAddress
        )
      }
    }

    res.json({ message: 'Ticket updated successfully!!', ...(nextScheduled ? { nextTicket: nextScheduled } : {}) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ---- Helpers and per-person hours -----------------------------------

// Records a helper on a ticket, notes it in the history and emails them.
// The caller has already checked the person may be added.
async function addHelperToTicket({ ticket, agent, byName, companyId }) {
  await pool.query('INSERT INTO TicketHelpers (ticketId, agentName, addedBy) VALUES ($1, $2, $3)', [ticket.id, agent.name, byName])
  await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)', [ticket.id, `Helper added: ${agent.name}`, byName])
  if (!agent.email) return
  const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId, clientOrgId: ticket.clientorgid })
  sendEmail(
    agent.email,
    `You were added as a helper on ${ticket.ticketid}`,
    `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        ${EMAIL_LOGO}
        <h1 style="color: #0A2540;">You were added as a helper</h1>
        <p>${byName} asked you to help on this ticket. ${ticket.assignedto ? `${ticket.assignedto} is the owner.` : ''}</p>
        <table style="width: 100%; border-collapse: collapse;">
          <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticket.ticketid}</td></tr>
          <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Title</strong></td><td style="padding: 8px;">${ticket.title}</td></tr>
        </table>
        <br/>
        <p style="color: #64748B; font-size: 12px;">You can comment on it and log your own hours. KrishaSure · Powered by Krisha Solutions</p>
      </div>
    `,
    null,
    replyFromAddress
  )
}
// A ticket has one owner and may have helpers. The owner, an admin, or
// a manager of the owner can add or remove helpers; a helper can also
// take themselves off. Helpers see the ticket, comment, and log their
// own hours, but only the owner resolves it.

async function loadTicketFor(req, res) {
  const ticketResult = await pool.query('SELECT * FROM Tickets WHERE id = $1 AND companyId = $2', [req.params.id, req.user.companyId])
  const ticket = ticketResult.rows[0]
  if (!ticket || await hiddenFromUser(req.user, ticket)) {
    res.status(404).json({ error: 'Ticket not found' })
    return null
  }
  return ticket
}

// Admins, the owner, or someone whose team the owner is on.
async function canManageHelpers(user, ticket) {
  if (user.role === 'superadmin' || user.role === 'platform_owner') return true
  if (await isAssignedToAgent(pool, user, ticket)) return true
  const scope = await getAgentTicketScope(pool, user)
  return !!(scope && ticket.assignedto && scope.includes(ticket.assignedto))
}

router.post('/:id/helpers', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { companyId, name } = req.user
    const agentName = String(req.body.agentName || '').trim()
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    if (!(await canManageHelpers(req.user, ticket))) {
      return res.status(403).json({ error: 'Only the ticket\'s owner, their manager or an admin can add helpers.' })
    }
    if (!agentName) return res.status(400).json({ error: 'Choose who should help.' })
    if (ticket.status === 'Resolved') {
      return res.status(400).json({ error: 'A resolved ticket can\'t get new helpers. Reopen it first.' })
    }
    if (agentName === ticket.assignedto) {
      return res.status(400).json({ error: `${agentName} already owns this ticket.` })
    }
    const agentResult = await pool.query('SELECT name, email FROM Agents WHERE name = $1 AND companyId = $2', [agentName, companyId])
    if (agentResult.rows.length === 0) {
      return res.status(404).json({ error: 'That person isn\'t on your team.' })
    }
    if (!(await assigneeCanTake(agentName, companyId, ticket.category))) {
      return res.status(400).json({ error: `${agentName} is a supplier who doesn't cover the ${ticket.category} category` })
    }
    const existing = await listHelpers(pool, ticket.id)
    if (existing.includes(agentName)) {
      return res.status(400).json({ error: `${agentName} is already helping on this ticket.` })
    }
    if (existing.length >= MAX_HELPERS) {
      return res.status(400).json({ error: `A ticket can have up to ${MAX_HELPERS} helpers.` })
    }

    await addHelperToTicket({ ticket, agent: agentResult.rows[0], byName: name, companyId })

    res.json({ message: `${agentName} is now helping on this ticket.`, helpers: await listHelpers(pool, ticket.id) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.delete('/:id/helpers/:agentName', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { name } = req.user
    const agentName = String(req.params.agentName || '').trim()
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    const ownName = await actorAgentName(pool, req.user)
    if (agentName !== ownName && !(await canManageHelpers(req.user, ticket))) {
      return res.status(403).json({ error: 'Only the ticket\'s owner, their manager or an admin can remove helpers.' })
    }
    const removed = await pool.query('DELETE FROM TicketHelpers WHERE ticketId = $1 AND agentName = $2', [ticket.id, agentName])
    if (removed.rowCount === 0) {
      return res.status(404).json({ error: `${agentName} isn't a helper on this ticket.` })
    }
    await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)', [ticket.id, `Helper removed: ${agentName}`, name])
    res.json({ message: `${agentName} is no longer helping on this ticket.`, helpers: await listHelpers(pool, ticket.id) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Hands the ticket to one of its helpers. The helper becomes the owner
// and the previous owner stays on as a helper, so nobody who was working
// the job drops off it. Same people as add/remove: an admin, the owner,
// or the owner's manager.
router.post('/:id/make-owner', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { companyId, name } = req.user
    const agentName = String(req.body.agentName || '').trim()
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    if (!(await canManageHelpers(req.user, ticket))) {
      return res.status(403).json({ error: 'Only the ticket\'s owner, their manager or an admin can hand it over.' })
    }
    if (ticket.status === 'Resolved') {
      return res.status(400).json({ error: 'A resolved ticket can\'t be handed over. Reopen it first.' })
    }
    const helpers = await listHelpers(pool, ticket.id)
    if (!agentName || !helpers.includes(agentName)) {
      return res.status(400).json({ error: 'Pick one of the ticket\'s helpers.' })
    }
    const previousOwner = ticket.assignedto || null

    await pool.query('UPDATE Tickets SET assignedTo = $1 WHERE id = $2 AND companyId = $3', [agentName, ticket.id, companyId])
    await pool.query('DELETE FROM TicketHelpers WHERE ticketId = $1 AND agentName = $2', [ticket.id, agentName])
    if (previousOwner) {
      await pool.query('INSERT INTO TicketHelpers (ticketId, agentName, addedBy) VALUES ($1, $2, $3) ON CONFLICT (ticketId, agentName) DO NOTHING', [ticket.id, previousOwner, name])
    }
    await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)', [ticket.id, `Owner changed to ${agentName}${previousOwner ? ` (${previousOwner} stays as a helper)` : ''}`, name])

    const agentResult = await pool.query('SELECT email FROM Agents WHERE name = $1 AND companyId = $2', [agentName, companyId])
    const agentEmail = agentResult.rows[0]?.email
    if (agentEmail) {
      const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId, clientOrgId: ticket.clientorgid })
      sendEmail(
        agentEmail,
        `Ticket Assigned to You - ${ticket.ticketid}`,
        `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            ${EMAIL_LOGO}
            <h1 style="color: #0A2540;">You are now the owner of a ticket</h1>
            <p>${name} handed this ticket to you${previousOwner ? `. ${previousOwner} stays on as a helper` : ''}.</p>
            <table style="width: 100%; border-collapse: collapse;">
              <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticket.ticketid}</td></tr>
              <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Title</strong></td><td style="padding: 8px;">${ticket.title}</td></tr>
            </table>
            <br/>
            <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
          </div>
        `,
        null,
        replyFromAddress
      )
    }

    res.json({ message: `${agentName} now owns this ticket.`, assignedTo: agentName, helpers: await listHelpers(pool, ticket.id) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Change when planned work starts, change or stop its repeat. Same people
// as helpers: an admin, the owner, or the owner's manager. Sending no
// scheduledFor turns the ticket back into an ordinary one.
router.put('/:id/schedule', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { companyId, name } = req.user
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    if (!(await canManageHelpers(req.user, ticket))) {
      return res.status(403).json({ error: 'Only the ticket\'s owner, their manager or an admin can change its schedule.' })
    }
    if (ticket.status === 'Resolved') {
      return res.status(400).json({ error: 'A resolved ticket can\'t be rescheduled.' })
    }
    const schedule = parseSchedule(req.body)
    if (schedule.error) return res.status(400).json({ error: schedule.error })
    // Who to notify: not sending notifyClient keeps the list (unless the
    // schedule is being removed); sending an empty one clears it.
    const before = fromText(ticket.notifyemails)
    let notifyList = schedule.scheduledFor ? before : []
    if (req.body.notifyClient !== undefined) {
      const parsedNotify = parseNotifyEmails(req.body.notifyClient)
      if (parsedNotify.error) return res.status(400).json({ error: parsedNotify.error })
      if (parsedNotify.emails.length > 0 && !schedule.scheduledFor) return res.status(400).json({ error: 'Pick a scheduled time before choosing who to notify.' })
      notifyList = parsedNotify.emails
    }
    let repeat = null
    let repeatEndsAt = null
    if (schedule.wantsRepeat) {
      const picked = await resolveRepeat(pool, companyId, req.body, ticket)
      if (picked.error) return res.status(picked.status || 400).json({ error: picked.error })
      repeat = picked.repeat
      // Not sending repeatEndsAt leaves the current end date as it is; sending null or '' removes it.
      const end = parseEndsAt(req.body.repeatEndsAt === undefined ? ticket.recurrenceendsat : req.body.repeatEndsAt, schedule.scheduledFor)
      if (end.error) return res.status(400).json({ error: end.error })
      repeatEndsAt = end.endsAt
    } else if (req.body.repeatEndsAt) {
      return res.status(400).json({ error: 'Choose a repeat before setting an end date.' })
    }

    await pool.query(
      'UPDATE Tickets SET scheduledFor = $1, recurrence = $2, recurrenceEvery = $3, recurrenceUnit = $4, recurrenceSeriesId = $5, recurrenceEndsAt = $6, notifyEmails = $7, scheduledReminderSentAt = NULL WHERE id = $8 AND companyId = $9',
      [schedule.scheduledFor, repeat ? repeat.name : null, repeat ? repeat.every : null, repeat ? repeat.unit : null, repeat ? (ticket.recurrenceseriesid || ticket.id) : null, repeatEndsAt, toText(notifyList), ticket.id, companyId]
    )
    const timeZone = schedule.scheduledFor ? ((await getTicketBusinessHours(ticket))?.timezone || 'UTC') : null
    const action = schedule.scheduledFor
      ? `Scheduled for ${formatWhen(schedule.scheduledFor, timeZone)}${repeat ? `, repeats: ${repeat.name}` : ''}`
      : 'Schedule removed'
    await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)', [ticket.id, action, name])

    // New addresses are told straight away; addresses already on the list
    // are told if the time changed. (The 24-hour reminder runs again for
    // the new time, because the schedule was reset above.)
    if (schedule.scheduledFor && notifyList.length > 0) {
      const whenText = formatWhen(schedule.scheduledFor, timeZone)
      const added = notifyList.filter(e => !before.includes(e))
      const timeChanged = !!ticket.scheduledfor && new Date(ticket.scheduledfor).getTime() !== schedule.scheduledFor.getTime()
      const kept = timeChanged ? notifyList.filter(e => before.includes(e)) : []
      const base = { ticketId: ticket.ticketid, title: ticket.title, whenText, companyId, clientOrgId: ticket.clientorgid || null }
      if (added.length > 0) await notifyClients(pool, { ...base, notifyEmails: toText(added), kind: 'planned' })
      if (kept.length > 0) await notifyClients(pool, { ...base, notifyEmails: toText(kept), kind: 'rescheduled' })
      const told = [...added, ...kept]
      if (told.length > 0) await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)', [ticket.id, `Client notified: ${told.join(', ')}`, name])
    }
    res.json({ message: action, scheduledFor: schedule.scheduledFor, recurrence: repeat ? repeat.name : null, notifyClient: notifyList })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Email the client contacts on a scheduled ticket now (for example after
// a phone call changed the plan). Same people as the schedule: an admin,
// the owner, or the owner's manager.
router.post('/:id/notify-client', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { companyId, name } = req.user
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    if (!(await canManageHelpers(req.user, ticket))) {
      return res.status(403).json({ error: 'Only the ticket\'s owner, their manager or an admin can email the client.' })
    }
    if (ticket.status === 'Resolved') return res.status(400).json({ error: 'This ticket is resolved.' })
    const emails = fromText(ticket.notifyemails)
    if (!ticket.scheduledfor || emails.length === 0) return res.status(400).json({ error: 'Add a client email address to this scheduled ticket first.' })
    const timeZone = (await getTicketBusinessHours(ticket))?.timezone || 'UTC'
    await notifyClients(pool, { notifyEmails: ticket.notifyemails, ticketId: ticket.ticketid, title: ticket.title, whenText: formatWhen(ticket.scheduledfor, timeZone), companyId, clientOrgId: ticket.clientorgid || null, kind: 'planned' })
    await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)', [ticket.id, `Client notified: ${emails.join(', ')}`, name])
    res.json({ message: `Email sent to ${emails.length === 1 ? emails[0] : `${emails.length} addresses`}.`, notified: emails })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// When the next ticket in a repeat will be due, shown on the ticket before
// it is resolved. Counted the same way as when it is resolved: from the
// ticket's own date, in its time zone, never in the past. null if the repeat
// has run past its end date.
router.get('/:id/next-due', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    const interval = intervalOf(ticket)
    if (!interval || !ticket.scheduledfor || ticket.status === 'Resolved') return res.json({ repeats: false, nextDue: null })
    const timeZone = (await getTicketBusinessHours(ticket))?.timezone || 'UTC'
    const when = nextOccurrence(ticket.scheduledfor, interval, timeZone)
    const finished = !when || (ticket.recurrenceendsat && when > new Date(ticket.recurrenceendsat))
    res.json({ repeats: true, nextDue: finished ? null : when, endsAt: ticket.recurrenceendsat || null })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Turns a repeating ticket into a recurring job (the Recurring Jobs tab):
// the job takes over the repeat, raising each next ticket on its own, and
// this ticket stays as the first one with its own repeat switched off so
// nothing is created twice. Admins only, like the Recurring Jobs tab.
router.post('/:id/make-recurring-job', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { companyId, name, email } = req.user
    if (req.user.role !== 'superadmin' && req.user.role !== 'platform_owner') {
      return res.status(403).json({ error: 'Only admins can set up recurring jobs.' })
    }
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    const interval = intervalOf(ticket)
    if (!interval || !ticket.scheduledfor) return res.status(400).json({ error: 'Only a scheduled ticket with a repeat can become a recurring job.' })
    if (ticket.status === 'Resolved') return res.status(400).json({ error: 'This ticket is resolved. Set the job up from the Recurring Jobs tab.' })

    const timeZone = (await getTicketBusinessHours(ticket))?.timezone || 'UTC'
    const job = { firstrunat: ticket.scheduledfor, repeatevery: interval.every, repeatunit: interval.unit }
    const nextRunAt = occurrenceAfter(job, new Date(), timeZone)
    if (ticket.recurrenceendsat && nextRunAt > new Date(ticket.recurrenceendsat)) {
      return res.status(400).json({ error: 'The repeat\'s end date comes before the next one is due, so there is nothing left to repeat.' })
    }
    const valid = await validateJobInput(companyId, {
      title: ticket.title, description: ticket.description, category: ticket.category, priority: ticket.priority,
      clientOrgId: ticket.clientorgid || null, assignedTo: ticket.assignedto || null, helpers: await listHelpers(pool, ticket.id),
      notifyClient: fromText(ticket.notifyemails)
    })
    if (valid.error) return res.status(valid.status || 400).json({ error: valid.error })
    const x = valid.values

    // Claim the repeat first (only one request can), so a double click can't make two jobs.
    const claimed = await pool.query(
      'UPDATE Tickets SET recurrence = NULL, recurrenceEvery = NULL, recurrenceUnit = NULL, recurrenceEndsAt = NULL, recurrenceSeriesId = NULL WHERE id = $1 AND companyId = $2 AND recurrence IS NOT NULL RETURNING id',
      [ticket.id, companyId]
    )
    if (claimed.rows.length === 0) return res.status(409).json({ error: 'This ticket has already been made a recurring job.' })
    let inserted
    try {
      inserted = await pool.query(
        `INSERT INTO RecurringJobs (companyId, title, description, category, priority, clientEmail, clientOrgId, assignedTo, helpers, repeatName, repeatEvery, repeatUnit, firstRunAt, nextRunAt, leadDays, createdBy, endsAt, notifyEmails)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
        [companyId, x.title, x.description, x.category, x.priority, email, x.clientOrgId, x.assignedTo, x.helpers, ticket.recurrence, interval.every, interval.unit,
         ticket.scheduledfor, nextRunAt, x.leadDays, name, ticket.recurrenceendsat || null, x.notifyEmails || null]
      )
    } catch (err) {
      // Put the repeat back so nothing is lost.
      await pool.query('UPDATE Tickets SET recurrence = $1, recurrenceEvery = $2, recurrenceUnit = $3, recurrenceEndsAt = $4, recurrenceSeriesId = $5 WHERE id = $6',
        [ticket.recurrence, interval.every, interval.unit, ticket.recurrenceendsat || null, ticket.recurrenceseriesid || null, ticket.id])
      throw err
    }
    const jobId = inserted.rows[0].id
    await pool.query('UPDATE Tickets SET recurringJobId = $1 WHERE id = $2', [jobId, ticket.id])
    await pool.query('INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)',
      [ticket.id, `Made a recurring job (${ticket.recurrence}); the next ticket will be raised for ${formatWhen(nextRunAt, timeZone)}`, name])
    res.status(201).json({ message: 'Recurring job created.', jobId, nextRunAt })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Hours logged on this ticket, per person and in total. Staff only: a
// client sees their contract balance, not who spent what.
router.get('/:id/hours', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    const result = await pool.query(
      `SELECT h.hoursSpent, h.note, h.loggedAt, COALESCE(a.name, p.name, h.loggedBy) AS name
       FROM HoursLog h
       LEFT JOIN Agents a ON LOWER(a.email) = LOWER(h.loggedBy) AND a.companyId = $2
       LEFT JOIN People p ON LOWER(p.email) = LOWER(h.loggedBy)
       WHERE h.ticketId = $1
       ORDER BY h.loggedAt ASC`,
      [ticket.id, req.user.companyId]
    )
    const entries = result.rows.map(r => ({ hours: parseFloat(r.hoursspent), note: r.note || null, loggedAt: r.loggedat, name: r.name }))
    const byName = {}
    for (const e of entries) byName[e.name] = (byName[e.name] || 0) + e.hours
    const byPerson = Object.entries(byName).map(([name, hours]) => ({ name, hours: Math.round(hours * 100) / 100 })).sort((x, y) => y.hours - x.hours)
    const totalHours = Math.round(entries.reduce((sum, e) => sum + e.hours, 0) * 100) / 100
    res.json({ totalHours, byPerson, entries })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// The owner, a helper, or an admin logs their own time while the job is
// still open. Counts toward the client's contract hours and the person's
// own Agent Performance, like hours logged on resolve.
router.post('/:id/hours', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { email } = req.user
    const ticket = await loadTicketFor(req, res)
    if (!ticket) return
    const hours = parseHours(req.body.hours)
    if (hours === null) {
      return res.status(400).json({ error: 'Enter hours between 0.01 and 24 for each entry.' })
    }
    const note = String(req.body.note || '').trim()
    if (note.length > 200) {
      return res.status(400).json({ error: 'Keep the note to 200 characters or fewer.' })
    }
    if (ticket.status === 'Resolved') {
      return res.status(400).json({ error: 'This ticket is resolved. Reopen it to log more hours.' })
    }
    const isAdmin = req.user.role === 'superadmin' || req.user.role === 'platform_owner'
    const ownName = await actorAgentName(pool, req.user)
    const helpers = await listHelpers(pool, ticket.id)
    if (!isAdmin && ownName !== ticket.assignedto && !helpers.includes(ownName)) {
      return res.status(403).json({ error: 'Only the owner or a helper on this ticket can log hours on it.' })
    }
    await pool.query('INSERT INTO HoursLog (ticketId, hoursSpent, loggedBy, note) VALUES ($1, $2, $3, $4)', [ticket.id, hours, email, note || null])
    res.json({ message: `Logged ${hours} hour${hours === 1 ? '' : 's'}.` })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Separate from PUT /:id on purpose: that route overwrites status,
// assignedTo and resolvedAt together from whatever the body carries, so
// adding category/priority there would force every existing caller to
// send them too or have them nulled. Marks the result 'manual' so the
// "set by AI" hint disappears once a person has confirmed or fixed it.
router.put('/:id/classification', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, name } = req.user
    const { category, priority } = req.body

    if (req.user.role === 'supplier') {
      return res.status(403).json({ error: 'Suppliers can\'t change a ticket\'s category or priority' })
    }

    if (!PRIORITIES.includes(priority)) {
      return res.status(400).json({ error: `Priority must be one of: ${PRIORITIES.join(', ')}` })
    }

    const categoryResult = await pool.query('SELECT 1 FROM Categories WHERE companyId = $1 AND name = $2', [companyId, category])
    if (categoryResult.rows.length === 0) {
      return res.status(400).json({ error: 'That category no longer exists — refresh and pick another.' })
    }

    const ticketResult = await pool.query('SELECT category, priority, assignedTo FROM Tickets WHERE id = $1 AND companyId = $2', [id, companyId])
    const ticket = ticketResult.rows[0]
    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' })
    }
    if (ticket.assignedto && !(await assigneeCanTake(ticket.assignedto, companyId, category))) {
      return res.status(400).json({ error: `${ticket.assignedto} is a supplier who doesn't cover ${category}. Reassign the ticket first.` })
    }

    await pool.query(
      "UPDATE Tickets SET category = $1, priority = $2, categorySource = 'manual' WHERE id = $3 AND companyId = $4",
      [category, priority, id, companyId]
    )

    if (ticket.category !== category || ticket.priority !== priority) {
      await pool.query(
        'INSERT INTO TicketHistory (ticketId, action, performedBy) VALUES ($1, $2, $3)',
        [id, 'Recategorized', name]
      )
    }

    res.json({ message: 'Category and priority updated!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Puts a ticket on hold while the team waits on the client: the SLA
// clock pauses, the note is posted as a comment and emailed to the
// client, and a client reply (in the app or by email) resumes it.
router.post('/:id/pending', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, name, email } = req.user
    const note = typeof req.body.note === 'string' ? req.body.note.trim() : ''

    if (!note) {
      return res.status(400).json({ error: 'Say what you need from the client.' })
    }
    if (note.length > 500) {
      return res.status(400).json({ error: 'Keep the note to 500 characters or fewer.' })
    }

    const ticketResult = await pool.query('SELECT * FROM Tickets WHERE id = $1 AND companyId = $2', [id, companyId])
    const ticket = ticketResult.rows[0]
    if (!ticket || await hiddenFromUser(req.user, ticket)) {
      return res.status(404).json({ error: 'Ticket not found' })
    }
    if (ticket.status === 'Resolved') {
      return res.status(400).json({ error: 'A resolved ticket can\'t be put on hold. Reopen it first.' })
    }
    if (ticket.status === 'Pending') {
      return res.status(400).json({ error: 'This ticket is already waiting on the client.' })
    }

    await markPending(ticket, { note, byName: name, byEmail: email })
    res.json({ message: 'Ticket is now waiting on the client.' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Takes a ticket off hold without a client reply (e.g. the client
// answered by phone).
router.post('/:id/resume', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, name } = req.user

    const ticketResult = await pool.query('SELECT * FROM Tickets WHERE id = $1 AND companyId = $2', [id, companyId])
    const ticket = ticketResult.rows[0]
    if (!ticket || await hiddenFromUser(req.user, ticket)) {
      return res.status(404).json({ error: 'Ticket not found' })
    }
    if (ticket.status !== 'Pending') {
      return res.status(400).json({ error: 'This ticket isn\'t waiting on the client.' })
    }

    await resumeFromPending(ticket, { byName: name, notifyAgent: false })
    res.json({ message: 'Ticket is back in the queue.' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST reopen ticket
router.post('/:id/reopen', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId } = req.user
    const { name } = req.user

    const ticketResult = await pool.query('SELECT * FROM Tickets WHERE id = $1 AND companyId = $2', [id, companyId])
    const ticket = ticketResult.rows[0]

    if (!ticket || await hiddenFromUser(req.user, ticket)) {
      return res.status(404).json({ error: 'Ticket not found' })
    }

    const eligibility = reopenEligibility(ticket)
    if (eligibility === 'not_resolved') {
      return res.status(400).json({ error: 'Only resolved tickets can be reopened' })
    }
    if (eligibility === 'expired') {
      return res.status(400).json({ error: 'This ticket cannot be reopened as it was resolved more than 2 weeks ago. Please create a new ticket.' })
    }

    await reopenTicket(ticket, { byName: name })

    res.json({ message: 'Ticket reopened successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router