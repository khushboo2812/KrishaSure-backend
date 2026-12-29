const express = require('express')
const router = express.Router()
const { pool } = require('../config/db')
const { authenticateToken, requireSuperadmin } = require('../middleware/auth')
const { parseWindow, buildTrendSeries } = require('../utils/reportTrends')
const { activeBusinessHours, getEffectiveBusinessHours, roundStart } = require('../utils/businessHours')
const { getTeamMembers } = require('../utils/agentScope')
const { resolveSlaRule, getCompanyBusinessHours, getClientOrgBusinessHoursById, getCategoryNameToId } = require('../utils/slaData')

// A reopened ticket's current round is measured from when it was
// reopened, not its original creation — otherwise every SLA/resolution-
// time number for that round would be inflated by however long it sat
// resolved in between, and would already read as "breached" the moment
// it's reopened if the first round had used up the SLA window. The
// original createdAt is left untouched everywhere else (ticket age,
// sort order, audit trail) — this only affects which timestamp counts
// as the start of the *current* open/resolved round.
function getTimerStart(ticket) {
  return roundStart(ticket)
}

// SLA eligibility/breach can't be a SQL EXTRACT(EPOCH ...) comparison
// once "hours elapsed" means business hours, not wall-clock — there's
// no portable way to run this app's Intl-based, DST-correct business-
// hours algorithm inside Postgres. Classified in JS instead, per
// ticket, against the effective hours for that ticket's client org
// (its own override if it has one, otherwise the company's).
function isSlaEligible(ticket, slaRules, categoryNameToId) {
  const rule = resolveSlaRule(ticket, slaRules, categoryNameToId)
  return !!(rule && rule.maxhours !== null)
}
function isWithinSla(ticket, slaRules, companyBusinessHours, clientOrgBusinessHoursById, categoryNameToId) {
  const rule = resolveSlaRule(ticket, slaRules, categoryNameToId)
  if (!rule || rule.maxhours === null) return null
  const effective = getEffectiveBusinessHours(companyBusinessHours, clientOrgBusinessHoursById?.[ticket.clientorgid])
  return activeBusinessHours(ticket, ticket.resolvedat, effective) <= rule.maxhours
}

// Per-agent performance numbers for the given agent rows ({id, name,
// email}), within the date-range window. Shared by the company-wide view
// (admins) and a manager's team view so both use identical definitions.
async function computeAgentPerformance(companyId, start, agentRows) {
  const businessHours = await getCompanyBusinessHours(companyId)
  const clientOrgBusinessHoursById = await getClientOrgBusinessHoursById(companyId)
  const categoryNameToId = await getCategoryNameToId(companyId)
  const slaRulesResult = await pool.query('SELECT priority, categoryId, clientOrgId, internalOnly, maxHours FROM SLARules WHERE companyId = $1', [companyId])
  const slaRules = slaRulesResult.rows

  // Every ticket assigned to any of this company's agents — resolved-
  // in-window stats and the live open count both come from this one
  // set, computed in JS below rather than as separate SQL aggregates.
  const ticketsResult = await pool.query(
    `SELECT t.id, t.assignedTo, t.status, t.priority, t.category, t.createdAt, t.scheduledFor, t.resolvedAt, t.reopenedAt, t.clientOrgId, t.pausedBusinessHours, t.pendingSince
     FROM Tickets t
     JOIN Agents a ON a.name = t.assignedTo AND a.companyId = t.companyId
     WHERE t.companyId = $1`,
    [companyId]
  )

  // Hours logged is computed separately (not joined into the query
  // above) to avoid a join fan-out between Tickets and HoursLog
  // double-counting rows.
  const hoursResult = await pool.query(
    `SELECT h.loggedBy, COALESCE(SUM(h.hoursSpent), 0) AS totalhours
     FROM HoursLog h
     JOIN Tickets t ON h.ticketId = t.id
     WHERE t.companyId = $1 AND h.loggedAt >= $2
     GROUP BY h.loggedBy`,
    [companyId, start]
  )
  const hoursByEmail = {}
  hoursResult.rows.forEach(r => { hoursByEmail[r.loggedby] = parseFloat(r.totalhours) })

  const agents = agentRows.map(agent => {
    const ticketsForAgent = ticketsResult.rows.filter(t => t.assignedto === agent.name)
    const resolvedInWindow = ticketsForAgent.filter(t => t.status === 'Resolved' && t.resolvedat && new Date(t.resolvedat) >= start)
    const openCount = ticketsForAgent.filter(t => t.status !== 'Resolved').length

    const resolutionHours = resolvedInWindow.map(t => (new Date(t.resolvedat) - new Date(getTimerStart(t))) / (1000 * 60 * 60))
    const avgResolutionHours = resolutionHours.length > 0
      ? resolutionHours.reduce((sum, h) => sum + h, 0) / resolutionHours.length
      : null

    // Time spent waiting on the client, shown next to the SLA numbers
    // so a habit of parking tickets in Pending is visible.
    const pendingNowCount = ticketsForAgent.filter(t => t.status === 'Pending').length
    const pausedHoursResolved = resolvedInWindow.reduce((sum, t) => sum + (Number(t.pausedbusinesshours) || 0), 0)

    const eligible = resolvedInWindow.filter(t => isSlaEligible(t, slaRules, categoryNameToId))
    const breached = eligible.filter(t => isWithinSla(t, slaRules, businessHours, clientOrgBusinessHoursById, categoryNameToId) === false)

    return {
      id: agent.id,
      name: agent.name,
      email: agent.email,
      resolvedCount: resolvedInWindow.length,
      openCount,
      avgResolutionHours,
      slaBreachRate: eligible.length > 0 ? (breached.length / eligible.length) * 100 : null,
      hoursLogged: hoursByEmail[agent.email] || 0,
      pendingNowCount,
      pausedHoursResolved
    }
  })

  return agents
}

