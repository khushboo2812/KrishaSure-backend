const express = require('express')
const router = express.Router()
const bcrypt = require('bcryptjs')
const { pool } = require('../config/db')
const { sendEmail } = require('../config/email')
const { authenticateToken } = require('../middleware/auth')
const { getTicketReplyFromAddress } = require('../utils/supportEmail')
const { generateVerificationToken } = require('../utils/verificationToken')
const { isValidEmail } = require('../utils/validateEmail')
const { checkUserLimit } = require('../utils/usageLimits')
const { checkAndTrackOverLimit } = require('../utils/overLimitTracking')
const { getAssigneeSupplierCategories, parseCategories } = require('../utils/suppliers')
const { resolveLevelName } = require('../utils/agentLevels')
const { buildManagerMap, wouldCreateCycle } = require('../utils/reportingLine')
const { EMAIL_LOGO } = require('../utils/emailBranding')
const { APP_URL, API_URL } = require('../config/env')

function generateTempPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$'
  let password = ''
  for (let i = 0; i < 10; i++) {
    password += chars.charAt(Math.floor(Math.random() * chars.length))
  }
  return password
}

// Shared by DELETE /:id (remove from company), PUT /:id/active
// (deactivate), and PUT /:id/role (moving off superadmin) — all three
// must refuse to take away a company's only remaining superadmin, or
// nobody would be left with the access needed to manage users, client
// orgs, or company settings at all. Checked against other ACTIVE
// superadmins only: one that's already deactivated isn't a usable
// fallback either.
async function isLastActiveSuperadmin(pool, { membership, companyId }) {
  if (membership.role !== 'superadmin') return false
  const result = await pool.query(
    `SELECT COUNT(*) FROM Memberships WHERE companyId = $1 AND role = 'superadmin' AND isActive = true AND id != $2`,
    [companyId, membership.id]
  )
  return parseInt(result.rows[0].count, 10) === 0
}

// Shared by DELETE /:id (remove from company) and PUT /:id/active
// (deactivate) — both cut off an agent's ability to hold tickets, so
// both need the same "don't leave tickets stranded" flow: if they have
// open tickets, refuse until the caller supplies reassignTo (another
// active agent's name), reassign those tickets, and email the new
// assignee. Returns {status, body} to send back as-is if the caller
// must act (missing/invalid reassignTo); returns null once nothing is
// left to do — either there was no agent, no open tickets, or the
// reassignment above just completed.
async function reassignOpenTicketsIfNeeded({ membership, companyId, reassignTo, beforeGerund, pastTense }) {
  const agentResult = await pool.query('SELECT * FROM Agents WHERE email = $1 AND companyId = $2', [membership.email, companyId])
  const agent = agentResult.rows[0]
  if (!agent) return null

  const openTicketsResult = await pool.query(
    `SELECT id, ticketId, title, category FROM Tickets WHERE assignedTo = $1 AND companyId = $2 AND status != 'Resolved'`,
    [agent.name, companyId]
  )
  const openTickets = openTicketsResult.rows
  if (openTickets.length === 0) return null

  if (!reassignTo) {
    return {
      status: 409,
      body: {
        error: `${membership.name} has ${openTickets.length} open ticket${openTickets.length === 1 ? '' : 's'} — choose who to reassign ${openTickets.length === 1 ? 'it' : 'them'} to before ${beforeGerund}`,
        requiresReassignment: true,
        tickets: openTickets.map(t => ({ id: t.id, ticketId: t.ticketid, title: t.title }))
      }
    }
  }

  if (reassignTo === agent.name) {
    return { status: 400, body: { error: 'Cannot reassign a departing agent\'s tickets to themselves' } }
  }

  const targetAgent = await pool.query(
    `SELECT a.* FROM Agents a
     JOIN People p ON p.email = a.email
     JOIN Memberships m ON m.personId = p.id AND m.companyId = a.companyId
     WHERE a.name = $1 AND a.companyId = $2 AND m.isActive = true`,
    [reassignTo, companyId]
  )
  if (targetAgent.rows.length === 0) {
    return { status: 400, body: { error: 'The chosen replacement agent was not found or is not active in this company' } }
  }

  const targetSupplierCategories = await getAssigneeSupplierCategories(pool, reassignTo, companyId)
  if (targetSupplierCategories && openTickets.some(t => !targetSupplierCategories.includes(t.category))) {
    return { status: 400, body: { error: `${reassignTo} is a supplier and doesn't cover every category in these tickets. Choose an agent instead.` } }
  }

  await pool.query(
    `UPDATE Tickets SET assignedTo = $1 WHERE assignedTo = $2 AND companyId = $3 AND status != 'Resolved'`,
    [reassignTo, agent.name, companyId]
  )

  const replyFromAddress = await getTicketReplyFromAddress(pool, { companyId, clientOrgId: null })
  sendEmail(
    targetAgent.rows[0].email,
    `${openTickets.length} Ticket${openTickets.length === 1 ? '' : 's'} Reassigned to You`,
    `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
        <h1 style="color: #0A2540;">Tickets Reassigned to You</h1>
        <p>${membership.name} was ${pastTense}, and the following ticket${openTickets.length === 1 ? ' was' : 's were'} reassigned to you:</p>
        <ul>
          ${openTickets.map(t => `<li>${t.ticketid} — ${t.title}</li>`).join('')}
        </ul>
        <a href="${APP_URL}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Open KrishaSure</a>
        <br/><br/>
        <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
      </div>
    `,
    null,
    replyFromAddress
  )

  return null
}

