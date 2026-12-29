const test = require('node:test')
const assert = require('node:assert/strict')

process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key'
const { clientCanSeeTicket, isNotifiedClient } = require('./suppliers')

const ticket = { clientemail: 'boss@acme.com', notifyemails: 'ops@globex.com,It@Globex.com' }

test('a client sees their own tickets, and ones they are named on to be notified', () => {
  assert.equal(clientCanSeeTicket({ role: 'client', email: 'boss@acme.com' }, ticket), true) // the requester
  assert.equal(clientCanSeeTicket({ role: 'client', email: 'OPS@globex.com' }, ticket), true) // on the notify list, any capitals
  assert.equal(clientCanSeeTicket({ role: 'client', email: 'it@globex.com' }, ticket), true)
  assert.equal(clientCanSeeTicket({ role: 'client', email: 'other@globex.com' }, ticket), false) // someone else
  assert.equal(clientCanSeeTicket({ role: 'client', email: 'globex.com' }, ticket), false)
  assert.equal(clientCanSeeTicket({ role: 'client', email: 'ops@globex.co' }, ticket), false) // only an exact match
})

test('no notify list, or no email, never matches; staff are unaffected by this rule', () => {
  assert.equal(clientCanSeeTicket({ role: 'client', email: 'ops@globex.com' }, { clientemail: 'boss@acme.com', notifyemails: null }), false)
  assert.equal(clientCanSeeTicket({ role: 'client', email: '' }, { clientemail: 'boss@acme.com', notifyemails: ',,' }), false) // an empty entry never matches an empty email
  assert.equal(clientCanSeeTicket({ role: 'client', email: undefined }, ticket), false)
  assert.equal(isNotifiedClient({ notifyemails: ' ops@globex.com , it@globex.com' }, 'it@globex.com'), true)
  assert.equal(clientCanSeeTicket({ role: 'agent', email: 'anyone@x.com' }, ticket), true) // staff scoping is separate
})
