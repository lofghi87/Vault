-- Restrict Vault to its established owner without deleting any existing Auth users or vault data.
-- Owner UUID was identified from the existing account activity and login history.
ALTER TABLE public.vault_shares ADD COLUMN IF NOT EXISTS token_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS vault_shares_token_hash_unique
  ON public.vault_shares (token_hash) WHERE token_hash IS NOT NULL;
COMMENT ON COLUMN public.vault_shares.token_hash IS 'SHA-256 hash of a random per-share bearer token; raw token is never stored.';

DROP POLICY IF EXISTS "Vault users can add their activity" ON public.vault_activity;
DROP POLICY IF EXISTS "Vault users can read their activity" ON public.vault_activity;
CREATE POLICY "Vault owner can add activity" ON public.vault_activity
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid);
CREATE POLICY "Vault owner can read activity" ON public.vault_activity
  FOR SELECT TO authenticated
  USING (auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid);

DROP POLICY IF EXISTS "Vault users manage their shares" ON public.vault_shares;
CREATE POLICY "Vault owner manages shares" ON public.vault_shares
  FOR ALL TO authenticated
  USING (auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid)
  WITH CHECK (
    auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
    AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
    AND storage_path LIKE '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0/_shares/%'
  );

DROP POLICY IF EXISTS "Vault users manage their folders" ON public.vault_video_folders;
CREATE POLICY "Vault owner manages folders" ON public.vault_video_folders
  FOR ALL TO authenticated
  USING (auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid)
  WITH CHECK (auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid);

DROP POLICY IF EXISTS "Vault users manage their video metadata" ON public.vault_video_meta;
CREATE POLICY "Vault owner manages video metadata" ON public.vault_video_meta
  FOR ALL TO authenticated
  USING (auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid)
  WITH CHECK (
    auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
    AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
    AND storage_path LIKE '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0/%'
  );

DROP POLICY IF EXISTS "Vault owners can delete their videos" ON storage.objects;
DROP POLICY IF EXISTS "Vault owners can update their videos" ON storage.objects;
DROP POLICY IF EXISTS "Vault owners can upload their videos" ON storage.objects;
DROP POLICY IF EXISTS "Vault owners can view their videos" ON storage.objects;
CREATE POLICY "Vault owner can delete videos" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'vault-videos' AND auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND (storage.foldername(name))[1] = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0');
CREATE POLICY "Vault owner can update videos" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'vault-videos' AND auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND (storage.foldername(name))[1] = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0')
  WITH CHECK (bucket_id = 'vault-videos' AND auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND (storage.foldername(name))[1] = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0');
CREATE POLICY "Vault owner can upload videos" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'vault-videos' AND auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND (storage.foldername(name))[1] = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0');
CREATE POLICY "Vault owner can view videos" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'vault-videos' AND auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid AND (storage.foldername(name))[1] = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0');

-- No INSERT into auth.users is allowed after this migration. Existing accounts remain intact.
CREATE OR REPLACE FUNCTION public.vault_reject_new_accounts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'Vault registration is disabled; this application has one owner.'
    USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION public.vault_reject_new_accounts() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS vault_reject_new_accounts ON auth.users;
CREATE TRIGGER vault_reject_new_accounts
  BEFORE INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.vault_reject_new_accounts();
