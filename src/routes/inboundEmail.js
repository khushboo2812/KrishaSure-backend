const express = require('express')
const router = express.Router()
const { Resend } = require('resend')
const { pool } = require('../config/db')
const { sendEmail } = require('../config/email')
const { supabase } = require('../config/storage')
const { INACTIVE_COMPANY_MESSAGE } = require('../middleware/auth')
const { TRIAL_ENDED_MESSAGE, isTrialExpired } = require('../utils/trial')
const { generateTicketId } = require('../utils/ticketId')
const { classifyTicket } = require('../utils/classifyTicket')
const { notifyNewComment } = require('../utils/commentNotifications')
const { resumeFromPending } = require('../utils/pendingTickets')
const { reopenEligibility, reopenTicket, sendTooOldToReopen } = require('../utils/reopenTicket')
const { getSupplierCategories, supplierCanSeeCategory } = require('../utils/suppliers')
const { pickAssignee } = require('../utils/assignment')
const { getStartLevelName } = require('../utils/agentLevels')
const { EMAIL_LOGO } = require('../utils/emailBranding')
const { APP_URL } = require('../config/env')

const resend = new Resend(process.env.RESEND_API_KEY)

function generateTicketBodyFromEmail(text, html) {
  if (text) return text.trim()
  if (html) return html.replace(/<[^>]+>/g, ' ').trim()
  return ''
}

// Inline images (content_disposition 'inline') are already embedded in
// email.html as base64 data: URIs by default (Resend's default
// html_format), so only real attachments need saving as separate
// TicketAttachments. Best-effort: a failed download/upload for one
// attachment (or all of them) never blocks ticket creation, which has
// already happened by the time this runs — same "don't lose the whole
// thing over one bad file" policy attachments.js's own upload route
// uses for app-side uploads.
async function saveInboundAttachments(resend, emailId, attachments, ticketDbId, senderEmail) {
  const realAttachments = attachments.filter(a => a.content_disposition === 'attachment')

  for (const attachment of realAttachments) {
    try {
      const { data: attachmentData, error } = await resend.emails.receiving.attachments.get({
        emailId,
        id: attachment.id
      })
      if (error || !attachmentData?.download_url) {
        console.error('Failed to get inbound attachment download URL:', attachment.filename, error?.message)
        continue
      }

      const fileResponse = await fetch(attachmentData.download_url)
      if (!fileResponse.ok) {
        console.error('Failed to download inbound attachment:', attachment.filename, fileResponse.status)
        continue
      }
      const buffer = Buffer.from(await fileResponse.arrayBuffer())

      const fileName = attachment.filename || `attachment-${attachment.id}`
      const storagePath = `${ticketDbId}/${Date.now()}-${fileName}`

      const { error: uploadError } = await supabase.storage
        .from('ticket-attachments')
        .upload(storagePath, buffer, { contentType: attachment.content_type })

      if (uploadError) {
        console.error('Storage upload failed for inbound attachment:', fileName, uploadError.message)
        continue
      }

      await pool.query(
        'INSERT INTO TicketAttachments (ticketId, fileName, storagePath, fileSize, uploadedBy, source) VALUES ($1, $2, $3, $4, $5, $6)',
        [ticketDbId, fileName, storagePath, attachment.size, senderEmail, 'email']
      )
    } catch (err) {
      console.error('Inbound attachment processing error:', attachment.filename, err.message)
    }
  }
}

const TICKET_ID_IN_SUBJECT = /\bKS-\d+\b/i

// Most mail clients paste the previous message under a reply. Keep only
// what the sender actually wrote above it, so the ticket thread doesn't
// fill with repeated copies of earlier emails.
function stripQuotedReply(text) {
  const lines = (text || '').split(/\r?\n/)
  const isQuoteStart = (i) => {
    const line = lines[i].trim()
    if (line.startsWith('>')) return true
    if (/^-{2,}\s*Original Message/i.test(line) || /^_{10,}$/.test(line) || /^From:\s/i.test(line)) return true
    if (/^On\s.+/i.test(line)) {
      return /wrote:\s*$/i.test(line) || /wrote:\s*$/i.test((lines[i + 1] || '').trim())
    }
    return false
  }
  const cut = lines.findIndex((_, i) => isQuoteStart(i))
  const kept = (cut === -1 ? lines : lines.slice(0, cut)).join('\n').trim()
  return kept || (text || '').trim()
}

