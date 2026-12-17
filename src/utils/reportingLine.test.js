const test = require('node:test')
const assert = require('node:assert/strict')
const { buildManagerMap, wouldCreateCycle, teamEmails } = require('./reportingLine')

// Meera manages Ann and Raj; Ann manages Tom. Zed reports to nobody.
const agents = [
  { email: 'Meera@x.com', manageremail: null },
  { email: 'ann@x.com', manageremail: 'meera@x.com' },
  { email: 'raj@x.com', manageremail: 'MEERA@x.com' },
  { email: 'tom@x.com', manageremail: 'ann@x.com' },
  { email: 'zed@x.com', manageremail: null }
]
const map = buildManagerMap(agents)

test('a manager\'s team includes people below their reports', () => {
  assert.deepEqual([...teamEmails(map, 'meera@x.com')].sort(), ['ann@x.com', 'raj@x.com', 'tom@x.com'])
  assert.deepEqual([...teamEmails(map, 'ann@x.com')], ['tom@x.com'])
})

test('someone with no reports has an empty team, and emails match case-insensitively', () => {
  assert.equal(teamEmails(map, 'zed@x.com').size, 0)
  assert.equal(teamEmails(map, 'MEERA@X.COM').size, 3)
})

test('nobody can be their own manager, or report to someone below them', () => {
  assert.equal(wouldCreateCycle(map, 'ann@x.com', 'ann@x.com'), true)
  assert.equal(wouldCreateCycle(map, 'meera@x.com', 'tom@x.com'), true)
  assert.equal(wouldCreateCycle(map, 'meera@x.com', 'ann@x.com'), true)
})

test('valid changes are allowed', () => {
  assert.equal(wouldCreateCycle(map, 'zed@x.com', 'meera@x.com'), false)
  assert.equal(wouldCreateCycle(map, 'tom@x.com', 'raj@x.com'), false)
  assert.equal(wouldCreateCycle(map, 'tom@x.com', null), false)
})

test('circular data in the database does not hang', () => {
  const bad = new Map([['a@x.com', 'b@x.com'], ['b@x.com', 'a@x.com']])
  assert.equal(teamEmails(bad, 'a@x.com').size, 1)
  assert.equal(wouldCreateCycle(bad, 'c@x.com', 'a@x.com'), false)
})
