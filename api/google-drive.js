import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import {
  googleConfigReady, requireUser, getGoogleAccount, getGoogleAccessToken,
  decryptRefreshToken, googleApi, startGoogleOAuth, listGoogleFiles,
  createGoogleDownloadTicket, readGoogleDownloadTicket,
} from '../lib/google-drive.js';

async function hashReadableStream(stream) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of Readable.fromWeb(stream)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest('hex'), size };
}

function send(res, status, body) {
  res.status(status).json(body);
}

function getDriveName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/[\\/<>:"|?*\u0000-\u001f]/g, '-').slice(0, 180);
}

async function streamGoogleDownload(res, accessToken, fileId, rangeHeader, fileSize) {
  if (rangeHeader) {
    const match = rangeHeader.match(/^bytes=(\d+)-(\d+)$/);
    if (!match) return send(res, 416, { error: 'Intervallo di download non valido.' });
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= fileSize) {
      return send(res, 416, { error: 'Intervallo di download fuori dai limiti del video.' });
    }
  }
  const driveResponse = await googleApi(
    accessToken,
    '/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media',
    { headers: rangeHeader ? { Range: rangeHeader } : {} }
  );
  if (!driveResponse.ok || !driveResponse.body) {
    return send(res, driveResponse.status || 502, { error: 'Non riesco a scaricare il video cifrato da Google Drive.' });
  }
  if (rangeHeader && driveResponse.status !== 206) {
    return send(res, 502, { error: 'Google Drive non ha restituito l’intervallo richiesto.' });
  }
  res.status(driveResponse.status === 206 ? 206 : 200);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Accept-Ranges', 'bytes');
  const length = driveResponse.headers.get('content-length');
  const contentRange = driveResponse.headers.get('content-range');
  if (length) res.setHeader('Content-Length', length);
  if (contentRange) res.setHeader('Content-Range', contentRange);
  Readable.fromWeb(driveResponse.body).pipe(res);
}

