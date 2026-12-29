// A company's repeat choices for scheduled work ("Every 2 weeks"...).
// A ticket keeps a copy of the interval it was given, so editing or
// deleting a choice never changes a job that is already repeating.
const UNITS = ['day', 'week', 'month', 'year']
const MAX_EVERY = { day: 365, week: 104, month: 60, year: 5 }
const MAX_OPTIONS = 20
const MAX_NAME_LENGTH = 40

const DEFAULT_OPTIONS = [
  { name: 'Every week', every: 1, unit: 'week' },
  { name: 'Every month', every: 1, unit: 'month' },
  { name: 'Every 3 months', every: 3, unit: 'month' },
  { name: 'Every year', every: 1, unit: 'year' }
]

// The first release stored a plain word on the ticket.
const LEGACY_REPEATS = {
  weekly: DEFAULT_OPTIONS[0],
  monthly: DEFAULT_OPTIONS[1],
  quarterly: DEFAULT_OPTIONS[2],
  yearly: DEFAULT_OPTIONS[3]
}

async function seedDefaultRepeatOptions(pool, companyId) {
  for (let i = 0; i < DEFAULT_OPTIONS.length; i++) {
    const o = DEFAULT_OPTIONS[i]
    await pool.query('INSERT INTO RepeatOptions (companyId, name, everyN, unit, sortOrder) VALUES ($1, $2, $3, $4, $5)', [companyId, o.name, o.every, o.unit, i + 1])
  }
}

// Reads { name, every, unit } off a request body. Returns { error } or the cleaned values.
function validateOption(input) {
  const name = String((input && input.name) || '').trim().replace(/\s+/g, ' ')
  if (!name) return { error: 'Give the choice a name, for example "Every 2 weeks".' }
  if (name.length > MAX_NAME_LENGTH) return { error: `Keep the name under ${MAX_NAME_LENGTH} characters.` }
  const unit = String((input && input.unit) || '')
  if (!UNITS.includes(unit)) return { error: 'Choose days, weeks, months or years.' }
  const every = Number(input && input.every)
  if (!Number.isInteger(every) || every < 1) return { error: 'Enter a whole number, 1 or more.' }
  if (every > MAX_EVERY[unit]) return { error: `That's too long for ${unit}s. The most is ${MAX_EVERY[unit]}.` }
  return { name, every, unit }
}

// The interval a ticket repeats by, or null if it doesn't repeat.
function intervalOf(ticket) {
  if (!ticket || !ticket.recurrence) return null
  if (ticket.recurrenceevery && ticket.recurrenceunit) return { every: Number(ticket.recurrenceevery), unit: ticket.recurrenceunit }
  const legacy = LEGACY_REPEATS[ticket.recurrence]
  return legacy ? { every: legacy.every, unit: legacy.unit } : null
}

// Works out which repeat a create/schedule request asks for.
//   repeatOptionId  one of the company's choices
//   keepRepeat      leave the ticket's current repeat as it is
//   recurrence      the first release's words (weekly...), still accepted
// Returns { repeat: { name, every, unit } } or { error, status }.
async function resolveRepeat(pool, companyId, body, existingTicket) {
  if (body.keepRepeat) {
    const current = intervalOf(existingTicket)
    if (!current) return { error: 'This ticket has no repeat to keep.', status: 400 }
    return { repeat: { name: existingTicket.recurrence, ...current } }
  }
  if (body.repeatOptionId) {
    const found = await pool.query('SELECT name, everyN, unit FROM RepeatOptions WHERE id = $1 AND companyId = $2', [body.repeatOptionId, companyId])
    const row = found.rows[0]
    if (!row) return { error: 'That repeat choice no longer exists. Pick another.', status: 404 }
    return { repeat: { name: row.name, every: Number(row.everyn), unit: row.unit } }
  }
  const legacy = LEGACY_REPEATS[body.recurrence]
  if (legacy) return { repeat: { ...legacy } }
  return { error: 'Pick one of your repeat choices.', status: 400 }
}

module.exports = { UNITS, MAX_EVERY, MAX_OPTIONS, MAX_NAME_LENGTH, DEFAULT_OPTIONS, seedDefaultRepeatOptions, validateOption, intervalOf, resolveRepeat }
