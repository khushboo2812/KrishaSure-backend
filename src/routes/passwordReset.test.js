// Forgot-password: emails a one-time link and leaves the password alone
// until the link is used.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const crypto = require('node:crypto')
const bcrypt = require('bcryptjs')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const queries = []
const emails = []
let storedHash = null
let storedExpired = false
const fakePool = {
  query: async (sql, params) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    queries.push({ q, params })
    if (/^SELECT \* FROM People WHERE LOWER\(email\)/i.test(q)) {
      return { rows: params[0].toLowerCase() === 'meera@x.com' ? [{ id: 7, name: 'Meera', email: 'meera@x.com' }] : [] }
    }
    if (/^UPDATE People SET passwordResetTokenHash = \$1/i.test(q)) { storedHash = params[0]; return { rows: [] } }
    if (/^SELECT id FROM People WHERE passwordResetTokenHash/i.test(q)) {
      return { rows: params[0] === storedHash && !storedExpired ? [{ id: 7 }] : [] }
    }
    if (/^UPDATE People SET password = \$1/i.test(q)) { storedHash = null; return { rows: [] } }
    throw new Error('unexpected query: ' + q.slice(0, 80))
  }
}
const set = (rel, exports) => { const p = require.resolve(path.join(__dirname, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports } }
set('../config/db', { pool: fakePool, connectDB: async () => {} })
set('../config/email', { sendEmail: (...args) => { emails.push(args) } })
const router = require('./passwordReset')
const handlerFor = (p) => router.stack.find(l => l.route && l.route.path === p).route.stack[0].handle
async function call(handler, body) {
  const out = { status: 200, body: null }
  const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
  await handler({ body }, res)
  return out
}
const request = handlerFor('/request')
const confirm = handlerFor('/confirm')

test('asking for a reset emails a link and does NOT touch the password', async () => {
  queries.length = 0; emails.length = 0
  const r = await call(request, { email: 'Meera@x.com' })
  assert.match(r.body.message, /reset link/)
  assert.equal(queries.some(x => /SET password = /i.test(x.q)), false)
  assert.equal(emails.length, 1)
  const html = emails[0][2]
  const token = /resetToken=([0-9a-f]{64})/.exec(html)[1]
  assert.equal(storedHash, crypto.createHash('sha256').update(token).digest('hex'))
  assert.equal(html.includes(token) && !html.toLowerCase().includes('temporary password'), true)
})

test('an unknown email gets the same answer and no email', async () => {
  emails.length = 0
  const r = await call(request, { email: 'nobody@x.com' })
  assert.match(r.body.message, /reset link/)
  assert.equal(emails.length, 0)
})

test('the link sets a new password once, then stops working', async () => {
  emails.length = 0; storedExpired = false
  await call(request, { email: 'meera@x.com' })
  const token = /resetToken=([0-9a-f]{64})/.exec(emails[0][2])[1]
  let r = await call(confirm, { token, password: 'a-brand-new-pass' })
  assert.equal(r.status, 200)
  const update = queries.filter(x => /^UPDATE People SET password = \$1/i.test(x.q)).pop()
  assert.ok(await bcrypt.compare('a-brand-new-pass', update.params[0]))
  assert.match(update.q, /passwordResetTokenHash = NULL/)
  r = await call(confirm, { token, password: 'another-pass-1' })
  assert.equal(r.status, 400)
})

test('a bad, expired or too-short attempt is refused', async () => {
  emails.length = 0
  await call(request, { email: 'meera@x.com' })
  const token = /resetToken=([0-9a-f]{64})/.exec(emails[0][2])[1]
  assert.equal((await call(confirm, { token: 'f'.repeat(64), password: 'long-enough-1' })).status, 400)
  assert.equal((await call(confirm, { token, password: '123' })).status, 400)
  assert.equal((await call(confirm, { password: 'long-enough-1' })).status, 400)
  storedExpired = true
  assert.equal((await call(confirm, { token, password: 'long-enough-1' })).status, 400)
  storedExpired = false
})
