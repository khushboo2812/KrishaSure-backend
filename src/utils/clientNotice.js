// "Notify client" on planned work: one or more email addresses that are
// told when a scheduled ticket is raised and again shortly before it
// starts. They don't need a KrishaSure account and aren't the ticket's
// requester; the ticket itself stays internal. Each address gets its own
// email, so the clients never see each other's addresses, and the email
// holds only the ticket number, title and time (nothing internal).
const { sendEmail } = require('../config/email')
const { getTicketReplyFromAddress } = require('./supportEmail')
const { EMAIL_LOGO } = require('./emailBranding')
const { escapeHtml } = require('./commentNotifications')

const MAX_NOTIFY = 5
const EMAIL_PATTERN = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]+$/

// Reads the addresses off a request body: an array, or text separated by
// commas, semicolons, spaces or new lines. Returns { error } or
// { emails } (a clean, lower-case, de-duplicated list; empty if none).
function parseNotifyEmails(raw) {
  if (raw === undefined || raw === null || raw === '') return { emails: [] }
  const parts = (Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/)).map(p => String(p).trim().toLowerCase()).filter(Boolean)
  const emails = [...new Set(parts)]
  const bad = emails.find(e => e.length > 254 || !EMAIL_PATTERN.test(e))
  if (bad) return { error: `"${bad}" doesn't look like an email address.` }
  if (emails.length > MAX_NOTIFY) return { error: `You can notify up to ${MAX_NOTIFY} addresses.` }
  return { emails }
}

const toText = emails => (emails && emails.length > 0 ? emails.join(',') : null)
const fromText = text => (text ? String(text).split(',').map(e => e.trim()).filter(Boolean) : [])

// kind: 'planned' (just raised), 'rescheduled' (the time changed) or
// 'reminder' (starts within 24 hours).
async function notifyClients(pool, { notifyEmails, ticketId, title, whenText, companyId, clientOrgId, kind }) {
  const emails = fromText(notifyEmails)
  if (emails.length === 0) return
  const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId, clientOrgId })
  const reminder = kind === 'reminder'
  const rescheduled = kind === 'rescheduled'
  const heading = reminder ? 'Planned work starts soon' : rescheduled ? 'Planned work has been rescheduled' : 'Planned work has been scheduled'
  const intro = reminder ? 'This planned work is due to start within the next 24 hours.' : rescheduled ? 'The time for this planned work has changed.' : 'Work has been planned for you.'
  for (const to of emails) {
    sendEmail(
      to,
      reminder ? `Reminder: planned work starts ${whenText}` : rescheduled ? `Planned work rescheduled - ${title}` : `Planned work scheduled - ${title}`,
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">${heading}</h1>
          <p>${intro}</p>
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Reference</strong></td><td style="padding: 8px;">${escapeHtml(ticketId)}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Work</strong></td><td style="padding: 8px;">${escapeHtml(title)}</td></tr>
            <tr><td style="padding: 8px; background: #f4f7fb;"><strong>Planned for</strong></td><td style="padding: 8px;">${escapeHtml(whenText)}</td></tr>
          </table>
          <p style="color: #64748B; font-size: 12px;">Please quote the reference if you reply to this email.</p>
          <br/>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `,
      null,
      replyFromAddress
    )
  }
}

module.exports = { MAX_NOTIFY, parseNotifyEmails, notifyClients, toText, fromText }
