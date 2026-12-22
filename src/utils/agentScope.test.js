const test = require('node:test')
const assert = require('node:assert/strict')
const { getAgentTicketScope } = require('./agentScope')
const { userCanSeeTicket } = require('./suppliers')

// Meera manages Ann, Ann manages Tom, Zed reports to nobody.
const agents = [
  { name: 'Meera', email: 'meera@x.com', manageremail: null },
  { name: 'Ann', email: 'ann@x.com', manageremail: 'meera@x.com' },
  { name: 'Tom', email: 'tom@x.com', manageremail: 'ann@x.com' },
  { name: 'Zed', email: 'zed@x.com', manageremail: null }
]
const pool = {
  query: async (sql) => {
    if (/FROM Agents WHERE companyId/i.test(sql)) return { rows: agents }
    throw new Error('unexpected query: ' + sql.slice(0, 60))
  }
}
const agent = email => ({ role: 'agent', email, name: agents.find(a => a.email === email).name, companyId: 5 })

test('an agent\'s scope is themselves plus everyone below them', async () => {
  assert.deepEqual((await getAgentTicketScope(pool, agent('meera@x.com'))).sort(), ['Ann', 'Meera', 'Tom'])
  assert.deepEqual((await getAgentTicketScope(pool, agent('ann@x.com'))).sort(), ['Ann', 'Tom'])
  assert.deepEqual(await getAgentTicketScope(pool, agent('tom@x.com')), ['Tom'])
  assert.deepEqual(await getAgentTicketScope(pool, agent('zed@x.com')), ['Zed'])
})

test('only agents are scoped this way', async () => {
  for (const role of ['superadmin', 'supplier', 'client', 'platform_owner']) {
    assert.equal(await getAgentTicketScope(pool, { role, email: 'a@x.com', companyId: 5 }), null)
  }
})

test('a manager can open a report\'s ticket but not an outsider\'s or an unassigned one', async () => {
  const meera = agent('meera@x.com')
  assert.equal(await userCanSeeTicket(pool, meera, { category: 'x', assignedto: 'Tom' }), true)
  assert.equal(await userCanSeeTicket(pool, meera, { category: 'x', assignedto: 'Meera' }), true)
  assert.equal(await userCanSeeTicket(pool, meera, { category: 'x', assignedto: 'Zed' }), false)
  assert.equal(await userCanSeeTicket(pool, meera, { category: 'x', assignedto: null }), false)
})

test('a report cannot open their manager\'s ticket', async () => {
  assert.equal(await userCanSeeTicket(pool, agent('tom@x.com'), { category: 'x', assignedto: 'Ann' }), false)
})

test('skipAgentScope lets an agent attach files to a ticket they just routed elsewhere', async () => {
  assert.equal(await userCanSeeTicket(pool, agent('tom@x.com'), { category: 'x', assignedto: 'Zed' }, { skipAgentScope: true }), true)
})

test('admins still see everything', async () => {
  const admin = { role: 'superadmin', email: 'boss@x.com', companyId: 5 }
  assert.equal(await userCanSeeTicket(pool, admin, { category: 'x', assignedto: 'Zed' }), true)
})
