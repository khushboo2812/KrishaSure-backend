-- Repeat choices for scheduled work ("Every 2 weeks", "Every 6 months"...).
-- Each company keeps its own list, managed in Settings. A ticket stores a
-- copy of the interval it was given (recurrence = the choice's name,
-- recurrenceEvery + recurrenceUnit = the interval), so editing or deleting
-- a choice never changes a job that is already repeating.
-- Safe to run more than once.
CREATE TABLE IF NOT EXISTS RepeatOptions (
  id SERIAL PRIMARY KEY,
  companyId INTEGER NOT NULL REFERENCES Companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  everyN INTEGER NOT NULL CHECK (everyN >= 1),
  unit TEXT NOT NULL CHECK (unit IN ('day', 'week', 'month', 'year')),
  sortOrder INTEGER NOT NULL DEFAULT 0,
  createdAt TIMESTAMPTZ DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_repeatoptions_company_name ON RepeatOptions (companyId, LOWER(name));

ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS recurrenceEvery INTEGER;
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS recurrenceUnit TEXT;

-- The four standard choices for every company that has none yet.
INSERT INTO RepeatOptions (companyId, name, everyN, unit, sortOrder)
SELECT c.id, d.name, d.everyN, d.unit, d.sortOrder
FROM Companies c
CROSS JOIN (VALUES ('Every week', 1, 'week', 1), ('Every month', 1, 'month', 2), ('Every 3 months', 3, 'month', 3), ('Every year', 1, 'year', 4)) AS d(name, everyN, unit, sortOrder)
WHERE NOT EXISTS (SELECT 1 FROM RepeatOptions r WHERE r.companyId = c.id);

-- Jobs already repeating from the first release (weekly/monthly/quarterly/yearly)
-- get their interval filled in, so they keep working.
UPDATE Tickets SET
  recurrenceEvery = CASE recurrence WHEN 'quarterly' THEN 3 ELSE 1 END,
  recurrenceUnit = CASE recurrence WHEN 'weekly' THEN 'week' WHEN 'monthly' THEN 'month' WHEN 'quarterly' THEN 'month' WHEN 'yearly' THEN 'year' END,
  recurrence = CASE recurrence WHEN 'weekly' THEN 'Every week' WHEN 'monthly' THEN 'Every month' WHEN 'quarterly' THEN 'Every 3 months' WHEN 'yearly' THEN 'Every year' END
WHERE recurrence IN ('weekly', 'monthly', 'quarterly', 'yearly') AND recurrenceEvery IS NULL;
