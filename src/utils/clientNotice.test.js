const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const sent = []
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/email', { sendEmail: (...a) => { sent.push({ to: a[0], subject: a[1], html: a[2], cc: a[3], from: a[4] }) } })
set('./supportEmail', { getTicketReplyFromAddress: async () => 'support@acme.test' })
const { parseNotifyEmails, notifyClients, toText, fromText } = require('./clientNotice')

test('addresses are cleaned, de-duplicated and checked', () => {
  assert.deepEqual(parseNotifyEmails(undefined), { emails: [] })
  assert.deepEqual(parseNotifyEmails(''), { emails: [] })
  assert.deepEqual(parseNotifyEmails(' A@x.com;b@x.com\n a@X.com , c@x.com ').emails, ['a@x.com', 'b@x.com', 'c@x.com'])
  assert.deepEqual(parseNotifyEmails(['A@x.com', 'a@x.com']).emails, ['a@x.com'])
  assert.match(parseNotifyEmails('a@x.com nope').error, /"nope" doesn't look like an email/)
  assert.match(parseNotifyEmails('a@b').error, /doesn't look like an email/)
  assert.match(parseNotifyEmails('a@x.com,b@x.com,c@x.com,d@x.com,e@x.com,f@x.com').error, /up to 5/)
  assert.equal(toText(['a@x.com', 'b@x.com']), 'a@x.com,b@x.com'); assert.equal(toText([]), null)
  assert.deepEqual(fromText('a@x.com, b@x.com'), ['a@x.com', 'b@x.com']); assert.deepEqual(fromText(null), [])
})

test('one email per address, only the reference, title and time, and HTML in a title is escaped', async () => {
  sent.length = 0
  await notifyClients({}, { notifyEmails: 'a@x.com,b@x.com', ticketId: 'KS-9', title: 'Patch <b>servers</b>', whenText: 'Mon, 6 Jul 2026, 09:00 (UTC)', companyId: 5, clientOrgId: null, kind: 'planned' })
  assert.deepEqual(sent.map(s => s.to), ['a@x.com', 'b@x.com'])
  assert.equal(sent[0].cc, null); assert.equal(sent[0].from, 'support@acme.test')
  assert.match(sent[0].html, /KS-9/); assert.match(sent[0].html, /Mon, 6 Jul 2026, 09:00 \(UTC\)/)
  assert.ok(!sent[0].html.includes('<b>servers</b>')) // escaped
  sent.length = 0
  await notifyClients({}, { notifyEmails: null, ticketId: 'KS-9', title: 't', whenText: 'w', companyId: 5, kind: 'planned' })
  assert.equal(sent.length, 0)
})