async function getMembershipsForPerson(personId) {
  const result = await pool.query(
    `SELECT m.id, m.role, m.companyId, c.name AS companyName
     FROM Memberships m JOIN Companies c ON m.companyId = c.id
     WHERE m.personId = $1
     ORDER BY c.name`,
    [personId]
  )
  return result.rows.map(r => ({ membershipId: r.id, role: r.role, companyId: r.companyid, companyName: r.companyname }))
}

router.get('/', authenticateToken, async (req, res) => {
  try {
    const { companyId, role } = req.user
    // The full user directory (names, emails, roles) is only for the
    // people who manage users — not clients or outside suppliers.
    if (role !== 'superadmin' && role !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }
    const result = await pool.query(
      `SELECT p.id, m.id AS membershipId, p.name, p.email, m.role, p.createdAt, m.clientOrgId, p.emailVerified, p.mustChangePassword, c.name as clientOrgName, m.isActive
       FROM Memberships m
       JOIN People p ON m.personId = p.id
       LEFT JOIN ClientOrganizations c ON m.clientOrgId = c.id
       WHERE m.companyId = $1`,
      [companyId]
    )
    res.json(result.rows)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// "Reports to" picked while adding a person. Resolves to the manager's
// lowercased email (or null for nobody), or { error } if it can't be
// used. A brand-new agent has no reports yet, so no cycle is possible.
async function resolveNewReportsTo(companyId, role, requested) {
  const managerEmail = (requested || '').trim().toLowerCase()
  if (!managerEmail) return { managerEmail: null }
  if (role !== 'agent') return { error: 'Only support agents can report to a manager.' }
  const boss = await pool.query(
    `SELECT p.id FROM Memberships m JOIN People p ON m.personId = p.id
     WHERE LOWER(p.email) = $1 AND m.companyId = $2 AND m.role = 'agent' AND m.isActive = true`,
    [managerEmail, companyId]
  )
  if (boss.rows.length === 0) return { error: 'Pick an active agent from this company as the manager.' }
  return { managerEmail }
}

router.post('/', authenticateToken, async (req, res) => {
  try {
    const { companyId, role: callerRole } = req.user
    const { name, email, role, level, skills, clientOrgId, alsoAgent, managerEmail: requestedManager } = req.body

    // Without this, any authenticated member of a company — including a
    // client — could call this directly (bypassing the User Management
    // UI, which is superadmin-only) and create a brand-new user with
    // whatever role they chose, up to and including superadmin: a full
    // privilege escalation to control of their own company.
    if (callerRole !== 'superadmin' && callerRole !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Enter a valid email address' })
    }

    const userLimitCheck = await checkUserLimit(companyId)
    if (!userLimitCheck.allowed) {
      return res.status(userLimitCheck.status).json({ error: userLimitCheck.message })
    }

    const agentLevel = await resolveLevelName(companyId, level)
    if (agentLevel === null) {
      return res.status(400).json({ error: 'Pick one of your company\'s agent levels.' })
    }
    const reportsTo = await resolveNewReportsTo(companyId, role, requestedManager)
    if (reportsTo.error) return res.status(400).json({ error: reportsTo.error })


    // If this email already belongs to a real person, don't silently
    // create a duplicate identity and don't silently link them either —
    // hand the admin that person's existing memberships and let them
    // choose to link a new one (see POST /link-membership) or cancel.
    const existingPerson = await pool.query('SELECT id, name, email FROM People WHERE LOWER(email) = LOWER($1)', [email])
    if (existingPerson.rows.length > 0) {
      const person = existingPerson.rows[0]
      const existingMemberships = await getMembershipsForPerson(person.id)
      return res.status(409).json({
        error: 'A person with this email already exists',
        existingPerson: { id: person.id, name: person.name, email: person.email },
        existingMemberships
      })
    }

    const tempPassword = generateTempPassword()
    const hashedPassword = await bcrypt.hash(tempPassword, 10)
    const verificationToken = generateVerificationToken()

    const personResult = await pool.query(
      `INSERT INTO People (name, email, password, emailVerified, verificationToken, verificationTokenExpiry)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '24 hours') RETURNING id`,
      [name, email, hashedPassword, false, verificationToken]
    )
    const personId = personResult.rows[0].id

    await pool.query(
      'INSERT INTO Memberships (personId, companyId, role, clientOrgId) VALUES ($1, $2, $3, $4)',
      [personId, companyId, role, clientOrgId || null]
    )

    if (role === 'agent' || role === 'supplier' || (role === 'superadmin' && alsoAgent)) {
      await pool.query(
        'INSERT INTO Agents (name, email, level, skills, companyId, managerEmail) VALUES ($1, $2, $3, $4, $5, $6)',
        [name, email, agentLevel, skills || '', companyId, reportsTo.managerEmail]
      )
    }

    sendEmail(
      email,
      'Verify your email - KrishaSure 📧',
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Verify Your Email</h1>
          <p>Hi ${name},</p>
          <p>An account has been created for you on KrishaSure. Please verify your email address to activate your account.</p>
          <a href="${API_URL}/api/users/verify/${verificationToken}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Verify My Email</a>
          <br/><br/>
          <p style="color: #DC2626; font-size: 13px; font-weight: 600;">⏰ This link is valid for 24 hours only!!</p>
          <p style="color: #64748B; font-size: 12px;">Once verified, you'll receive your login credentials in a separate email.</p>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `
    )

    res.status(201).json({ message: 'User created successfully!! Verification email sent!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Link an existing Person to a new company/role — no new password, no
// welcome/verification email, since this person's credentials already
// exist. This is the "Link as new membership" action offered when
// POST / found an existing Person for the entered email.
router.post('/link-membership', authenticateToken, async (req, res) => {
  try {
    const { companyId, role: callerRole } = req.user
    const { personId, role, clientOrgId, level, skills, alsoAgent, managerEmail: requestedManager } = req.body

    // Same privilege-escalation guard as POST / above — this is the
    // other path to creating a membership with an arbitrary role.
    if (callerRole !== 'superadmin' && callerRole !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    const userLimitCheck = await checkUserLimit(companyId)
    if (!userLimitCheck.allowed) {
      return res.status(userLimitCheck.status).json({ error: userLimitCheck.message })
    }

    const agentLevel = await resolveLevelName(companyId, level)
    if (agentLevel === null) {
      return res.status(400).json({ error: 'Pick one of your company\'s agent levels.' })
    }
    const reportsTo = await resolveNewReportsTo(companyId, role, requestedManager)
    if (reportsTo.error) return res.status(400).json({ error: reportsTo.error })


    const personResult = await pool.query('SELECT * FROM People WHERE id = $1', [personId])
    const person = personResult.rows[0]
    if (!person) {
      return res.status(404).json({ error: 'Person not found' })
    }

    const existingMembership = await pool.query(
      'SELECT id FROM Memberships WHERE personId = $1 AND companyId = $2',
      [personId, companyId]
    )
    if (existingMembership.rows.length > 0) {
      return res.status(400).json({ error: 'This person is already a member of your company' })
    }

    await pool.query(
      'INSERT INTO Memberships (personId, companyId, role, clientOrgId) VALUES ($1, $2, $3, $4)',
      [personId, companyId, role, clientOrgId || null]
    )

    if (role === 'agent' || role === 'supplier' || (role === 'superadmin' && alsoAgent)) {
      await pool.query(
        'INSERT INTO Agents (name, email, level, skills, companyId, managerEmail) VALUES ($1, $2, $3, $4, $5, $6)',
        [person.name, person.email, agentLevel, skills || '', companyId, reportsTo.managerEmail]
      )
    }

    res.status(201).json({ message: 'Membership linked successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// GET verify email - shows a confirmation page (does NOT verify yet)
router.get('/verify/:token', async (req, res) => {
  try {
    const { token } = req.params

    const result = await pool.query('SELECT * FROM People WHERE verificationToken = $1', [token])

    if (result.rows.length === 0) {
      return res.status(400).send('<h1>Invalid or expired verification link</h1>')
    }

    const person = result.rows[0]

    if (new Date() > new Date(person.verificationtokenexpiry)) {
      return res.status(400).send(`
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 100px auto; text-align: center;">
          <h1 style="color: #DC2626;">⏰ Link Expired</h1>
          <p>This verification link has expired. Please contact your administrator for a new one.</p>
        </div>
      `)
    }

    res.send(`
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 100px auto; text-align: center;">
        <h1 style="color: #0A2540;">Confirm Your Email</h1>
        <p>Hi ${person.name}, click below to confirm ${person.email} and activate your KrishaSure account.</p>
        <form method="POST" action="${API_URL}/api/users/verify/${token}/confirm">
          <button type="submit" style="background: #00C2CB; color: #0A2540; padding: 14px 32px; border-radius: 8px; border: none; font-size: 16px; font-weight: bold; cursor: pointer; margin-top: 16px;">
            Confirm My Email
          </button>
        </form>
      </div>
    `)
  } catch (err) {
    res.status(500).send('<h1>Something went wrong</h1>')
  }
})

// POST confirm - this actually performs verification, only triggered by the button click
router.post('/verify/:token/confirm', async (req, res) => {
  try {
    const { token } = req.params

    const result = await pool.query('SELECT * FROM People WHERE verificationToken = $1', [token])

    if (result.rows.length === 0) {
      return res.status(400).send('<h1>Invalid or expired verification link</h1>')
    }

    const person = result.rows[0]

    if (new Date() > new Date(person.verificationtokenexpiry)) {
      return res.status(400).send(`
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 100px auto; text-align: center;">
          <h1 style="color: #DC2626;">⏰ Link Expired</h1>
          <p>This verification link has expired. Please contact your administrator for a new one.</p>
        </div>
      `)
    }

    await pool.query(
      'UPDATE People SET emailVerified = true, emailVerifiedAt = NOW(), verificationToken = NULL WHERE id = $1',
      [person.id]
    )

    const tempPassword = generateTempPassword()
    const hashedPassword = await bcrypt.hash(tempPassword, 10)

    await pool.query(
      'UPDATE People SET password = $1, mustChangePassword = true WHERE id = $2',
      [hashedPassword, person.id]
    )

    sendEmail(
      person.email,
      'Welcome to KrishaSure!! 🎉',
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Email Verified!! Welcome to KrishaSure!!</h1>
          <p>Hi ${person.name},</p>
          <p><strong>Email:</strong> ${person.email}</p>
          <p><strong>Temporary Password:</strong> ${tempPassword}</p>
          <p>Please login and change your password immediately!!</p>
          <a href="${APP_URL}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Login to KrishaSure</a>
          <br/><br/>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `
    )

    res.send(`
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 100px auto; text-align: center;">
        <h1 style="color: #16A34A;">✅ Email Verified!!</h1>
        <p>Check your inbox for your login credentials!!</p>
      </div>
    `)
  } catch (err) {
    res.status(500).send('<h1>Something went wrong</h1>')
  }
})

// :id is a personId here — name lives on People, one canonical name
// across every company this person belongs to.
router.put('/:id/name', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role } = req.user
    const { name } = req.body

    if (role !== 'superadmin' && role !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    // Verify the acting admin's company actually has a membership for
    // this person before letting them rename a Person record — renaming
    // touches every company that person belongs to (via the Agents sync
    // below), so this must not be callable against an arbitrary
    // personId with no relationship to the caller's own company.
    const membership = await pool.query('SELECT id FROM Memberships WHERE personId = $1 AND companyId = $2', [id, companyId])
    if (membership.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' })
    }

    const personResult = await pool.query('SELECT * FROM People WHERE id = $1', [id])
    const person = personResult.rows[0]
    if (!person) {
      return res.status(404).json({ error: 'User not found' })
    }

    await pool.query('UPDATE People SET name = $1 WHERE id = $2', [name, id])

    // Name is a Person-level attribute now — keep every company's
    // Agents row for this person in sync (not just the acting
    // company's), so the same real person doesn't show a stale name in
    // ticket assignments elsewhere. This UPDATE simply matches zero rows
    // for a person who isn't an agent anywhere, so no role check is
    // needed first.
    await pool.query('UPDATE Agents SET name = $1 WHERE email = $2', [name, person.email])

    res.json({ message: 'Name updated successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST resend verification email
router.post('/:id/resend-verification', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role } = req.user

    if (role !== 'superadmin' && role !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    const membership = await pool.query('SELECT id FROM Memberships WHERE personId = $1 AND companyId = $2', [id, companyId])
    if (membership.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' })
    }

    const personResult = await pool.query('SELECT * FROM People WHERE id = $1', [id])
    const person = personResult.rows[0]
    if (!person) {
      return res.status(404).json({ error: 'User not found' })
    }

    if (person.emailverified) {
      return res.status(400).json({ error: 'This user has already verified their email' })
    }

    const verificationToken = generateVerificationToken()

    await pool.query(
      "UPDATE People SET verificationToken = $1, verificationTokenExpiry = NOW() + INTERVAL '24 hours' WHERE id = $2",
      [verificationToken, id]
    )

    sendEmail(
      person.email,
      'Verify your email - KrishaSure 📧',
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Verify Your Email</h1>
          <p>Hi ${person.name},</p>
          <p>Please verify your email address to activate your KrishaSure account.</p>
          <a href="${API_URL}/api/users/verify/${verificationToken}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Verify My Email</a>
          <br/><br/>
          <p style="color: #DC2626; font-size: 13px; font-weight: 600;">⏰ This link is valid for 24 hours only!!</p>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `
    )

    res.json({ message: 'Verification email resent successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Change your OWN password. A person has one password across every
// membership, so this is the only way a password is chosen by hand. An
// admin can no longer type a password for someone else (they would then
// know a working password for that person): they send a reset instead,
// see POST /:id/send-password-reset below.
router.put('/:id/password', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { password } = req.body
    const { personId } = req.user

    // Matches the minimum already enforced client-side (Login.jsx's own
    // change-password flow) — the frontend check alone doesn't stop a
    // direct API call with a trivial password.
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' })
    }

    if (String(id) !== String(personId)) {
      return res.status(403).json({ error: "You can only change your own password. To reset someone else's, send them a password reset email instead." })
    }

    const hashedPassword = await bcrypt.hash(password, 10)
    await pool.query(
      'UPDATE People SET password = $1, mustChangePassword = false WHERE id = $2',
      [hashedPassword, id]
    )
    res.json({ message: 'Password updated successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// An admin (or platform owner) resets someone else's password: the
// SYSTEM makes a temporary one and emails it to the person, so the admin
// never sees it. The person must replace it at their next login.
router.post('/:id/send-password-reset', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role } = req.user

    if (role !== 'superadmin' && role !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    const membership = await pool.query('SELECT id FROM Memberships WHERE personId = $1 AND companyId = $2', [id, companyId])
    if (membership.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' })
    }

    const personResult = await pool.query('SELECT * FROM People WHERE id = $1', [id])
    const person = personResult.rows[0]
    if (!person) {
      return res.status(404).json({ error: 'User not found' })
    }

    const tempPassword = generateTempPassword()
    const hashedPassword = await bcrypt.hash(tempPassword, 10)
    await pool.query(
      'UPDATE People SET password = $1, mustChangePassword = true WHERE id = $2',
      [hashedPassword, id]
    )

    sendEmail(
      person.email,
      'Your KrishaSure password was reset 🔐',
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Your password was reset</h1>
          <p>Hi ${person.name},</p>
          <p>Your administrator reset your KrishaSure password.</p>
          <p><strong>Email:</strong> ${person.email}</p>
          <p><strong>Your new temporary password:</strong> ${tempPassword}</p>
          <p>You will be asked to choose your own password when you log in.</p>
          <a href="${APP_URL}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Login to KrishaSure</a>
          <br/><br/>
          <p style="color: #64748B; font-size: 12px;">If you weren't expecting this, please contact your administrator.</p>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `
    )

    res.json({ message: `A password reset email has been sent to ${person.name}.` })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.put('/:id/agent-details', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role } = req.user
    const { level, skills } = req.body
    // Who this agent reports to. Left out = leave as is; null/'' = nobody.
    const managerChange = req.body.managerEmail === undefined
      ? undefined
      : ((req.body.managerEmail || '').trim().toLowerCase() || null)

    if (role !== 'superadmin' && role !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    const result = await pool.query(
      `SELECT p.name, p.email, m.role FROM Memberships m JOIN People p ON m.personId = p.id WHERE m.personId = $1 AND m.companyId = $2`,
      [id, companyId]
    )
    const person = result.rows[0]
    if (!person) {
      return res.status(404).json({ error: 'User not found' })
    }

    // A supplier's categories decide which tickets they can see, so they
    // can't be narrowed while the supplier still holds open tickets
    // outside the new set.
    if (person.role === 'supplier') {
      const allowed = parseCategories(skills)
      const stranded = await pool.query(
        `SELECT t.ticketId, t.category FROM Tickets t JOIN Agents a ON a.name = t.assignedTo AND a.companyId = t.companyId
         WHERE a.email = $1 AND t.companyId = $2 AND t.status != 'Resolved'`,
        [person.email, companyId]
      )
      const outside = stranded.rows.filter(t => !allowed.includes(t.category))
      if (outside.length > 0) {
        return res.status(400).json({ error: `${person.name} still has open tickets in categories you're removing (${outside.map(t => t.ticketid).join(', ')}). Reassign them first.` })
      }
    }

    const agentLevel = await resolveLevelName(companyId, level)
    if (agentLevel === null) {
      return res.status(400).json({ error: 'Pick one of your company\'s agent levels.' })
    }

    if (managerChange) {
      // Reporting lines are between support agents of this company only.
      if (person.role !== 'agent') {
        return res.status(400).json({ error: 'Only support agents can report to a manager.' })
      }
      const boss = await pool.query(
        `SELECT p.name FROM Memberships m JOIN People p ON m.personId = p.id
         WHERE LOWER(p.email) = $1 AND m.companyId = $2 AND m.role = 'agent' AND m.isActive = true`,
        [managerChange, companyId]
      )
      if (boss.rows.length === 0) {
        return res.status(400).json({ error: 'Pick an active agent from this company as the manager.' })
      }
      const everyone = await pool.query('SELECT email, managerEmail FROM Agents WHERE companyId = $1', [companyId])
      if (wouldCreateCycle(buildManagerMap(everyone.rows), person.email, managerChange)) {
        return res.status(400).json({ error: `${boss.rows[0].name} already reports to ${person.name} (directly or through someone else), so ${person.name} can't report to them.` })
      }
    }

    const existingAgent = await pool.query('SELECT id FROM Agents WHERE email = $1 AND companyId = $2', [person.email, companyId])

    if (existingAgent.rows.length > 0) {
      await pool.query(
        'UPDATE Agents SET level = $1, skills = $2 WHERE email = $3 AND companyId = $4',
        [agentLevel, skills, person.email, companyId]
      )
      if (managerChange !== undefined) {
        await pool.query('UPDATE Agents SET managerEmail = $1 WHERE email = $2 AND companyId = $3', [managerChange, person.email, companyId])
      }
    } else {
      await pool.query(
        'INSERT INTO Agents (name, email, level, skills, companyId, managerEmail) VALUES ($1, $2, $3, $4, $5, $6)',
        [person.name, person.email, agentLevel, skills, companyId, managerChange || null]
      )
    }

    res.json({ message: 'Agent details updated successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/:id/resend-welcome', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role } = req.user

    if (role !== 'superadmin' && role !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    const membership = await pool.query('SELECT id FROM Memberships WHERE personId = $1 AND companyId = $2', [id, companyId])
    if (membership.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' })
    }

    const personResult = await pool.query('SELECT * FROM People WHERE id = $1', [id])
    const person = personResult.rows[0]
    if (!person) {
      return res.status(404).json({ error: 'User not found' })
    }

    const tempPassword = generateTempPassword()
    const hashedPassword = await bcrypt.hash(tempPassword, 10)

    await pool.query(
      'UPDATE People SET password = $1, mustChangePassword = true WHERE id = $2',
      [hashedPassword, id]
    )

    sendEmail(
      person.email,
      'Welcome to KrishaSure!! 🎉',
      `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          ${EMAIL_LOGO}
          <h1 style="color: #0A2540;">Welcome to KrishaSure!!</h1>
          <p>Hi ${person.name},</p>
          <p><strong>Email:</strong> ${person.email}</p>
          <p><strong>Temporary Password:</strong> ${tempPassword}</p>
          <a href="${APP_URL}" style="background: #00C2CB; color: #0A2540; padding: 12px 24px; border-radius: 8px; text-decoration: none;">Login to KrishaSure</a>
          <br/><br/>
          <p style="color: #64748B; font-size: 12px;">KrishaSure · Powered by Krisha Solutions</p>
        </div>
      `
    )

    res.json({ message: 'Welcome email resent successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PUT change a membership's role within the acting admin's own company.
// :id is a membershipId (like /active below), not a personId — role is
// company-scoped, so the same person could hold a different role in a
// different company. Only superadmin or platform_owner can call this at
// all (see the callerRole gate below), so granting superadmin is never
// restricted any further than that. Clients are a different kind of
// user entirely (an external contact tied to a ClientOrganization, not
// company staff), so 'client' is deliberately not a valid target here
// and a client's own membership can't be moved into a staff role either
// — see the membership.role === 'client' check below.
const VALID_ROLES = ['agent', 'supplier', 'superadmin']

router.put('/:id/role', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role: callerRole } = req.user
    const { role: newRole, reassignTo } = req.body

    if (callerRole !== 'superadmin' && callerRole !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }
    if (!VALID_ROLES.includes(newRole)) {
      return res.status(400).json({ error: 'Invalid role' })
    }

    const result = await pool.query(
      `SELECT m.id, m.role, p.name, p.email FROM Memberships m JOIN People p ON m.personId = p.id WHERE m.id = $1 AND m.companyId = $2`,
      [id, companyId]
    )
    const membership = result.rows[0]
    if (!membership) {
      return res.status(404).json({ error: 'User not found' })
    }

    if (membership.role === newRole) {
      return res.json({ message: `${membership.name} already has this role` })
    }

    if (membership.role === 'client') {
      return res.status(400).json({ error: 'A client cannot be turned into company staff here. Remove them and add a new user with the desired role instead.' })
    }

    // Refuse to move a company's last active superadmin down to agent —
    // same guard as removing/deactivating them (see
    // isLastActiveSuperadmin above), for the same reason: nobody would
    // be left with the access needed to manage the company at all.
    if (newRole !== 'superadmin' && await isLastActiveSuperadmin(pool, { membership, companyId })) {
      return res.status(400).json({ error: 'Cannot change the role of the last active superadmin in this company. Promote another user to superadmin first.' })
    }

    // Moving off 'agent' or 'supplier' changes who can hold (and, for a
    // supplier, see) their tickets, so it needs the same "don't leave
    // tickets stranded" flow used when deactivating or removing them.
    // Their Agents row is kept when moving between agent and supplier,
    // so their categories carry over.
    const holdsTickets = r => r === 'agent' || r === 'supplier'
    if (holdsTickets(membership.role)) {
      const conflict = await reassignOpenTicketsIfNeeded({
        membership, companyId, reassignTo,
        beforeGerund: 'changing their role',
        pastTense: 'moved to a different role'
      })
      if (conflict) return res.status(conflict.status).json(conflict.body)

      if (!holdsTickets(newRole)) {
        await pool.query('DELETE FROM Agents WHERE email = $1 AND companyId = $2', [membership.email, companyId])
        await pool.query('UPDATE Agents SET managerEmail = NULL WHERE LOWER(managerEmail) = LOWER($1) AND companyId = $2', [membership.email, companyId])
      }
    }

    if (holdsTickets(newRole)) {
      const existingAgent = await pool.query('SELECT id FROM Agents WHERE email = $1 AND companyId = $2', [membership.email, companyId])
      if (existingAgent.rows.length === 0) {
        await pool.query(
          'INSERT INTO Agents (name, email, level, skills, companyId) VALUES ($1, $2, $3, $4, $5)',
          [membership.name, membership.email, await resolveLevelName(companyId, null), '', companyId]
        )
      }
    }

    await pool.query('UPDATE Memberships SET role = $1 WHERE id = $2 AND companyId = $3', [newRole, id, companyId])

    res.json({ message: `${membership.name} is now ${newRole}` })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// DELETE — :id is a membershipId, not a personId. Removes only this
// person's membership in the acting admin's own company; the Person
// row (and any membership they hold in other companies) is left
// completely untouched, even if this was their last membership
// anywhere. An admin in one company must never be able to remove
// someone's access to a different company just by deleting them from
// their own user list.
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role: callerRole } = req.user
    const { reassignTo } = req.body || {}

    if (callerRole !== 'superadmin' && callerRole !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    const result = await pool.query(
      `SELECT m.id, m.role, p.name, p.email FROM Memberships m JOIN People p ON m.personId = p.id WHERE m.id = $1 AND m.companyId = $2`,
      [id, companyId]
    )
    const membership = result.rows[0]

    if (membership && await isLastActiveSuperadmin(pool, { membership, companyId })) {
      return res.status(400).json({ error: 'Cannot remove the last active superadmin in this company. Promote another user to superadmin first.' })
    }

    if (membership && (membership.role === 'agent' || membership.role === 'supplier')) {
      const conflict = await reassignOpenTicketsIfNeeded({
        membership, companyId, reassignTo,
        beforeGerund: 'removing them from the company',
        pastTense: 'removed from the company'
      })
      if (conflict) return res.status(conflict.status).json(conflict.body)

      await pool.query('DELETE FROM Agents WHERE email = $1 AND companyId = $2', [membership.email, companyId])
      // Anyone who reported to them now reports to nobody.
      await pool.query('UPDATE Agents SET managerEmail = NULL WHERE LOWER(managerEmail) = LOWER($1) AND companyId = $2', [membership.email, companyId])
    }

    await pool.query('DELETE FROM Memberships WHERE id = $1 AND companyId = $2', [id, companyId])
    await checkAndTrackOverLimit(companyId)
    res.json({ message: 'User removed from this company successfully!!' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PUT toggle a membership's active status. Scenario: someone leaves the
// company. Unlike deleting the membership (which forgets who they even
// were here), this preserves history while cutting off access — gated
// at login and mid-session (see auth.js/middleware/auth.js) the same
// way company-level isActive already is, but for this one person's
// access to this one company only.
//
// Deactivating someone who's currently an active assignee (an agent,
// or a superadmin also assigned tickets via alsoAgent — checked by an
// Agents row existing for them, not by their Membership role literally
// being 'agent') with open tickets still on their desk refuses to
// silently leave those tickets stuck on someone who can no longer log
// in. The caller must pass reassignTo (another active agent's name) in
// the same request; without it, this returns the list of affected
// tickets so the frontend can prompt for a replacement before retrying.
router.put('/:id/active', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params
    const { companyId, role: callerRole } = req.user
    const { isActive, reassignTo } = req.body

    if (callerRole !== 'superadmin' && callerRole !== 'platform_owner') {
      return res.status(403).json({ error: 'Access denied' })
    }

    const membershipResult = await pool.query(
      `SELECT m.id, m.role, p.name, p.email FROM Memberships m JOIN People p ON m.personId = p.id WHERE m.id = $1 AND m.companyId = $2`,
      [id, companyId]
    )
    const membership = membershipResult.rows[0]
    if (!membership) {
      return res.status(404).json({ error: 'User not found' })
    }

    if (!isActive) {
      if (await isLastActiveSuperadmin(pool, { membership, companyId })) {
        return res.status(400).json({ error: 'Cannot deactivate the last active superadmin in this company. Promote another user to superadmin first.' })
      }

      const conflict = await reassignOpenTicketsIfNeeded({
        membership, companyId, reassignTo,
        beforeGerund: 'deactivating',
        pastTense: 'deactivated'
      })
      if (conflict) return res.status(conflict.status).json(conflict.body)
    } else {
      // Reactivating is functionally the same as adding a user back —
      // it raises the active count the exact same way, so it has to be
      // blocked by the same seat-limit check POST / already applies.
      // Without this, a company the grace-period job just deactivated
      // extras on could just reactivate them right back, making the
      // whole enforcement pointless.
      const userLimitCheck = await checkUserLimit(companyId)
      if (!userLimitCheck.allowed) {
        return res.status(userLimitCheck.status).json({ error: userLimitCheck.message })
      }
    }

    await pool.query('UPDATE Memberships SET isActive = $1 WHERE id = $2 AND companyId = $3', [isActive, id, companyId])
    await checkAndTrackOverLimit(companyId)

    res.json({ message: `${membership.name} ${isActive ? 'reactivated' : 'deactivated'} successfully!!` })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router
