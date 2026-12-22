// Which tickets an agent may reach. An agent works the tickets assigned
// to them, plus those assigned to anyone who reports to them (directly
// or through other managers — see utils/reportingLine.js). Tickets
// assigned to someone else, or to nobody, are not theirs to open.
// Admins, suppliers (limited by category instead) and clients (own
// tickets) are limited elsewhere, so this returns null for them: no
// limit from this rule.
const { buildManagerMap, teamEmails } = require('./reportingLine')

async function getAgentTicketScope(pool, user) {
  if (user.role !== 'agent') return null
  const result = await pool.query('SELECT name, email, managerEmail FROM Agents WHERE companyId = $1', [user.companyId])
  const me = (user.email || '').trim().toLowerCase()
  const nameByEmail = new Map(result.rows.map(a => [(a.email || '').trim().toLowerCase(), a.name]))
  const names = new Set([nameByEmail.get(me) || user.name])
  for (const email of teamEmails(buildManagerMap(result.rows), me)) {
    if (nameByEmail.get(email)) names.add(nameByEmail.get(email))
  }
  return [...names].filter(Boolean)
}

// The people who report to this agent, directly or through other
// managers, as agent rows ({id, name, email}) ordered by name. Not
// including the agent themselves.
async function getTeamMembers(pool, user) {
  const result = await pool.query('SELECT id, name, email, managerEmail FROM Agents WHERE companyId = $1 ORDER BY name', [user.companyId])
  const team = teamEmails(buildManagerMap(result.rows), user.email)
  return result.rows.filter(a => team.has((a.email || '').trim().toLowerCase()))
}

// Whether this ticket is assigned to the agent themselves (as opposed to
// someone on their team).
async function isAssignedToAgent(pool, user, ticket) {
  const result = await pool.query('SELECT name FROM Agents WHERE LOWER(email) = LOWER($1) AND companyId = $2', [user.email, user.companyId])
  const ownName = result.rows[0]?.name || user.name
  return !!ticket.assignedto && ticket.assignedto === ownName
}

module.exports = { getAgentTicketScope, getTeamMembers, isAssignedToAgent }
