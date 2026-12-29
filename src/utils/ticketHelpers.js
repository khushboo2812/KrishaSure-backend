// A ticket has one owner (Tickets.assignedTo, who is accountable and
// whose numbers the reports count) and may also have helpers: other
// people working the same job. Helpers see the ticket, can comment and
// can log their own hours; they can't resolve it.
//
// TicketHelpers holds the agent's name, the same way Tickets.assignedTo
// does, so the existing name-based scoping (agent + their team) works on
// both.

const MAX_HELPERS = 10

async function isHelperOnTicket(pool, ticketId, names) {
  if (!ticketId || !Array.isArray(names) || names.length === 0) return false
  const result = await pool.query(
    'SELECT 1 FROM TicketHelpers WHERE ticketId = $1 AND agentName = ANY($2::text[]) LIMIT 1',
    [ticketId, names]
  )
  return result.rows.length > 0
}

async function listHelpers(pool, ticketId) {
  const result = await pool.query('SELECT agentName FROM TicketHelpers WHERE ticketId = $1 ORDER BY agentName', [ticketId])
  return result.rows.map(r => r.agentname)
}

// The name this user goes by on tickets (their Agents row), falling back
// to their login name.
async function actorAgentName(pool, user) {
  const result = await pool.query('SELECT name FROM Agents WHERE LOWER(email) = LOWER($1) AND companyId = $2', [user.email, user.companyId])
  return result.rows[0]?.name || user.name
}

// Hours entered by hand: a positive number, at most 24 per entry,
// rounded to two decimals. Returns null when it isn't acceptable.
function parseHours(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > 24) return null
  return Math.round(n * 100) / 100
}

module.exports = { MAX_HELPERS, isHelperOnTicket, listHelpers, actorAgentName, parseHours }