// A reply to one of our ticket emails keeps the ticket ID in its
// subject ("Re: New Comment on Ticket KS-024"). It's added to that
// ticket only when the sender belongs on it: the ticket's own client,
// a client of the same client organisation, or staff of the company.
// Anyone else falls through to normal new-ticket handling.
async function findReplyTarget(subject, person, senderEmail) {
  const match = (subject || '').match(TICKET_ID_IN_SUBJECT)
  if (!match) return null

  const ticketResult = await pool.query('SELECT * FROM Tickets WHERE UPPER(ticketId) = UPPER($1)', [match[0]])
  const ticket = ticketResult.rows[0]
  if (!ticket) return null

  const companyResult = await pool.query('SELECT isActive, trialEndsAt FROM Companies WHERE id = $1', [ticket.companyid])
  if (!companyResult.rows[0]?.isactive || isTrialExpired(companyResult.rows[0].trialendsat)) return null

  if ((ticket.clientemail || '').toLowerCase() === senderEmail.toLowerCase()) return { ticket, isClient: true }

  const memberships = await pool.query(
    'SELECT role, clientOrgId FROM Memberships WHERE personId = $1 AND companyId = $2 AND isActive = true',
    [person.id, ticket.companyid]
  )
  for (const m of memberships.rows) {
    if (m.role === 'supplier') {
      const categories = await getSupplierCategories(pool, { role: 'supplier', email: senderEmail, companyId: ticket.companyid })
      if (supplierCanSeeCategory(categories, ticket.category)) return { ticket, isClient: false }
      continue
    }
    if (m.role !== 'client') return { ticket, isClient: false }
    if (ticket.clientorgid != null && Number(m.clientorgid) === Number(ticket.clientorgid)) return { ticket, isClient: true }
  }
  return null
}

