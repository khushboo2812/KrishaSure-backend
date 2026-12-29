// The company's repeat choices for scheduled work, managed in Settings.
const express = require('express')
const router = express.Router()
const { pool } = require('../config/db')
const { authenticateToken, requireNotClient, requireSuperadmin } = require('../middleware/auth')
const { validateOption, MAX_OPTIONS } = require('../utils/repeatOptions')

const toJson = r => ({ id: r.id, name: r.name, every: Number(r.everyn), unit: r.unit })

// Anyone on the team can use the choices when scheduling work.
router.get('/', authenticateToken, requireNotClient, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, everyN, unit FROM RepeatOptions WHERE companyId = $1 ORDER BY sortOrder, id', [req.user.companyId])
    res.json(result.rows.map(toJson))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

async function nameTaken(companyId, name, exceptId) {
  const dup = await pool.query('SELECT id FROM RepeatOptions WHERE companyId = $1 AND LOWER(name) = LOWER($2) AND ($3::int IS NULL OR id <> $3::int)', [companyId, name, exceptId || null])
  return dup.rows.length > 0
}

router.post('/', authenticateToken, requireSuperadmin, async (req, res) => {
  try {
    const { companyId } = req.user
    const v = validateOption(req.body)
    if (v.error) return res.status(400).json({ error: v.error })
    const count = await pool.query('SELECT COUNT(*) AS n FROM RepeatOptions WHERE companyId = $1', [companyId])
    if (Number(count.rows[0].n) >= MAX_OPTIONS) return res.status(400).json({ error: `You can have up to ${MAX_OPTIONS} repeat choices.` })
    if (await nameTaken(companyId, v.name)) return res.status(409).json({ error: 'You already have a choice with that name.' })
    const inserted = await pool.query(
      'INSERT INTO RepeatOptions (companyId, name, everyN, unit, sortOrder) VALUES ($1, $2, $3, $4, (SELECT COALESCE(MAX(sortOrder), 0) + 1 FROM RepeatOptions WHERE companyId = $1)) RETURNING id, name, everyN, unit',
      [companyId, v.name, v.every, v.unit]
    )
    res.status(201).json(toJson(inserted.rows[0]))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Editing only changes what is offered from now on; tickets already
// repeating keep the interval they were given.
router.put('/:id', authenticateToken, requireSuperadmin, async (req, res) => {
  try {
    const { companyId } = req.user
    const v = validateOption(req.body)
    if (v.error) return res.status(400).json({ error: v.error })
    if (await nameTaken(companyId, v.name, req.params.id)) return res.status(409).json({ error: 'You already have a choice with that name.' })
    const updated = await pool.query(
      'UPDATE RepeatOptions SET name = $1, everyN = $2, unit = $3 WHERE id = $4 AND companyId = $5 RETURNING id, name, everyN, unit',
      [v.name, v.every, v.unit, req.params.id, companyId]
    )
    if (updated.rows.length === 0) return res.status(404).json({ error: 'Repeat choice not found.' })
    res.json(toJson(updated.rows[0]))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.delete('/:id', authenticateToken, requireSuperadmin, async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM RepeatOptions WHERE id = $1 AND companyId = $2', [req.params.id, req.user.companyId])
    if (result.rowCount === 0) return res.status(404).json({ error: 'Repeat choice not found.' })
    res.json({ message: 'Repeat choice deleted.' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router
