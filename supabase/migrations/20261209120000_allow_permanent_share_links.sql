-- Allow permanent share links by representing no expiry as NULL.
-- Existing temporary links retain their current expiry timestamps.
ALTER TABLE public.vault_shares
  ALTER COLUMN expires_at DROP NOT NULL;
