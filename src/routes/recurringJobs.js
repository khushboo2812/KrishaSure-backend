// Recurring jobs, managed by admins in Settings. See utils/recurringJobs.js.
const express = require('express')
const router = express.Router()
const { pool } = require('../config/db')
const { authenticateToken, requireSuperadmin } = require('../middleware/auth')
const { parseSchedule, parseEndsAt } = require('../utils/scheduledWork')
const { resolveRepeat } = require('../utils/repeatOptions')
const { validateJobInput, occurrenceAfter, upcomingDates, timeZoneFor } = require('../utils/recurringJobs')

const toJson = (r, upcoming = []) => ({
  id: r.id,
  title: r.title,
  description: r.description,
  category: r.category,
  priority: r.priority,
  clientOrgId: r.clientorgid,
  clientOrgName: r.clientorgname || null,
  assignedTo: r.assignedto,
  helpers: r.helpers || [],
  repeatName: r.repeatname,
  repeatEvery: r.repeatevery,
  repeatUnit: r.repeatunit,
  firstRunAt: r.firstrunat,
  nextRunAt: r.nextrunat,
  endsAt: r.endsat || null,
  // Past its end date: nothing more will be raised (until the end date is moved).
  ended: !!(r.endsat && new Date(r.nextrunat) > new Date(r.endsat)),
  upcoming,
  leadDays: r.leaddays,
  notifyClient: r.notifyemails ? r.notifyemails.split(',') : [],
  isActive: r.isactive,
  lastRaisedAt: r.lastraisedat
})

router.use(authenticateToken, requireSuperadmin)

