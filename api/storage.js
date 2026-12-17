import { createClient } from '@supabase/supabase-js';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { hashShareToken, isShareActive, isShareTokenValid, isOwnerUser } from '../lib/share-access.js';
import { S3Client, ListObjectsV2Command, ListObjectVersionsCommand, PutObjectCommand, GetObjectCommand, DeleteObjectsCommand, CopyObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const endpoint = process.env.B2_ENDPOINT;
const bucket = process.env.B2_BUCKET_NAME;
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
  res.status(status).json(body);
}

const PERSONAL_QUOTA_BYTES = 10_000_000_000;
const GLOBAL_SAFE_LIMIT_BYTES = 10_000_000_000;

// Counts every stored object version (current and noncurrent), including
// temporary share copies, so displayed usage matches bytes retained by B2.
async function getBucketUsage(userId) {
  let totalBytes = 0;
  let userBytes = 0;
  let keyMarker;
  let versionIdMarker;
  do {
    const result = await s3.send(new ListObjectVersionsCommand({
      Bucket: bucket,
      MaxKeys: 1000,
      ...(keyMarker ? { KeyMarker: keyMarker } : {}),
      ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
    }));
    for (const version of result.Versions || []) {
      const size = Number(version.Size || 0);
      totalBytes += size;
      if (version.Key?.startsWith(userId + '/')) userBytes += size;
    }
    if (!result.IsTruncated) break;
    if (!result.NextKeyMarker) throw new Error('Paginazione delle versioni Backblaze incompleta.');
    keyMarker = result.NextKeyMarker;
    versionIdMarker = result.NextVersionIdMarker;
  } while (true);
  return { totalBytes, userBytes };
}

// Permanently removes every stored version and delete marker for one exact key.
// Listing by prefix is required by S3; the exact-key filter prevents touching similarly
// named objects (for example, "video.vlt.backup").
async function deleteObject(key) {
  let keyMarker;
  let versionIdMarker;
  const versionsToDelete = [];

  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: bucket,
      Prefix: key,
      MaxKeys: 1000,
      ...(keyMarker ? { KeyMarker: keyMarker } : {}),
      ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
    }));

    for (const version of page.Versions || []) {
      if (version.Key === key && version.VersionId) {
        versionsToDelete.push({ Key: key, VersionId: version.VersionId });
      }
    }
    for (const marker of page.DeleteMarkers || []) {
      if (marker.Key === key && marker.VersionId) {
        versionsToDelete.push({ Key: key, VersionId: marker.VersionId });
      }
    }

    if (!page.IsTruncated) break;
    if (!page.NextKeyMarker) {
      throw new Error('Paginazione delle versioni Backblaze incompleta: cancellazione interrotta.');
    }
    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;
  } while (true);

  for (let offset = 0; offset < versionsToDelete.length; offset += 1000) {
    const batch = versionsToDelete.slice(offset, offset + 1000);
    const result = await s3.send(new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: { Objects: batch, Quiet: false },
    }));
    if (result.Errors?.length) {
      throw new Error('Backblaze non ha eliminato tutte le versioni del file (' + result.Errors.length + ' errori).');
    }
  }

  // Verify that no version or delete marker remains for this exact key.
  const remaining = await s3.send(new ListObjectVersionsCommand({
    Bucket: bucket,
    Prefix: key,
    MaxKeys: 1000,
  }));
  const stillExists = [
    ...(remaining.Versions || []),
    ...(remaining.DeleteMarkers || []),
  ].some(item => item.Key === key);
  if (stillExists) {
    throw new Error('Backblaze segnala ancora versioni del file dopo la cancellazione.');
  }

  return versionsToDelete.length;
}

function safeKey(value, userId) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('..') || value.includes('\\')) {
    throw new Error('Percorso file non valido.');
  }
  if (!value.startsWith(userId + '/')) throw new Error('Accesso non autorizzato al percorso.');
  return value;
}

