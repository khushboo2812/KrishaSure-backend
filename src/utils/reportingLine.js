// Who reports to whom among a company's staff (Agents.managerEmail, see
// sql/add_agent_manager.sql). Kept free of database access so the rules
// are easy to test.
//
// `managerOf` is a Map of lowercased agent email -> lowercased manager
// email (or null).
const lower = (s) => (s || '').trim().toLowerCase()

function buildManagerMap(agents) {
  const map = new Map()
  for (const a of agents) map.set(lower(a.email), lower(a.manageremail) || null)
  return map
}

// Making `managerEmail` the manager of `agentEmail` is refused if it
// would put someone above themselves: the agent can't manage themselves,
// and the proposed manager can't already sit below the agent. Walks up
// from the proposed manager; the step limit also stops it looping on
// data that is already circular.
function wouldCreateCycle(managerOf, agentEmail, managerEmail) {
  const agent = lower(agentEmail)
  let current = lower(managerEmail)
  for (let steps = 0; current && steps <= managerOf.size; steps++) {
    if (current === agent) return true
    current = managerOf.get(current) || null
  }
  return false
}

// Everyone who reports to `managerEmail`, directly or through other
// managers. The manager is not included. Safe on circular data.
function teamEmails(managerOf, managerEmail) {
  const root = lower(managerEmail)
  const team = new Set()
  const queue = [root]
  while (queue.length) {
    const boss = queue.shift()
    for (const [email, theirManager] of managerOf) {
      if (theirManager === boss && email !== root && !team.has(email)) {
        team.add(email)
        queue.push(email)
      }
    }
  }
  return team
}

module.exports = { buildManagerMap, wouldCreateCycle, teamEmails }
