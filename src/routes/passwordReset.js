const express = require('express')
const router = express.Router()
const bcrypt = require('bcryptjs')
const crypto = require('crypto')
const { pool } = require('../config/db')
const { sendEmail } = require('../config/email')
const { EMAIL_LOGO } = require('../utils/emailBranding')
const { APP_URL } = require('../config/env')

const RESET_COOLDOWN_MS = 60 * 1000
const RESET_LINK_MINUTES = 60
const GENERIC_MESSAGE = 'If this email exists, a reset link has been sent.'

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

// Request password reset
router.post('/request', async (req, res) => {
  try {
    const { email } = req.body

    const result = await pool.query('SELECT * FROM People WHERE LOWER(email) = LOWER($1)', [email])

    if (result.rows.length === 0) {
      // Don't reveal if email exists or not (security best practice)
      return res.json({ message: GENERIC_MESSAGE })
    }

    const person = result.rows[0]

    // Without this, repeated requests for the same email each
    // immediately overwrite the temp password and re-email it — no
    // cooldown — so a caller could spam someone's inbox and keep
    // invalidating whatever temp password they were just sent before
    // they'd have a chance to use it. Same generic response either
    // way, so this can't be used to probe whether an email exists.
    if (person.lastpasswordresetrequestat) {
      const elapsed = Date.now() - new Date(person.lastpasswordresetrequestat).getTime()
      if (elapsed < RESET_COOLDOWN_MS) {
        return res.json({ message: GENERIC_MESSAGE })
      }
    }

    // A one-time link, valid for an hour. Nothing about the person's
    // password changes until they use it, so asking for a reset for
    // someone else's email only sends that person a link they can ignore.
    const token = crypto.randomBytes(32).toString('hex')
    await pool.query(
      `UPDATE People SET passwordResetTokenHash = $1, passwordResetExpiresAt = NOW() + ($2 || ' minutes')::interval, lastPasswordResetRequestAt = NOW() WHERE id = $3`,
      [hashToken(token), String(RESET_LINK_MINUTES), person.id]
    )
    const link = `${APP_URL}/?resetToken=${token}`

    sendEmail(
      person.email,
      'Reset your KrishaSure password 🔐',
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Reset your password</h1>
          <p>Hi ${person.name},</p>
          <p>We received a request to reset your KrishaSure password. Click the button below to choose a new one. The link works once and expires in ${RESET_LINK_MINUTES} minutes.</p>
          <a href="${link}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Choose a new password</a>
          <br/><br/>
          <p style="color: #64748B; font-size: 12px;">If you didn't ask for this, you can ignore this email — your current password still works and nothing has changed.</p>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `
    )

    res.json({ message: GENERIC_MESSAGE })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Sets the new password from the emailed link. The token is single-use
// and short-lived; using it also clears any login lockout, since the
// person has just proven they control the inbox.
router.post('/confirm', async (req, res) => {
  try {
    const { token, password } = req.body
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'This reset link is not valid. Request a new one.' })
    }
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' })
    }

    const result = await pool.query(
      'SELECT id FROM People WHERE passwordResetTokenHash = $1 AND passwordResetExpiresAt > NOW()',
      [hashToken(token)]
    )
    const person = result.rows[0]
    if (!person) {
      return res.status(400).json({ error: 'This reset link has expired or was already used. Request a new one.' })
    }

    const hashedPassword = await bcrypt.hash(password, 10)
    await pool.query(
      `UPDATE People SET password = $1, mustChangePassword = false, failedLoginAttempts = 0, lockedUntil = NULL,
         passwordResetTokenHash = NULL, passwordResetExpiresAt = NULL WHERE id = $2`,
      [hashedPassword, person.id]
    )
    res.json({ message: 'Password changed. You can log in with it now.' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router