router.get('/', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT j.*, o.name AS clientOrgName FROM RecurringJobs j
       LEFT JOIN ClientOrganizations o ON o.id = j.clientOrgId
       WHERE j.companyId = $1 ORDER BY j.isActive DESC, j.nextRunAt`,
      [req.user.companyId]
    )
    const zones = {}
    const jobs = []
    for (const r of result.rows) {
      const key = `${r.companyid}:${r.clientorgid || ''}`
      if (!zones[key]) zones[key] = await timeZoneFor(r.companyid, r.clientorgid)
      jobs.push(toJson(r, upcomingDates(r, zones[key])))
    }
    res.json(jobs)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/', async (req, res) => {
  try {
    const { companyId, email, name } = req.user
    const v = await validateJobInput(companyId, req.body)
    if (v.error) return res.status(v.status || 400).json({ error: v.error })
    const schedule = parseSchedule({ scheduledFor: req.body.firstRunAt })
    if (schedule.error) return res.status(400).json({ error: schedule.error })
    if (!schedule.scheduledFor) return res.status(400).json({ error: 'Pick when the first one is due.' })
    const picked = await resolveRepeat(pool, companyId, { repeatOptionId: req.body.repeatOptionId }, null)
    if (picked.error) return res.status(picked.status || 400).json({ error: picked.error })
    const end = parseEndsAt(req.body.endsAt, schedule.scheduledFor)
    if (end.error) return res.status(400).json({ error: end.error })

    const x = v.values
    const inserted = await pool.query(
      `INSERT INTO RecurringJobs (companyId, title, description, category, priority, clientEmail, clientOrgId, assignedTo, helpers, repeatName, repeatEvery, repeatUnit, firstRunAt, nextRunAt, leadDays, createdBy, endsAt, notifyEmails)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, $14, $15, $16, $17) RETURNING *`,
      [companyId, x.title, x.description, x.category, x.priority, email, x.clientOrgId, x.assignedTo, x.helpers, picked.repeat.name, picked.repeat.every, picked.repeat.unit, schedule.scheduledFor, x.leadDays, name, end.endsAt, x.notifyEmails || null]
    )
    res.status(201).json(toJson(inserted.rows[0]))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

async function loadJob(req, res) {
  const found = await pool.query('SELECT * FROM RecurringJobs WHERE id = $1 AND companyId = $2', [req.params.id, req.user.companyId])
  if (found.rows.length === 0) {
    res.status(404).json({ error: 'Recurring job not found.' })
    return null
  }
  return found.rows[0]
}

// Changing the details applies to tickets raised from now on. Changing
// the next due date or the repeat re-bases the schedule on the date it
// is now due; send neither to leave the schedule as it is.
router.put('/:id', async (req, res) => {
  try {
    const { companyId } = req.user
    const job = await loadJob(req, res)
    if (!job) return
    const v = await validateJobInput(companyId, req.body)
    if (v.error) return res.status(v.status || 400).json({ error: v.error })

    let firstRunAt = job.firstrunat
    let nextRunAt = job.nextrunat
    let repeat = { name: job.repeatname, every: job.repeatevery, unit: job.repeatunit }
    const changingDate = !!req.body.firstRunAt && new Date(req.body.firstRunAt).getTime() !== new Date(job.nextrunat).getTime()
    const changingRepeat = !!req.body.repeatOptionId
    if (changingDate) {
      const schedule = parseSchedule({ scheduledFor: req.body.firstRunAt })
      if (schedule.error) return res.status(400).json({ error: schedule.error })
      nextRunAt = schedule.scheduledFor
    }
    if (changingRepeat) {
      const picked = await resolveRepeat(pool, companyId, { repeatOptionId: req.body.repeatOptionId }, null)
      if (picked.error) return res.status(picked.status || 400).json({ error: picked.error })
      repeat = picked.repeat
    }
    if (changingDate || changingRepeat) {
      if (new Date(nextRunAt) <= new Date()) return res.status(400).json({ error: 'Pick the next due date and time, in the future.' })
      firstRunAt = nextRunAt
    }

    // Not sending endsAt keeps the current end date; sending null or '' removes it.
    const end = parseEndsAt(req.body.endsAt === undefined ? job.endsat : req.body.endsAt, nextRunAt)
    if (end.error) return res.status(400).json({ error: end.error })

    const x = v.values
    const updated = await pool.query(
      `UPDATE RecurringJobs SET title = $1, description = $2, category = $3, priority = $4, clientOrgId = $5, assignedTo = $6, helpers = $7, leadDays = $8,
         repeatName = $9, repeatEvery = $10, repeatUnit = $11, firstRunAt = $12, nextRunAt = $13, endsAt = $14, notifyEmails = $15
       WHERE id = $16 AND companyId = $17 RETURNING *`,
      [x.title, x.description, x.category, x.priority, x.clientOrgId, x.assignedTo, x.helpers, x.leadDays, repeat.name, repeat.every, repeat.unit, firstRunAt, nextRunAt, end.endsAt, x.notifyEmails === undefined ? job.notifyemails : x.notifyEmails, job.id, companyId]
    )
    res.json(toJson(updated.rows[0]))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/:id/pause', async (req, res) => {
  try {
    const job = await loadJob(req, res)
    if (!job) return
    const updated = await pool.query('UPDATE RecurringJobs SET isActive = false WHERE id = $1 AND companyId = $2 RETURNING *', [job.id, req.user.companyId])
    res.json(toJson(updated.rows[0]))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Resuming never raises tickets for the time it was paused: if the next
// due date has passed it moves on to the next one in the future.
router.post('/:id/resume', async (req, res) => {
  try {
    const job = await loadJob(req, res)
    if (!job) return
    let nextRunAt = job.nextrunat
    if (new Date(nextRunAt) <= new Date()) {
      nextRunAt = occurrenceAfter(job, new Date(), await timeZoneFor(job.companyid, job.clientorgid))
    }
    const updated = await pool.query('UPDATE RecurringJobs SET isActive = true, nextRunAt = $1 WHERE id = $2 AND companyId = $3 RETURNING *', [nextRunAt, job.id, req.user.companyId])
    res.json(toJson(updated.rows[0]))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Stopping a job removes it; tickets it already raised stay.
router.delete('/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM RecurringJobs WHERE id = $1 AND companyId = $2', [req.params.id, req.user.companyId])
    if (result.rowCount === 0) return res.status(404).json({ error: 'Recurring job not found.' })
    res.json({ message: 'Recurring job stopped.' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router
