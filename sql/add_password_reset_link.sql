-- Run by hand in the Supabase SQL editor (this repo has no migration
-- runner — schema is managed directly in Supabase).
--
-- "Forgot password" now emails a one-time link instead of immediately
-- replacing the person's password with a temporary one. Only a hash of
-- the link's token is stored, and it expires after an hour or once used.
-- The old password keeps working until the link is used, so someone
-- typing another person's email can no longer lock them out.
ALTER TABLE People
  ADD COLUMN IF NOT EXISTS passwordResetTokenHash TEXT,
  ADD COLUMN IF NOT EXISTS passwordResetExpiresAt TIMESTAMPTZ;