export default async function handler(req, res) {
  try {
    if (!googleConfigReady()) return send(res, 503, { error: 'Google Drive non è ancora configurato. Il salvataggio su Backblaze continua a funzionare.' });

    // Il ticket cifrato concede la lettura del solo file già verificato per
    // un intervallo breve: le richieste Range non ripetono login, query Supabase,
    // refresh OAuth e verifica dei metadati.
    if (req.method === 'GET' && req.query?.action === 'download' && req.headers['x-vault-download-ticket']) {
      const ownerId = process.env.VAULT_OWNER_USER_ID;
      if (!ownerId) return send(res, 503, { error: 'Autorizzazione proprietario non configurata.' });
      let ticket;
      try {
        ticket = readGoogleDownloadTicket(String(req.headers['x-vault-download-ticket']));
      } catch {
        return send(res, 401, { error: 'Sessione temporanea di download non valida o scaduta. Riprova ad aprire il video.' });
      }
      if (ticket.userId !== ownerId) return send(res, 403, { error: 'Download non autorizzato.' });
      return await streamGoogleDownload(res, ticket.accessToken, ticket.fileId, req.headers.range || '', ticket.size);
    }

    const { admin, user } = await requireUser(req);

    if (req.method === 'GET' && req.query?.action === 'download') {
      // Compatibilità con le richieste precedenti senza ticket.
      const account = await getGoogleAccount(admin, user.id, String(req.query.accountId || ''));
      const fileId = String(req.query.fileId || '');
      if (!fileId || fileId.includes('/')) return send(res, 400, { error: 'File Google Drive non valido.' });
      const accessToken = await getGoogleAccessToken(admin, account);
      const metadataResponse = await googleApi(accessToken, '/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,parents');
      const metadata = await metadataResponse.json().catch(() => ({}));
      if (!metadataResponse.ok || !(metadata.parents || []).includes(account.folder_id)) {
        return send(res, 404, { error: 'Video non trovato nella cartella Vault di questo account.' });
      }
      return await streamGoogleDownload(res, accessToken, fileId, req.headers.range || '', Number.MAX_SAFE_INTEGER);
    }

    if (req.method !== 'POST') return send(res, 405, { error: 'Metodo non consentito.' });
    const action = req.body?.action;

    if (action === 'connect') {
      const url = await startGoogleOAuth(admin, user.id);
      return send(res, 200, { url });
    }

    if (action === 'createDownloadTicket') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const fileId = String(req.body.fileId || '');
      if (!fileId || fileId.includes('/')) return send(res, 400, { error: 'File Google Drive non valido.' });
      const accessToken = await getGoogleAccessToken(admin, account);
      const metadataResponse = await googleApi(
        accessToken,
        '/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name,size,parents'
      );
      const metadata = await metadataResponse.json().catch(() => ({}));
      const size = Number(metadata.size || 0);
      if (
        !metadataResponse.ok ||
        metadata.id !== fileId ||
        !(metadata.parents || []).includes(account.folder_id) ||
        !metadata.name?.endsWith('.vlt') ||
        !Number.isSafeInteger(size) || size <= 0
      ) {
        return send(res, 404, { error: 'Video non trovato nella cartella Vault di questo account.' });
      }
      const expiresAt = Date.now() + 30 * 60 * 1000;
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      const ticket = createGoogleDownloadTicket({
        userId: user.id,
        accountId: account.id,
        folderId: account.folder_id,
        fileId,
        accessToken,
        size,
        expiresAt,
      });
      return send(res, 200, { ticket, size, expiresAt });
    }

    if (action === 'accounts') {
      const { data, error } = await admin
        .from('vault_google_accounts')
        .select('id,email,folder_id,connected_at')
        .eq('user_id', user.id)
        .order('connected_at', { ascending: true });
      if (error) throw new Error('Non riesco a leggere gli account Drive: ' + error.message);
      return send(res, 200, { data: (data || []).map(account => ({
        id: account.id,
        email: account.email,
        folderId: account.folder_id,
        connectedAt: account.connected_at,
      })) });
    }

    if (action === 'quota') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const accessToken = await getGoogleAccessToken(admin, account);
      const response = await googleApi(accessToken, '/drive/v3/about?fields=storageQuota(limit,usage,usageInDrive,usageInDriveTrash)');
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.storageQuota) {
        const reason = result.error?.message || 'Google non ha restituito i dati dello spazio Drive.';
        throw new Error(reason);
      }
      const limitBytes = result.storageQuota.limit == null ? null : Number(result.storageQuota.limit);
      const usedBytes = Number(result.storageQuota.usage || 0);
      return send(res, 200, { data: {
        limitBytes,
        usedBytes,
        driveUsedBytes: result.storageQuota.usageInDrive == null ? null : Number(result.storageQuota.usageInDrive),
        driveTrashBytes: result.storageQuota.usageInDriveTrash == null ? null : Number(result.storageQuota.usageInDriveTrash),
        availableBytes: limitBytes == null ? null : Math.max(0, limitBytes - usedBytes),
      } });
    }

    if (action === 'integrity') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const fileId = String(req.body.fileId || '');
      if (!fileId || fileId.includes('/')) return send(res, 400, { error: 'File Google Drive non valido.' });
      const accessToken = await getGoogleAccessToken(admin, account);
      const metadataResponse = await googleApi(
        accessToken,
        '/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name,size,parents,sha256Checksum'
      );
      const file = await metadataResponse.json().catch(() => ({}));
      if (!metadataResponse.ok || !file.id || !(file.parents || []).includes(account.folder_id) || !file.name?.endsWith('.vlt')) {
        return send(res, 404, { error: 'Video non trovato nella cartella Vault di questo account.' });
      }
      const providerSize = Number(file.size || 0);
      if (file.sha256Checksum && /^[0-9a-f]{64}$/i.test(file.sha256Checksum)) {
        return send(res, 200, { data: { sha256: file.sha256Checksum.toLowerCase(), size: providerSize, source: 'google' } });
      }
      const contentResponse = await googleApi(
        accessToken,
        '/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media'
      );
      if (!contentResponse.ok || !contentResponse.body) {
        return send(res, contentResponse.status || 502, { error: 'Google Drive non ha consentito la lettura completa del video per il controllo.' });
      }
      const result = await hashReadableStream(contentResponse.body);
      if (!result.size || (providerSize && result.size !== providerSize)) {
        return send(res, 422, { error: 'La dimensione letta da Google Drive non coincide con i metadati del file.' });
      }
      return send(res, 200, { data: { ...result, source: 'stream' } });
    }

    if (action === 'list') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const accessToken = await getGoogleAccessToken(admin, account);
      const files = await listGoogleFiles(accessToken, account.folder_id);
      return send(res, 200, { data: files.map(file => ({
        id: file.id,
        name: file.name,
        size: Number(file.size || 0),
        created_at: file.createdTime || file.modifiedTime || new Date().toISOString(),
        mime: 'video/mp4',
        encrypted: file.name?.endsWith('.vlt'),
      })) });
    }

    if (action === 'startUpload') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const name = getDriveName(req.body.name);
      const size = Number(req.body.size);
      if (!name || !name.endsWith('.vlt') || !Number.isSafeInteger(size) || size <= 0) {
        return send(res, 400, { error: 'Dati del video cifrato non validi.' });
      }
      const accessToken = await getGoogleAccessToken(admin, account);
      const metadata = {
        name,
        mimeType: 'application/octet-stream',
        parents: [account.folder_id],
        appProperties: { vaultApp: 'Vault', vaultEncrypted: 'true' },
      };
      const response = await googleApi(accessToken, '/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,createdTime,mimeType', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'application/octet-stream',
          'X-Upload-Content-Length': String(size),
        },
        body: JSON.stringify(metadata),
      });
      if (!response.ok) return send(res, response.status, { error: 'Google Drive non ha accettato il caricamento. Riprova.' });
      const uploadUrl = response.headers.get('location');
      if (!uploadUrl || !uploadUrl.startsWith('https://www.googleapis.com/upload/drive/')) {
        return send(res, 502, { error: 'Google Drive non ha restituito una sessione di caricamento valida.' });
      }
      return send(res, 200, { uploadUrl });
    }

    if (action === 'verify') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const fileId = String(req.body.fileId || '');
      if (!fileId || fileId.includes('/')) return send(res, 400, { error: 'File Google Drive non valido.' });
      const accessToken = await getGoogleAccessToken(admin, account);
      const response = await googleApi(accessToken, '/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name,size,createdTime,parents');
      const file = await response.json().catch(() => ({}));
      if (!response.ok || !file.id) return send(res, 404, { error: 'Non riesco a verificare il video su Google Drive.' });
      // Verifica proprietà e cartella prima di qualsiasi azione che possa eliminare un file.
      if (!(file.parents || []).includes(account.folder_id) || !file.name?.endsWith('.vlt')) {
        return send(res, 403, { error: 'Il file non appartiene alla cartella Vault prevista.' });
      }
      const expectedSize = Number(req.body.expectedSize || 0);
      if (expectedSize && Number(file.size || 0) !== expectedSize) {
        const deleteResponse = await googleApi(accessToken, '/drive/v3/files/' + encodeURIComponent(fileId), { method: 'DELETE' });
        if (!deleteResponse.ok && deleteResponse.status !== 204) {
          return send(res, 502, { error: 'La verifica dimensionale non è riuscita e Google non ha confermato la rimozione del file incompleto.' });
        }
        return send(res, 422, { error: 'La verifica dimensionale del video su Google Drive non è riuscita. Il file incompleto è stato rimosso.' });
      }
      return send(res, 200, { data: { id: file.id, name: file.name, size: Number(file.size || 0), created_at: file.createdTime } });
    }

    if (action === 'rename') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const fileId = String(req.body.fileId || '');
      const name = getDriveName(req.body.name);
      if (!fileId || fileId.includes('/') || !name.endsWith('.vlt')) return send(res, 400, { error: 'Nuovo nome del video non valido.' });
      const accessToken = await getGoogleAccessToken(admin, account);
      const check = await googleApi(accessToken, '/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,parents');
      const existing = await check.json().catch(() => ({}));
      if (!check.ok || !(existing.parents || []).includes(account.folder_id)) return send(res, 404, { error: 'Video non trovato nella cartella Vault di questo account.' });
      const response = await googleApi(accessToken, '/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) return send(res, 502, { error: 'Non riesco a rinominare il video su Google Drive.' });
      return send(res, 200, { data: result });
    }

    if (action === 'delete') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      const fileId = String(req.body.fileId || '');
      if (!fileId || fileId.includes('/')) return send(res, 400, { error: 'Video Google Drive non valido.' });
      const accessToken = await getGoogleAccessToken(admin, account);
      const check = await googleApi(accessToken, '/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,parents');
      const existing = await check.json().catch(() => ({}));
      if (!check.ok || !(existing.parents || []).includes(account.folder_id)) return send(res, 404, { error: 'Video non trovato nella cartella Vault di questo account.' });
      const response = await googleApi(accessToken, '/drive/v3/files/' + encodeURIComponent(fileId), { method: 'DELETE' });
      if (!response.ok && response.status !== 204) return send(res, 502, { error: 'Non riesco a eliminare il video da Google Drive.' });
      return send(res, 200, { data: { deleted: true } });
    }

    if (action === 'disconnect') {
      const account = await getGoogleAccount(admin, user.id, req.body.accountId);
      let revokeResult = null;
      try {
        const refreshToken = decryptRefreshToken(account.refresh_token_enc);
        revokeResult = await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: refreshToken }),
        });
      } catch (revokeError) {
        console.warn('[Vault Google Drive] revoke failed during disconnect:', revokeError.message);
      }
      const { error } = await admin.from('vault_google_accounts').delete().eq('id', account.id).eq('user_id', user.id);
      if (error) throw new Error('Non riesco a scollegare questo account Google: ' + error.message);
      return send(res, 200, { data: { disconnected: true, revokeAttempted: Boolean(revokeResult) } });
    }

    return send(res, 400, { error: 'Operazione Google Drive non riconosciuta.' });
  } catch (error) {
    console.error('[Vault Google Drive]', error);
    return send(res, error?.status || 400, { error: error?.message || 'Operazione Google Drive non riuscita.' });
  }
}