// GET per-agent performance for the company, within the date-range window.
// Superadmin/admin only — this is the comparative, cross-agent view.
router.get('/agent-performance', authenticateToken, requireSuperadmin, async (req, res) => {
  try {
    const { companyId } = req.user
    const { start } = parseWindow(req.query)
    const agentsResult = await pool.query('SELECT id, name, email FROM Agents WHERE companyId = $1 ORDER BY name', [companyId])
    res.json(await computeAgentPerformance(companyId, start, agentsResult.rows))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// GET performance of the people who report to the requesting agent
// (directly or through other managers), same numbers as the admin view.
// An agent with nobody reporting to them gets an empty list. Admins use
// /agent-performance instead.
router.get('/team-performance', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'agent') {
      return res.status(403).json({ error: 'Access denied' })
    }
    const { companyId } = req.user
    const { start } = parseWindow(req.query)
    const team = await getTeamMembers(pool, req.user)
    res.json(await computeAgentPerformance(companyId, start, team))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// GET the requesting user's own performance numbers, within the same
// date-range window. Any authenticated role — identity comes from the
// token, never a param, so there's no way to query someone else's
// numbers through this route.
router.get('/my-performance', authenticateToken, async (req, res) => {
  try {
    const { companyId, name, email } = req.user
    const { start } = parseWindow(req.query)

    const ticketResult = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'Resolved' AND resolvedAt >= $3) AS resolvedcount,
         COUNT(*) FILTER (WHERE status != 'Resolved') AS opencount,
         AVG(GREATEST(EXTRACT(EPOCH FROM (resolvedAt - COALESCE(scheduledFor, createdAt))), 0)) FILTER (WHERE status = 'Resolved' AND resolvedAt >= $3) AS avgresolutionseconds
       FROM Tickets
       WHERE companyId = $1 AND assignedTo = $2`,
      [companyId, name, start]
    )

    const hoursResult = await pool.query(
      `SELECT COALESCE(SUM(h.hoursSpent), 0) AS totalhours
       FROM HoursLog h
       JOIN Tickets t ON h.ticketId = t.id
       WHERE t.companyId = $1 AND h.loggedBy = $2 AND h.loggedAt >= $3`,
      [companyId, email, start]
    )

    const row = ticketResult.rows[0]
    res.json({
      resolvedCount: parseInt(row.resolvedcount),
      openCount: parseInt(row.opencount),
      avgResolutionHours: row.avgresolutionseconds !== null ? parseFloat(row.avgresolutionseconds) / 3600 : null,
      hoursLogged: parseFloat(hoursResult.rows[0].totalhours)
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Created-vs-resolved volume and SLA compliance %, time-bucketed over the
// date-range window. With no assignee list it covers the whole company
// (admins); with one, only tickets assigned to those people (a manager's
// team). Shared so both views use identical definitions.
async function computeTicketTrends(companyId, query, assigneeNames) {
  const { bucket, now, start } = parseWindow(query)
  const scoped = Array.isArray(assigneeNames)
  const scopeSql = scoped ? ' AND assignedTo = ANY($4)' : ''
  const scopeParams = scoped ? [assigneeNames] : []

  // The full list of buckets in the window (zero-filled via
  // generate_series) so the chart has no gaps on quiet days.
  const bucketsResult = await pool.query(
    `SELECT generate_series(date_trunc($1, $2::timestamptz), date_trunc($1, $3::timestamptz), ('1 ' || $1)::interval) AS bucket`,
    [bucket, start, now]
  )

  const createdResult = await pool.query(
    `SELECT date_trunc($1, createdAt) AS bucket, COUNT(*) AS cnt
     FROM Tickets WHERE companyId = $2 AND createdAt >= $3${scopeSql}
     GROUP BY 1`,
    [bucket, companyId, start, ...scopeParams]
  )

  // Bucketing itself (date_trunc) stays in SQL — unaffected by
  // business hours, and doing it here guarantees these bucket keys
  // line up exactly with bucketsResult above. Only the eligible/
  // within-SLA classification per ticket happens in JS, since that
  // needs the business-hours-aware algorithm SQL can't run.
  const resolvedRawResult = await pool.query(
    `SELECT date_trunc($1, t.resolvedAt) AS bucket, t.priority, t.category, t.createdAt, t.scheduledFor, t.resolvedAt, t.reopenedAt, t.clientOrgId, t.pausedBusinessHours, t.pendingSince
     FROM Tickets t
     WHERE t.companyId = $2 AND t.status = 'Resolved' AND t.resolvedAt >= $3${scopeSql.replace('assignedTo', 't.assignedTo')}`,
    [bucket, companyId, start, ...scopeParams]
  )

  const businessHours = await getCompanyBusinessHours(companyId)
  const clientOrgBusinessHoursById = await getClientOrgBusinessHoursById(companyId)
  const categoryNameToId = await getCategoryNameToId(companyId)
  const slaRulesResult = await pool.query('SELECT priority, categoryId, clientOrgId, internalOnly, maxHours FROM SLARules WHERE companyId = $1', [companyId])
  const slaRules = slaRulesResult.rows

  const byBucket = {}
  for (const row of resolvedRawResult.rows) {
    const key = new Date(row.bucket).toISOString()
    if (!byBucket[key]) byBucket[key] = { bucket: row.bucket, resolvedcnt: 0, eligiblecnt: 0, withinslacnt: 0 }
    byBucket[key].resolvedcnt++
    if (isSlaEligible(row, slaRules, categoryNameToId)) {
      byBucket[key].eligiblecnt++
      if (isWithinSla(row, slaRules, businessHours, clientOrgBusinessHoursById, categoryNameToId)) byBucket[key].withinslacnt++
    }
  }

  return buildTrendSeries(bucketsResult.rows, createdResult.rows, Object.values(byBucket))
}

// GET ticket volume (created vs resolved) and SLA compliance %,
// time-bucketed over the date-range window. Superadmin/admin only.
router.get('/ticket-trends', authenticateToken, requireSuperadmin, async (req, res) => {
  try {
    res.json(await computeTicketTrends(req.user.companyId, req.query, null))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// GET the same trends for only the people who report to the requesting
// agent (directly or through other managers) — the same people as
// /team-performance, never the manager themselves. An agent with nobody
// reporting to them gets empty-but-valid series. Admins use /ticket-trends.
router.get('/team-trends', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'agent') {
      return res.status(403).json({ error: 'Access denied' })
    }
    const team = await getTeamMembers(pool, req.user)
    res.json(await computeTicketTrends(req.user.companyId, req.query, team.map(a => a.name)))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router