router.post('/', async (req, res) => {
  // Hoisted so the catch block below can still bounce the sender even
  // if the crash happens after this is set but before a ticket exists —
  // previously an unexpected error meant the sender got no feedback at
  // all, same as every other unhandled-failure gap this app avoids
  // everywhere else in this file.
  let senderEmail = null
  let replyFromAddress = null
  try {
    const payload = req.body
    if (payload.type !== 'email.received') {
      return res.status(200).json({ ignored: true })
    }

    const { email_id, from, to, subject } = payload.data
    senderEmail = from.includes('<') ? from.match(/<(.+)>/)[1] : from

    // Replies should come from whichever address the sender actually
    // emailed (their org's own dedicated address when there is one),
    // not always the generic default — computed up front so every
    // sendEmail call below, including the very first bounce, can use it.
    const recipientEmails = Array.isArray(to)
      ? to.map(t => (typeof t === 'string' ? t : t?.email)).filter(Boolean)
      : (typeof to === 'string' ? [to] : [])
    replyFromAddress = recipientEmails[0] || null

    // Resend retries this webhook on failure/timeout, and can redeliver
    // the exact same email.received event much later than the original
    // send. Without this, a stale retry of an email we already turned
    // into a ticket creates a second, duplicate ticket out of nowhere —
    // with no new email ever having been sent. Short-circuit before
    // doing any further work (including the API call just below).
    const alreadyProcessed = await pool.query('SELECT ticketId FROM Tickets WHERE sourceEmailId = $1', [email_id])
    if (alreadyProcessed.rows.length > 0) {
      return res.status(200).json({ ticketId: alreadyProcessed.rows[0].ticketid, duplicate: true })
    }

    const { data: email, error } = await resend.emails.receiving.get(email_id)
    if (error) {
      console.error('Failed to fetch inbound email content:', error.message)
      return res.status(200).json({ error: 'fetch_failed' })
    }

    const body = generateTicketBodyFromEmail(email.text, email.html)

    const personResult = await pool.query('SELECT * FROM People WHERE LOWER(email) = LOWER($1)', [senderEmail])

    if (personResult.rows.length === 0) {
      sendEmail(
        senderEmail,
        'Unable to create ticket',
        `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
            <h1 style="color: #DC2626;">We couldn't create a ticket</h1>
            <p>This email address isn't registered with KrishaSure. Please contact your account administrator to be set up, or log in directly to raise a ticket.</p>
            <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
          </div>
        `,
        null,
        replyFromAddress
      )
      return res.status(200).json({ handled: 'unknown_sender' })
    }

    const person = personResult.rows[0]

    const replyTarget = await findReplyTarget(subject, person, senderEmail)
    if (replyTarget) {
      const { ticket, isClient } = replyTarget
      const comment = stripQuotedReply(body) || '(empty reply)'
      const inserted = await pool.query(
        `INSERT INTO TicketComments (ticketId, authorName, authorEmail, comment, sourceEmailId) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (sourceEmailId) DO NOTHING
         RETURNING id`,
        [ticket.id, person.name, senderEmail, comment, email_id]
      )
      if (inserted.rows.length === 0) {
        return res.status(200).json({ ticketId: ticket.ticketid, duplicate: true })
      }

      if (email.attachments && email.attachments.length > 0) {
        await saveInboundAttachments(resend, email_id, email.attachments, ticket.id, senderEmail)
      }
      await notifyNewComment({ ticket, authorName: person.name, authorEmail: senderEmail, comment })
      if (ticket.status === 'Pending' && isClient) {
        await resumeFromPending(ticket, { byName: person.name })
      }
      // A client replying to a resolved ticket (including one that
      // closed itself while waiting on them) reopens it, on the same
      // 2-week rule as the Reopen button. Staff and suppliers replying
      // just add to the conversation. Past 2 weeks the reply stays as a
      // comment and the client is told to raise a new ticket.
      let reopened = false
      if (ticket.status === 'Resolved' && isClient) {
        const eligibility = reopenEligibility(ticket)
        if (eligibility === 'ok') reopened = await reopenTicket(ticket, { byName: person.name })
        else if (eligibility === 'expired') await sendTooOldToReopen(ticket)
      }
      return res.status(200).json({ ticketId: ticket.ticketid, reply: true, reopened })
    }

    // Each client org can have its own dedicated address on our shared
    // support-email domain (e.g. acme-support@tickets.krishasure.io —
    // see ClientOrganizations.supportEmail, auto-generated in
    // clientOrgs.js).
    // When the mail was sent to one of those, it names the org directly,
    // so we don't need to fall back to guessing from the sender's own
    // memberships. Still require the sender to actually be a client
    // contact of that specific org before trusting it, so knowing/
    // guessing an address isn't enough on its own to raise a ticket
    // against it.
    let companyId = null
    let clientOrgId = null

    if (recipientEmails.length > 0) {
      const orgResult = await pool.query(
        'SELECT * FROM ClientOrganizations WHERE supportEmail = ANY($1::text[])',
        [recipientEmails]
      )
      const targetOrg = orgResult.rows[0]

      if (targetOrg) {
        const membershipResult = await pool.query(
          `SELECT 1 FROM Memberships WHERE personId = $1 AND role = 'client' AND companyId = $2 AND clientOrgId = $3`,
          [person.id, targetOrg.companyid, targetOrg.id]
        )
        if (membershipResult.rows.length > 0) {
          companyId = targetOrg.companyid
          clientOrgId = targetOrg.id
        }
      }
    }

    // Second priority: a company's own address (an internal company's
    // only address, or an MSP's general one, separate from each of its
    // client orgs' own addresses — see Companies.supportEmail, generated
    // in companies.js). Only tried when no client-org address matched
    // above. Require the sender to hold a client membership somewhere in
    // that company; if they have one tied to a specific client org,
    // prefer that org's id on the ticket over leaving it blank.
    if (!companyId && recipientEmails.length > 0) {
      const companyMatch = await pool.query(
        'SELECT * FROM Companies WHERE supportEmail = ANY($1::text[])',
        [recipientEmails]
      )
      const targetCompany = companyMatch.rows[0]

      if (targetCompany) {
        const membershipResult = await pool.query(
          `SELECT clientOrgId FROM Memberships WHERE personId = $1 AND role = 'client' AND companyId = $2 ORDER BY id LIMIT 1`,
          [person.id, targetCompany.id]
        )
        if (membershipResult.rows.length > 0) {
          companyId = targetCompany.id
          clientOrgId = membershipResult.rows[0].clientorgid || null
        }
      }
    }

    // Raising a ticket by email is a client-role action, so what
    // matters here is how many *client* memberships this person has —
    // not their total membership count. A person can freely hold one
    // client membership in Company A and, say, an admin membership in
    // Company B (exactly the multi-company-identity scenario this
    // schema exists for) and still email a ticket in unambiguously: the
    // one client membership is the answer. Only two or more client
    // memberships are genuinely ambiguous — the email address alone
    // can't say which company this ticket is for, so this is flagged
    // for manual triage rather than guessed.
    if (!companyId) {
      const membershipsResult = await pool.query(
        `SELECT m.companyId, m.clientOrgId FROM Memberships m WHERE m.personId = $1 AND m.role = 'client'`,
        [person.id]
      )
      const clientMemberships = membershipsResult.rows

      if (clientMemberships.length === 0) {
        sendEmail(
          senderEmail,
          'Unable to create ticket',
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
              <h1 style="color: #DC2626;">We couldn't create a ticket</h1>
              <p>This email address isn't set up as a client contact with KrishaSure. Please contact your account administrator, or log in directly to raise a ticket.</p>
              <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
            </div>
          `,
          null,
          replyFromAddress
        )
        return res.status(200).json({ handled: 'no_client_membership' })
      }

      if (clientMemberships.length > 1) {
        sendEmail(
          senderEmail,
          'Unable to create ticket automatically',
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
              <h1 style="color: #DC2626;">We couldn't create a ticket automatically</h1>
              <p>Your email address is registered as a client contact with more than one company on KrishaSure, so we can't tell which one this ticket is for.</p>
              <p>Please log in and raise the ticket directly so you can pick the right company, or email the company's own dedicated support address if you know it.</p>
              <a href="${APP_URL}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Open KrishaSure</a>
              <br/><br/>
              <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
            </div>
          `,
          null,
          replyFromAddress
        )
        return res.status(200).json({ handled: 'ambiguous_sender' })
      }

      companyId = clientMemberships[0].companyid
      clientOrgId = clientMemberships[0].clientorgid || null
    }

    // A disabled company shouldn't accumulate tickets nobody there can
    // log in to see — same underlying "no activity while disabled"
    // principle as the login/mid-session gates, just via email instead
    // of the app.
    const companyResult = await pool.query('SELECT isActive, trialEndsAt FROM Companies WHERE id = $1', [companyId])
    const companyRow = companyResult.rows[0]
    const trialEnded = !!companyRow && isTrialExpired(companyRow.trialendsat)
    if (!companyRow || !companyRow.isactive || trialEnded) {
      sendEmail(
        senderEmail,
        'Unable to create ticket',
        `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
            <h1 style="color: #DC2626;">We couldn't create a ticket</h1>
            <p>${trialEnded ? TRIAL_ENDED_MESSAGE : INACTIVE_COMPANY_MESSAGE}.</p>
            <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
          </div>
        `,
        null,
        replyFromAddress
      )
      return res.status(200).json({ handled: 'company_inactive' })
    }

    // AI picks the category/priority from the email's content when it
    // can; otherwise it goes to General (or the company's first
    // category) / Medium, flagged 'default' ("needs category") — nobody
    // has chosen a category for it yet, whether the plan has no AI or
    // the AI didn't run. Classified before auto-assignment on purpose —
    // assignment matches agents by skill on this category, which a
    // blanket default made meaningless for every email ticket.
    const categoriesResult = await pool.query('SELECT name, description FROM Categories WHERE companyId = $1 ORDER BY id', [companyId])
    const companyCategories = categoriesResult.rows
    const fallbackCategory = companyCategories.find(c => c.name === 'General')?.name || companyCategories[0]?.name || 'General'

    const classification = await classifyTicket({ companyId, subject, body, categories: companyCategories })
    const aiPicked = classification.outcome === 'ai'
    const ticketCategory = aiPicked ? classification.category : fallbackCategory
    const ticketPriority = aiPicked ? classification.priority : 'Medium'
    const categorySource = aiPicked ? 'ai' : 'default'
    const classificationNote = aiPicked
      ? ' (auto-detected from the email — adjust it in KrishaSure if it looks wrong)'
      : " (not categorized automatically — please set the right category)"

    // Auto-assignment must never pick a deactivated agent — unlike
    // agents.js's own GET /, there's no frontend here to filter this
    // itself, so it's excluded directly in the query.
    const agentsResult = await pool.query(
      `SELECT a.*, m.role AS membershipRole FROM Agents a
       JOIN People p ON p.email = a.email
       JOIN Memberships m ON m.personId = p.id AND m.companyId = a.companyId
       WHERE a.companyId = $1 AND m.isActive = true`,
      [companyId]
    )
    const ticketsResult = await pool.query('SELECT * FROM Tickets WHERE companyId = $1', [companyId])
    const startLevelName = await getStartLevelName(companyId, ticketPriority)
    const assignedTo = pickAssignee({ agents: agentsResult.rows, tickets: ticketsResult.rows, category: ticketCategory, startLevelName })?.name || null

    const ticketId = await generateTicketId(pool)
    const initialStatus = assignedTo ? 'Open/Assigned' : 'Open/Unassigned'

    const ticketInsertResult = await pool.query(
      `INSERT INTO Tickets (ticketId, title, description, category, priority, assignedTo, clientEmail, companyId, clientOrgId, status, source, sourceEmailId, categorySource)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (sourceEmailId) DO NOTHING
       RETURNING id`,
      [ticketId, subject || 'No subject', body, ticketCategory, ticketPriority, assignedTo, senderEmail, companyId, clientOrgId, initialStatus, 'email', email_id, categorySource]
    )

    if (ticketInsertResult.rows.length === 0) {
      // Lost a race with a concurrent duplicate delivery of this same
      // email — the alreadyProcessed check above passed, but another
      // request inserted first between then and now. The ticketId
      // minted above is simply discarded; ticket IDs aren't required
      // to be gapless.
      const existing = await pool.query('SELECT ticketId FROM Tickets WHERE sourceEmailId = $1', [email_id])
      return res.status(200).json({ ticketId: existing.rows[0]?.ticketid, duplicate: true })
    }

    const ticketDbId = ticketInsertResult.rows[0].id

    if (email.attachments && email.attachments.length > 0) {
      await saveInboundAttachments(resend, email_id, email.attachments, ticketDbId, senderEmail)
    }

    const admins = await pool.query(
      `SELECT p.email FROM Memberships m JOIN People p ON m.personId = p.id WHERE m.role IN ('superadmin', 'platform_owner') AND m.companyId = $1`,
      [companyId]
    )
    const adminEmails = admins.rows.map(a => a.email).join(',')

    if (assignedTo) {
      const agentEmailResult = await pool.query(
  'SELECT email FROM Agents WHERE name = $1 AND companyId = $2',
  [assignedTo, companyId]
)
      const agentEmailAddress = agentEmailResult.rows[0]?.email

      if (agentEmailAddress) {
        sendEmail(
          agentEmailAddress,
          `New Ticket Assigned (via Email) - ${ticketId}`,
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
              <h1 style="color: #0A2540;">New Ticket - Auto-Created from Email</h1>
              <p>This ticket was created automatically from an incoming email${replyFromAddress ? ` to ${replyFromAddress}` : ''}, and auto-assigned to you.</p>
              <table style="width: 100%; border-collapse: collapse;">
                <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Ticket ID</strong></td><td style="padding: 8px;">${ticketId}</td></tr>
                <tr><td style="padding: 8px; background: #f4f7fb;"><strong>From</strong></td><td style="padding: 8px;">${senderEmail}</td></tr>
                <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Subject</strong></td><td style="padding: 8px;">${subject}</td></tr>
                <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Category / Priority</strong></td><td style="padding: 8px;">${ticketCategory} / ${ticketPriority}${classificationNote}</td></tr>
              </table>
              <p>Log in to KrishaSure to review the full message, adjust the category or priority, or reassign it to a different agent if it's not the right fit for you.</p>
              <a href="${APP_URL}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Open KrishaSure</a>
              <br/><br/>
              <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
            </div>
          `,
          adminEmails,
          replyFromAddress
        )
      }
    }

    sendEmail(
      senderEmail,
      `Ticket ${ticketId} Created - ${subject}`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Ticket Created Successfully!!</h1>
          <p>We've created ticket <strong>${ticketId}</strong> from your email.</p>
          <p>Category: ${ticketCategory} · Priority: ${ticketPriority}</p>
          <p>You can log in to KrishaSure to track progress or add details. Our support team will adjust the category or priority if needed.</p>
          <br/>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `,
      adminEmails,
      replyFromAddress
    )

    res.status(200).json({ ticketId })
  } catch (err) {
    console.error('Inbound email error:', err.message)
    if (senderEmail) {
      sendEmail(
        senderEmail,
        'Unable to create ticket',
        `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
            <h1 style="color: #DC2626;">We couldn't create a ticket</h1>
            <p>Something went wrong on our end while processing your email. Please try again, or log in directly to raise a ticket.</p>
            <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
          </div>
        `,
        null,
        replyFromAddress
      )
    }
    res.status(500).json({ error: err.message })
  }
})

module.exports = router