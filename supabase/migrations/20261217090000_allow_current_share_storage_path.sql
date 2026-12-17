-- Keep legacy share-copy paths valid while accepting the current /shares/ prefix.
-- New copies use <owner UUID>/shares/<share UUID>/video.vlt.
-- Older copies may still use <owner UUID>/_shares/<share UUID>/video.vlt.
ALTER TABLE public.vault_shares
  DROP CONSTRAINT IF EXISTS vault_shares_storage_path_owner;

ALTER TABLE public.vault_shares
  ADD CONSTRAINT vault_shares_storage_path_owner
  CHECK (
    storage_path LIKE user_id::text || '/shares/%'
    OR storage_path LIKE user_id::text || '/_shares/%'
  );
