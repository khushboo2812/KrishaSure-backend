-- Run by hand in the Supabase SQL editor (this repo has no migration
-- runner — schema is managed directly in Supabase). Run this BEFORE the
-- matching backend code is deployed to that environment.
--
-- Helpers: a ticket keeps one owner (Tickets.assignedTo) and may also have
-- helpers, other people working the same job. Stored by agent name, the
-- same way assignedTo is.
CREATE TABLE IF NOT EXISTS TicketHelpers (
  id        SERIAL PRIMARY KEY,
  ticketId  INTEGER NOT NULL REFERENCES Tickets(id) ON DELETE CASCADE,
  agentName TEXT NOT NULL,
  addedBy   TEXT,
  addedAt   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (ticketId, agentName)
);
CREATE INDEX IF NOT EXISTS ticketHelpers_ticketId_idx ON TicketHelpers (ticketId);
CREATE INDEX IF NOT EXISTS ticketHelpers_agentName_idx ON TicketHelpers (agentName);

-- A short note on each entry of hours ("Server room, day 1").
ALTER TABLE HoursLog ADD COLUMN IF NOT EXISTS note TEXT;
