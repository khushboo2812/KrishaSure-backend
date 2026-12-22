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

module.exports = { getAgentTicketScope }
