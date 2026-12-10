import { createClient } from '@supabase/supabase-js';
import {
  S3Client,
  ListObjectVersionsCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';

const endpoint = process.env.B2_ENDPOINT;
const bucket = process.env.B2_BUCKET_NAME;
const ownerId = process.env.VAULT_OWNER_USER_ID;
const s3 = new S3Client({
  region: 'eu-central-003',
  endpoint,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.B2_KEY_ID,
    secretAccessKey: process.env.B2_APPLICATION_KEY,
  },
});

function send(res, status, body) {
  return res.status(status).json(body);
}

function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.authorization || '';
  return Boolean(secret && authorization === 'Bearer ' + secret);
}

// Remove every version and delete marker for one exact share object.
async function deleteShareObject(key) {
  let keyMarker;
  let versionIdMarker;
  let deletedCount = 0;

  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: bucket,
      Prefix: key,
      MaxKeys: 1000,
      ...(keyMarker ? { KeyMarker: keyMarker } : {}),
      ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
    }));

    const objects = [
      ...(page.Versions || []),
      ...(page.DeleteMarkers || []),
    ].filter(item => item.Key === key && item.VersionId)
      .map(item => ({ Key: key, VersionId: item.VersionId }));

    for (let offset = 0; offset < objects.length; offset += 1000) {
      const result = await s3.send(new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: objects.slice(offset, offset + 1000), Quiet: false },
      }));
      if (result.Errors?.length) {
        throw new Error('Backblaze non ha eliminato tutte le versioni della copia condivisa.');
      }
      deletedCount += objects.slice(offset, offset + 1000).length;
    }

    if (!page.IsTruncated) break;
    if (!page.NextKeyMarker) {
      throw new Error('Paginazione delle versioni Backblaze incompleta.');
    }
    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;
  } while (true);

  // Verify every page: no version or delete marker may remain for this key.
  let verifyKeyMarker;
  let verifyVersionIdMarker;
  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: bucket,
      Prefix: key,
      MaxKeys: 1000,
      ...(verifyKeyMarker ? { KeyMarker: verifyKeyMarker } : {}),
      ...(verifyVersionIdMarker ? { VersionIdMarker: verifyVersionIdMarker } : {}),
    }));
    if ([...(page.Versions || []), ...(page.DeleteMarkers || [])].some(item => item.Key === key)) {
      throw new Error('Backblaze segnala ancora versioni della copia condivisa dopo la cancellazione.');
    }
    if (!page.IsTruncated) break;
    if (!page.NextKeyMarker) throw new Error('Verifica della cancellazione Backblaze incompleta.');
    verifyKeyMarker = page.NextKeyMarker;
    verifyVersionIdMarker = page.NextVersionIdMarker;
  } while (true);

  return deletedCount;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return send(res, 405, { error: 'Metodo non consentito.' });
  if (!isAuthorized(req)) return send(res, 401, { error: 'Non autorizzato.' });

  if (!endpoint || !bucket || !process.env.B2_KEY_ID || !process.env.B2_APPLICATION_KEY ||
      !process.env.VITE_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY || !ownerId) {
    return send(res, 503, { error: 'Servizio di pulizia non configurato.' });
  }

  const admin = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const now = new Date().toISOString();
  const { data: expired, error: queryError } = await admin.from('vault_shares')
    .select('id,user_id,storage_path,expires_at,revoked_at')
    .eq('user_id', ownerId)
    .not('expires_at', 'is', null)
    .lte('expires_at', now)
    .is('revoked_at', null)
    .order('expires_at', { ascending: true })
    .limit(100);

  if (queryError) {
    console.error('[Vault share cleanup] query failed', { message: queryError.message });
    return send(res, 500, { error: 'Lettura delle condivisioni scadute non riuscita.' });
  }

  const removed = [];
  const failures = [];
  for (const share of expired || []) {
    const key = share.storage_path;
    const validPrefix = share.user_id + '/shares/';
    const legacyPrefix = share.user_id + '/_shares/';
    if (share.user_id !== ownerId || typeof key !== 'string' ||
        !(key.startsWith(validPrefix) || key.startsWith(legacyPrefix)) ||
        key.includes('..') || key.includes('\\')) {
      failures.push({ id: share.id, error: 'Percorso della copia condivisa non valido.' });
      continue;
    }

    try {
      const versionsDeleted = await deleteShareObject(key);
      const revokedAt = new Date().toISOString();
      const { data: updated, error: updateError } = await admin.from('vault_shares')
        .update({ revoked_at: revokedAt })
        .eq('id', share.id)
        .eq('user_id', ownerId)
        .is('revoked_at', null)
        .select('id')
        .maybeSingle();
      if (updateError || !updated) {
        throw new Error(updateError?.message || 'Stato della condivisione non aggiornato.');
      }
      removed.push({ id: share.id, versionsDeleted });
    } catch (error) {
      console.error('[Vault share cleanup] item failed', {
        shareId: share.id,
        name: error?.name || 'Error',
        message: error?.message || 'Errore sconosciuto',
      });
      failures.push({ id: share.id, error: 'Eliminazione o aggiornamento non riusciti; il tentativo verrà ripetuto.' });
    }
  }

  console.info('[Vault share cleanup] completed', {
    scanned: (expired || []).length,
    removed: removed.length,
    failures: failures.length,
  });
  return send(res, failures.length ? 207 : 200, {
    scanned: (expired || []).length,
    removed,
    failures,
  });
}
