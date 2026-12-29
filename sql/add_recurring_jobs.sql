-- Recurring jobs: work that repeats on its own (e.g. a monthly server check).
-- An admin sets a job up once in Settings; the system raises each ticket a
-- few days before it is due, whether or not the last one was resolved.
-- repeatName/repeatEvery/repeatUnit are a copy of the repeat choice picked,
-- so editing or deleting that choice never changes a running job.
-- firstRunAt is the original start, so months with fewer days never make
-- the schedule drift (31 Jan, 28 Feb, 31 Mar). nextRunAt is the occurrence
-- the next ticket will be scheduled for.
-- Safe to run more than once.
CREATE TABLE IF NOT EXISTS RecurringJobs (
  id SERIAL PRIMARY KEY,
  companyId INTEGER NOT NULL REFERENCES Companies(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  priority TEXT NOT NULL,
  clientEmail TEXT,
  clientOrgId INTEGER,
  assignedTo TEXT,
  helpers TEXT[] NOT NULL DEFAULT '{}',
  repeatName TEXT NOT NULL,
  repeatEvery INTEGER NOT NULL CHECK (repeatEvery >= 1),
  repeatUnit TEXT NOT NULL CHECK (repeatUnit IN ('day', 'week', 'month', 'year')),
  firstRunAt TIMESTAMPTZ NOT NULL,
  nextRunAt TIMESTAMPTZ NOT NULL,
  endsAt TIMESTAMPTZ,
  leadDays INTEGER NOT NULL DEFAULT 3 CHECK (leadDays BETWEEN 0 AND 30),
  isActive BOOLEAN NOT NULL DEFAULT TRUE,
  lastRaisedAt TIMESTAMPTZ,
  createdBy TEXT,
  createdAt TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_recurringjobs_due ON RecurringJobs (nextRunAt) WHERE isActive;

-- Which job raised a ticket (kept if the job is later deleted).
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS recurringJobId INTEGER;

-- Optional end dates: nothing is raised for a due date after the end date.
-- Moving the end date later lets the job or repeat carry on.
ALTER TABLE RecurringJobs ADD COLUMN IF NOT EXISTS endsAt TIMESTAMPTZ;
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS recurrenceEndsAt TIMESTAMPTZ;

-- "Notify client": email addresses (comma-separated) told when a scheduled
-- ticket is raised and shortly before it starts. Not the ticket's requester.
ALTER TABLE RecurringJobs ADD COLUMN IF NOT EXISTS notifyEmails TEXT;
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS notifyEmails TEXT;
