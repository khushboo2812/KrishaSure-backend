-- Scheduled and repeating work (e.g. planned maintenance).
-- Safe to run more than once.
--   scheduledFor        when the work is planned to start; the SLA clock
--                       starts then instead of when the ticket was raised
--   recurrence          weekly | monthly | quarterly | yearly (NULL = one-off)
--   recurrenceSeriesId  id of the first ticket in a repeating series, so the
--                       next one is only created when the previous is done
--   scheduledReminderSentAt  set when the "starts within 24h" reminder went out
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS scheduledFor TIMESTAMPTZ;
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS recurrence TEXT;
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS recurrenceSeriesId INTEGER;
ALTER TABLE Tickets ADD COLUMN IF NOT EXISTS scheduledReminderSentAt TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_tickets_scheduledfor ON Tickets (scheduledFor) WHERE scheduledFor IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_recurrenceseries ON Tickets (recurrenceSeriesId) WHERE recurrenceSeriesId IS NOT NULL;
