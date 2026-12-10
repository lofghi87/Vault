-- Keep the owner-only RLS boundary while accepting the current share-copy prefix.
-- New share copies use <owner UUID>/shares/<share UUID>/video.vlt.
-- The legacy _shares prefix remains accepted so existing rows stay manageable.
DROP POLICY IF EXISTS "Vault owner manages shares" ON public.vault_shares;

CREATE POLICY "Vault owner manages shares" ON public.vault_shares
  FOR ALL TO authenticated
  USING (
    auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
    AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
  )
  WITH CHECK (
    auth.uid() = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
    AND user_id = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0'::uuid
    AND (
      storage_path LIKE '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0/shares/%'
      OR storage_path LIKE '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0/_shares/%'
    )
  );
