-- Run by hand in the Supabase SQL editor (this repo has no migration
-- runner — schema is managed directly in Supabase).
--
-- Reporting lines for staff. managerEmail is the email of the agent
-- this agent reports to (NULL = reports to nobody). A manager sees the
-- tickets assigned to everyone who reports to them, directly or through
-- other managers, as well as their own. It is stored on the Agents row
-- because that is what tickets are assigned to, and the email is the
-- key Agents already uses for the person.
--
-- Set from Settings -> Users -> Edit agent ("Reports to"). Nothing
-- changes for anyone until a reporting line is set.
ALTER TABLE Agents
  ADD COLUMN IF NOT EXISTS managerEmail TEXT;