async function sha256Stream(stream) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest('hex'), size };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Metodo non consentito.' });
  try {
    if (!endpoint || !bucket || !process.env.B2_KEY_ID || !process.env.B2_APPLICATION_KEY) {
      return send(res, 503, { error: 'Storage Backblaze non configurato.' });
    }
    const body = req.body || {};
    const action = body.action;

    // Public view-only share resolution: token stays in the POST body, never in the URL.
    // Every request re-checks expiry and revocation before streaming the encrypted object.
    if (action === 'downloadShare') {
      const token = typeof body.token === 'string' ? body.token : '';
      if (!isShareTokenValid(token)) return send(res, 404, { error: 'Condivisione non disponibile.' });
      if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.VAULT_OWNER_USER_ID) {
        return send(res, 503, { error: 'Servizio di condivisione non configurato.' });
      }
      const admin = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const tokenHash = hashShareToken(token);
      const { data: share, error: shareError } = await admin.from('vault_shares')
        .select('user_id,storage_path,expires_at,revoked_at')
        .eq('token_hash', tokenHash).maybeSingle();
      if (shareError) throw new Error('Verifica della condivisione non riuscita.');
      if (!share || !isOwnerUser(share.user_id, process.env.VAULT_OWNER_USER_ID) || !isShareActive(share)) {
        return send(res, 404, { error: 'Condivisione scaduta, revocata o non disponibile.' });
      }
      const shareKey = safeKey(share.storage_path, share.user_id);
      if (!(shareKey.startsWith(share.user_id + '/shares/') || shareKey.startsWith(share.user_id + '/_shares/'))) return send(res, 404, { error: 'Condivisione non disponibile.' });
      // The public viewer uses the database expiry, never a client-provided date.
      res.setHeader('X-Vault-Share-Expires-At', share.expires_at || '');
      let object;
      try {
        object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: shareKey }));
      } catch (objectError) {
        if (objectError?.name === 'NoSuchKey' || objectError?.name === 'NotFound' || objectError?.$metadata?.httpStatusCode === 404) {
          return send(res, 404, { error: 'Video condiviso non disponibile.' });
        }
        throw objectError;
      }
      if (!object.Body) return send(res, 404, { error: 'Video condiviso non disponibile.' });
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (object.ContentLength != null && Number.isSafeInteger(Number(object.ContentLength))) res.setHeader('Content-Length', String(object.ContentLength));
      if (typeof object.Body.pipe === 'function') {
        object.Body.on('error', streamError => {
          console.error('[Vault share stream] failed', { name: streamError?.name || 'StreamError' });
          if (!res.headersSent) send(res, 500, { error: 'Lettura del video condiviso non riuscita.' });
          else res.destroy(streamError);
        });
        object.Body.pipe(res);
        return;
      }
      const bytes = await object.Body.transformToByteArray();
      res.status(200).send(Buffer.from(bytes));
      return;
    }

    const ownerId = process.env.VAULT_OWNER_USER_ID;
    if (!ownerId) return send(res, 503, { error: 'Autorizzazione proprietario non configurata.' });
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) return send(res, 401, { error: 'Sessione non valida.' });
    const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData?.user?.id) return send(res, 401, { error: 'Sessione scaduta. Accedi di nuovo.' });
    const userId = authData.user.id;
    if (!isOwnerUser(userId, ownerId)) return send(res, 403, { error: 'Accesso riservato al proprietario di Vault.' });


    if (action === 'list') {
      const prefix = userId + '/';
      const result = await s3.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        MaxKeys: 1000,
        ...(typeof body.continuationToken === 'string' && body.continuationToken
          ? { ContinuationToken: body.continuationToken }
          : {}),
      }));
      const items = (result.Contents || [])
        .filter(item => item.Key && item.Key.startsWith(prefix) && !item.Key.startsWith(prefix + '_shares/') && !item.Key.startsWith(prefix + 'shares/'))
        .map(item => {
          const path = item.Key;
          const name = path.slice(path.lastIndexOf('/') + 1);
          if (!name) return null;
          return {
            name,
            path,
            id: item.ETag || path,
            created_at: item.LastModified?.toISOString?.() || new Date().toISOString(),
            updated_at: item.LastModified?.toISOString?.() || new Date().toISOString(),
            metadata: { size: item.Size || 0, mimetype: 'application/octet-stream' },
          };
        }).filter(Boolean);
      return send(res, 200, {
        data: items,
        nextContinuationToken: result.IsTruncated ? (result.NextContinuationToken || null) : null,
      });
    }

    if (action === 'migrate') {
      const requestId = req.headers['x-vercel-id'] || 'unknown';
      const startedAt = Date.now();
      console.info('[Vault B2 migration] started', { requestId, userId });
      const sourceClient = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: 'Bearer ' + token } },
      });
      const copied = [];
      const skipped = [];
      const failures = [];
      const pageSize = 100;
      let scanned = 0;
      let pages = 0;
      for (let offset = 0; ; offset += pageSize) {
        pages += 1;
        const { data: page, error: listError } = await sourceClient.storage.from('vault-videos').list(userId, {
          limit: pageSize, offset, sortBy: { column: 'created_at', order: 'asc' },
        });
        if (listError) throw new Error('Lettura elenco Supabase non riuscita: ' + listError.message);
        const items = (page || []).filter(item => item?.name && item?.id);
        scanned += items.length;
        for (const item of items) {
          const key = safeKey(userId + '/' + item.name, userId);
          const expectedSize = Number(item.metadata?.size || 0);
          try {
            let existing = null;
            try {
              existing = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
            } catch (headError) {
              if (!(headError?.name === 'NotFound' || headError?.name === 'NoSuchKey' || headError?.$metadata?.httpStatusCode === 404)) throw headError;
            }
            if (existing) {
              if (Number(existing.ContentLength) !== expectedSize) {
                failures.push({ name: item.name, error: 'Esiste già una copia con dimensione diversa; file originale conservato.' });
              } else {
                skipped.push(item.name);
              }
              continue;
            }
            const { data: signed, error: signedError } = await sourceClient.storage.from('vault-videos').createSignedUrl(key, 300);
            if (signedError || !signed?.signedUrl) throw new Error('Link di lettura Supabase non disponibile: ' + (signedError?.message || 'nessun URL'));
            const sourceResponse = await fetch(signed.signedUrl);
            if (!sourceResponse.ok || !sourceResponse.body) throw new Error('Download server-to-server da Supabase fallito (HTTP ' + sourceResponse.status + ').');
            const sourceLength = Number(sourceResponse.headers.get('content-length') || expectedSize);
            if (!Number.isFinite(sourceLength) || sourceLength <= 0) throw new Error('Dimensione del file non valida o non disponibile.');
            if (expectedSize && sourceLength !== expectedSize) throw new Error('Dimensione ricevuta da Supabase diversa da quella attesa.');
            const bodyStream = Readable.fromWeb(sourceResponse.body);
            await s3.send(new PutObjectCommand({
              Bucket: bucket,
              Key: key,
              Body: bodyStream,
              ContentLength: sourceLength,
              ContentType: 'application/octet-stream',
              CacheControl: 'no-store',
            }));
            const verified = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
            if (Number(verified.ContentLength) !== sourceLength) {
              failures.push({ name: item.name, error: 'Verifica dimensionale Backblaze non superata; originale conservato.' });
            } else {
              copied.push(item.name);
            }
          } catch (itemError) {
            failures.push({ name: item.name, error: itemError?.message || 'Errore sconosciuto' });
          }
        }
        if (items.length < pageSize) break;
      }
      const summary = {
        requestId,
        userId,
        pages,
        scanned,
        copied: copied.length,
        skipped: skipped.length,
        failures: failures.length,
        durationMs: Date.now() - startedAt,
      };
      console.info('[Vault B2 migration] finished', summary);
      if (failures.length) console.warn('[Vault B2 migration] failures', failures.map(item => ({ error: item.error })));
      return send(res, failures.length ? 207 : 200, {
        data: { copied, skipped, failures, total: copied.length + skipped.length + failures.length },
        summary,
        message: failures.length ? 'Copia parziale: gli originali su Supabase sono rimasti intatti.' : 'Copia completata e verificata. Gli originali su Supabase sono rimasti intatti.',
      });
    }

    if (action === 'verifyMigration') {
      const startedAt = Date.now();
      const sourceClient = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: 'Bearer ' + token } },
      });
      const checked = [];
      const failures = [];
      const pageSize = 100;
      let scanned = 0;
      for (let offset = 0; ; offset += pageSize) {
        const { data: page, error: listError } = await sourceClient.storage.from('vault-videos').list(userId, {
          limit: pageSize, offset, sortBy: { column: 'created_at', order: 'asc' },
        });
        if (listError) throw new Error('Lettura elenco Supabase non riuscita: ' + listError.message);
        const items = (page || []).filter(item => item?.name && item?.id);
        scanned += items.length;
        for (const item of items) {
          const key = safeKey(userId + '/' + item.name, userId);
          try {
            const { data: signed, error: signedError } = await sourceClient.storage.from('vault-videos').createSignedUrl(key, 300);
            if (signedError || !signed?.signedUrl) throw new Error('Link Supabase non disponibile: ' + (signedError?.message || 'nessun URL'));
            const sourceResponse = await fetch(signed.signedUrl);
            if (!sourceResponse.ok || !sourceResponse.body) throw new Error('Lettura originale Supabase fallita (HTTP ' + sourceResponse.status + ').');
            const sourceHash = await sha256Stream(Readable.fromWeb(sourceResponse.body));
            const target = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
            if (!target.Body) throw new Error('File assente o vuoto su Backblaze.');
            const targetHash = await sha256Stream(target.Body);
            const matches = sourceHash.size === targetHash.size && sourceHash.sha256 === targetHash.sha256;
            checked.push({ name: item.name, size: sourceHash.size, matches });
            if (!matches) failures.push({ name: item.name, error: 'Il contenuto su Backblaze non coincide byte per byte con l’originale.' });
          } catch (itemError) {
            failures.push({ name: item.name, error: itemError?.message || 'Errore sconosciuto durante la verifica.' });
          }
        }
        if (items.length < pageSize) break;
      }
      const summary = {
        scanned,
        checked: checked.length,
        verified: checked.filter(item => item.matches).length,
        failures: failures.length,
        durationMs: Date.now() - startedAt,
      };
      console.info('[Vault B2 integrity] finished', summary);
      return send(res, failures.length ? 207 : 200, {
        data: { checked, failures },
        summary,
        message: failures.length ? 'Verifica integrità non superata per tutti i file.' : 'Tutti i file verificati: SHA-256 identico tra Supabase e Backblaze.',
      });
    }

    if (action === 'purgeSupabaseVerified') {
      const sourceClient = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: 'Bearer ' + token } },
      });
      const paths = [];
      const failures = [];
      let scanned = 0;
      const pageSize = 100;
      for (let offset = 0; ; offset += pageSize) {
        const { data: page, error: listError } = await sourceClient.storage.from('vault-videos').list(userId, {
          limit: pageSize, offset, sortBy: { column: 'created_at', order: 'asc' },
        });
        if (listError) throw new Error('Lettura elenco Supabase non riuscita: ' + listError.message);
        const items = (page || []).filter(item => item?.name && item?.id);
        scanned += items.length;
        for (const item of items) {
          const key = safeKey(userId + '/' + item.name, userId);
          try {
            const { data: signed, error: signedError } = await sourceClient.storage.from('vault-videos').createSignedUrl(key, 300);
            if (signedError || !signed?.signedUrl) throw new Error('Link Supabase non disponibile: ' + (signedError?.message || 'nessun URL'));
            const sourceResponse = await fetch(signed.signedUrl);
            if (!sourceResponse.ok || !sourceResponse.body) throw new Error('Lettura originale Supabase fallita (HTTP ' + sourceResponse.status + ').');
            const sourceHash = await sha256Stream(Readable.fromWeb(sourceResponse.body));
            const target = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
            if (!target.Body) throw new Error('Copia assente su Backblaze.');
            const targetHash = await sha256Stream(target.Body);
            if (sourceHash.size !== targetHash.size || sourceHash.sha256 !== targetHash.sha256) {
              throw new Error('SHA-256 o dimensione diversi: originale mantenuto.');
            }
            paths.push(key);
          } catch (itemError) {
            failures.push({ name: item.name, error: itemError?.message || 'Errore di verifica sconosciuto.' });
          }
        }
        if (items.length < pageSize) break;
      }
      if (failures.length || paths.length !== scanned) {
        console.warn('[Vault Supabase cleanup] aborted; originals retained', { userId, scanned, verified: paths.length, failures: failures.length });
        return send(res, 409, {
          error: 'Pulizia annullata: non tutti i file hanno superato la verifica SHA-256. Nessun originale è stato eliminato.',
          summary: { scanned, verified: paths.length, failures },
        });
      }
      for (let offset = 0; offset < paths.length; offset += 100) {
        const batch = paths.slice(offset, offset + 100);
        const { data: removed, error: removeError } = await sourceClient.storage.from('vault-videos').remove(batch);
        if (removeError) throw new Error('Verifica completata, ma Supabase non ha consentito la rimozione di un gruppo di file: ' + removeError.message);
        if (!Array.isArray(removed) || removed.length !== batch.length) {
          throw new Error('Supabase non ha confermato la rimozione di tutti i file del gruppo. Verificare lo stato dello storage.');
        }
      }
      console.info('[Vault Supabase cleanup] completed', { userId, scanned, verified: paths.length, removed: paths.length });
      return send(res, 200, {
        data: { removed: paths },
        summary: { scanned, verified: paths.length, removed: paths.length },
        message: 'Originali Supabase rimossi solo dopo verifica SHA-256 identica su Backblaze.',
      });
    }

    if (action === 'integrity') {
      const key = safeKey(body.path, userId);
      if (key.includes('/_shares/') || key.includes('/shares/')) return send(res, 400, { error: 'I file condivisi temporanei non possono essere verificati come video originali.' });
      const target = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!target.Body) return send(res, 404, { error: 'Video non presente su Backblaze.' });
      const result = await sha256Stream(target.Body);
      if (!Number.isSafeInteger(result.size) || result.size <= 0) {
        return send(res, 422, { error: 'Il file è vuoto o la lettura non è valida.' });
      }
      return send(res, 200, { data: result });
    }

    if (action === 'quota') {
      const usage = await getBucketUsage(userId);
      return send(res, 200, { data: {
        usedBytes: usage.userBytes,
        bucketUsedBytes: usage.totalBytes,
        personalLimitBytes: PERSONAL_QUOTA_BYTES,
      } });
    }

    if (action === 'verify') {
      const key = safeKey(body.path, userId);
      try {
        const result = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        const actualSize = Number(result.ContentLength || 0);
        const expectedSize = Number(body.expectedSize || 0);
        if (expectedSize > 0 && actualSize !== expectedSize) {
          await deleteObject(key);
          return send(res, 422, { error: 'La dimensione caricata non coincide con quella prevista. Il file incompleto è stato rimosso.' });
        }
        const usage = await getBucketUsage(userId);
        if (usage.userBytes > PERSONAL_QUOTA_BYTES || usage.totalBytes > GLOBAL_SAFE_LIMIT_BYTES) {
          await deleteObject(key);
          return send(res, usage.userBytes > PERSONAL_QUOTA_BYTES ? 413 : 507, {
            error: usage.userBytes > PERSONAL_QUOTA_BYTES
              ? 'Hai superato lo spazio Backblaze disponibile di 10 GB. Il nuovo caricamento è stato annullato.'
              : 'Vault ha raggiunto il limite di sicurezza dello spazio condiviso. Il nuovo caricamento è stato annullato.',
          });
        }
        return send(res, 200, { data: { size: actualSize, etag: result.ETag || null } });
      } catch (error) {
        if (error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) {
          return send(res, 404, { error: 'File non presente su Backblaze.' });
        }
        throw error;
      }
    }

    if (action === 'uploadUrl') {
      const key = safeKey(body.path, userId);
      const requestedSize = Number(body.size);
      if (!Number.isSafeInteger(requestedSize) || requestedSize <= 0) {
        return send(res, 400, { error: 'Dimensione del caricamento non valida.' });
      }
      if (requestedSize > PERSONAL_QUOTA_BYTES) {
        return send(res, 413, { error: 'Il singolo video supera lo spazio massimo di 10 GB del tuo archivio Backblaze.' });
      }
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return send(res, 409, { error: 'Esiste già un file con questo percorso. Riprova il caricamento.' });
      } catch (headError) {
        if (!(headError?.name === 'NotFound' || headError?.name === 'NoSuchKey' || headError?.$metadata?.httpStatusCode === 404)) throw headError;
      }
      const usage = await getBucketUsage(userId);
      if (usage.userBytes + requestedSize > PERSONAL_QUOTA_BYTES) {
        return send(res, 413, { error: 'Hai esaurito i 10 GB di spazio Backblaze. Elimina un video per liberare spazio.' });
      }
      if (usage.totalBytes + requestedSize > GLOBAL_SAFE_LIMIT_BYTES) {
        return send(res, 507, { error: 'Lo spazio disponibile di Vault è temporaneamente esaurito. I tuoi video restano accessibili, ma per ora non è possibile caricarne altri.' });
      }
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentLength: requestedSize,
        ContentType: 'application/octet-stream',
        CacheControl: 'no-store',
      });
      // Bind the declared object size into the SigV4 signature. The browser's
      // fetch implementation supplies Content-Length from the Blob body; a
      // different-sized body must not be accepted under this upload URL.
      const url = await getSignedUrl(s3, command, {
        expiresIn: 300,
        signableHeaders: new Set(['content-length']),
      });
      return send(res, 200, { url });
    }

    if (action === 'download') {
      const key = safeKey(body.path, userId);
      const range = typeof req.headers.range === 'string' ? req.headers.range : '';
      const rangeMatch = range.match(/^bytes=(\d*)-(\d*)$/);
      if (range && !rangeMatch) return send(res, 416, { error: 'Intervallo di download non valido.' });
      const commandInput = { Bucket: bucket, Key: key };
      if (rangeMatch) {
        const start = rangeMatch[1] ? Number(rangeMatch[1]) : undefined;
        const end = rangeMatch[2] ? Number(rangeMatch[2]) : undefined;
        if (start === undefined && end === undefined) return send(res, 416, { error: 'Intervallo di download non valido.' });
        commandInput.Range = start === undefined ? 'bytes=-' + end : 'bytes=' + start + '-' + (end === undefined ? '' : end);
      }
      let object;
      try {
        object = await s3.send(new GetObjectCommand(commandInput));
      } catch (error) {
        console.error('[Vault B2 download]', {
          name: error?.name || 'Error',
          code: error?.Code || error?.code || null,
          status: error?.$metadata?.httpStatusCode || null,
          requestId: error?.$metadata?.requestId || null,
        });
        if (error?.name === 'NoSuchKey' || error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) {
          return send(res, 404, { error: 'Video non presente su Backblaze.' });
        }
        throw error;
      }
      if (!object.Body) return send(res, 404, { error: 'Video non presente su Backblaze.' });
      res.status(rangeMatch ? 206 : 200);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (object.ContentLength != null) res.setHeader('Content-Length', String(object.ContentLength));
      if (object.ContentRange) res.setHeader('Content-Range', object.ContentRange);
      if (typeof object.Body.pipe === 'function') {
        object.Body.on('error', streamError => {
          console.error('[Vault B2 download stream]', { name: streamError?.name || 'StreamError' });
          if (!res.headersSent) send(res, 502, { error: 'Trasferimento del video non riuscito.' });
          else res.destroy(streamError);
        });
        object.Body.pipe(res);
        return;
      }
      const bytes = await object.Body.transformToByteArray();
      res.send(Buffer.from(bytes));
      return;
    }

    if (action === 'downloadUrl' || action === 'sign') {
      const key = safeKey(body.path, userId);
      const seconds = action === 'sign' ? Math.min(3600, Math.max(60, Number(body.seconds) || 3600)) : 300;
      const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: seconds });
      return send(res, 200, { url });
    }

    if (action === 'delete') {
      const paths = (Array.isArray(body.paths) ? body.paths : []).map(path => safeKey(path, userId));
      if (!paths.length) return send(res, 200, { data: [] });
      const deletedVersions = [];
      for (const key of [...new Set(paths)]) {
        deletedVersions.push({ path: key, versionsDeleted: await deleteObject(key) });
      }
      return send(res, 200, { data: deletedVersions });
    }

    if (action === 'copy' || action === 'move') {
      const source = safeKey(body.from, userId);
      const destination = safeKey(body.to, userId);
      const sourceHead = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: source }));
      const sourceSize = Number(sourceHead.ContentLength || 0);
      if (action === 'copy') {
        try {
          await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: destination }));
          return send(res, 409, { error: 'La destinazione esiste già.' });
        } catch (headError) {
          if (!(headError?.name === 'NotFound' || headError?.name === 'NoSuchKey' || headError?.$metadata?.httpStatusCode === 404)) throw headError;
        }
        const usage = await getBucketUsage(userId);
        if (usage.userBytes + sourceSize > PERSONAL_QUOTA_BYTES) {
          return send(res, 413, { error: 'Non c’è abbastanza spazio personale per creare una copia temporanea di condivisione.' });
        }
        if (usage.totalBytes + sourceSize > GLOBAL_SAFE_LIMIT_BYTES) {
          return send(res, 507, { error: 'Lo spazio condiviso di Vault è temporaneamente esaurito: non è possibile creare altre copie di condivisione.' });
        }
      }
      await s3.send(new CopyObjectCommand({
        Bucket: bucket,
        Key: destination,
        CopySource: encodeURIComponent(bucket + '/' + source).replace(/%2F/g, '/'),
        MetadataDirective: 'COPY',
      }));
      if (action === 'move') {
        await deleteObject(source);
      } else {
        const afterCopy = await getBucketUsage(userId);
        if (afterCopy.userBytes > PERSONAL_QUOTA_BYTES || afterCopy.totalBytes > GLOBAL_SAFE_LIMIT_BYTES) {
          await deleteObject(destination);
          return send(res, afterCopy.userBytes > PERSONAL_QUOTA_BYTES ? 413 : 507, {
            error: 'La copia temporanea supererebbe il limite di spazio di Vault. Non è stata conservata.',
          });
        }
      }
      return send(res, 200, { data: { path: destination } });
    }

    return send(res, 400, { error: 'Operazione non riconosciuta.' });
  } catch (error) {
    const code = error?.Code || error?.code || null;
    const upstreamStatus = error?.$metadata?.httpStatusCode || null;
    if (code === 'download_cap_exceeded') {
      console.warn('[Vault B2] download cap exceeded', {
        requestId: req.headers['x-vercel-id'] || 'unknown',
        code,
        upstreamStatus,
        b2RequestId: error?.$metadata?.requestId || null,
      });
      return send(res, 503, {
        code,
        error: 'Backblaze ha raggiunto il limite di download o di transazioni di lettura. I video non sono stati modificati: riprova dopo il ripristino del limite oppure controlla Caps & Alerts su Backblaze.',
      });
    }
    console.error('Vault B2 storage error:', {
      name: error?.name || 'Error',
      code,
      upstreamStatus,
      requestId: error?.$metadata?.requestId || null,
      message: error?.message || 'Errore sconosciuto',
    });
    return send(res, 500, { error: error?.message || 'Errore dello storage.' });
  }
}
