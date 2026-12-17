import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient } from '@supabase/supabase-js';
import { LockKeyhole, ShieldCheck, ShieldAlert, UploadCloud, Film, Share2, Trash2, LogOut, Eye, EyeOff, Copy, Check, X, Play, Clock3, HardDrive, LoaderCircle, KeyRound, Mail, ArrowUpRight, ArrowLeft, AlertCircle, Pencil, Maximize2, Download, UserRound, Activity, Smartphone, Settings, RefreshCw, Sparkles, Monitor } from 'lucide-react';
import './styles.css';
import { encryptVideo, decryptVideo, decryptVideoFromRange, isVlt2Header } from '../lib/video-crypto.js';
import { putBlobWithProgress } from '../lib/b2-upload.js';
import { createVaultKeyCheck, verifyVaultKeyCheck, vaultKeyCheckPath } from '../lib/vault-key-check.js';
import { getShareCountdown } from '../lib/share-view.js';
import { createDecryptedVideoCache } from '../lib/decrypted-video-cache.js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabase = createClient(supabaseUrl, supabaseKey);
const BUCKET = 'vault-videos';
const OWNER_USER_ID = '14aba9cc-9f20-4a36-a3b0-c71fec78e0a0';
async function b2Request(session, payload) {
  if (!session?.access_token) throw new Error('Sessione non valida: accedi di nuovo.');
  const response = await fetch('/api/storage', { method: 'POST', headers: { Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || 'Operazione Backblaze non riuscita (HTTP ' + response.status + ').');
    error.status = response.status;
    throw error;
  }
  return result;
}
async function b2ListAll(session) {
  const all = [];
  let continuationToken = null;
  do {
    const result = await b2Request(session, {
      action: 'list',
      ...(continuationToken ? { continuationToken } : {}),
    });
    all.push(...(result.data || []));
    continuationToken = result.nextContinuationToken || null;
  } while (continuationToken);
  return all;
}
async function b2DownloadRequest(session, path, range) {
  if (!session?.access_token) throw new Error('Sessione non valida: accedi di nuovo.');
  const response = await fetch('/api/storage', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + session.access_token,
      'Content-Type': 'application/json',
      ...(range ? { Range: range } : {}),
    },
    body: JSON.stringify({ action: 'download', path }),
    cache: 'no-store',
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || 'Download Backblaze non riuscito (HTTP ' + response.status + ').');
  }
  return response;
}
async function b2Download(session, path) {
  const response = await b2DownloadRequest(session, path);
  return response.blob();
}
async function b2DownloadReader(session, path) {
  const readRange = async (start, end) => {
    const response = await b2DownloadRequest(session, path, 'bytes=' + start + '-' + end);
    if (response.status !== 206) throw new Error('Backblaze non ha restituito l’intervallo richiesto.');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== end - start + 1) throw new Error('Il blocco scaricato da Backblaze è incompleto.');
    return bytes;
  };
  const readAll = async () => {
    const response = await b2DownloadRequest(session, path);
    return response.blob();
  };
  return { readRange, readAll };
}
async function verifyB2Upload(session, path, expectedSize) {
  try {
    const verified = await b2Request(session, { action: 'verify', path, expectedSize });
    return Number(verified.data?.size) === expectedSize;
  } catch (error) {
    // A missing object or a wrong-sized object is safe to retry: the API
    // returns 404 for missing objects and removes wrong-sized objects with 422.
    if (error?.status === 404 || error?.status === 422) return false;
    throw error;
  }
}

async function b2Upload(session, path, blob, options = {}) {
  let stage = 'preparazione del caricamento';
  const startedAt = Date.now();
  const maxAttempts = 2;
  let lastProgress = 0;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Safari may report a failed PUT even after B2 has stored the complete
      // object. Check the object before asking for another signed URL.
      if (attempt > 1) {
        stage = 'verifica di un eventuale caricamento già completato';
        if (await verifyB2Upload(session, path, blob.size)) {
          options.onProgress?.({ loaded: blob.size, total: blob.size, percent: 100, attempt, maxAttempts, recovered: true });
          return;
        }
      }

      try {
        stage = 'preparazione del caricamento';
        const signed = await b2Request(session, { action: 'uploadUrl', path, size: blob.size });
        stage = 'trasferimento dei byte';
        await putBlobWithProgress(signed.url, blob, {
          onProgress: progress => {
            lastProgress = progress.percent;
            options.onProgress?.({ ...progress, attempt, maxAttempts });
          },
        });

        stage = 'verifica remota del file';
        const verified = await b2Request(session, { action: 'verify', path, expectedSize: blob.size });
        if (Number(verified.data?.size) !== blob.size) {
          throw new Error('La dimensione verificata non coincide con quella caricata.');
        }
        options.onProgress?.({ loaded: blob.size, total: blob.size, percent: 100, attempt, maxAttempts });
        return;
      } catch (error) {
        const retryable = Boolean(error?.isNetworkError) || Number(error?.status) >= 500;
        const uploadWasInterrupted = stage === 'trasferimento dei byte';

        if (uploadWasInterrupted) {
          stage = 'verifica dopo un’interruzione del trasferimento';
          try {
            if (await verifyB2Upload(session, path, blob.size)) {
              options.onProgress?.({ loaded: blob.size, total: blob.size, percent: 100, attempt, maxAttempts, recovered: true });
              return;
            }
          } catch (verificationError) {
            if (attempt >= maxAttempts || !(verificationError?.isNetworkError || Number(verificationError?.status) >= 500)) {
              throw new Error((error?.message || 'Trasferimento non completato.') + ' Verifica Backblaze non riuscita: ' + (verificationError?.message || 'errore sconosciuto'));
            }
          }
        }

        if (attempt < maxAttempts && retryable) continue;
        throw error;
      }
    }

    throw new Error('Caricamento non completato dopo i tentativi disponibili.');
  } catch (error) {
    console.error('[Vault B2 upload]', {
      stage,
      durationMs: Date.now() - startedAt,
      progressPercent: lastProgress,
      errorName: error?.name || 'Error',
      errorStatus: Number(error?.status) || null,
      networkError: Boolean(error?.isNetworkError),
      message: error?.message || 'Errore non specificato',
    });
    if (error?.isNetworkError) {
      throw new Error('Backblaze (trasferimento dei byte): connessione interrotta o richiesta bloccata dal browser. Il file è stato ricontrollato sul server prima di interrompere la procedura. Se ricapita, verifica le regole CORS S3 per PUT e Content-Type.');
    }
    throw new Error('Backblaze (' + stage + '): ' + (error?.message || 'errore non specificato'));
  }
}
async function b2Delete(session,paths){ if(paths?.length) await b2Request(session,{action:'delete',paths}); }
async function b2DeleteShareCopies(session, paths) {
  if (!paths?.length) return;
  await b2Delete(session, paths);
  const { error } = await supabase.storage.from(BUCKET).remove(paths);
  if (error) throw new Error('Non riesco a rimuovere anche le eventuali vecchie copie su Supabase: ' + error.message);
}
async function b2Move(session,from,to){ await b2Request(session,{action:'move',from,to}); }
async function b2Copy(session,from,to){ await b2Request(session,{action:'copy',from,to}); }

async function googleRequest(session, payload) {
  if (!session?.access_token) throw new Error('Sessione Vault non valida.');
  const response = await fetch('/api/google-drive', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + session.access_token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Operazione Google Drive non riuscita.');
  return result;
}

async function googleDownload(session, accountId, fileId, size) {
  const totalSize = Number(size || 0);
  const chunkSize = 8 * 1024 * 1024;
  const query = new URLSearchParams({ action: 'download', accountId, fileId });
  const downloadChunk = async (start, end, useRange) => {
    const headers = { Authorization: 'Bearer ' + session.access_token };
    if (useRange) headers.Range = 'bytes=' + start + '-' + end;
    const response = await fetch('/api/google-drive?' + query.toString(), {
      headers,
      cache: 'no-store',
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || 'Download da Google Drive non riuscito.');
    }
    if (useRange && response.status !== 206) {
      throw new Error('Google Drive non ha restituito una parte valida del video. Riprova.');
    }
    const blob = await response.blob();
    const expected = end - start + 1;
    if (useRange && blob.size !== expected) {
      throw new Error('Il download parziale da Google Drive è incompleto.');
    }
    return blob;
  };

  if (!Number.isSafeInteger(totalSize) || totalSize <= 0 || totalSize <= chunkSize) {
    return downloadChunk(0, Math.max(0, totalSize - 1), false);
  }

  const chunks = new Array(Math.ceil(totalSize / chunkSize));
  const concurrency = 4;
  for (let first = 0; first < chunks.length; first += concurrency) {
    const batch = [];
    for (let index = first; index < Math.min(chunks.length, first + concurrency); index++) {
      const start = index * chunkSize;
      const end = Math.min(totalSize - 1, start + chunkSize - 1);
      batch.push(downloadChunk(start, end, true).then(blob => { chunks[index] = blob; }));
    }
    await Promise.all(batch);
  }
  return new Blob(chunks, { type: 'application/octet-stream' });
}

async function googleDownloadReader(session, accountId, fileId) {
  const created = await googleRequest(session, { action: 'createDownloadTicket', accountId, fileId });
  if (!created.ticket || !Number.isSafeInteger(Number(created.size)) || Number(created.size) <= 0) {
    throw new Error('Google Drive non ha preparato una sessione di download valida.');
  }
  const endpoint = '/api/google-drive?action=download';
  const fetchData = async (range) => {
    const headers = { 'X-Vault-Download-Ticket': created.ticket };
    if (range) headers.Range = 'bytes=' + range.start + '-' + range.end;
    const response = await fetch(endpoint, { headers, cache: 'no-store' });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || 'Download da Google Drive non riuscito.');
    }
    if (range && response.status !== 206) {
      throw new Error('Google Drive non ha restituito l’intervallo richiesto.');
    }
    if (!range) return response.blob();
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== range.end - range.start + 1) {
      throw new Error('Il blocco scaricato da Google Drive è incompleto.');
    }
    return bytes;
  };
  return {
    size: Number(created.size),
    readRange: (start, end) => fetchData({ start, end }),
    readAll: () => fetchData(null),
  };
}

async function googleUpload(session, accountId, name, encryptedBlob) {
  let started;
  try {
    started = await googleRequest(session, {
      action: 'startUpload', accountId, name, size: encryptedBlob.size,
    });
  } catch (error) {
    throw new Error('Avvio della sessione Google Drive non riuscito: ' + (error?.message || 'errore di rete'));
  }
  if (!started.uploadUrl) throw new Error('Google Drive non ha preparato il caricamento.');
  const chunkSize = 4 * 1024 * 1024; // Multiplo di 256 KB; blocchi più piccoli sono più gestibili su Safari/iOS.
  let offset = 0;
  let uploaded = null;

  const probeUpload = async () => {
    let response;
    try {
      response = await fetch(started.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Range': 'bytes */' + encryptedBlob.size },
        body: new Blob([]),
      });
    } catch (error) {
      throw new Error('Controllo dello stato della sessione Google Drive non riuscito: ' + (error?.message || 'errore di rete'));
    }
    if (response.status === 200 || response.status === 201) {
      return { nextOffset: encryptedBlob.size, uploaded: await response.json().catch(() => ({})) };
    }
    if (response.status !== 308) {
      throw new Error('Non riesco a riprendere il caricamento su Google Drive.');
    }
    const range = response.headers.get('Range') || '';
    const match = range.match(/^bytes=0-([0-9]+)$/);
    return { nextOffset: match ? Number(match[1]) + 1 : 0, uploaded: null };
  };

  while (offset < encryptedBlob.size) {
    const end = Math.min(encryptedBlob.size, offset + chunkSize) - 1;
    const chunk = encryptedBlob.slice(offset, end + 1);
    let response;
    try {
      response = await fetch(started.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Range': 'bytes ' + offset + '-' + end + '/' + encryptedBlob.size,
        },
        body: chunk,
      });
    } catch (networkError) {
      let progress;
      try {
        progress = await probeUpload();
      } catch (probeError) {
        throw new Error(
          'Connessione durante il trasferimento verso Google Drive non riuscita: ' +
          (networkError?.message || 'errore di rete') +
          '. Anche il controllo del caricamento è fallito: ' +
          (probeError?.message || 'errore di verifica')
        );
      }
      if (progress.uploaded) {
        uploaded = progress.uploaded;
        offset = encryptedBlob.size;
        break;
      }
      if (progress.nextOffset === offset) {
        throw new Error('Connessione interrotta durante il caricamento su Google Drive. Puoi riprovare senza ricifrare il video.');
      }
      offset = progress.nextOffset;
      continue;
    }

    if (response.status === 200 || response.status === 201) {
      uploaded = await response.json().catch(() => ({}));
      offset = encryptedBlob.size;
      break;
    }
    if (response.status !== 308) {
      const progress = await probeUpload().catch(() => null);
      if (progress?.uploaded) {
        uploaded = progress.uploaded;
        offset = encryptedBlob.size;
        break;
      }
      throw new Error('Caricamento su Google Drive non riuscito (HTTP ' + response.status + '). Riprova.');
    }

    const range = response.headers.get('Range') || '';
    const match = range.match(/^bytes=0-([0-9]+)$/);
    if (match) {
      offset = Number(match[1]) + 1;
    } else {
      const progress = await probeUpload();
      if (progress.uploaded) {
        uploaded = progress.uploaded;
        offset = encryptedBlob.size;
      } else if (progress.nextOffset > offset) {
        offset = progress.nextOffset;
      } else {
        throw new Error('Google Drive non ha confermato i dati caricati. Riprova.');
      }
    }
  }

  if (!uploaded?.id) {
    const progress = await probeUpload();
    uploaded = progress.uploaded;
  }
  if (!uploaded?.id) throw new Error('Google Drive non ha confermato il completamento del caricamento.');

  let verified;
  try {
    verified = await googleRequest(session, {
      action: 'verify', accountId, fileId: uploaded.id, expectedSize: encryptedBlob.size,
    });
  } catch (error) {
    throw new Error('Google Drive ha ricevuto il video, ma Vault non è riuscito a verificarlo tramite il server: ' + (error?.message || 'errore di rete'));
  }
  return verified.data;
}

function getDisplayName(name) {
  return name.replace(/^[0-9a-f-]{30,}-/i, '').replace(/\.vlt$/i, '');
}

function isOpaqueVaultName(name) {
  const fileName = String(name || '').split('/').pop();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.vlt$/i.test(fileName);
}

function createOpaqueVideoStorageName() {
  return crypto.randomUUID() + '.vlt';
}

function UsageBar({ segments, totalBytes, label }) {
  const total = Number(totalBytes || 0);
  const segmentTotal = segments.reduce((sum, segment) => sum + Math.max(0, Number(segment.bytes) || 0), 0);
  const denominator = Math.max(total, segmentTotal);
  return (
    <div className="usage-bar" role="img" aria-label={label}>
      {denominator > 0 && segments.filter(segment => Number(segment.bytes) > 0).map(segment => (
        <span
          key={segment.label}
          className={'usage-segment ' + segment.className}
          style={{ width: Math.max(0, Number(segment.bytes)) / denominator * 100 + '%' }}
          title={segment.label}
        />
      ))}
    </div>
  );
}

function metadataStoragePath(userId, storagePath) {
  if (typeof storagePath === 'string' && storagePath.startsWith('google:')) {
    const [, accountId, fileId] = storagePath.split(':');
    return userId + '/_google/' + accountId + '/' + fileId;
  }
  return storagePath;
}

async function sealVideoMetadata(metadata, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(metadata));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  return bytesToBase64(new Uint8Array([...iv, ...new Uint8Array(cipher)]));
}

async function openVideoMetadata(value, key) {
  try {
    const packed = base64ToBytes(value || '');
    if (packed.length < 29) return null;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0, 12) }, key, packed.slice(12));
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    if (typeof parsed.name !== 'string' || typeof parsed.mime !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function saveEncryptedVideoMetadata(userId, storagePath, metadata, key) {
  const encryptedMetadata = await sealVideoMetadata(metadata, key);
  const { error } = await supabase.from('vault_video_meta').upsert({
    user_id: userId,
    storage_path: storagePath,
    encrypted_metadata: encryptedMetadata,
  }, { onConflict: 'user_id,storage_path' });
  if (error) throw new Error('Metadati cifrati non salvati: ' + error.message);
}

async function updateEncryptedVideoMetadata(userId, storagePath, key, fallbackMetadata, updateMetadata) {
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { data: row, error: readError } = await supabase
      .from('vault_video_meta')
      .select('encrypted_metadata')
      .eq('user_id', userId)
      .eq('storage_path', storagePath)
      .maybeSingle();
    if (readError) throw new Error('Non riesco a leggere i metadati cifrati: ' + readError.message);

    let currentMetadata = fallbackMetadata;
    const rowExists = Boolean(row);
    const previousCiphertext = row?.encrypted_metadata ?? null;
    if (rowExists) {
      if (typeof previousCiphertext !== 'string' || !previousCiphertext) {
        throw new Error('Esiste una riga di metadati senza contenuto cifrato. Non la sovrascrivo automaticamente.');
      }
      currentMetadata = await openVideoMetadata(previousCiphertext, key);
      if (!currentMetadata) {
        throw new Error('I metadati cifrati non sono leggibili con la chiave attuale. Non li sovrascrivo per evitare di perdere il titolo originale.');
      }
    }

    const nextMetadata = await updateMetadata({ ...currentMetadata });
    if (!nextMetadata || typeof nextMetadata.name !== 'string' || typeof nextMetadata.mime !== 'string') {
      throw new Error('Aggiornamento metadati non valido.');
    }
    const encryptedMetadata = await sealVideoMetadata(nextMetadata, key);

    if (rowExists) {
      const { data: updatedRow, error: updateError } = await supabase
        .from('vault_video_meta')
        .update({ encrypted_metadata: encryptedMetadata })
        .eq('user_id', userId)
        .eq('storage_path', storagePath)
        .eq('encrypted_metadata', previousCiphertext)
        .select('storage_path')
        .maybeSingle();
      if (updateError) throw new Error('Metadati cifrati non aggiornati: ' + updateError.message);
      if (updatedRow) return nextMetadata;
    } else {
      const { data: insertedRow, error: insertError } = await supabase
        .from('vault_video_meta')
        .insert({
          user_id: userId,
          storage_path: storagePath,
          encrypted_metadata: encryptedMetadata,
        })
        .select('storage_path')
        .maybeSingle();
      if (!insertError && insertedRow) return nextMetadata;
      if (insertError && insertError.code !== '23505') {
        throw new Error('Metadati cifrati non salvati: ' + insertError.message);
      }
    }
  }
  throw new Error('I metadati sono stati modificati contemporaneamente su un altro dispositivo. Aggiorna la libreria e riprova.');
}

async function loadEncryptedVideoMetadata(userId, paths, key) {
  if (!paths.length) return new Map();
  const result = new Map();
  for (let offset = 0; offset < paths.length; offset += 100) {
    const batch = paths.slice(offset, offset + 100);
    const { data, error } = await supabase.from('vault_video_meta')
      .select('storage_path,encrypted_metadata')
      .eq('user_id', userId)
      .in('storage_path', batch);
    if (error) throw new Error('Non riesco a leggere i metadati cifrati: ' + error.message);
    const opened = await Promise.all((data || []).map(async row => ({
      path: row.storage_path,
      metadata: await openVideoMetadata(row.encrypted_metadata, key),
    })));
    for (const row of opened) {
      if (row.metadata) result.set(row.path, row.metadata);
    }
  }
  return result;
}

function getOriginalVideoMime(name) {
  const match = name.replace(/\.vlt$/i, '').match(/\.([a-z0-9]+)$/i);
  const ext = match ? match[1].toLowerCase() : '';
  const types = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', mpeg: 'video/mpeg', mpg: 'video/mpeg', '3gp': 'video/3gpp' };
  return types[ext] || 'video/mp4';
}

async function deriveVaultKey(passphrase, userId) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new TextEncoder().encode('VAULT-v1:' + userId), iterations: 310000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

async function readVaultKeyVerifier(userId) {
  const storagePath = vaultKeyCheckPath(userId);
  const { data, error } = await supabase.from('vault_video_meta')
    .select('encrypted_metadata')
    .eq('user_id', userId)
    .eq('storage_path', storagePath)
    .maybeSingle();
  if (error) throw new Error('Non riesco a leggere il verificatore della frase segreta: ' + error.message);
  return data?.encrypted_metadata || null;
}

async function saveVaultKeyVerifier(userId, key) {
  const storagePath = vaultKeyCheckPath(userId);
  const encryptedMetadata = await createVaultKeyCheck(key, userId);
  const { error } = await supabase.from('vault_video_meta').upsert({
    user_id: userId,
    storage_path: storagePath,
    encrypted_metadata: encryptedMetadata,
  }, { onConflict: 'user_id,storage_path' });
  if (error) throw new Error('Non riesco a salvare il verificatore della frase segreta: ' + error.message);
}

async function verifyVaultKeyWithExistingMetadata(userId, key) {
  const { data, error } = await supabase.from('vault_video_meta')
    .select('encrypted_metadata')
    .eq('user_id', userId)
    .not('encrypted_metadata', 'is', null)
    .neq('storage_path', vaultKeyCheckPath(userId))
    .order('updated_at', { ascending: false })
    .limit(8);
  if (error) throw new Error('Non riesco a verificare i metadati cifrati: ' + error.message);
  const records = data || [];
  for (const row of records) {
    if (await openVideoMetadata(row.encrypted_metadata, key)) {
      return { hasRecords: true, verified: true };
    }
  }
  return { hasRecords: records.length > 0, verified: false };
}


function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function createVideoPoster(blob) {
  return new Promise(resolve => {
    const video = document.createElement('video');
    const objectUrl = URL.createObjectURL(blob);
    let finished = false;
    const timeout = window.setTimeout(() => finish(''), 5000);
    function finish(result) {
      if (finished) return;
      finished = true;
      window.clearTimeout(timeout);
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(objectUrl);
      resolve(result);
    }
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.addEventListener('loadedmetadata', () => {
      if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth) {
        finish('');
        return;
      }
      try { video.currentTime = Math.min(0.2, video.duration / 3); }
      catch { finish(''); }
    }, { once: true });
    video.addEventListener('seeked', () => {
      try {
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 480 / video.videoWidth);
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) return finish('');
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL('image/jpeg', 0.68));
      } catch { finish(''); }
    }, { once: true });
    video.addEventListener('error', () => finish(''), { once: true });
    video.src = objectUrl;
    video.load();
  });
}

function isAppleVideoDevice() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod|Macintosh|Mac OS X/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function getDeviceLabel() {
  const ua = navigator.userAgent || '';
  const platform = /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    ? 'iPad'
    : /iPhone|iPod/.test(ua) ? 'iPhone'
    : /Android/.test(ua) ? 'Dispositivo Android'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'PC Windows'
    : /Linux/.test(ua) ? 'Computer Linux'
    : 'Questo dispositivo';
  const browser = /Edg\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return platform + ' · ' + browser;
}

function parseIncomingShare() {
  try {
    const raw = new URLSearchParams(window.location.hash.slice(1)).get('share');
    if (!raw) return null;
    const payload = JSON.parse(raw);
    const hasToken = typeof payload.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(payload.token);
    if (!payload.key || !payload.name || !payload.mime || base64ToBytes(payload.key).length !== 32) return null;
    if (hasToken) return { ...payload, isLegacy: false };
    const signedUrl = new URL(payload.url);
    const isSupabaseShare = signedUrl.origin === new URL(supabaseUrl).origin && signedUrl.pathname.includes('/storage/v1/object/sign/' + BUCKET + '/');
    const isBackblazeShare = signedUrl.hostname === 's3.eu-central-003.backblazeb2.com' && signedUrl.pathname.includes('/' + BUCKET + '/');
    if (!isSupabaseShare && !isBackblazeShare) return null;
    return { ...payload, isLegacy: true };
  } catch { return null; }
}

function IncomingSharePage({ share, loading, videoUrl, error, expiresAt, onExpire }) {
  const [now, setNow] = useState(() => Date.now());
  const expiry = getShareCountdown(expiresAt, now);
  const expiryHandled = useRef(false);

  useEffect(() => {
    if (expiry.permanent || expiry.expired) return undefined;
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [expiry.permanent, expiry.expired]);

  useEffect(() => {
    if (!expiry.expired) {
      expiryHandled.current = false;
      return;
    }
    if (!expiryHandled.current) {
      expiryHandled.current = true;
      onExpire?.();
    }
  }, [expiry.expired, onExpire]);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Video condiviso · Vault';
    return () => { document.title = previousTitle; };
  }, []);

  const expired = expiry.expired || Boolean(error && /scaduto|revocato/i.test(error));
  return (
    <main className="auth-page incoming-share-page public-share-page">
      <div className="auth-glow" />
      <div className="auth-top">
        <div className="brand"><div className="brand-icon"><img src="/vault-logo.svg" alt=""/></div><span>VAULT</span></div>
        <span className="top-note"><ShieldCheck size={14}/> Solo visualizzazione</span>
      </div>
      <section className="auth-layout public-share-layout">
        <article className="auth-card incoming-share-card public-share-card">
          <div className="card-lock"><Film size={22}/></div>
          <div className="section-kicker">VIDEO CONDIVISO</div>
          <h2>{share.name || 'Video condiviso'}</h2>
          <p className="card-sub">Questo collegamento consente di visualizzare esclusivamente il video condiviso. Non dà accesso alla libreria privata di Vault.</p>

          <div className={'public-share-timer' + (expired ? ' is-expired' : '')}>
            <div className="public-share-timer-label"><Clock3 size={15}/>{expiry.permanent ? 'LINK PERMANENTE' : expired ? 'LINK SCADUTO' : 'TEMPO RIMANENTE'}</div>
            <strong>{expiry.permanent ? 'Fino alla revoca' : expired ? '00:00:00' : expiry.label}</strong>
            <span>{expiry.permanent ? 'Il proprietario può revocare il link in qualsiasi momento.' : expired ? 'Questo video non è più disponibile tramite il collegamento.' : ''}</span>
          </div>

          {loading && (
            <div className="incoming-share-status"><LoaderCircle className="spin" size={17}/> Verifica del link e preparazione del video…</div>
          )}
          {error && !expired && (
            <div className="public-share-error" role="alert"><AlertCircle size={16}/><span>{error}</span></div>
          )}
          {expired && (
            <div className="public-share-error" role="status"><LockKeyhole size={16}/><span>Link scaduto o non più disponibile. Chiedi al proprietario di Vault un nuovo collegamento.</span></div>
          )}
          {videoUrl && !loading && !expired && (
            <div className="recipient-video-wrap">
              <video
                src={videoUrl}
                controls
                playsInline
                controlsList="nodownload noplaybackrate"
                disablePictureInPicture
                disableRemotePlayback
                onContextMenu={event => event.preventDefault()}
                aria-label={'Video condiviso: ' + (share.name || 'contenuto video')}
              />
              <div className="vault-watermark">VAULT · VIDEO CONDIVISO</div>
            </div>
          )}
          <div className="public-share-footer">
            <ShieldCheck size={14}/>
            <span>Accesso limitato a questo singolo contenuto. Nessuna funzione di caricamento, modifica, eliminazione o consultazione degli altri video è disponibile in questa pagina.</span>
          </div>
          <div className="capture-warning">La visualizzazione è protetta dal link personale; nessun sistema web può impedire completamente registrazioni dello schermo o riprese esterne.</div>
        </article>
      </section>
      <footer className="page-foot">VAULT <span>·</span> CONDIVISIONE PRIVATA</footer>
    </main>
  );
}

function App() {
  const [session, setSession] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const toastTimerRef = useRef(null);
  const [videos, setVideos] = useState([]);
  const [storageQuota, setStorageQuota] = useState(null);
  const [googleDriveQuota, setGoogleDriveQuota] = useState(null);
  const [googleAccounts, setGoogleAccounts] = useState([]);
  const [storageDestination, setStorageDestination] = useState('backblaze');
  const [uploadDestinationOpen, setUploadDestinationOpen] = useState(false);
  const [googleDriveError, setGoogleDriveError] = useState('');
  const [googleConnectBusy, setGoogleConnectBusy] = useState(false);
  const [googleDisconnectId, setGoogleDisconnectId] = useState('');
  const [loadingVideos, setLoadingVideos] = useState(false);
  const [activeSection, setActiveSection] = useState('gallery');
  const [dataUpdatedAt, setDataUpdatedAt] = useState(null);
  const [loadedVaultKey, setLoadedVaultKey] = useState(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashActionId, setTrashActionId] = useState('');
  const [trashBulkProgress, setTrashBulkProgress] = useState('');
  const [integrityChecking, setIntegrityChecking] = useState(false);
  const [integrityProgress, setIntegrityProgress] = useState('');
  const [integrityResults, setIntegrityResults] = useState([]);
  const [integrityRunAt, setIntegrityRunAt] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [progressName, setProgressName] = useState('');
  const [shareItem, setShareItem] = useState(null);
  const [shareUrl, setShareUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const [search, setSearch] = useState('');
  const [vaultKey, setVaultKey] = useState(null);
  const [vaultPassphrase, setVaultPassphrase] = useState('');
  const [showVaultPassphrase, setShowVaultPassphrase] = useState(false);
  const [showNewVaultPassphrase, setShowNewVaultPassphrase] = useState(false);
  const [showNewVaultPassphraseConfirm, setShowNewVaultPassphraseConfirm] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsHubOpen, setSettingsHubOpen] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);
  const [currentVaultPassphrase, setCurrentVaultPassphrase] = useState('');
  const [newVaultPassphrase, setNewVaultPassphrase] = useState('');
  const [newVaultPassphraseConfirm, setNewVaultPassphraseConfirm] = useState('');
  const [rotationBusy, setRotationBusy] = useState(false);
  const [rotationProgress, setRotationProgress] = useState('');
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewName, setPreviewName] = useState('');
  const [renameItem, setRenameItem] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [openingVideoId, setOpeningVideoId] = useState(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareStage, setShareStage] = useState('');
  const [shareProgress, setShareProgress] = useState(null);
  const [shareDuration, setShareDuration] = useState('3600');
  const [copyFile, setCopyFile] = useState(null);
  const [incomingShare] = useState(() => parseIncomingShare());
  const [incomingShareLoading, setIncomingShareLoading] = useState(false);
  const [incomingShareVideoUrl, setIncomingShareVideoUrl] = useState('');
  const [incomingShareFile, setIncomingShareFile] = useState(null);
  const [incomingShareError, setIncomingShareError] = useState('');
  const [incomingShareExpiresAt, setIncomingShareExpiresAt] = useState(() => incomingShare?.expiresAt ?? null);
  const handleIncomingShareExpire = useCallback(() => {
    setIncomingShareVideoUrl(current => { if (current) URL.revokeObjectURL(current); return ''; });
    setIncomingShareFile(null);
  }, []);
  const [thumbnails, setThumbnails] = useState({});
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountName, setAccountName] = useState(session?.user?.user_metadata?.display_name || '');
  const [accountEmail, setAccountEmail] = useState('');
  const [currentAccountPassword, setCurrentAccountPassword] = useState('');
  const [newAccountPassword, setNewAccountPassword] = useState('');
  const [confirmAccountPassword, setConfirmAccountPassword] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [securityLoading, setSecurityLoading] = useState(false);
  const [activity, setActivity] = useState([]);
  const [shares, setShares] = useState([]);
  const [notificationsEnabled, setNotificationsEnabled] = useState(() => typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const notifiedShareIds = useRef(new Set());
  const videoElementRef = useRef(null);
  const uploadInputRef = useRef(null);
  const uploadDestinationRef = useRef('backblaze');
  const decryptedVideoCache = useMemo(() => createDecryptedVideoCache(), []);

  function getDecryptedCacheItemKey(item) {
    return [item?.provider || 'backblaze', item?.path || item?.fileId || item?.id || '', Number(item?.size || 0)].join(':');
  }

  function getCachedDecryptedVideo(item) {
    if (!session?.user?.id || !vaultKey || !item) return null;
    return decryptedVideoCache.get({
      ownerId: session.user.id,
      itemKey: getDecryptedCacheItemKey(item),
      vaultKey,
    });
  }

  function rememberDecryptedVideo(item, blob) {
    if (!session?.user?.id || !vaultKey || !item || !blob) return;
    decryptedVideoCache.remember({
      ownerId: session.user.id,
      itemKey: getDecryptedCacheItemKey(item),
      vaultKey,
      blob,
    });
  }

  useEffect(() => {
    const clock = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(clock);
  }, []);

  useEffect(() => {
    decryptedVideoCache.clear();
  }, [session?.user?.id, vaultKey, decryptedVideoCache]);

  useEffect(() => () => decryptedVideoCache.clear(), [decryptedVideoCache]);

  useEffect(() => {
    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/vault-sw.js', { scope: '/' }).catch(error => {
        console.warn('Service worker Vault non disponibile:', error);
      });
    }
  }, []);

  useEffect(() => {
    if (!error && !message) return;
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setError('');
      setMessage('');
      toastTimerRef.current = null;
    }, 6500);
    return () => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, [error, message]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const driveStatus = params.get('drive');
    const driveError = params.get('drive_error');
    if (driveStatus === 'connected') {
      setMessage('Account Google Drive collegato. Ora puoi sceglierlo come destinazione dei nuovi video.');
    }
    if (driveError) setError(driveError);
    if (driveStatus || driveError) {
      window.history.replaceState({}, '', window.location.pathname + window.location.hash);
    }
  }, []);

  useEffect(() => {
    if (incomingShare) {
      setAuthReady(true);
      return undefined;
    }
    let active = true;
    supabase.auth.getSession().then(async ({ data }) => {
      const nextSession = data.session;
      if (nextSession && nextSession.user?.id !== OWNER_USER_ID) {
        await supabase.auth.signOut({ scope: 'local' });
        if (active) {
          setSession(null);
          setError('Accesso riservato al proprietario di Vault.');
        }
      } else if (active) {
        setSession(nextSession);
      }
      if (active) setAuthReady(true);
    }).catch(() => {
      if (active) {
        setSession(null);
        setAuthReady(true);
        setError('Non riesco a verificare la sessione. Accedi nuovamente.');
      }
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (nextSession && nextSession.user?.id !== OWNER_USER_ID) {
        setSession(null);
        setError('Accesso riservato al proprietario di Vault.');
        window.setTimeout(() => supabase.auth.signOut({ scope: 'local' }).catch(() => {}), 0);
      } else {
        setSession(nextSession);
      }
    });
    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, [incomingShare]);

  useEffect(() => {
    if (!incomingShare) return undefined;
    let active = true;
    let objectUrl = '';
    (async () => {
      setIncomingShareLoading(true);
      setIncomingShareError('');
      try {
        const response = incomingShare.token
          ? await fetch('/api/storage', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'downloadShare', token: incomingShare.token }),
              cache: 'no-store',
            })
          : await fetch(incomingShare.url, { cache: 'no-store' });
        if (!response.ok) {
          if ([400, 401, 403, 404, 410].includes(response.status)) throw new Error('Questo link è scaduto, è stato revocato o il video non è più disponibile.');
          throw new Error('Non riesco a preparare il video condiviso. Riprova tra poco.');
        }

        // For current token links, the API provides the authoritative expiry
        // read from Supabase. The fragment is only a display fallback.
        const serverExpiry = incomingShare.token ? response.headers.get('X-Vault-Share-Expires-At') : null;
        const confirmedExpiry = serverExpiry !== null
          ? (serverExpiry || null)
          : (incomingShare.expiresAt ?? null);
        if (active) setIncomingShareExpiresAt(confirmedExpiry);
        if (confirmedExpiry && (!Number.isFinite(Date.parse(confirmedExpiry)) || Date.parse(confirmedExpiry) <= Date.now())) {
          throw new Error('Questo link è scaduto o non è più disponibile.');
        }

        const encrypted = await response.blob();
        const key = await crypto.subtle.importKey('raw', base64ToBytes(incomingShare.key), { name: 'AES-GCM' }, false, ['decrypt']);
        const decrypted = await decryptVideo(encrypted, key, incomingShare.mime);
        if (confirmedExpiry && Date.parse(confirmedExpiry) <= Date.now()) {
          throw new Error('Il tempo di validità del link è terminato.');
        }
        const file = new File([decrypted], incomingShare.name, { type: incomingShare.mime });
        objectUrl = URL.createObjectURL(decrypted);
        if (active) {
          setIncomingShareFile(file);
          setIncomingShareVideoUrl(objectUrl);
        } else {
          URL.revokeObjectURL(objectUrl);
        }
      } catch (e) {
        if (active) setIncomingShareError(e.message || 'Link non valido o video non disponibile.');
      } finally {
        if (active) setIncomingShareLoading(false);
      }
    })();
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [incomingShare]);
  const loadVideos = useCallback(async () => {
    if (!session?.user?.id || !vaultKey) return;
    setLoadingVideos(true);
    setError('');
    let entries = [];
    try {
      entries = await b2ListAll(session);
    } catch (listError) {
      setError('Non riesco a caricare i video da Backblaze: ' + listError.message);
    }
    const metadataPaths = [
      ...entries.map(item => item.path || (session.user.id + '/' + item.name)),
    ];
    const b2Items = entries.map(item => {
      const path = item.path || (session.user.id + '/' + item.name);
      return {
        ...item,
        id: 'b2-' + item.id,
        path,
        provider: 'backblaze',
        providerLabel: 'Backblaze B2',
        encrypted: item.name.endsWith('.vlt'),
        displayName: getDisplayName(item.name),
        size: item.metadata?.size || 0,
        mime: item.name.endsWith('.vlt') ? getOriginalVideoMime(item.name) : (item.metadata?.mimetype || ''),
      };
    });

    let driveRows = [];
    let connectedAccounts = [];
    let driveQuotaResult = null;
    try {
      const accountsResult = await googleRequest(session, { action: 'accounts' });
      connectedAccounts = accountsResult.data || [];
      setGoogleDriveError('');
      const accountResults = await Promise.all(connectedAccounts.map(async account => {
        const [listOutcome, quotaOutcome] = await Promise.allSettled([
          googleRequest(session, { action: 'list', accountId: account.id }),
          googleRequest(session, { action: 'quota', accountId: account.id }),
        ]);
        if (listOutcome.status === 'fulfilled') {
          const accountFiles = (listOutcome.value.data || [])
            .filter(file => file.name?.endsWith('.vlt'))
            .map(file => ({
              id: 'google-' + account.id + '-' + file.id,
              fileId: file.id,
              accountId: account.id,
              accountEmail: account.email,
              path: 'google:' + account.id + ':' + file.id,
              name: file.name,
              displayName: getDisplayName(file.name),
              size: Number(file.size || 0),
              created_at: file.created_at,
              mime: getOriginalVideoMime(file.name),
              encrypted: true,
              provider: 'google',
              providerLabel: 'Google Drive · ' + account.email,
            }));
          if (quotaOutcome.status === 'fulfilled') {
            account.quotaError = '';
            return { account, files: accountFiles, quota: quotaOutcome.value.data || null };
          }
          account.quotaError = quotaOutcome.reason?.message || 'Autorizzazione aggiuntiva necessaria per leggere lo spazio Drive.';
          return { account, files: accountFiles, quota: null };
        }
        account.status = 'error';
        account.error = listOutcome.reason?.message || 'Ricollega questo account Google.';
        setGoogleDriveError(account.error);
        account.quotaError = quotaOutcome.status === 'rejected' ? (quotaOutcome.reason?.message || '') : '';
        return { account, files: [], quota: null };
      }));
      for (const result of accountResults) {
        result.account.status = result.account.status === 'error' ? 'error' : 'connected';
        if (result.account.status === 'connected') result.account.error = '';
        driveRows.push(...result.files);
        if (result.quota) driveQuotaResult = result.quota;
      }
    } catch (driveError) {
      setGoogleDriveError(driveError.message || 'Google Drive non è momentaneamente disponibile.');
    }
    const allItems = [...b2Items, ...driveRows];
    const allMetadataPaths = allItems.map(item => metadataStoragePath(session.user.id, item.path));
    try {
      const metadataMap = await loadEncryptedVideoMetadata(session.user.id, allMetadataPaths, vaultKey);
      for (const item of allItems) {
        const metadata = metadataMap.get(metadataStoragePath(session.user.id, item.path));
        if (metadata) {
          item.displayName = metadata.name;
          item.mime = metadata.mime;
          item.encryptedMetadata = true;
          item.vaultMetadata = metadata;
          item.trashedAt = typeof metadata.trashedAt === 'string' ? metadata.trashedAt : null;
          item.integritySha256 = typeof metadata.integritySha256 === 'string' ? metadata.integritySha256 : '';
          item.integritySize = Number(metadata.integritySize || 0);
          item.integrityLastStatus = metadata.integrityLastStatus || 'pending';
          item.integrityLastCheckedAt = metadata.integrityLastCheckedAt || null;
        }
      }
    } catch (metadataError) {
      console.warn('Metadati cifrati non disponibili; uso i nomi legacy:', metadataError);
    }
    setGoogleAccounts(connectedAccounts);
    setGoogleDriveQuota(driveQuotaResult);
    setVideos(allItems);

    try {
      const quotaResult = await b2Request(session, { action: 'quota' });
      setStorageQuota(quotaResult.data || null);
    } catch (quotaError) {
      console.warn('Contatore spazio Vault non aggiornato:', quotaError);
      setStorageQuota(null);
    }
    setDataUpdatedAt(new Date().toISOString());
    setLoadedVaultKey(vaultKey);
    setLoadingVideos(false);
  }, [session, vaultKey]);

  useEffect(() => {
    if (session && vaultKey) loadVideos();
    else {
      setVideos([]);
      setStorageQuota(null);
      setGoogleAccounts([]);
      setGoogleDriveQuota(null);
      setGoogleDriveError('');
    }
  }, [session, vaultKey, loadVideos]);

  useEffect(() => {
    if (session?.user?.id) {
      setAccountName(session.user.user_metadata?.display_name || '');
      setAccountEmail(session.user.email || '');
      loadSecurityData();
    } else {
      setShares([]);
      setActivity([]);
    }
  }, [session?.user?.id]);

  async function handleAuth(event) {
    event.preventDefault();
    setError('');
    setMessage('');
    setAuthBusy(true);
    try {
      const { data: signInData, error: signError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (signError) throw signError;
      if (!signInData.user?.id || signInData.user.id !== OWNER_USER_ID) {
        await supabase.auth.signOut({ scope: 'local' });
        setSession(null);
        throw new Error('Accesso negato: questo account non è autorizzato a utilizzare Vault.');
      }
      setSession(signInData.session);
      setVaultPassphrase('');
      await logActivity(signInData.user.id, 'login', null, getDeviceLabel());
    } catch (e) {
      setError(e.message || 'Non è stato possibile completare l’accesso.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleReset() {
    if (!email.trim()) {
      setError('Inserisci prima la tua email.');
      return;
    }
    setError('');
    const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim());
    if (resetError) setError(resetError.message);
    else setMessage('Se l’indirizzo è registrato, riceverai un’email per reimpostare la password.');
  }

  async function unlockVaultWithPassphrase(passphrase, activeSession = session) {
    if (passphrase.length < 12) throw new Error('La frase segreta deve contenere almeno 12 caratteri.');
    if (!activeSession?.user?.id || activeSession.user.id !== OWNER_USER_ID) throw new Error('Sessione non autorizzata.');
    const userId = activeSession.user.id;
    const candidateKey = await deriveVaultKey(passphrase, userId);

    // Normal unlocks verify a tiny HMAC stored in Supabase. This avoids
    // downloading a complete encrypted video from B2 just to check the phrase.
    const storedVerifier = await readVaultKeyVerifier(userId);
    let verified = storedVerifier
      ? await verifyVaultKeyCheck(storedVerifier, candidateKey, userId)
      : false;

    // Upgrade existing Vault accounts without downloading a video whenever
    // an already-encrypted metadata record can validate the derived key.
    if (!verified) {
      const metadataCheck = await verifyVaultKeyWithExistingMetadata(userId, candidateKey);
      if (metadataCheck.verified) {
        verified = true;
      } else if (metadataCheck.hasRecords) {
        // Existing encrypted metadata is present but does not authenticate
        // with this key: treat it as a wrong phrase instead of spending B2
        // download bandwidth on another copy of the same authentication check.
        throw new DOMException('La frase segreta non corrisponde ai metadati cifrati.', 'OperationError');
      }
    }

    // One-time compatibility path for older accounts that have neither a
    // verifier nor encrypted metadata. It is intentionally not used again
    // after the verifier has been saved.
    if (!verified) {
      const entries = await b2ListAll(activeSession);
      const sample = entries.filter(item => item.name?.endsWith('.vlt'))
        .sort((a, b) => (a.metadata?.size || 0) - (b.metadata?.size || 0))[0];
      if (sample) {
        const samplePath = sample.path || (userId + '/' + sample.name);
        const encryptedSample = await b2Download(activeSession, samplePath);
        await decryptVideo(encryptedSample, candidateKey, getOriginalVideoMime(sample.name));
        verified = true;
      } else {
        const accountsResult = await googleRequest(activeSession, { action: 'accounts' });
        const accounts = accountsResult.data || [];
        let googleSample = null;
        for (const account of accounts) {
          const listed = await googleRequest(activeSession, { action: 'list', accountId: account.id });
          const candidates = (listed.data || []).filter(file => file.name?.endsWith('.vlt'))
            .map(file => ({ ...file, accountId: account.id }))
            .sort((a, b) => Number(a.size || 0) - Number(b.size || 0));
          if (candidates.length && (!googleSample || Number(candidates[0].size || 0) < Number(googleSample.size || 0))) googleSample = candidates[0];
        }
        if (googleSample) {
          const encryptedSample = await googleDownload(activeSession, googleSample.accountId, googleSample.id, googleSample.size);
          await decryptVideo(encryptedSample, candidateKey, getOriginalVideoMime(googleSample.name));
          verified = true;
        } else if (storedVerifier) {
          // Never replace an existing verifier when it rejects the candidate key.
          // Otherwise an incorrect phrase could silently take over an empty vault.
          throw new DOMException('Il verificatore della frase segreta non è valido.', 'OperationError');
        } else {
          // A genuinely new, empty vault has no existing ciphertext to authenticate.
          verified = true;
        }
      }
    }

    // Repair a missing or stale verifier. Failure to save it must not prevent
    // access after another independent check has already succeeded.
    if (!storedVerifier || !await verifyVaultKeyCheck(storedVerifier, candidateKey, userId)) {
      try {
        await saveVaultKeyVerifier(userId, candidateKey);
      } catch (verifierError) {
        console.warn('Verificatore frase segreta non aggiornato:', verifierError);
      }
    }

    setVaultKey(candidateKey);
    setVaultPassphrase('');
    await logActivity(userId, 'vault_unlocked', null, 'Cassaforte sbloccata da questo dispositivo');
  }
  async function unlockVault(event) {
    event.preventDefault();
    setUnlockBusy(true);
    setError('');
    try {
      await unlockVaultWithPassphrase(vaultPassphrase, session);
    } catch (unlockError) {
      setVaultPassphrase('');
      setError(unlockError?.name === 'OperationError'
        ? 'Frase segreta errata. Inseriscila nuovamente per sbloccare Vault.'
        : (unlockError.message || 'Non riesco a verificare la frase segreta. Controlla la connessione e riprova.'));
    } finally {
      setUnlockBusy(false);
    }
  }

  async function changeVaultPassphrase(event) {
    event.preventDefault();
    if (integrityChecking || trashActionId || !vaultKey || !session?.user?.id) return;
    if (!currentVaultPassphrase) { setError('Inserisci la frase segreta attuale.'); return; }
    const enteredOldKey = await deriveVaultKey(currentVaultPassphrase, session.user.id);
    const [enteredOldRaw, activeRaw] = await Promise.all([crypto.subtle.exportKey('raw', enteredOldKey), crypto.subtle.exportKey('raw', vaultKey)]);
    const enteredBytes = new Uint8Array(enteredOldRaw); const activeBytes = new Uint8Array(activeRaw);
    if (enteredBytes.some((byte, index) => byte !== activeBytes[index])) { setError('La frase segreta attuale non è corretta.'); return; }
    if (newVaultPassphrase.length < 12) { setError('La nuova frase deve contenere almeno 12 caratteri.'); return; }
    if (newVaultPassphrase !== newVaultPassphraseConfirm) { setError('Le due nuove frasi non coincidono.'); return; }
    if (newVaultPassphrase === currentVaultPassphrase) { setError('Scegli una frase diversa da quella attuale.'); return; }
    if (!window.confirm('Vault creerà nuove copie cifrate su ciascuno spazio, verificherà i file e solo dopo eliminerà gli originali. I link temporanei attivi verranno revocati. Tieni aperta la pagina fino al termine. Vuoi continuare?')) return;

    setRotationBusy(true);
    setRotationProgress('Preparazione della nuova chiave…');
    setError('');
    const stagedItems = [];
    let replacementStarted = false;
    let pendingNewKey = null;
    try {
      setRotationProgress('Revoca dei link temporanei…');
      const { data: activeShares, error: activeSharesError } = await supabase
        .from('vault_shares')
        .select('id,storage_path')
        .eq('user_id', session.user.id)
        .is('revoked_at', null);
      if (activeSharesError) throw new Error('Non riesco a controllare i link temporanei: ' + activeSharesError.message);
      if (activeShares?.length) {
        const revokedAt = new Date().toISOString();
        const { error: markSharesError } = await supabase.from('vault_shares').update({ revoked_at: revokedAt }).in('id', activeShares.map(share => share.id));
        if (markSharesError) throw new Error('Non riesco a disabilitare i link prima di modificare la frase segreta: ' + markSharesError.message);
        try { await b2DeleteShareCopies(session, activeShares.map(share => share.storage_path)); }
        catch (cleanupError) { console.warn('Link disabilitati; pulizia delle copie da completare:', cleanupError.message); }
      }

      const newKey = await deriveVaultKey(newVaultPassphrase, session.user.id);
      pendingNewKey = newKey;
      const allItems = [];
      const b2Entries = await b2ListAll(session);
      for (const item of b2Entries) {
        allItems.push({
          provider: 'backblaze',
          name: item.name,
          path: item.path || (session.user.id + '/' + item.name),
          displayName: getDisplayName(item.name),
          mime: item.name.endsWith('.vlt') ? getOriginalVideoMime(item.name) : (item.metadata?.mimetype || 'video/mp4'),
          encrypted: item.name.endsWith('.vlt'),
          size: Number(item.metadata?.size || 0),
        });
      }

      const accountsResult = await googleRequest(session, { action: 'accounts' });
      const accounts = accountsResult.data || [];
      for (const account of accounts) {
        const listResult = await googleRequest(session, { action: 'list', accountId: account.id });
        for (const item of (listResult.data || []).filter(file => file.name?.endsWith('.vlt'))) {
          allItems.push({
            provider: 'google',
            accountId: account.id,
            fileId: item.id,
            name: item.name,
            path: 'google:' + account.id + ':' + item.id,
            displayName: getDisplayName(item.name),
            mime: getOriginalVideoMime(item.name),
            encrypted: true,
            size: Number(item.size || 0),
          });
        }
      }

      const passphraseMetadata = await loadEncryptedVideoMetadata(
        session.user.id,
        allItems.map(item => metadataStoragePath(session.user.id, item.path)),
        vaultKey
      );
      for (const item of allItems) {
        const metadata = passphraseMetadata.get(metadataStoragePath(session.user.id, item.path));
        if (metadata) {
          item.displayName = metadata.name;
          item.mime = metadata.mime;
          item.vaultMetadata = metadata;
        }
      }

      if (!allItems.length) {
        await saveVaultKeyVerifier(session.user.id, newKey);
        setVaultKey(newKey);
        setCurrentVaultPassphrase('');
        setSettingsOpen(false);
        await logActivity(session.user.id, 'vault_passphrase_changed', null, 'Frase segreta aggiornata: link temporanei revocati');
        await loadSecurityData();
        setMessage('Frase segreta aggiornata. La cassaforte era vuota.');
      } else {
        for (let index = 0; index < allItems.length; index++) {
          const item = allItems[index];
          setRotationProgress('Cifratura e verifica ' + (index + 1) + ' di ' + allItems.length + ': ' + item.displayName);
          const data = item.provider === 'google'
            ? await googleDownload(session, item.accountId, item.fileId, item.size)
            : await b2Download(session, item.path);
          const plain = item.encrypted ? await decryptVideo(data, vaultKey, item.mime) : data;
          const encrypted = await encryptVideo(plain, newKey);
          await decryptVideo(encrypted, newKey, item.mime);
          const newName = crypto.randomUUID() + '.vlt';

          if (item.provider === 'google') {
            const saved = await googleUpload(session, item.accountId, newName, encrypted);
            const newMetadataPath = 'google:' + item.accountId + ':' + saved.id;
            await saveEncryptedVideoMetadata(session.user.id, metadataStoragePath(session.user.id, newMetadataPath), {
              ...(item.vaultMetadata || {}),
              name: item.displayName,
              mime: item.mime,
              integritySha256: null,
              integritySize: null,
              integrityLastCheckedAt: null,
              integrityLastStatus: 'pending',
            }, newKey);
            stagedItems.push({ provider: 'google', accountId: item.accountId, fileId: saved.id, metadataPath: metadataStoragePath(session.user.id, newMetadataPath) });
            const savedCopy = await googleDownload(session, item.accountId, saved.id, saved.size);
            await decryptVideo(savedCopy, newKey, item.mime);
          } else {
            const newPath = session.user.id + '/Vault/' + newName;
            await b2Upload(session, newPath, encrypted);
            await saveEncryptedVideoMetadata(session.user.id, newPath, {
              ...(item.vaultMetadata || {}),
              name: item.displayName,
              mime: item.mime,
              integritySha256: null,
              integritySize: null,
              integrityLastCheckedAt: null,
              integrityLastStatus: 'pending',
            }, newKey);
            stagedItems.push({ provider: 'backblaze', path: newPath, metadataPath: newPath });
            const savedCopy = await b2Download(session, newPath);
            await decryptVideo(savedCopy, newKey, item.mime);
          }
        }

        // Persist the verifier for the new key before replacing any originals.
        // If a later cleanup step fails, the newly activated key remains unlockable.
        await saveVaultKeyVerifier(session.user.id, newKey);
        setRotationProgress('Tutti i nuovi video sono verificati. Sostituzione degli originali…');
        replacementStarted = true;
        const oldB2Paths = allItems.filter(item => item.provider === 'backblaze').map(item => item.path);
        if (oldB2Paths.length) await b2Delete(session, oldB2Paths);
        if (oldB2Paths.length) await supabase.from('vault_video_meta').delete().eq('user_id', session.user.id).in('storage_path', oldB2Paths);
        for (const account of accounts) {
          const oldGoogleIds = allItems
            .filter(item => item.provider === 'google' && item.accountId === account.id)
            .map(item => item.fileId);
          for (const fileId of oldGoogleIds) {
            await googleRequest(session, { action: 'delete', accountId: account.id, fileId });
          }
          const oldGooglePaths = allItems.filter(item => item.provider === 'google' && item.accountId === account.id).map(item => metadataStoragePath(session.user.id, item.path));
          if (oldGooglePaths.length) await supabase.from('vault_video_meta').delete().eq('user_id', session.user.id).in('storage_path', oldGooglePaths);
        }
        setVaultKey(newKey);
        setSettingsOpen(false);
        await logActivity(session.user.id, 'vault_passphrase_changed', null, 'Frase segreta aggiornata: tutti i video cifrati su Backblaze e Google Drive sono stati verificati e ricifrati; link temporanei revocati');
        await loadSecurityData();
        setMessage('Frase segreta aggiornata. Tutti i video sono stati ricifrati e verificati nei rispettivi spazi.');
      }
      setCurrentVaultPassphrase('');
      setNewVaultPassphrase('');
      setNewVaultPassphraseConfirm('');
      setVaultPassphrase('');
    } catch (e) {
      if (!replacementStarted && stagedItems.length) {
        for (const item of stagedItems) {
          try {
            if (item.provider === 'google') {
              await googleRequest(session, { action: 'delete', accountId: item.accountId, fileId: item.fileId });
              if (item.metadataPath) await supabase.from('vault_video_meta').delete().eq('user_id', session.user.id).eq('storage_path', item.metadataPath);
            } else {
              await b2Delete(session, [item.path]);
              if (item.metadataPath) await supabase.from('vault_video_meta').delete().eq('user_id', session.user.id).eq('storage_path', item.metadataPath);
            }
          } catch (cleanupError) {
            console.error('Pulizia della copia temporanea non riuscita:', cleanupError);
          }
        }
      }
      if (replacementStarted && pendingNewKey) {
        // Tutte le nuove copie sono state verificate prima di iniziare a rimuovere gli originali.
        // Attivare la nuova chiave mantiene accessibile l'archivio anche se una vecchia copia non è stata eliminata.
        setVaultKey(pendingNewKey);
        setSettingsOpen(false);
        setNewVaultPassphrase('');
        setNewVaultPassphraseConfirm('');
        setVaultPassphrase('');
        setMessage('La nuova frase segreta è attiva e tutte le nuove copie sono state verificate. Alcune vecchie copie potrebbero essere ancora presenti: controlla lo spazio e la libreria.');
      }
      const recoveryNote = replacementStarted
        ? ' La nuova frase è attiva sulle copie verificate; controlla se sono rimaste vecchie copie da eliminare.'
        : ' I video originali sono stati mantenuti.';
      setError('Modifica della frase non completata: ' + (e.message || 'errore sconosciuto') + recoveryNote);
    } finally {
      setRotationBusy(false);
      setRotationProgress('');
      await loadVideos();
    }
  }

  async function handleLogout() {
    if (integrityChecking) {
      setMessage('Attendi il termine del controllo di integrità prima di uscire.');
      return;
    }
    if (!window.confirm('Vuoi davvero uscire dal tuo account Vault?')) return;
    decryptedVideoCache.clear();
    setVaultKey(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(''); setPreviewName('');
    await supabase.auth.signOut({ scope: 'local' });
    setShareItem(null);
    setShareUrl('');
  }


  async function connectGoogleDrive() {
    if (integrityChecking) {
      setMessage('Attendi il termine del controllo di integrità prima di collegare Google Drive.');
      return;
    }
    if (!session?.user?.id || googleConnectBusy) return;
    setGoogleConnectBusy(true);
    setGoogleDriveError('');
    try {
      const result = await googleRequest(session, { action: 'connect' });
      if (!result.url) throw new Error('Google non ha restituito il link di autorizzazione.');
      window.location.assign(result.url);
    } catch (connectError) {
      setGoogleDriveError(connectError.message || 'Non riesco ad avviare il collegamento Google.');
      setGoogleConnectBusy(false);
    }
  }

  async function disconnectGoogleDrive(account) {
    if (integrityChecking) {
      setMessage('Attendi il termine del controllo di integrità prima di modificare gli account cloud.');
      return;
    }
    if (!account?.id || googleDisconnectId) return;
    const confirmed = window.confirm(
      'Vuoi scollegare ' + account.email + ' da Vault? I video resteranno nel suo Google Drive, ma non saranno più visibili in Vault finché non ricollegherai lo stesso account.'
    );
    if (!confirmed) return;
    setGoogleDisconnectId(account.id);
    setGoogleDriveError('');
    try {
      await googleRequest(session, { action: 'disconnect', accountId: account.id });
      setGoogleAccounts(current => current.filter(row => row.id !== account.id));
      if (storageDestination === 'google:' + account.id) setStorageDestination('backblaze');
      setMessage('Account Google scollegato. I file originali sono rimasti nel Google Drive.');
      await loadVideos();
    } catch (disconnectError) {
      setGoogleDriveError(disconnectError.message || 'Non riesco a scollegare l’account Google.');
    } finally {
      setGoogleDisconnectId('');
    }
  }

  function openUploadDestination() {
    if (integrityChecking || trashActionId) return;
    setError('');
    setUploadDestinationOpen(true);
  }

  function chooseUploadDestination(destination) {
    if (integrityChecking || trashActionId) {
      setError('Attendi il termine dell’operazione in corso.');
      return;
    }
    if (destination.startsWith('google:')) {
      const accountId = destination.slice('google:'.length);
      const account = googleAccounts.find(row => row.id === accountId);
      if (!account || account.status === 'error') {
        setError('Questo account Google non è disponibile. Controlla il collegamento nelle impostazioni di archiviazione.');
        return;
      }
    }
    uploadDestinationRef.current = destination;
    setStorageDestination(destination);
    setUploadDestinationOpen(false);
    // Aprire il selettore nello stesso gesto dell'utente è necessario su Safari/iOS.
    uploadInputRef.current?.click();
  }

  async function handleUpload(event) {
    const selected = Array.from(event.target.files || []);
    event.target.value = '';
    if (!selected.length || !session?.user?.id) return;
    if (integrityChecking || trashActionId) {
      setError('Attendi il termine dell’operazione in corso prima di caricare o modificare i video.');
      return;
    }
    const invalid = selected.find(file => !file.type.startsWith('video/'));
    if (invalid) {
      setError('Puoi caricare soltanto file video.');
      return;
    }
    if (!vaultKey) { setError('Sblocca prima la cassaforte con la tua frase segreta.'); return; }
    const selectedDestination = uploadDestinationRef.current || storageDestination;
    const isGoogleDestination = selectedDestination.startsWith('google:');
    const googleAccountId = isGoogleDestination ? selectedDestination.slice('google:'.length) : '';
    const googleAccount = isGoogleDestination ? googleAccounts.find(account => account.id === googleAccountId) : null;
    if (isGoogleDestination && !googleAccount) {
      setError('Seleziona un account Google Drive collegato e disponibile.');
      return;
    }
    if (isGoogleDestination && googleAccount.status === 'error') {
      setError('Questo account Google deve essere ricollegato prima di poter caricare video.');
      return;
    }

    setUploading(true);
    setError('');
    setMessage('');
    const uploadedDriveItems = [];
    const failures = [];
    const metadataWarnings = [];
    const recoveryWarnings = [];
    let completed = 0;
    let nextIndex = 0;
    // VLT2 cifra il file in blocchi con concorrenza limitata. Manteniamo comunque
    // un upload alla volta per evitare picchi di memoria sui dispositivi mobili.
    const concurrency = 1;

    async function uploadOne(file, index) {
      const storedName = createOpaqueVideoStorageName();
      const path = session.user.id + '/Vault/' + storedName;
      let encrypted = null;
      try {
        try {
          encrypted = await encryptVideo(file, vaultKey);
        } catch (readError) {
          throw new Error('Lettura e cifratura sul dispositivo: ' + (readError?.message || 'errore durante la lettura del video'));
        }
        if (isGoogleDestination) {
          const saved = await googleUpload(session, googleAccountId, storedName, encrypted);
          const drivePath = 'google:' + googleAccountId + ':' + saved.id;
          // Da questo momento il file è già stato confermato da Google Drive:
          // non classificare come fallito l'upload se fallisce un'operazione secondaria.
          uploadedDriveItems.push({
            id: 'google-' + googleAccountId + '-' + saved.id,
            fileId: saved.id,
            accountId: googleAccountId,
            accountEmail: googleAccount.email,
            path: drivePath,
            name: saved.name || storedName,
            displayName: file.name || getDisplayName(saved.name || storedName),
            size: Number(saved.size || encrypted.size),
            created_at: saved.created_at || new Date().toISOString(),
            mime: file.type || getOriginalVideoMime(storedName),
            encrypted: true,
            provider: 'google',
            providerLabel: 'Google Drive · ' + googleAccount.email,
          });
          try {
            await saveEncryptedVideoMetadata(session.user.id, metadataStoragePath(session.user.id, drivePath), {
              name: file.name,
              mime: file.type || getOriginalVideoMime(file.name),
            }, vaultKey);
          } catch (metadataError) {
            console.warn('Video salvato su Google Drive, ma metadati non salvati:', metadataError);
            metadataWarnings.push(file.name + ': video salvato, ma nome e dettagli non sincronizzati (' + (metadataError.message || 'errore metadati') + ')');
          }
          try {
            await logActivity(session.user.id, 'video_uploaded', null, 'Video cifrato sul dispositivo e salvato su Google Drive · ' + googleAccount.email);
          } catch (activityError) {
            console.warn('Video salvato su Google Drive, ma registro attività non aggiornato:', activityError);
          }
        } else {
          await b2Upload(session, path, encrypted);
          // Il caricamento è confermato da Backblaze: metadati e registro attività
          // sono operazioni accessorie e non devono trasformarlo in un falso fallimento.
          try {
            await saveEncryptedVideoMetadata(session.user.id, path, {
              name: file.name,
              mime: file.type || getOriginalVideoMime(file.name),
            }, vaultKey);
          } catch (metadataError) {
            console.warn('Video salvato su Backblaze, ma metadati non salvati:', metadataError);
            metadataWarnings.push(file.name + ': video salvato, ma nome e dettagli non sincronizzati (' + (metadataError.message || 'errore metadati') + ')');
          }
          try {
            await logActivity(session.user.id, 'video_uploaded', null, 'Video cifrato sul dispositivo e salvato su Backblaze B2');
          } catch (activityError) {
            console.warn('Video salvato su Backblaze, ma registro attività non aggiornato:', activityError);
          }
        }
      } catch (uploadError) {
        let recoveredFromDrive = false;
        let recoveryError = null;

        // Se la connessione si interrompe dopo che Drive ha ricevuto tutti i byte,
        // la risposta del browser può andare persa. Cerchiamo il nome UUID univoco
        // nella cartella Vault prima di dichiarare il file non caricato.
        if (isGoogleDestination && encrypted) {
          try {
            const listed = await googleRequest(session, { action: 'list', accountId: googleAccountId });
            const matchingFile = (listed.data || []).find(file =>
              file.name === storedName &&
              (!Number(file.size || 0) || Number(file.size) === encrypted.size)
            );
            if (matchingFile) {
              const drivePath = 'google:' + googleAccountId + ':' + matchingFile.id;
              uploadedDriveItems.push({
                id: 'google-' + googleAccountId + '-' + matchingFile.id,
                fileId: matchingFile.id,
                accountId: googleAccountId,
                accountEmail: googleAccount.email,
                path: drivePath,
                name: matchingFile.name || storedName,
                displayName: file.name || getDisplayName(matchingFile.name || storedName),
                size: Number(matchingFile.size || encrypted.size),
                created_at: matchingFile.created_at || new Date().toISOString(),
                mime: file.type || getOriginalVideoMime(file.name),
                encrypted: true,
                provider: 'google',
                providerLabel: 'Google Drive · ' + googleAccount.email,
              });
              try {
                await saveEncryptedVideoMetadata(session.user.id, metadataStoragePath(session.user.id, drivePath), {
                  name: file.name,
                  mime: file.type || getOriginalVideoMime(file.name),
                }, vaultKey);
              } catch (metadataError) {
                metadataWarnings.push(file.name + ': ' + (metadataError.message || 'metadati non sincronizzati'));
              }
              await logActivity(session.user.id, 'video_uploaded', null, 'Video cifrato salvato su Google Drive e recuperato dopo una risposta di rete interrotta · ' + googleAccount.email);
              recoveryWarnings.push(file.name + ': Google Drive aveva già salvato il video; Vault ha recuperato la conferma.');
              recoveredFromDrive = true;
            }
          } catch (reconcileError) {
            recoveryError = reconcileError?.message || 'non è stato possibile verificare la cartella Drive';
          }
        }

        if (!recoveredFromDrive) {
          failures.push(
            file.name + ': ' + (uploadError.message || 'errore sconosciuto') +
            (recoveryError ? ' · verifica su Drive non riuscita: ' + recoveryError : '')
          );
        }
      } finally {
        completed++;
        setProgressName(completed + ' di ' + selected.length + ' completati · ' + file.name);
      }
    }

    async function worker() {
      while (true) {
        const index = nextIndex++;
        if (index >= selected.length) return;
        const file = selected[index];
        setProgressName('Preparazione ' + (index + 1) + ' di ' + selected.length + ' · ' + file.name);
        await uploadOne(file, index);
      }
    }

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    } finally {
      setUploading(false);
      setProgressName('');
      await loadVideos();
      if (uploadedDriveItems.length) {
        setVideos(current => {
          const byId = new Map(current.map(item => [item.id, item]));
          uploadedDriveItems.forEach(item => byId.set(item.id, item));
          return Array.from(byId.values());
        });
      }
    }

    const successfulUploads = selected.length - failures.length;
    const warnings = [...recoveryWarnings, ...metadataWarnings];
    if (failures.length) {
      setError('Caricamento terminato: ' + successfulUploads + ' di ' + selected.length + ' video salvati. Dettagli: ' + failures.slice(0, 3).join(' · '));
    } else {
      const successText = selected.length === 1
        ? 'Video caricato e cifrato correttamente.'
        : 'Tutti e ' + selected.length + ' video sono stati caricati e cifrati correttamente.';
      setMessage(warnings.length
        ? successText + ' Avvisi: ' + warnings.slice(0, 3).join(' · ')
        : successText);
    }
  }

  async function openEncryptedVideo(item) {
    if (!vaultKey || openingVideoId || integrityChecking || trashActionId) return;
    setOpeningVideoId(item.id);
    setError('');
    try {
      let decrypted = getCachedDecryptedVideo(item);
      if (!decrypted) {
        const encryptedSize = Number(item.size || 0);
        if (Number.isSafeInteger(encryptedSize) && encryptedSize > 8 * 1024 * 1024) {
          const reader = item.provider === 'google'
            ? await googleDownloadReader(session, item.accountId, item.fileId)
            : await b2DownloadReader(session, item.path);

          // Read the complete VLT2 header once. Reuse it inside the range
          // decryptor instead of making a second request for the same bytes.
          const header = await reader.readRange(0, 31);
          if (isVlt2Header(header)) {
            const readRange = (start, end) => (
              start === 0 && end === 31 ? Promise.resolve(header) : reader.readRange(start, end)
            );
            decrypted = await decryptVideoFromRange(
              item.provider === 'google' ? reader.size : encryptedSize,
              vaultKey,
              item.mime,
              readRange
            );
          } else {
            // VLT1 remains compatible with its original whole-file decrypt path.
            const encryptedBlob = await reader.readAll();
            decrypted = await decryptVideo(encryptedBlob, vaultKey, item.mime);
          }
        } else {
          const encryptedBlob = item.provider === 'google'
            ? await googleDownload(session, item.accountId, item.fileId, item.size)
            : await b2Download(session, item.path);
          if (!encryptedBlob || typeof encryptedBlob.arrayBuffer !== 'function') throw new Error('Lo spazio di archiviazione non ha restituito un file valido.');
          decrypted = await decryptVideo(encryptedBlob, vaultKey, item.mime);
        }
        rememberDecryptedVideo(item, decrypted);
      }

      if (!thumbnails[item.path]) {
        createVideoPoster(decrypted).then(poster => {
          if (poster) setThumbnails(current => ({ ...current, [item.path]: poster }));
        }).catch(() => {});
      }
      await logActivity(session.user.id, 'video_opened', null, 'Video aperto nella libreria privata');
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      const url = URL.createObjectURL(decrypted);
      setPreviewUrl(url);
      setPreviewName(item.displayName || getDisplayName(item.name));
    } catch (e) {
      const detail = e?.name === 'OperationError'
        ? 'La decifratura non è riuscita. Controlla di aver inserito la stessa frase segreta usata quando hai caricato il video.'
        : (e?.message || 'Errore sconosciuto durante l’apertura.');
      setError(detail);
    } finally {
      setOpeningVideoId(null);
    }
  }
  async function readMetadataForVideo(item) {
    const storagePath = metadataStoragePath(session.user.id, item.path);
    if (item.vaultMetadata) return item.vaultMetadata;
    const metadataMap = await loadEncryptedVideoMetadata(session.user.id, [storagePath], vaultKey);
    const existing = metadataMap.get(storagePath);
    if (existing) return existing;
    const { data: storedRow, error: rowError } = await supabase
      .from('vault_video_meta')
      .select('storage_path')
      .eq('user_id', session.user.id)
      .eq('storage_path', storagePath)
      .maybeSingle();
    if (rowError) throw new Error('Non riesco a controllare i metadati del video: ' + rowError.message);
    if (storedRow) {
      throw new Error('I metadati cifrati esistono ma non sono leggibili con la chiave attuale. Per sicurezza non li sovrascrivo.');
    }
    return {
      name: item.displayName || getDisplayName(item.name),
      mime: item.mime || getOriginalVideoMime(item.name),
    };
  }

  async function verifyVideoIntegrity(item) {
    const providerResult = item.provider === 'google'
      ? await googleRequest(session, { action: 'integrity', accountId: item.accountId, fileId: item.fileId })
      : await b2Request(session, { action: 'integrity', path: item.path });
    const actual = providerResult.data || {};
    if (!/^[0-9a-f]{64}$/i.test(actual.sha256 || '') || !Number.isSafeInteger(Number(actual.size)) || Number(actual.size) <= 0) {
      throw new Error('Il provider non ha restituito un checksum SHA-256 e una dimensione validi.');
    }

    const actualHash = actual.sha256.toLowerCase();
    const actualSize = Number(actual.size);
    const checkedAt = new Date().toISOString();
    let status = 'pending';
    let detail = '';

    const fallbackMetadata = {
      name: item.displayName || getDisplayName(item.name),
      mime: item.mime || getOriginalVideoMime(item.name),
    };
    const metadata = await updateEncryptedVideoMetadata(
      session.user.id,
      metadataStoragePath(session.user.id, item.path),
      vaultKey,
      fallbackMetadata,
      currentMetadata => {
        const previousHash = /^[0-9a-f]{64}$/i.test(currentMetadata.integritySha256 || '')
          ? currentMetadata.integritySha256.toLowerCase()
          : '';
        const previousSize = Number(currentMetadata.integritySize || 0);
        const nextMetadata = { ...currentMetadata, integrityLastCheckedAt: checkedAt };

        if (!previousHash) {
          status = 'baseline';
          detail = 'Prima impronta SHA-256 salvata. I prossimi controlli potranno confrontare il file con questo riferimento.';
          nextMetadata.integritySha256 = actualHash;
          nextMetadata.integritySize = actualSize;
        } else if (previousHash !== actualHash || (previousSize > 0 && previousSize !== actualSize)) {
          status = 'mismatch';
          detail = 'Il contenuto attuale non coincide con l’impronta salvata in precedenza. Nessuna copia è stata sostituita o eliminata.';
        } else {
          status = 'verified';
          detail = 'SHA-256 e dimensione coincidono con l’impronta salvata.';
        }
        nextMetadata.integrityLastStatus = status;
        return nextMetadata;
      }
    );

    return {
      result: {
        id: item.id,
        name: item.displayName || getDisplayName(item.name),
        provider: item.providerLabel,
        status,
        detail,
        checkedAt,
      },
      metadata,
    };
  }

  function beginRename(item) {
    if (integrityChecking || trashActionId) return;
    setRenameItem(item);
    setRenameValue((item.displayName || getDisplayName(item.name)).replace(/\.[^.]+$/, ''));
    setError('');
  }

  async function saveRename(event) {
    event.preventDefault();
    if (integrityChecking || trashActionId || !renameItem || !session?.user?.id) return;
    const clean = renameValue.trim().normalize('NFKC').replace(/[\/\\]/g, '-').replace(/[<>:"|?*]/g, '-').replace(/\s+/g, ' ').slice(0, 100);
    if (!clean) { setError('Inserisci un nome valido.'); return; }
    if (!renameItem.encrypted) { setError('Puoi rinominare solo i video cifrati.'); return; }
    const oldDisplay = renameItem.displayName || getDisplayName(renameItem.name);
    const extMatch = oldDisplay.match(/(\.[^.]+)$/);
    const extension = extMatch ? extMatch[1] : '';
    const newName = crypto.randomUUID() + '.vlt';
    const newPath = renameItem.provider === 'google' ? renameItem.path : session.user.id + '/Vault/' + newName;
    setRenameBusy(true); setError('');
    let currentMetadata;
    try {
      currentMetadata = await readMetadataForVideo(renameItem);
    } catch (metadataReadError) {
      setRenameBusy(false);
      setError(metadataReadError.message || 'Non riesco a leggere i metadati cifrati.');
      return;
    }
    try {
      if (renameItem.provider === 'google') {
        await googleRequest(session, { action: 'rename', accountId: renameItem.accountId, fileId: renameItem.fileId, name: newName });
      } else {
        await b2Move(session, renameItem.path, newPath);
      }
    } catch (moveError) {
      setRenameBusy(false);
      setError('Non sono riuscito a rinominare il video: ' + moveError.message);
      return;
    }
    setRenameBusy(false);
    try {
      await saveEncryptedVideoMetadata(session.user.id, metadataStoragePath(session.user.id, newPath), { ...currentMetadata, name: clean + extension, mime: renameItem.mime || 'video/mp4' }, vaultKey);
      if (renameItem.path !== newPath) {
        await supabase.from('vault_video_meta').delete().eq('user_id', session.user.id).eq('storage_path', metadataStoragePath(session.user.id, renameItem.path));
      }
    } catch (metadataError) {
      setError('Video rinominato, ma i metadati cifrati non sono stati aggiornati: ' + metadataError.message);
    }
    const { error: sharesMoveError } = await supabase.from('vault_shares').update({ original_path: newPath, file_name: clean + extension }).eq('user_id', session.user.id).eq('original_path', renameItem.path).is('revoked_at', null);
    if (sharesMoveError) setError('Video rinominato, ma non ho aggiornato il collegamento dei link già creati: ' + sharesMoveError.message);
    await logActivity(session.user.id, 'video_renamed', null, 'Video rinominato');
    setRenameItem(null); setRenameValue('');
    await loadVideos();
  }

  async function requestVideoFullscreen() {
    const video = videoElementRef.current;
    if (!video) return;
    try {
      if (video.requestFullscreen) await video.requestFullscreen();
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    } catch { setError('Schermo intero non disponibile in questo browser.'); }
  }

  function createShare(item) {
    setError('');
    setShareItem(item);
    setShareUrl('');
    setCopied(false);
    setCopyFile(null);
    setShareBusy(false);
    setShareStage('');
    setShareProgress(null);
    setShareDuration('3600');
  }

  async function createShareLink(expiresInSeconds = null) {
    if (integrityChecking || trashActionId || !shareItem || !session?.user?.id) return;
    setShareBusy(true);
    setError('');
    setShareStage('Preparazione della condivisione…');
    setShareProgress(null);
    let sharePath = '';
    let shareRecordId = '';
    try {
      const shareId = crypto.randomUUID();
      sharePath = session.user.id + '/shares/' + shareId + '/video.vlt';
      const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
      const shareToken = bytesToBase64(tokenBytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      const tokenDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(shareToken)));
      const tokenHash = Array.from(tokenDigest, byte => byte.toString(16).padStart(2, '0')).join('');
      setShareStage('Lettura del video originale…');
      let sourceBlob = null;
      let plainVideo = getCachedDecryptedVideo(shareItem);
      if (!plainVideo) {
        sourceBlob = shareItem.provider === 'google'
          ? await googleDownload(session, shareItem.accountId, shareItem.fileId, shareItem.size)
          : await b2Download(session, shareItem.path);
        plainVideo = sourceBlob;
        if (shareItem.encrypted) {
          if (!vaultKey) throw new Error('Sblocca nuovamente Vault per creare il link.');
          setShareStage('Decifratura locale del video…');
          plainVideo = await decryptVideo(sourceBlob, vaultKey, shareItem.mime || 'video/mp4');
          rememberDecryptedVideo(shareItem, plainVideo);
        }
      }
      const shareKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
      setShareStage('Creazione della copia cifrata indipendente…');
      const encryptedShareCopy = await encryptVideo(plainVideo, shareKey);
      // Release references to the original and plaintext blobs before uploading
      // the independent encrypted copy, reducing peak memory pressure on iOS.
      sourceBlob = null;
      plainVideo = null;
      setShareStage('Caricamento della copia cifrata su Backblaze…');
      await b2Upload(session, sharePath, encryptedShareCopy, {
        onProgress: progress => {
          setShareProgress(progress.percent);
          setShareStage(progress.attempt > 1
            ? 'Nuovo tentativo di caricamento (' + progress.attempt + '/' + progress.maxAttempts + ')…'
            : 'Caricamento della copia cifrata su Backblaze…');
        },
      });
      setShareStage('Copia caricata e verificata. Creazione del link…');
      const expiresAt = expiresInSeconds ? new Date(Date.now() + expiresInSeconds * 1000).toISOString() : null;
      const { data: shareRecord, error: recordError } = await supabase.from('vault_shares').insert({
        user_id: session.user.id, original_path: shareItem.path, storage_path: sharePath,
        file_name: 'Video cifrato', expires_at: expiresAt, token_hash: tokenHash,
      }).select('id').single();
      if (recordError) throw recordError;
      shareRecordId = shareRecord?.id || '';
      const rawShareKey = await crypto.subtle.exportKey('raw', shareKey);
      const payload = {
        token: shareToken,
        key: bytesToBase64(new Uint8Array(rawShareKey)),
        mime: shareItem.mime || 'video/mp4',
        name: shareItem.displayName || getDisplayName(shareItem.name),
        expiresAt,
      };
      const url = window.location.origin + window.location.pathname + '#share=' + encodeURIComponent(JSON.stringify(payload));
      setShareUrl(url);
      await logActivity(session.user.id, 'share_created', null, expiresAt
        ? 'Creato link temporaneo con chiave indipendente per un solo video'
        : 'Creato link permanente con chiave indipendente per un solo video');
      await loadSecurityData();
      await loadVideos();
    } catch (e) {
      if (shareRecordId) await supabase.from('vault_shares').delete().eq('id', shareRecordId).eq('user_id', session.user.id);
      if (sharePath) await b2Delete(session, [sharePath]);
      setError('Non sono riuscito a creare il link: ' + (e.message || 'errore sconosciuto'));
    } finally {
      setShareBusy(false);
      setShareStage('');
      setShareProgress(null);
    }
  }

  async function prepareCopy() {
    if (integrityChecking || trashActionId || !shareItem) return;
    setShareBusy(true);
    setError('');
    try {
      let content = getCachedDecryptedVideo(shareItem);
      if (!content) {
        const data = shareItem.provider === 'google'
          ? await googleDownload(session, shareItem.accountId, shareItem.fileId, shareItem.size)
          : await b2Download(session, shareItem.path);
        content = shareItem.encrypted ? await decryptVideo(data, vaultKey, shareItem.mime) : data;
        if (shareItem.encrypted) rememberDecryptedVideo(shareItem, content);
      }
      const filename = shareItem.displayName || getDisplayName(shareItem.name);
      setCopyFile(new File([content], filename, { type: shareItem.mime || content.type || 'video/mp4' }));
    } catch (e) {
      setError('Non sono riuscito a preparare la copia: ' + (e.message || 'errore sconosciuto'));
    } finally {
      setShareBusy(false);
    }
  }

  async function shareFileToDevice(file) {
    if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
      await navigator.share({ files: [file], title: file.name });
      return;
    }
    const url = URL.createObjectURL(file);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = file.name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function sendPreparedCopy() {
    if (!copyFile) return;
    try {
      await shareFileToDevice(copyFile);
    } catch (e) {
      if (e.name !== 'AbortError') setError('Non è stato possibile condividere la copia: ' + (e.message || 'errore sconosciuto'));
    }
  }

  async function copyShare() {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
    } catch {
      setError('Copia automatica non disponibile: seleziona e copia il link.');
    }
  }

  async function deleteVideo(item) {
    if (!item || item.trashedAt || trashActionId || integrityChecking) return;
    if (!window.confirm('Spostare "' + (item.displayName || 'questo video') + '" nel cestino? Il file resterà nello spazio cloud e continuerà a occupare quota. Gli eventuali link temporanei collegati verranno revocati. Potrai ripristinarlo oppure eliminarlo definitivamente dal cestino.')) return;
    setTrashActionId(item.id);
    setError('');
    try {
      const { data: linkedShares, error: sharesError } = await supabase
        .from('vault_shares')
        .select('id,storage_path')
        .eq('user_id', session.user.id)
        .eq('original_path', item.path)
        .is('revoked_at', null);
      if (sharesError) throw new Error('Non riesco a verificare i link attivi: ' + sharesError.message);
      if (linkedShares?.length) {
        const { error: markSharesError } = await supabase.from('vault_shares').update({ revoked_at: new Date().toISOString() }).in('id', linkedShares.map(row => row.id));
        if (markSharesError) throw new Error('Non riesco a disabilitare i link collegati: ' + markSharesError.message);
        try { await b2DeleteShareCopies(session, linkedShares.map(row => row.storage_path)); }
        catch (cleanupError) { console.warn('Link disabilitati; pulizia delle copie da completare:', cleanupError.message); }
      }
      const trashedAt = new Date().toISOString();
      await updateEncryptedVideoMetadata(
        session.user.id,
        metadataStoragePath(session.user.id, item.path),
        vaultKey,
        {
          name: item.displayName || getDisplayName(item.name),
          mime: item.mime || getOriginalVideoMime(item.name),
        },
        currentMetadata => ({ ...currentMetadata, trashedAt })
      );
      await logActivity(session.user.id, 'video_deleted', null, 'Video spostato nel cestino; file conservato nello spazio cloud.');
      setMessage('Video spostato nel cestino. Il file è ancora conservato e può essere ripristinato.');
      await Promise.all([loadVideos(), loadSecurityData()]);
    } catch (trashError) {
      setError('Non sono riuscito a spostare il video nel cestino: ' + (trashError.message || 'errore sconosciuto'));
    } finally {
      setTrashActionId('');
    }
  }

  async function restoreVideo(item) {
    if (!item?.trashedAt || trashActionId || integrityChecking) return;
    setTrashActionId(item.id);
    setError('');
    try {
      await updateEncryptedVideoMetadata(
        session.user.id,
        metadataStoragePath(session.user.id, item.path),
        vaultKey,
        {
          name: item.displayName || getDisplayName(item.name),
          mime: item.mime || getOriginalVideoMime(item.name),
          trashedAt: item.trashedAt,
        },
        currentMetadata => {
          const { trashedAt, ...restoredMetadata } = currentMetadata;
          return restoredMetadata;
        }
      );
      setMessage('Video ripristinato nella galleria.');
      await loadVideos();
    } catch (restoreError) {
      setError('Non sono riuscito a ripristinare il video: ' + (restoreError.message || 'errore sconosciuto'));
    } finally {
      setTrashActionId('');
    }
  }

  async function permanentlyDeleteVideo(item) {
    if (!item?.trashedAt || trashActionId || integrityChecking) return;
    if (!window.confirm('Eliminare definitivamente "' + (item.displayName || 'questo video') + '"? Il file verrà rimosso dal provider cloud e non potrà essere recuperato da Vault.')) return;
    setTrashActionId(item.id);
    setError('');
    try {
      const { data: linkedShares, error: sharesError } = await supabase
        .from('vault_shares')
        .select('id,storage_path')
        .eq('user_id', session.user.id)
        .eq('original_path', item.path)
        .is('revoked_at', null);
      if (sharesError) throw new Error('Non riesco a verificare i link collegati: ' + sharesError.message);
      if (linkedShares?.length) {
        const { error: markSharesError } = await supabase.from('vault_shares').update({ revoked_at: new Date().toISOString() }).in('id', linkedShares.map(row => row.id));
        if (markSharesError) throw new Error('Non riesco a disabilitare i link collegati: ' + markSharesError.message);
        try { await b2DeleteShareCopies(session, linkedShares.map(row => row.storage_path)); }
        catch (cleanupError) { console.warn('Link disabilitati; pulizia delle copie da completare:', cleanupError.message); }
      }
      if (item.provider === 'google') {
        await googleRequest(session, { action: 'delete', accountId: item.accountId, fileId: item.fileId });
      } else {
        await b2Delete(session, [item.path]);
      }
      const { error: metadataDeleteError } = await supabase
        .from('vault_video_meta')
        .delete()
        .eq('user_id', session.user.id)
        .eq('storage_path', metadataStoragePath(session.user.id, item.path));
      if (metadataDeleteError) {
        console.warn('File eliminato ma metadati da ripulire:', metadataDeleteError.message);
        setError('Il video è stato eliminato dal cloud, ma alcuni metadati non sono stati ripuliti. Aggiorna la libreria.');
      } else {
        setMessage('Video eliminato definitivamente.');
      }
      await logActivity(session.user.id, 'video_deleted', null, 'Video eliminato definitivamente dal cestino.');
      if (shareItem?.id === item.id) {
        setShareItem(null);
        setShareUrl('');
      }
      await Promise.all([loadVideos(), loadSecurityData()]);
    } catch (deleteError) {
      setError('Non sono riuscito a eliminare definitivamente il video: ' + (deleteError.message || 'errore sconosciuto'));
    } finally {
      setTrashActionId('');
    }
  }

  async function restoreAllTrashedVideos() {
    const targets = [...trashedVideos];
    if (!targets.length || trashActionId || integrityChecking) return;
    if (!window.confirm('Recuperare tutti e ' + targets.length + ' video dal cestino e riportarli nella galleria? I file resteranno nello spazio cloud.')) return;

    setTrashActionId('bulk-restore');
    setTrashBulkProgress('');
    setError('');
    setMessage('');
    const failures = [];
    try {
      for (let index = 0; index < targets.length; index++) {
        const item = targets[index];
        setTrashBulkProgress('Recupero ' + (index + 1) + ' di ' + targets.length + ' · ' + (item.displayName || getDisplayName(item.name)));
        try {
          await updateEncryptedVideoMetadata(
            session.user.id,
            metadataStoragePath(session.user.id, item.path),
            vaultKey,
            {
              name: item.displayName || getDisplayName(item.name),
              mime: item.mime || getOriginalVideoMime(item.name),
              trashedAt: item.trashedAt,
            },
            currentMetadata => {
              const { trashedAt, ...restoredMetadata } = currentMetadata;
              return restoredMetadata;
            }
          );
        } catch (restoreError) {
          failures.push((item.displayName || getDisplayName(item.name)) + ': ' + (restoreError.message || 'errore sconosciuto'));
        }
      }
      await loadVideos();
      if (failures.length) {
        setError('Recuperati ' + (targets.length - failures.length) + ' di ' + targets.length + ' video. Problemi: ' + failures.slice(0, 3).join(' · '));
      } else {
        setMessage('Tutti e ' + targets.length + ' video sono stati recuperati nella galleria.');
      }
    } finally {
      setTrashActionId('');
      setTrashBulkProgress('');
    }
  }

  async function emptyTrash() {
    const targets = [...trashedVideos];
    if (!targets.length || trashActionId || integrityChecking) return;
    if (!window.confirm(
      'SVUOTARE IL CESTINO? Verranno eliminati definitivamente tutti e ' + targets.length +
      ' video dai rispettivi archivi cloud. L’operazione non può essere annullata e i video non saranno più recuperabili.'
    )) return;

    setTrashActionId('bulk-empty');
    setTrashBulkProgress('');
    setError('');
    setMessage('');
    const failures = [];
    const warnings = [];
    let deleted = 0;

    try {
      for (let index = 0; index < targets.length; index++) {
        const item = targets[index];
        setTrashBulkProgress('Eliminazione ' + (index + 1) + ' di ' + targets.length + ' · ' + (item.displayName || getDisplayName(item.name)));
        try {
          const { data: linkedShares, error: sharesError } = await supabase
            .from('vault_shares')
            .select('id,storage_path')
            .eq('user_id', session.user.id)
            .eq('original_path', item.path)
            .is('revoked_at', null);
          if (sharesError) throw new Error('Non riesco a verificare i link collegati: ' + sharesError.message);
          if (linkedShares?.length) {
            await b2DeleteShareCopies(session, linkedShares.map(row => row.storage_path));
            const { error: markSharesError } = await supabase
              .from('vault_shares')
              .update({ revoked_at: new Date().toISOString() })
              .in('id', linkedShares.map(row => row.id));
            if (markSharesError) throw new Error('Non riesco ad aggiornare il registro dei link: ' + markSharesError.message);
          }

          if (item.provider === 'google') {
            await googleRequest(session, { action: 'delete', accountId: item.accountId, fileId: item.fileId });
          } else {
            await b2Delete(session, [item.path]);
          }

          const { error: metadataDeleteError } = await supabase
            .from('vault_video_meta')
            .delete()
            .eq('user_id', session.user.id)
            .eq('storage_path', metadataStoragePath(session.user.id, item.path));
          if (metadataDeleteError) {
            warnings.push((item.displayName || getDisplayName(item.name)) + ': file eliminato, ma metadati residui da ripulire');
            console.warn('File eliminato ma metadati da ripulire:', metadataDeleteError.message);
          }
          await logActivity(session.user.id, 'video_deleted', null, 'Video eliminato definitivamente durante lo svuotamento del cestino.');
          deleted++;
        } catch (deleteError) {
          failures.push((item.displayName || getDisplayName(item.name)) + ': ' + (deleteError.message || 'errore sconosciuto'));
        }
      }

      await Promise.all([loadVideos(), loadSecurityData()]);
      if (failures.length) {
        setError('Eliminati definitivamente ' + deleted + ' di ' + targets.length + ' video. Problemi: ' + failures.slice(0, 3).join(' · '));
      } else {
        setMessage('Cestino svuotato: ' + deleted + ' video eliminati definitivamente.' + (warnings.length ? ' Avvisi: ' + warnings.slice(0, 2).join(' · ') : ''));
      }
    } finally {
      setTrashActionId('');
      setTrashBulkProgress('');
    }
  }

  async function runIntegrityCheck() {
    if (!session?.user?.id || !vaultKey || integrityChecking || trashActionId || renameBusy || openingVideoId || shareBusy || !videos.length || uploading || rotationBusy) return;
    const targets = [...videos];
    const confirmed = window.confirm(
      'Vault controllerà l’impronta SHA-256 di ' + targets.length + ' video. Per Backblaze il contenuto cifrato verrà letto integralmente dal server; su Google verrà usato il checksum del provider se disponibile, altrimenti il file verrà letto dal server. La verifica può richiedere tempo e generare traffico di lettura, ma non modifica né scarica i video sul tuo dispositivo. Vuoi continuare?'
    );
    if (!confirmed) return;
    setIntegrityChecking(true);
    setIntegrityProgress('Preparazione dei controlli…');
    setIntegrityResults([]);
    setError('');
    const results = [];
    try {
      for (let index = 0; index < targets.length; index++) {
        const item = targets[index];
        const displayName = item.displayName || getDisplayName(item.name);
        setIntegrityProgress('Verifica ' + (index + 1) + ' di ' + targets.length + ': ' + displayName);
        try {
          const checked = await verifyVideoIntegrity(item);
          results.push(checked.result);
          setVideos(current => current.map(video => video.id === item.id ? {
            ...video,
            vaultMetadata: checked.metadata,
            encryptedMetadata: true,
            integritySha256: checked.metadata.integritySha256 || '',
            integritySize: Number(checked.metadata.integritySize || 0),
            integrityLastStatus: checked.metadata.integrityLastStatus || 'pending',
            integrityLastCheckedAt: checked.metadata.integrityLastCheckedAt || null,
          } : video));
        } catch (itemError) {
          results.push({
            id: item.id,
            name: displayName,
            provider: item.providerLabel,
            status: 'error',
            detail: itemError.message || 'Errore durante il controllo.',
            checkedAt: new Date().toISOString(),
          });
          setVideos(current => current.map(video => video.id === item.id
            ? { ...video, integrityLastStatus: 'error' }
            : video
          ));
        }
        setIntegrityResults([...results]);
      }
      setIntegrityRunAt(new Date().toISOString());
      const mismatches = results.filter(result => result.status === 'mismatch').length;
      const errors = results.filter(result => result.status === 'error').length;
      const baselines = results.filter(result => result.status === 'baseline').length;
      const verified = results.filter(result => result.status === 'verified').length;
      setMessage(
        'Controllo completato: ' + verified + ' verificati, ' + baselines + ' prime impronte salvate, ' +
        mismatches + ' anomalie' + (errors ? ', ' + errors + ' non controllati.' : '.')
      );
    } finally {
      setIntegrityChecking(false);
      setIntegrityProgress('');
    }
  }

  async function logActivity(userId, eventType, itemName = null, details = null) {
    if (!userId) return;
    const { error: activityError } = await supabase.from('vault_activity').insert({ user_id: userId, event_type: eventType, item_name: itemName, details });
    if (activityError) console.warn('Registro attività non aggiornato:', activityError.message);
  }

  async function loadSecurityData() {
    if (!session?.user?.id) return;
    setSecurityLoading(true);
    const [shareResult, activityResult] = await Promise.all([
      supabase.from('vault_shares').select('*').eq('user_id', session.user.id).order('created_at', { ascending: false }).limit(50),
      supabase.from('vault_activity').select('id,event_type,item_name,details,created_at').eq('user_id', session.user.id).order('created_at', { ascending: false }).limit(40)
    ]);
    if (shareResult.error || activityResult.error) {
      setError('Non riesco a caricare il centro sicurezza: ' + (shareResult.error || activityResult.error).message);
    } else {
      let shareRows = shareResult.data || [];
      const expiredPending = shareRows.filter(row => !row.revoked_at && row.expires_at && new Date(row.expires_at).getTime() <= Date.now());
      if (expiredPending.length) {
        const revokedAt = new Date().toISOString();
        const { error: markError } = await supabase.from('vault_shares').update({ revoked_at: revokedAt }).in('id', expiredPending.map(row => row.id));
        if (!markError) {
          shareRows = shareRows.map(row => expiredPending.some(expired => expired.id === row.id) ? { ...row, revoked_at: revokedAt } : row);
          try { await b2DeleteShareCopies(session, expiredPending.map(row => row.storage_path)); }
          catch (cleanupError) { console.warn('Link scaduti disabilitati; pulizia della copia rinviata:', cleanupError.message); }
        } else {
          console.warn('Non riesco a registrare la scadenza dei link:', markError.message);
        }
      }
      setShares(shareRows);
      setActivity(activityResult.data || []);
    }
    setSecurityLoading(false);
  }

  async function revokeShare(share) {
    if (!window.confirm('Revocare questo link? Il server negherà immediatamente nuovi accessi e Vault rimuoverà la copia condivisa. Le copie già scaricate non possono essere richiamate.')) return;
    const { error: updateError } = await supabase.from('vault_shares').update({ revoked_at: new Date().toISOString() })
      .eq('id', share.id).eq('user_id', session.user.id).is('revoked_at', null);
    if (updateError) {
      setError('Non riesco a disabilitare il link: ' + updateError.message);
      return;
    }
    try { await b2DeleteShareCopies(session, [share.storage_path]); }
    catch (removeError) { setError('Link disabilitato sul server, ma la pulizia della copia richiede un nuovo tentativo: ' + removeError.message); }
    await logActivity(session.user.id, 'share_revoked', null, 'Link revocato e copia condivisa rimossa o in attesa di pulizia');
    await loadSecurityData();
    setMessage('Link revocato: il server nega ulteriori accessi. Le copie già scaricate non possono essere richiamate.');
  }

  async function saveAccountName() {
    const displayName = accountName.trim().slice(0, 60);
    setAccountBusy(true);
    const { error: updateError } = await supabase.auth.updateUser({ data: { ...(session.user.user_metadata || {}), display_name: displayName } });
    setAccountBusy(false);
    if (updateError) { setError('Non riesco a salvare il nome: ' + updateError.message); return; }
    setMessage('Nome profilo aggiornato.');
  }

  async function requestAccountEmailChange() {
    const nextEmail = accountEmail.trim().toLowerCase();
    if (!nextEmail || nextEmail === (session.user.email || '').toLowerCase()) { setError('Inserisci un indirizzo email diverso da quello attuale.'); return; }
    setAccountBusy(true);
    const { error: updateError } = await supabase.auth.updateUser({ email: nextEmail });
    setAccountBusy(false);
    if (updateError) { setError('Non riesco a richiedere il cambio email: ' + updateError.message); return; }
    await logActivity(session.user.id, 'email_change_requested', null, 'Richiesta di cambio email inviata');
    setMessage('Richiesta inviata. Controlla la posta e conferma il cambio secondo le istruzioni ricevute.');
  }

  async function updateAccountPassword() {
    if (!currentAccountPassword) { setError('Inserisci prima la password attuale.'); return; }
    if (newAccountPassword.length < 8) { setError('La nuova password deve contenere almeno 8 caratteri.'); return; }
    if (newAccountPassword !== confirmAccountPassword) { setError('Le nuove password non coincidono.'); return; }
    if (newAccountPassword === currentAccountPassword) { setError('La nuova password deve essere diversa da quella attuale.'); return; }
    setAccountBusy(true); setError('');
    const { error: verifyError } = await supabase.auth.signInWithPassword({ email: session.user.email, password: currentAccountPassword });
    if (verifyError) { setAccountBusy(false); setError('La password attuale non è corretta.'); return; }
    const { error: updateError } = await supabase.auth.updateUser({ password: newAccountPassword });
    setAccountBusy(false);
    if (updateError) { setError('Non riesco ad aggiornare la password: ' + updateError.message); return; }
    setCurrentAccountPassword(''); setNewAccountPassword(''); setConfirmAccountPassword('');
    await logActivity(session.user.id, 'password_changed', null, 'Password account aggiornata');
    setMessage('Password aggiornata.');
  }

  async function signOutOtherSessions() {
    if (!window.confirm('Disconnettere tutti gli altri dispositivi che usano questo account? Questa sessione resterà attiva.')) return;
    const { error: signOutError } = await supabase.auth.signOut({ scope: 'others' });
    if (signOutError) { setError('Non riesco a chiudere le altre sessioni: ' + signOutError.message); return; }
    await logActivity(session.user.id, 'other_sessions_signed_out', null, 'Richiesta revoca delle altre sessioni');
    setMessage('Richiesta completata: le altre sessioni sono state revocate. I token di accesso già emessi possono restare validi fino alla loro scadenza.');
    await loadSecurityData();
  }

  async function enableBrowserNotifications() {
    if (!('Notification' in window)) {
      setError('Questo browser non supporta le notifiche desktop.');
      return;
    }
    try {
      const permission = await Notification.requestPermission();
      setNotificationsEnabled(permission === 'granted');
      setMessage(permission === 'granted'
        ? 'Notifiche locali attivate: Vault ti avviserà dei link in scadenza mentre il sito è aperto.'
        : 'Permesso notifiche non concesso. Puoi modificarlo dalle impostazioni del browser.');
    } catch {
      setError('Non è stato possibile richiedere il permesso notifiche.');
    }
  }

  const activeVideos = useMemo(() => videos.filter(video => !video.trashedAt), [videos]);
  const trashedVideos = useMemo(() => videos
    .filter(video => Boolean(video.trashedAt))
    .sort((a, b) => new Date(b.trashedAt || 0) - new Date(a.trashedAt || 0)), [videos]);
  const visibleVideos = useMemo(() => activeVideos
    .filter(video => (video.displayName || video.name).toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)), [activeVideos, search]);
  const securityAlerts = shares.filter(share => !share.revoked_at && share.expires_at && new Date(share.expires_at).getTime() <= nowTick + 15 * 60 * 1000);
  useEffect(() => {
    if (!notificationsEnabled || !('Notification' in window) || Notification.permission !== 'granted') return;
    securityAlerts.forEach(share => {
      if (notifiedShareIds.current.has(share.id)) return;
      notifiedShareIds.current.add(share.id);
      const expired = new Date(share.expires_at).getTime() <= Date.now();
      try {
        new Notification(expired ? 'Link Vault scaduto' : 'Link Vault in scadenza', {
          body: expired ? share.file_name + ' · la copia temporanea sarà rimossa.' : share.file_name + ' · il link scade entro 15 minuti.',
          icon: '/vault-app-icon.svg',
          tag: 'vault-share-' + share.id
        });
      } catch (error) {
        console.warn('Notifica Vault non disponibile:', error);
      }
    });
  }, [notificationsEnabled, shares, nowTick]);
  const backblazeVideoBytes = videos.filter(item => item.provider !== 'google').reduce((sum, item) => sum + Number(item.size || 0), 0);
  const driveVideoBytes = videos.filter(item => item.provider === 'google').reduce((sum, item) => sum + Number(item.size || 0), 0);
  const backblazeUsedBytes = Number(storageQuota?.usedBytes || 0);
  const backblazeLimitBytes = Number(storageQuota?.personalLimitBytes || 10_000_000_000);
  const backblazeVideoSegment = Math.min(backblazeVideoBytes, backblazeUsedBytes);
  const backblazeOtherSegment = Math.max(0, backblazeUsedBytes - backblazeVideoSegment);
  const driveTotalUsedBytes = Number(googleDriveQuota?.usedBytes || 0);
  const driveLimitBytes = googleDriveQuota?.limitBytes == null ? null : Number(googleDriveQuota.limitBytes);
  const hasDriveBreakdown = googleDriveQuota?.driveUsedBytes != null && Number.isFinite(Number(googleDriveQuota.driveUsedBytes));
  const driveStorageUsedBytes = hasDriveBreakdown ? Math.max(0, Number(googleDriveQuota.driveUsedBytes)) : driveTotalUsedBytes;
  const driveVideoSegment = Math.min(driveVideoBytes, driveTotalUsedBytes);
  const driveOtherFilesSegment = hasDriveBreakdown
    ? Math.min(Math.max(0, driveStorageUsedBytes - driveVideoSegment), Math.max(0, driveTotalUsedBytes - driveVideoSegment))
    : 0;
  const otherGoogleSegment = hasDriveBreakdown
    ? Math.max(0, driveTotalUsedBytes - driveVideoSegment - driveOtherFilesSegment)
    : Math.max(0, driveTotalUsedBytes - driveVideoSegment);
  const unencryptedVideoCount = activeVideos.filter(item => !item.encrypted).length;
  const visibleStorageNameCount = activeVideos.filter(item => !isOpaqueVaultName(item.name)).length;
  const missingMetadataCount = activeVideos.filter(item => item.encrypted && !item.encryptedMetadata).length;
  const activeLinkCount = shares.filter(share => !share.revoked_at && (!share.expires_at || new Date(share.expires_at).getTime() > nowTick)).length;
  const integrityMismatchCount = videos.filter(item => item.integrityLastStatus === 'mismatch').length;
  const integrityVerifiedCount = videos.filter(item => item.integrityLastStatus === 'verified').length;
  const integrityBaselineCount = videos.filter(item => item.integrityLastStatus === 'baseline').length;
  const integrityPendingCount = videos.filter(item => !['verified', 'mismatch', 'baseline'].includes(item.integrityLastStatus)).length;
  const securityState = integrityMismatchCount > 0
    ? 'weak'
    : !activeVideos.length
      ? 'unknown'
      : (unencryptedVideoCount > 0 || visibleStorageNameCount > 0)
        ? 'weak'
        : (missingMetadataCount > 0 || integrityPendingCount > 0 || integrityBaselineCount > 0)
          ? 'check'
          : 'good';
  const securityReasons = [];
  if (unencryptedVideoCount > 0) securityReasons.push(unencryptedVideoCount + ' video non risultano cifrati (non hanno il formato .vlt).');
  if (visibleStorageNameCount > 0) securityReasons.push(visibleStorageNameCount + ' file hanno ancora un nome riconoscibile nello spazio cloud.');
  if (missingMetadataCount > 0) securityReasons.push('I metadati cifrati del titolo non sono disponibili per ' + missingMetadataCount + ' video.');
  if (integrityMismatchCount > 0) securityReasons.push(integrityMismatchCount + ' video non corrispondono alla loro impronta SHA-256 salvata. Non sono stati modificati automaticamente.');
  if (integrityPendingCount > 0) securityReasons.push(integrityPendingCount + ' video non hanno ancora una verifica SHA-256 completata.');
  if (integrityBaselineCount > 0) securityReasons.push(integrityBaselineCount + ' video hanno soltanto la prima impronta di riferimento; un controllo successivo serve per confrontare i dati nel tempo.');
  const securitySummary = securityState === 'good'
    ? 'I video attivi risultano cifrati, hanno nomi casuali e le ultime impronte SHA-256 coincidono con i riferimenti salvati.'
    : securityState === 'weak'
      ? 'Ci sono elementi da proteggere: controlla i motivi indicati qui sotto.'
      : securityState === 'check'
        ? 'La cifratura e i nomi risultano protetti, ma alcuni titoli non sono stati verificati.'
        : 'Non ci sono ancora video da analizzare.';
  const formatSize = bytes => bytes < 1_000_000
    ? (bytes / 1_000).toFixed(0) + ' KB'
    : bytes < 1_000_000_000
      ? (bytes / 1_000_000).toFixed(1) + ' MB'
      : (bytes / 1_000_000_000).toFixed(2) + ' GB';
  const formatDate = value => value ? new Date(value).toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';

  useEffect(() => {
    setDataUpdatedAt(null);
  }, [session?.user?.id, vaultKey]);




  if (incomingShare) return (
    <IncomingSharePage
      share={incomingShare}
      loading={incomingShareLoading}
      videoUrl={incomingShareVideoUrl}
      error={incomingShareError}
      expiresAt={incomingShareExpiresAt}
      onExpire={handleIncomingShareExpire}
    />
  );

  if (!authReady) return <div className="boot"><div className="vault-mark"><LockKeyhole size={25}/></div><LoaderCircle className="spin" size={20}/></div>;

  if (!session) return (
    <main className="auth-page">
      <div className="auth-glow" />
      {error && <div className="vault-toast error" role="alert"><AlertCircle size={17}/><span>{error}</span><button type="button" aria-label="Chiudi avviso" onClick={() => setError('')}><X size={16}/></button></div>}
      {message && <div className="vault-toast success" role="status"><Check size={17}/><span>{message}</span><button type="button" aria-label="Chiudi avviso" onClick={() => setMessage('')}><X size={16}/></button></div>}
      <div className="auth-top"><div className="brand"><div className="brand-icon"><img src="/vault-logo.svg" alt=""/></div><span>VAULT</span></div></div>
      <section className="auth-layout">
        <div className="auth-copy">
          <div className="eyebrow"><span className="pulse-dot"/> LA TUA AREA RISERVATA</div>
          <h1>I tuoi ricordi.<br/><span>Al sicuro.</span></h1>
          <p>Una cassaforte digitale privata per conservare i tuoi video e condividerli solo quando lo decidi tu.</p>
        </div>
        <div className="auth-card">
          <div className="card-lock"><LockKeyhole size={22}/></div>
          <h2>Vault</h2>
          <p className="card-sub">Accedi al tuo spazio privato.</p>
          <form onSubmit={handleAuth}>
            <label>Email</label>
            <div className="input-wrap"><Mail size={17}/><input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="La tua email" autoComplete="username" required /></div>
            <label>Password</label>
            <div className="input-wrap"><KeyRound size={17}/><input type={showPassword ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} placeholder="La tua password" autoComplete="current-password" required/><button className="eye-btn" type="button" onClick={() => setShowPassword(v => !v)} aria-label="Mostra password">{showPassword ? <EyeOff size={17}/> : <Eye size={17}/>}</button></div>
            <button className="primary-btn auth-submit" disabled={authBusy}>{authBusy ? <LoaderCircle className="spin" size={18}/> : <>Accedi <ArrowUpRight size={17}/></>}</button>
          </form>
          <button className="text-btn forgot" onClick={handleReset}>Hai dimenticato la password?</button>
        </div>
      </section>
      <footer className="page-foot">VAULT <span>·</span> PRIVATE VIDEO STORAGE</footer>
    </main>
  );

  if (!vaultKey) return (
    <main className="auth-page"><div className="auth-glow"/>{error && <div className="vault-toast error" role="alert"><AlertCircle size={17}/><span>{error}</span><button type="button" aria-label="Chiudi avviso" onClick={() => setError('')}><X size={16}/></button></div>}{message && <div className="vault-toast success" role="status"><Check size={17}/><span>{message}</span><button type="button" aria-label="Chiudi avviso" onClick={() => setMessage('')}><X size={16}/></button></div>}<div className="auth-top"><div className="brand"><div className="brand-icon"><img src="/vault-logo.svg" alt=""/></div><span>VAULT</span></div><button className="text-btn" onClick={handleLogout}>Esci</button></div><section className="auth-layout" style={{display:'flex',justifyContent:'center'}}><div className="auth-card" style={{width:'min(100%,440px)'}}><div className="card-lock"><KeyRound size={22}/></div><h2>Sblocca la cifratura</h2><p className="card-sub">Inserisci la frase segreta per sbloccare i tuoi video.</p><form onSubmit={unlockVault}><label>Frase segreta (almeno 12 caratteri)</label><div className="input-wrap"><KeyRound size={17}/><input type={showVaultPassphrase ? 'text' : 'password'} value={vaultPassphrase} onChange={e => setVaultPassphrase(e.target.value)} autoComplete="off" minLength={12} required placeholder="La tua frase segreta"/><button className="eye-btn" type="button" onClick={() => setShowVaultPassphrase(v => !v)} aria-label="Mostra frase segreta">{showVaultPassphrase ? <EyeOff size={17}/> : <Eye size={17}/>}</button></div><button className="primary-btn auth-submit" disabled={unlockBusy}>{unlockBusy ? <LoaderCircle className="spin" size={18}/> : 'Sblocca Vault'}</button></form><div className="auth-foot"><ShieldCheck size={13}/> Se dimentichi la frase segreta, i video cifrati non si possono recuperare.</div></div></section></main>
  );

  return (
    <main className="dashboard">
      {error && <div className="vault-toast error" role="alert"><AlertCircle size={17}/><span>{error}</span><button type="button" aria-label="Chiudi avviso" onClick={() => setError('')}><X size={16}/></button></div>}
      {message && <div className="vault-toast success" role="status"><Check size={17}/><span>{message}</span><button type="button" aria-label="Chiudi avviso" onClick={() => setMessage('')}><X size={16}/></button></div>}
      <header className="dash-header">
        <div className="brand"><div className="brand-icon"><img src="/vault-logo.svg" alt=""/></div><span>VAULT</span></div>
        <div className="header-right"><button className="icon-btn settings-gear-btn" onClick={() => {setError('');setMessage('');setSettingsHubOpen(true);}} title="Impostazioni" aria-label="Apri impostazioni"><Settings size={19}/></button><button className="icon-btn" onClick={handleLogout} title="Esci" aria-label="Esci"><LogOut size={18}/></button></div>
      </header>
      <nav className="vault-navigation" aria-label="Sezioni di Vault">
        <button type="button" className={'vault-nav-tab ' + (activeSection === 'gallery' ? 'active' : '')} onClick={() => setActiveSection('gallery')} aria-current={activeSection === 'gallery' ? 'page' : undefined}>
          <Film size={17}/> Galleria <span>{activeVideos.length}</span>
        </button>
        <button type="button" className={'vault-nav-tab ' + (activeSection === 'overview' ? 'active' : '')} onClick={() => setActiveSection('overview')} aria-current={activeSection === 'overview' ? 'page' : undefined}>
          <Activity size={17}/> Panoramica
        </button>
        <button type="button" className={'vault-nav-tab ' + (activeSection === 'upscaler' ? 'active' : '')} onClick={() => setActiveSection('upscaler')} aria-current={activeSection === 'upscaler' ? 'page' : undefined}>
          <Sparkles size={17}/> Upscaler
        </button>
      </nav>
      {activeSection === 'gallery' ? (
        <section className="welcome">
          <div><div className="eyebrow"><span className="pulse-dot"/> IL TUO SPAZIO</div><h1>La tua <span>galleria.</span></h1><p>Tutti i tuoi video, in un unico posto.</p></div>
          <div className="welcome-actions">
            <button className="upload-btn" type="button" onClick={openUploadDestination} disabled={integrityChecking || trashActionId !== ''}><UploadCloud size={18}/> Carica video</button>
          </div>
        </section>
      ) : activeSection === 'overview' ? (
        <section className="overview-intro">
          <div>
            <div className="eyebrow"><span className="pulse-dot"/> STATO DELLA CASSAFORTE</div>
            <h1>La tua <span>panoramica.</span></h1>
            <p>Spazio occupato, account collegati e controlli di protezione.</p>
            <div className="overview-updated">{dataUpdatedAt ? 'Dati aggiornati il ' + new Date(dataUpdatedAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' }) : 'Dati non ancora aggiornati'}</div>
          </div>
          <button className="overview-refresh-btn" type="button" onClick={async () => { setError(''); await Promise.all([loadVideos(), loadSecurityData()]); }} disabled={loadingVideos || securityLoading || integrityChecking || openingVideoId !== null || shareBusy}>
            {loadingVideos || securityLoading ? <LoaderCircle className="spin" size={16}/> : <RefreshCw size={16}/>}
            Aggiorna dati
          </button>
        </section>
      ) : (
        <section className="upscaler-intro">
          <div>
            <div className="eyebrow"><span className="pulse-dot"/> STRUMENTI VIDEO</div>
            <h1>Migliora i tuoi <span>video.</span></h1>
            <p>Strumenti esterni per aumentare nitidezza e risoluzione prima di conservare i video in Vault.</p>
          </div>
        </section>
      )}
      <input ref={uploadInputRef} type="file" accept="video/*" multiple hidden onChange={handleUpload}/>
      {uploading && <div className="upload-progress"><LoaderCircle className="spin" size={17}/><div><b>Caricamento in corso</b><span>{progressName}</span></div></div>}
      {uploadDestinationOpen && <div className="modal-backdrop" onClick={() => setUploadDestinationOpen(false)}><div className="share-modal upload-destination-modal" onClick={event => event.stopPropagation()}><button className="modal-close" type="button" onClick={() => setUploadDestinationOpen(false)} aria-label="Chiudi"><X size={18}/></button><div className="modal-icon"><HardDrive size={21}/></div><div className="section-kicker">NUOVO CARICAMENTO</div><h2>Dove vuoi salvarlo?</h2><p>Scegli la destinazione per questo caricamento. Il video verrà cifrato sul dispositivo prima del trasferimento.</p><div className="upload-destination-options"><button className="upload-destination-option" type="button" disabled={integrityChecking || Boolean(trashActionId)} onClick={() => chooseUploadDestination('backblaze')}><span className="upload-destination-icon"><ShieldCheck size={20}/></span><span><b>Backblaze B2</b><small>Spazio personale Vault</small></span><ArrowUpRight size={17}/></button>{googleAccounts.map(account => <button className="upload-destination-option" type="button" key={account.id} disabled={account.status === 'error' || integrityChecking || Boolean(trashActionId)} onClick={() => chooseUploadDestination('google:' + account.id)}><span className="upload-destination-icon"><HardDrive size={20}/></span><span><b>Google Drive</b><small>{account.status === 'error' ? 'Account da ricollegare' : account.email}</small></span>{account.status === 'error' ? <AlertCircle size={17}/> : <ArrowUpRight size={17}/>}</button>)}</div>{googleAccounts.length === 0 && <button className="secondary-share-btn" type="button" onClick={() => {setUploadDestinationOpen(false);setStorageOpen(true);}}><HardDrive size={16}/> Collega Google Drive</button>}</div></div>}

      {activeSection === 'upscaler' && (
        <section className="upscaler-page" aria-label="Strumenti per migliorare i video">
          <div className="upscaler-heading">
            <div>
              <span className="section-kicker">SCEGLI IN BASE AL DISPOSITIVO</span>
              <h2>Quale usare?</h2>
              <p>La qualità dipende anche dalla potenza del dispositivo: questi strumenti elaborano il video localmente, senza inviarlo ai loro server, secondo quanto dichiarano i rispettivi gestori.</p>
            </div>
          </div>
          <div className="upscaler-grid">
            <article className="upscaler-card upscaler-card-featured">
              <div className="upscaler-card-top"><span className="upscaler-tag">QUALITÀ AI</span><span className="upscaler-device">Computer · iPad recente</span></div>
              <div className="upscaler-card-icon"><Sparkles size={21}/></div>
              <h3>Lumiave AI</h3>
              <p className="upscaler-card-summary">La scelta da provare per prima quando vuoi spingere al massimo la nitidezza.</p>
              <div className="upscaler-detail"><b>Elaborazione</b><span>Real-ESRGAN, modalità Max, ingrandimento 2× o 4× fino a 4K.</span></div>
              <div className="upscaler-detail"><b>Dispositivo</b><span>Ideale su un computer recente. Su iPad prova prima l'anteprima con Safari aggiornato: la modalità Max richiede WebGPU e può essere lenta.</span></div>
              <div className="upscaler-detail"><b>Limiti dichiarati</b><span>Gratuito, senza registrazione e senza limite di durata dichiarato. La velocità dipende dalla GPU.</span></div>
              <a className="upscaler-open" href="https://www.tools.lumiave.com/ai-video-enhancer" target="_blank" rel="noopener noreferrer">Apri Lumiave <ArrowUpRight size={16}/></a>
            </article>

            <article className="upscaler-card">
              <div className="upscaler-card-top"><span className="upscaler-tag">OPEN SOURCE</span><span className="upscaler-device">Computer</span></div>
              <div className="upscaler-card-icon"><Monitor size={21}/></div>
              <h3>Free AI Video Upscaler</h3>
              <p className="upscaler-card-summary">Alternativa gratuita direttamente nel browser, senza account o filigrana.</p>
              <div className="upscaler-detail"><b>Elaborazione</b><span>Super-risoluzione AI tramite WebGPU/WebGL, sul computer.</span></div>
              <div className="upscaler-detail"><b>Dispositivo</b><span>Consigliato su PC o Mac con Chrome o Edge aggiornato e GPU compatibile.</span></div>
              <div className="upscaler-detail"><b>Limiti dichiarati</b><span>Nessuna quota di minuti o numero di video dichiarata; i limiti pratici dipendono da memoria e potenza.</span></div>
              <a className="upscaler-open" href="https://free.upscaler.video/" target="_blank" rel="noopener noreferrer">Apri Upscaler <ArrowUpRight size={16}/></a>
            </article>

            <article className="upscaler-card">
              <div className="upscaler-card-top"><span className="upscaler-tag">PER IPHONE E IPAD</span><span className="upscaler-device">Anche smartphone</span></div>
              <div className="upscaler-card-icon"><Smartphone size={21}/></div>
              <h3>ToHD</h3>
              <p className="upscaler-card-summary">L'opzione più pratica da provare su telefono o tablet, senza installare nulla.</p>
              <div className="upscaler-detail"><b>Elaborazione</b><span>Upscaling locale WebSR, più leggero rispetto ai modelli AI cloud completi.</span></div>
              <div className="upscaler-detail"><b>Dispositivo</b><span>iPhone, iPad, Mac e PC. Usa il browser aggiornato e lascia aperta la pagina.</span></div>
              <div className="upscaler-detail"><b>Limiti dichiarati</b><span>1080p senza limite di durata quando il browser salva direttamente su disco; altrimenti fino a 10 minuti. 4K gratuito fino a 30 secondi.</span></div>
              <a className="upscaler-open" href="https://tohd.video/" target="_blank" rel="noopener noreferrer">Apri ToHD <ArrowUpRight size={16}/></a>
            </article>

            <article className="upscaler-card">
              <div className="upscaler-card-top"><span className="upscaler-tag">RESTAURO AVANZATO</span><span className="upscaler-device">App per computer</span></div>
              <div className="upscaler-card-icon"><Monitor size={21}/></div>
              <h3>FrameScale AI</h3>
              <p className="upscaler-card-summary">La soluzione più completa per lavorare su video lunghi e combinare diversi interventi.</p>
              <div className="upscaler-detail"><b>Elaborazione</b><span>Real-ESRGAN, riduzione rumore, stabilizzazione, ripristino volti e interpolazione dei fotogrammi.</span></div>
              <div className="upscaler-detail"><b>Dispositivo</b><span>Programma gratuito per Windows, macOS e Linux; tutto viene elaborato sul computer.</span></div>
              <div className="upscaler-detail"><b>Da sapere</b><span>Progetto open source ancora alla versione iniziale 0.1: alcune versioni sono meno testate.</span></div>
              <a className="upscaler-open" href="https://github.com/seldin-puce/framescale" target="_blank" rel="noopener noreferrer">Vedi FrameScale <ArrowUpRight size={16}/></a>
            </article>
          </div>
          <div className="upscaler-note">
            <ShieldCheck size={17}/>
            <p><b>Prima di caricare su Vault</b><span>Scarica il video elaborato e confrontalo con l'originale, soprattutto se contiene scritte o dettagli importanti. L'AI può inventare particolari che non erano presenti. Poi carica il risultato in Vault: la cifratura resta invariata.</span></p>
          </div>
          <p className="upscaler-privacy-note">I link aprono servizi esterni in una nuova scheda. Le indicazioni sulla privacy e sui limiti sono quelle pubblicate dai gestori e possono cambiare.</p>
        </section>
      )}

      {activeSection === 'overview' && (
        <section className="vault-overview" aria-label="Panoramica dello spazio e della sicurezza">
          <div className="overview-storage-grid">
            <article className="overview-card">
              <div className="overview-provider-head">
                <div className="overview-provider-icon"><HardDrive size={19}/></div>
                <div className="overview-provider-title"><span>ARCHIVIO PRINCIPALE</span><h2>Backblaze B2</h2></div>
                <span className={'overview-provider-state ' + (storageQuota ? 'is-ready' : 'is-pending')}>{storageQuota ? 'Connesso' : 'Dati non disponibili'}</span>
              </div>
              {storageQuota ? (
                <>
                  <div className="overview-usage-number"><strong>{formatSize(backblazeUsedBytes)}</strong><span>di {formatSize(backblazeLimitBytes)} utilizzati</span></div>
                  <UsageBar
                    totalBytes={backblazeLimitBytes}
                    label={'Backblaze: ' + formatSize(backblazeUsedBytes) + ' usati su ' + formatSize(backblazeLimitBytes)}
                    segments={[
                      { label: 'Video Vault', bytes: backblazeVideoSegment, className: 'usage-vault' },
                      { label: 'Altri dati Vault', bytes: backblazeOtherSegment, className: 'usage-other' },
                    ]}
                  />
                  <div className="overview-legend">
                    <div><span className="legend-dot usage-vault"/><span>Video archiviati</span><b>{formatSize(backblazeVideoSegment)}</b></div>
                    <div><span className="legend-dot usage-other"/><span>Altri dati Vault, inclusi i link temporanei</span><b>{formatSize(backblazeOtherSegment)}</b></div>
                  </div>
                  <div className="overview-free-space"><span>Spazio disponibile</span><strong>{formatSize(Math.max(0, backblazeLimitBytes - backblazeUsedBytes))}</strong></div>
                  <p className="overview-footnote">Il limite di 10 GB corrisponde allo spazio Backblaze disponibile per il proprietario di Vault. Il conteggio include anche le copie temporanee dei link.</p>
                </>
              ) : (
                <div className="overview-unavailable"><AlertCircle size={17}/><span>Non riesco a leggere la quota Backblaze in questo momento. Aggiorna i dati per riprovare.</span></div>
              )}
              <a className="overview-refresh-btn" href="https://secure.backblaze.com/b2_buckets.htm" target="_blank" rel="noopener noreferrer"><HardDrive size={16}/> Apri Backblaze</a>
            </article>

            <article className="overview-card">
              <div className="overview-provider-head">
                <div className="overview-provider-icon google"><HardDrive size={19}/></div>
                <div className="overview-provider-title"><span>ARCHIVIO AGGIUNTIVO</span><h2>Google Drive</h2></div>
                <span className={'overview-provider-state ' + (googleAccounts.length ? 'is-ready' : 'is-pending')}>{googleAccounts.length ? 'Collegato' : 'Non collegato'}</span>
              </div>
              {googleAccounts.length && googleDriveQuota ? (
                <>
                  <div className="overview-account-email">{googleAccounts[0].email}</div>
                  <div className="overview-usage-number"><strong>{formatSize(driveTotalUsedBytes)}</strong><span>{driveLimitBytes == null ? 'utilizzati · quota totale non comunicata' : 'di ' + formatSize(driveLimitBytes) + ' utilizzati'}</span></div>
                  {driveLimitBytes != null ? (
                    <UsageBar
                      totalBytes={driveLimitBytes}
                      label={'Account Google: ' + formatSize(driveTotalUsedBytes) + ' utilizzati su ' + formatSize(driveLimitBytes)}
                      segments={[
                        { label: 'Video Vault', bytes: driveVideoSegment, className: 'usage-vault' },
                        ...(hasDriveBreakdown ? [{ label: 'Altri file Drive', bytes: driveOtherFilesSegment, className: 'usage-other' }] : []),
                        { label: hasDriveBreakdown ? 'Altri dati Google' : 'Altri dati account Google', bytes: otherGoogleSegment, className: 'usage-google' },
                      ]}
                    />
                  ) : (
                    <div className="overview-no-quota">Google non comunica il limite complessivo: la percentuale di spazio occupato non è calcolabile.</div>
                  )}
                  <div className="overview-legend">
                    <div><span className="legend-dot usage-vault"/><span>Video salvati da Vault</span><b>{formatSize(driveVideoSegment)}</b></div>
                    {hasDriveBreakdown && <div><span className="legend-dot usage-other"/><span>Altri file personali su Drive</span><b>{formatSize(driveOtherFilesSegment)}</b></div>}
                    <div><span className="legend-dot usage-google"/><span>{hasDriveBreakdown ? 'Altri dati Google (es. Gmail e Foto)' : 'Altri dati dell’account Google'}</span><b>{formatSize(otherGoogleSegment)}</b></div>
                  </div>
                  {driveLimitBytes != null && <div className="overview-free-space"><span>Spazio disponibile nell’account</span><strong>{formatSize(Math.max(0, driveLimitBytes - driveTotalUsedBytes))}</strong></div>}
                  <p className="overview-footnote">La quota totale Google può essere condivisa tra Drive, Gmail e Google Foto. La suddivisione dei file Drive viene mostrata solo quando Google restituisce il relativo dato.</p>
                </>
              ) : googleAccounts.length ? (
                <div className="overview-unavailable"><AlertCircle size={17}/><span>{googleAccounts[0]?.quotaError || googleDriveError || 'I dati di Google Drive non sono al momento disponibili.'}</span></div>
              ) : (
                <div className="overview-connect-empty">
                  <p>Collega un solo account Google per vedere quanto spazio occupano i video Vault e quanto resta agli altri tuoi file.</p>
                  <button className="overview-refresh-btn" type="button" onClick={() => { setError(''); setStorageOpen(true); }}><HardDrive size={16}/> Gestisci collegamento</button>
                </div>
              )}
              {googleAccounts.length > 1 && <p className="overview-warning-note">Sono presenti più account collegati da una configurazione precedente. Per mantenere l’archivio semplice, conserva un solo account e scollega gli altri dalle impostazioni.</p>}
              {googleDriveError && <p className="overview-warning-note">{googleDriveError}</p>}
              {googleAccounts[0]?.folderId && <a className="overview-refresh-btn" href={'https://drive.google.com/drive/folders/' + encodeURIComponent(googleAccounts[0].folderId)} target="_blank" rel="noopener noreferrer"><HardDrive size={16}/> Apri cartella video su Drive</a>}
            </article>
          </div>

          <article className="overview-card overview-security-card">
            <div className="overview-security-head">
              <div>
                <h2>Protezione</h2>
              </div>
              <span className={'security-level security-level-' + securityState}>
                {securityState === 'good' ? 'BUONA' : securityState === 'weak' ? 'DEBOLE' : securityState === 'check' ? 'DA VERIFICARE' : 'NON DISPONIBILE'}
              </span>
            </div>
            <div className={'security-assessment security-assessment-' + securityState}>
              <div className="security-assessment-icon">{securityState === 'weak' ? <ShieldAlert size={22}/> : securityState === 'unknown' ? <AlertCircle size={22}/> : <ShieldCheck size={22}/>}</div>
              <div><strong>{securitySummary}</strong></div>
            </div>
            <div className="security-metrics-grid">
              <div><span>Video cifrati</span><strong>{activeVideos.filter(item => item.encrypted).length} / {activeVideos.length}</strong></div>
              <div><span>Nomi casuali nel cloud</span><strong>{activeVideos.filter(item => isOpaqueVaultName(item.name)).length} / {activeVideos.length}</strong></div>
              <div><span>Titoli cifrati disponibili</span><strong>{activeVideos.filter(item => item.encryptedMetadata).length} / {activeVideos.length}</strong></div>
              <div><span>Link temporanei attivi</span><strong>{activeLinkCount}</strong></div>
            </div>
            {securityReasons.length > 0 && (
              <div className="security-reasons">
                <strong>Elementi da controllare</strong>
                <ul>{securityReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
              </div>
            )}
            {activeLinkCount > 0 && <p className="overview-footnote">Sono presenti {activeLinkCount} link temporanei attivi. Chi possiede un link valido può accedere al video condiviso fino alla scadenza o alla revoca.</p>}
            <section className="integrity-panel">
              <div className="integrity-panel-head">
                <div>
                  <h3>Integrità</h3>
                  <p>Controlla che i file archiviati non siano cambiati.</p>
                </div>
                <button
                  className="overview-refresh-btn"
                  type="button"
                  onClick={runIntegrityCheck}
                  disabled={integrityChecking || trashActionId !== '' || renameBusy || openingVideoId !== null || shareBusy || loadingVideos || uploading || rotationBusy || !videos.length}
                >
                  {integrityChecking ? <LoaderCircle className="spin" size={16}/> : <ShieldCheck size={16}/>}
                  {integrityChecking ? 'Verifica in corso…' : 'Verifica integrità'}
                </button>
              </div>
              <div className="integrity-summary-grid">
                <div><span>Verificati</span><strong>{integrityVerifiedCount}</strong></div>
                <div><span>Prime impronte</span><strong>{integrityBaselineCount}</strong></div>
                <div><span>Anomalie</span><strong>{integrityMismatchCount}</strong></div>
                <div><span>Da controllare</span><strong>{integrityPendingCount}</strong></div>
              </div>
              {integrityProgress && <div className="integrity-progress"><LoaderCircle className="spin" size={15}/>{integrityProgress}</div>}
              {integrityRunAt && <p className="overview-footnote">Ultimo controllo: {new Date(integrityRunAt).toLocaleString('it-IT')} · comprende anche i video nel cestino.</p>}
              {integrityResults.length > 0 && (
                <div className="integrity-results">
                  <strong>Risultati dell’ultima verifica</strong>
                  {integrityResults.slice(0, 8).map(result => (
                    <div className="integrity-result-row" key={result.id}>
                      <div className="integrity-result-copy">
                        <b>{result.name}</b>
                        <span>{result.detail}</span>
                      </div>
                      <span className={'integrity-result-status integrity-result-' + result.status}>
                        {result.status === 'verified' ? 'OK' : result.status === 'baseline' ? 'IMPRONTA CREATA' : result.status === 'mismatch' ? 'ANOMALIA' : 'ERRORE'}
                      </span>
                    </div>
                  ))}
                  {integrityResults.length > 8 && <p className="overview-footnote">Altri {integrityResults.length - 8} risultati sono disponibili nello stato riepilogativo.</p>}
                </div>
              )}
              
            </section>
          </article>
        </section>
      )}
      {activeSection === 'gallery' && (
      <section className="library">
        <div className="library-head"><div><div className="section-kicker">IL TUO ARCHIVIO</div><h2>I miei video <span>{visibleVideos.length}/{activeVideos.length}</span></h2></div><div className="library-tools"><div className="search-box"><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Cerca un video…" aria-label="Cerca un video"/></div><button className="trash-open-btn" type="button" onClick={() => setTrashOpen(true)}><Trash2 size={15}/> Cestino <span>{trashedVideos.length}</span></button></div></div>
        {loadingVideos ? <div className="empty-state"><LoaderCircle className="spin" size={24}/><p>Sto aprendo la cassaforte…</p></div> : visibleVideos.length === 0 ? (
          <div className="empty-state"><div className="empty-icon"><Film size={27}/></div><h3>{activeVideos.length ? 'Nessun risultato' : 'La tua galleria è vuota'}</h3><p>{activeVideos.length ? 'Prova con un altro nome.' : (trashedVideos.length ? 'I tuoi video sono nel cestino: puoi ripristinarli quando vuoi.' : 'Carica il tuo primo video: resterà privato finché non deciderai di condividerlo.')}</p>{!activeVideos.length && !trashedVideos.length && <button className="secondary-btn" type="button" onClick={openUploadDestination}><UploadCloud size={17}/> Seleziona video</button>}{!activeVideos.length && trashedVideos.length > 0 && <button className="secondary-btn" type="button" onClick={() => setTrashOpen(true)}><Trash2 size={16}/> Apri cestino</button>}</div>
        ) : (
          <div className="video-grid">{visibleVideos.map(item => (
            <article className="video-card" key={item.id}>
              <button className="video-preview encrypted-preview" style={thumbnails[item.path] ? { backgroundImage: 'linear-gradient(#0002,#0002),url("' + thumbnails[item.path] + '")', backgroundSize: 'cover', backgroundPosition: 'center' } : undefined} disabled={openingVideoId !== null || integrityChecking || Boolean(trashActionId)} onClick={() => item.encrypted ? openEncryptedVideo(item) : setError('Questo è un vecchio video non cifrato. Scaricalo e ricaricalo dopo la modifica per proteggerlo.') }>{thumbnails[item.path] ? <span className="thumb-play"><Play size={24} fill="currentColor"/></span> : <div className="video-placeholder">{openingVideoId === item.id ? <><LoaderCircle className="spin" size={32}/><span>APERTURA IN CORSO…</span></> : <><LockKeyhole size={32}/><span>{item.encrypted ? 'CIFRATO' : 'NON CIFRATO'}</span></>}</div>}<span className="private-tag"><LockKeyhole size={11}/> {item.encrypted ? 'AES-256' : 'VECCHIO FILE'}</span></button>
              <div className="video-info"><h3 title={item.displayName}>{item.displayName}</h3><div className="video-source"><HardDrive size={12}/>{item.providerLabel || 'Backblaze B2'}</div><div className="video-meta"><span><Clock3 size={13}/>{formatDate(item.created_at)}</span><span>{formatSize(item.size)}</span></div><div className="video-actions"><button className="share-btn" disabled={openingVideoId !== null || integrityChecking || Boolean(trashActionId)} onClick={() => createShare(item)}><Share2 size={14}/> Condividi</button>{item.encrypted && <button className="delete-btn" onClick={() => beginRename(item)} title="Modifica nome"><Pencil size={16}/></button>}<button className="delete-btn" onClick={() => deleteVideo(item)} title="Sposta nel cestino" disabled={Boolean(trashActionId) || integrityChecking}><Trash2 size={16}/></button></div></div>
            </article>
          ))}</div>
        )}
      </section>
      )}
      <footer className="dash-footer"><span>VAULT</span><span>PRIVATE VIDEO STORAGE</span></footer>



      {settingsHubOpen && <div className="modal-backdrop" onClick={() => setSettingsHubOpen(false)}><div className="share-modal settings-hub-modal" onClick={e => e.stopPropagation()}><button className="modal-close" type="button" onClick={() => setSettingsHubOpen(false)}><X size={18}/></button><div className="modal-icon"><Settings size={21}/></div><div className="section-kicker">CENTRO DI CONTROLLO</div><h2>Impostazioni</h2><p>Tutte le opzioni di Vault raccolte in un unico posto.</p><div className="settings-menu-list"><button className="settings-menu-item" type="button" onClick={() => {setSettingsHubOpen(false);setStorageOpen(true);}}><span className="settings-menu-icon"><HardDrive size={18}/></span><span><b>Archiviazione</b><small>Destinazione dei video e account Google collegati</small></span><ArrowUpRight size={16}/></button><button className="settings-menu-item" type="button" onClick={() => {setAccountName(session.user.user_metadata?.display_name || '');setAccountEmail(session.user.email || '');setError('');setMessage('');setSettingsHubOpen(false);setAccountOpen(true);}}><span className="settings-menu-icon"><UserRound size={18}/></span><span><b>Account</b><small>Profilo, email e password</small></span><ArrowUpRight size={16}/></button><button className="settings-menu-item" type="button" onClick={() => {setError('');setMessage('');setSettingsHubOpen(false);setSecurityOpen(true);loadSecurityData();}}><span className="settings-menu-icon"><ShieldCheck size={18}/></span><span><b>Sicurezza e privacy</b><small>Sessioni, notifiche, link e attività</small></span><ArrowUpRight size={16}/></button><button className="settings-menu-item" type="button" onClick={() => {if (integrityChecking) {setMessage('Attendi il termine del controllo di integrità.'); return;} setError('');setMessage('');setSettingsHubOpen(false);setSettingsOpen(true);}}><span className="settings-menu-icon"><KeyRound size={18}/></span><span><b>Frase segreta Vault</b><small>Modifica la frase e ricifra l'archivio</small></span><ArrowUpRight size={16}/></button></div></div></div>}
      {storageOpen && <div className="modal-backdrop" onClick={() => {if (!googleConnectBusy && !uploading) {setStorageOpen(false);setSettingsHubOpen(true);}}}><div className="share-modal settings-detail-modal" onClick={e => e.stopPropagation()}><button className="modal-back-btn" type="button" aria-label="Torna alle impostazioni" title="Torna alle impostazioni" disabled={googleConnectBusy || uploading} onClick={() => {setStorageOpen(false);setSettingsHubOpen(true);}}><ArrowLeft size={19}/></button><div className="modal-icon"><HardDrive size={21}/></div><div className="section-kicker">IMPOSTAZIONI DI ARCHIVIAZIONE</div><h2>Destinazione dei video</h2><p>Scegli dove salvare i prossimi video e gestisci gli account collegati.</p>
      <section className="storage-panel">
        <div className="storage-panel-head">
          <div>
            <div className="section-kicker">DESTINAZIONE DEI VIDEO</div>
            <h2>Dove vuoi salvarli?</h2>
            <p>Gestisci dove vengono salvati i tuoi video.</p>
          </div>
          {googleAccounts.length === 0 && <button className="secondary-share-btn storage-connect-btn" type="button" onClick={connectGoogleDrive} disabled={googleConnectBusy}>
            {googleConnectBusy ? <LoaderCircle className="spin" size={16}/> : <HardDrive size={16}/>}
            {googleConnectBusy ? 'Apro Google…' : 'Collega un account Google'}
          </button>}
        </div>
        <div className="storage-destination-row">
          <label htmlFor="vault-storage-destination">Salva i prossimi video in</label>
          <select id="vault-storage-destination" value={storageDestination} onChange={event => setStorageDestination(event.target.value)} disabled={uploading}>
            <option value="backblaze">Backblaze B2 · 2 GB personali</option>
            {googleAccounts.map(account => <option key={account.id} value={'google:' + account.id}>Google Drive · {account.email}</option>)}
          </select>
        </div>
        {googleAccounts.length > 1 && <div className="storage-error"><AlertCircle size={15}/><span>Vault ha rilevato più account Google già collegati. Non verranno aggiunti altri account: scegli quello che vuoi mantenere e scollega gli altri uno alla volta. I video resteranno nei rispettivi Drive.</span></div>}
        <div className="storage-account-list">
          {googleAccounts.length === 0
            ? <p className="storage-muted">Nessun account Google collegato. Puoi collegarne uno per usare il suo spazio Drive.</p>
            : googleAccounts.map(account => (
              <div className="storage-account-row" key={account.id}>
                <div className="storage-account-copy">
                  <b>{account.email}</b>
                  <span>{account.status === 'error' ? 'Connessione da ripristinare' : 'Cartella: Vault - video cifrati'}</span>
                  {account.quotaError && <span className="storage-account-error">Per mostrare lo spazio totale, aggiorna le autorizzazioni Google.</span>}
                  {account.error && <span className="storage-account-error">{account.error}</span>}
                </div>
                <div className="storage-account-actions">
                  {account.status === 'error' && <button type="button" onClick={connectGoogleDrive} disabled={googleConnectBusy}>Ricollega</button>}
                  <button type="button" onClick={() => disconnectGoogleDrive(account)} disabled={Boolean(googleDisconnectId)}>{googleDisconnectId === account.id ? 'Scollego…' : 'Scollega'}</button>
                </div>
              </div>
            ))}
        </div>
        {googleDriveError && <div className="storage-error"><AlertCircle size={15}/><span>{googleDriveError}</span></div>}
        {googleAccounts.some(account => account.quotaError) && <button className="secondary-share-btn" type="button" onClick={connectGoogleDrive} disabled={googleConnectBusy}>{googleConnectBusy ? <LoaderCircle className="spin" size={16}/> : <HardDrive size={16}/>} Aggiorna autorizzazioni Google Drive</button>}
        {googleDriveQuota && <p className="storage-note">Google Drive: {formatSize(googleDriveQuota.usedBytes)} utilizzati su {googleDriveQuota.limitBytes == null ? 'spazio senza limite indicato' : formatSize(googleDriveQuota.limitBytes)} totali.</p>}
        <p className="storage-note">Puoi collegare un solo account Google alla volta. Per cambiarlo, scollega quello attuale e collega il nuovo. I video già presenti nel Drive non vengono eliminati.</p>
      </section>
      </div></div>}
      {accountOpen && <div className="modal-backdrop" onClick={() => {if (!accountBusy) {setAccountOpen(false);setSettingsHubOpen(true);}}}><div className="share-modal account-modal" onClick={e => e.stopPropagation()}><button className="modal-back-btn" type="button" aria-label="Torna alle impostazioni" title="Torna alle impostazioni" disabled={accountBusy} onClick={() => {setAccountOpen(false);setSettingsHubOpen(true);}}><ArrowLeft size={19}/></button><div className="modal-icon"><UserRound size={21}/></div><div className="section-kicker">IL TUO ACCOUNT</div><h2>Profilo e credenziali</h2><p>Gestisci i dati del tuo account.</p><div className="account-field"><label>Email attuale</label><div className="account-current">{session.user.email}</div></div><label>Nome visualizzato</label><div className="input-wrap"><UserRound size={17}/><input value={accountName} onChange={e => setAccountName(e.target.value)} maxLength={60} placeholder="Nome profilo"/></div><button className="primary-btn copy-btn" type="button" disabled={accountBusy} onClick={saveAccountName}>{accountBusy ? <LoaderCircle className="spin" size={16}/> : <Check size={16}/>} Salva nome</button><div className="account-divider"/><label>Nuovo indirizzo email</label><div className="input-wrap"><Mail size={17}/><input type="email" value={accountEmail} onChange={e => setAccountEmail(e.target.value)} autoComplete="email" placeholder="nuova@email.com"/></div><button className="secondary-share-btn" type="button" disabled={accountBusy} onClick={requestAccountEmailChange}>Richiedi cambio email</button><p className="card-sub account-hint">Il cambio potrebbe richiedere la conferma tramite email.</p><div className="account-divider"/><label>Password attuale</label><div className="input-wrap"><KeyRound size={17}/><input type="password" value={currentAccountPassword} onChange={e => setCurrentAccountPassword(e.target.value)} autoComplete="current-password" placeholder="Password attuale"/></div><label>Nuova password</label><div className="input-wrap"><KeyRound size={17}/><input type="password" value={newAccountPassword} onChange={e => setNewAccountPassword(e.target.value)} minLength={8} autoComplete="new-password" placeholder="Almeno 8 caratteri"/></div><label>Conferma nuova password</label><div className="input-wrap"><KeyRound size={17}/><input type="password" value={confirmAccountPassword} onChange={e => setConfirmAccountPassword(e.target.value)} minLength={8} autoComplete="new-password" placeholder="Ripeti la nuova password"/></div><button className="secondary-share-btn" type="button" disabled={accountBusy || !currentAccountPassword || newAccountPassword.length < 8 || !confirmAccountPassword} onClick={updateAccountPassword}>Aggiorna password</button>{error && <div className="notice error"><AlertCircle size={16}/>{error}</div>}{message && <div className="notice success"><Check size={16}/>{message}</div>}</div></div>}
      {securityOpen && <div className="modal-backdrop" onClick={() => {setSecurityOpen(false);setSettingsHubOpen(true);}}><div className="share-modal security-modal" onClick={e => e.stopPropagation()}><button className="modal-back-btn" type="button" aria-label="Torna alle impostazioni" title="Torna alle impostazioni" onClick={() => {setSecurityOpen(false);setSettingsHubOpen(true);}}><ArrowLeft size={19}/></button><div className="modal-icon"><ShieldCheck size={21}/></div><div className="section-kicker">CONTROLLO E PROTEZIONE</div><h2>Centro sicurezza</h2><p>Gestisci i link e le sessioni attive.</p><button className="secondary-share-btn" type="button" onClick={enableBrowserNotifications} disabled={notificationsEnabled}>{notificationsEnabled ? <><Check size={16}/> Notifiche locali attive</> : 'Attiva notifiche su questo dispositivo'}</button><p className="account-hint">Notifiche del browser solo mentre Vault è aperto; non sono avvisi push quando il sito è chiuso.</p><div className="security-device"><Smartphone size={18}/><div><b>Sessione corrente</b><span>{getDeviceLabel()}</span></div><span className="current-device-pill">ATTIVA</span></div><div className="security-section-head"><h3>Sessioni riconosciute</h3><span className="account-hint">Dagli accessi recenti</span></div><div className="security-list">{activity.filter(entry => entry.event_type === 'login').slice(0,5).map(entry => <div className="security-row" key={entry.id}><div className="security-row-main"><b>{entry.details || 'Accesso registrato'}</b><span>{new Date(entry.created_at).toLocaleString('it-IT')}</span></div></div>)}</div><p className="account-hint">Questa è la cronologia degli accessi registrati da Vault, non l’elenco live delle sessioni aperte.</p><button className="secondary-share-btn" type="button" onClick={signOutOtherSessions}>Disconnetti gli altri dispositivi</button><p className="account-hint">Supabase consente di revocare le altre sessioni, ma non fornisce a questa app l’elenco dettagliato dei dispositivi. I token di accesso già emessi possono restare validi fino alla scadenza.</p><div className="account-divider"/><div className="security-section-head"><h3>Avvisi</h3><span className="account-hint">{securityAlerts.length} da controllare</span></div>{securityAlerts.length ? <div className="security-list">{securityAlerts.map(share => { const expired = new Date(share.expires_at).getTime() <= Date.now(); return <div className="security-row" key={'alert-'+share.id}><div className="security-row-main"><b>{share.file_name}</b><span>{expired ? 'Link scaduto: la copia sarà rimossa' : 'Link in scadenza entro 15 minuti'}</span></div><span className="current-device-pill">{expired ? 'SCADUTO' : 'IN SCADENZA'}</span></div>; })}</div> : <div className="security-empty">Nessun link in scadenza nei prossimi 15 minuti.</div>}<div className="account-divider"/><div className="security-section-head"><h3>Link condivisi</h3><button className="text-btn" type="button" onClick={loadSecurityData}>Aggiorna</button></div>{error && <div className="notice error"><AlertCircle size={16}/>{error}</div>}{message && <div className="notice success"><Check size={16}/>{message}</div>}{securityLoading ? <div className="incoming-share-status"><LoaderCircle className="spin" size={17}/> Caricamento…</div> : shares.length === 0 ? <div className="security-empty">Non hai ancora creato link condivisi.</div> : <div className="security-list">{shares.map(share => { const expired = Boolean(share.expires_at && new Date(share.expires_at).getTime() <= Date.now()); const revoked = Boolean(share.revoked_at); const validity = share.expires_at ? 'scade ' + new Date(share.expires_at).toLocaleString('it-IT') : 'senza scadenza'; return <div className="security-row" key={share.id}><div className="security-row-main"><b>{share.file_name}</b><span>{revoked ? (expired ? 'Scaduto e ripulito' : 'Revocato') : expired ? 'Scaduto' : 'Attivo'} · {validity}</span></div>{!revoked && <button className="revoke-btn" type="button" onClick={() => revokeShare(share)}>{expired ? 'Pulisci' : 'Revoca'}</button>}</div>; })}</div>}<div className="account-divider"/><div className="security-section-head"><h3>Attività recenti</h3><span className="account-hint">Ultime 40 azioni</span></div><p className="account-hint">Registro applicativo: annota le operazioni eseguite da Vault, ma non è un registro forense indipendente o non modificabile.</p>{activity.length === 0 ? <div className="security-empty">Le attività appariranno qui.</div> : <div className="security-list activity-list">{activity.map(entry => <div className="activity-row" key={entry.id}><div><b>{{login:'Accesso',video_uploaded:'Video caricato',video_opened:'Video aperto',video_renamed:'Video rinominato',video_deleted:(entry.details || '').includes('cestino') ? ((entry.details || '').includes('definitivamente') ? 'Video eliminato definitivamente' : 'Video spostato nel cestino') : 'Video eliminato',share_created:'Link creato',share_revoked:'Link revocato',password_changed:'Password aggiornata',email_change_requested:'Cambio email richiesto',other_sessions_signed_out:'Altre sessioni revocate',vault_unlocked:'Cassaforte sbloccata'}[entry.event_type] || 'Attività'}</b><span>{entry.item_name || entry.details || '—'}</span></div><time>{new Date(entry.created_at).toLocaleString('it-IT')}</time></div>)}</div>}</div></div>}
      {settingsOpen && <div className="modal-backdrop" onClick={() => {if (!rotationBusy) {setSettingsOpen(false);setSettingsHubOpen(true);}}}><div className="share-modal settings-modal" onClick={e => e.stopPropagation()}><button className="modal-back-btn" type="button" aria-label="Torna alle impostazioni" title="Torna alle impostazioni" disabled={rotationBusy} onClick={() => {setSettingsOpen(false);setSettingsHubOpen(true);}}><ArrowLeft size={19}/></button><div className="modal-icon"><KeyRound size={21}/></div><div className="section-kicker">IMPOSTAZIONI DI SICUREZZA</div><h2>Modifica frase segreta</h2><p>La modifica aggiornerà la cifratura di tutti i video.</p><form onSubmit={changeVaultPassphrase}><label>Frase segreta attuale</label><div className="input-wrap"><KeyRound size={17}/><input type="password" value={currentVaultPassphrase} onChange={e => setCurrentVaultPassphrase(e.target.value)} autoComplete="current-password" required placeholder="Inserisci la frase attuale"/></div><label>Nuova frase segreta</label><div className="input-wrap"><KeyRound size={17}/><input type={showNewVaultPassphrase ? 'text' : 'password'} value={newVaultPassphrase} onChange={e => setNewVaultPassphrase(e.target.value)} minLength={12} autoComplete="new-password" required placeholder="Almeno 12 caratteri"/><button className="eye-btn" type="button" onClick={() => setShowNewVaultPassphrase(v => !v)} aria-label="Mostra nuova frase">{showNewVaultPassphrase ? <EyeOff size={17}/> : <Eye size={17}/>}</button></div><label>Conferma nuova frase</label><div className="input-wrap"><KeyRound size={17}/><input type={showNewVaultPassphraseConfirm ? 'text' : 'password'} value={newVaultPassphraseConfirm} onChange={e => setNewVaultPassphraseConfirm(e.target.value)} minLength={12} autoComplete="new-password" required placeholder="Ripeti la nuova frase"/><button className="eye-btn" type="button" onClick={() => setShowNewVaultPassphraseConfirm(v => !v)} aria-label="Mostra conferma nuova frase">{showNewVaultPassphraseConfirm ? <EyeOff size={17}/> : <Eye size={17}/>}</button></div><p className="card-sub settings-warning">Non chiudere la pagina durante la procedura. Gli originali vengono eliminati solo dopo la verifica di tutte le nuove copie.</p><button className="primary-btn copy-btn" disabled={rotationBusy}>{rotationBusy ? <><LoaderCircle className="spin" size={17}/> Aggiornamento in corso…</> : <><ShieldCheck size={17}/> Ricifra e aggiorna la frase</>}</button></form>{rotationProgress && <div className="incoming-share-status"><LoaderCircle className="spin" size={17}/>{rotationProgress}</div>}</div></div>}
      {trashOpen && <div className="modal-backdrop" onClick={() => !trashActionId && setTrashOpen(false)}><div className="share-modal trash-modal" onClick={e => e.stopPropagation()}><button className="modal-close" disabled={Boolean(trashActionId)} onClick={() => setTrashOpen(false)}><X size={18}/></button><div className="modal-icon"><Trash2 size={21}/></div><div className="section-kicker">RECUPERO DEI CONTENUTI</div><h2>Cestino</h2><p>I video qui restano nel provider cloud e continuano a occupare spazio. Non vengono eliminati automaticamente: puoi ripristinarli oppure eliminarli definitivamente quando decidi tu.</p>{trashedVideos.length === 0 ? <div className="security-empty">Il cestino è vuoto.</div> : <><div className="trash-bulk-actions"><button type="button" className="trash-restore-btn" disabled={Boolean(trashActionId) || integrityChecking} onClick={restoreAllTrashedVideos}>{trashActionId === 'bulk-restore' ? <LoaderCircle className="spin" size={14}/> : <RefreshCw size={14}/>} Recupera tutto</button><button type="button" className="trash-permanent-btn" disabled={Boolean(trashActionId) || integrityChecking} onClick={emptyTrash}>{trashActionId === 'bulk-empty' ? <LoaderCircle className="spin" size={14}/> : <Trash2 size={14}/>} Svuota cestino</button></div>{trashBulkProgress && <div className="incoming-share-status"><LoaderCircle className="spin" size={16}/>{trashBulkProgress}</div>}<div className="trash-list">{trashedVideos.map(item => <div className="trash-row" key={item.id}><div className="trash-row-copy"><b>{item.displayName || getDisplayName(item.name)}</b><span>{item.providerLabel} · {formatSize(item.size)} · nel cestino dal {new Date(item.trashedAt).toLocaleDateString('it-IT')}</span></div><div className="trash-row-actions"><button type="button" className="trash-restore-btn" disabled={Boolean(trashActionId) || integrityChecking} onClick={() => restoreVideo(item)}>{trashActionId === item.id ? <LoaderCircle className="spin" size={14}/> : <RefreshCw size={14}/>} Ripristina</button><button type="button" className="trash-permanent-btn" disabled={Boolean(trashActionId) || integrityChecking} onClick={() => permanentlyDeleteVideo(item)}><Trash2 size={14}/> Elimina</button></div></div>)}</div></>}</div></div>}
      {previewUrl && <div className="modal-backdrop" onClick={() => {URL.revokeObjectURL(previewUrl);setPreviewUrl('');setPreviewName('');}}><div className="share-modal video-modal" onClick={e => e.stopPropagation()}><button className="modal-close" onClick={() => {URL.revokeObjectURL(previewUrl);setPreviewUrl('');setPreviewName('');}}><X size={18}/></button><div className="section-kicker">DECIFRATO SOLO IN MEMORIA</div><h2>{previewName}</h2><div className="video-player-wrap"><video ref={videoElementRef} src={previewUrl} controls autoPlay playsInline style={{width:'100%',maxHeight:'60vh',marginTop:16,background:'#000'}}/>{!isAppleVideoDevice() && <button className="fullscreen-btn" onClick={requestVideoFullscreen}><Maximize2 size={17}/> Schermo intero</button>}</div></div></div>}
      {renameItem && <div className="modal-backdrop" onClick={() => !renameBusy && setRenameItem(null)}><div className="share-modal" onClick={e => e.stopPropagation()}><button className="modal-close" onClick={() => !renameBusy && setRenameItem(null)}><X size={18}/></button><div className="modal-icon"><Pencil size={21}/></div><div className="section-kicker">MODIFICA VIDEO</div><h2>Rinomina video</h2><p>Modifica il nome con cui compare nella tua libreria. Il contenuto cifrato non viene modificato.</p><form onSubmit={saveRename}><input className="rename-input" value={renameValue} onChange={e => setRenameValue(e.target.value)} maxLength={100} autoFocus placeholder="Nome del video"/><button className="primary-btn copy-btn" disabled={renameBusy}>{renameBusy ? <LoaderCircle className="spin" size={17}/> : <Check size={17}/>} Salva nome</button></form></div></div>}
      {shareItem && <div className="modal-backdrop" onClick={() => {setShareItem(null);setShareUrl('');setCopyFile(null);}}><div className="share-modal" onClick={e => e.stopPropagation()}><button className="modal-close" onClick={() => {setShareItem(null);setShareUrl('');setCopyFile(null);}}><X size={18}/></button><div className="modal-icon"><Share2 size={21}/></div><div className="section-kicker">CONDIVISIONE SICURA</div><h2>Condividi questo video</h2><p>Crea un link di sola visualizzazione per questo video. Puoi scegliere una scadenza oppure mantenerlo attivo fino alla revoca.</p><div className="share-file"><Film size={17}/><span>{shareItem.displayName || getDisplayName(shareItem.name)}</span></div><label className="share-duration-label">Validità del link</label><select className="share-duration-select" value={shareDuration} onChange={e => setShareDuration(e.target.value)} disabled={shareBusy}><option value="3600">1 ora</option><option value="86400">24 ore</option><option value="604800">7 giorni</option><option value="permanent">Senza scadenza · fino alla revoca</option></select><button className="secondary-share-btn" disabled={shareBusy} onClick={() => createShareLink(shareDuration === 'permanent' ? null : Number(shareDuration))}>{shareBusy && !copyFile ? <LoaderCircle className="spin" size={16}/> : shareDuration === 'permanent' ? <ShieldCheck size={16}/> : <Clock3 size={16}/>} {shareDuration === 'permanent' ? 'Crea link permanente' : 'Crea link temporaneo'}</button>{shareUrl && <><div className="share-link">{shareUrl}</div><button className="primary-btn copy-btn" onClick={copyShare}>{copied ? <><Check size={17}/> Link copiato</> : <><Copy size={17}/> Copia link</>}</button></>}<div className="share-divider">OPPURE</div><button className="primary-btn copy-btn" disabled={shareBusy} onClick={copyFile ? sendPreparedCopy : prepareCopy}>{shareBusy ? <><LoaderCircle className="spin" size={17}/> Preparo la copia…</> : copyFile ? <><Share2 size={17}/> Invia la copia</> : <><Download size={17}/> Prepara una copia da inviare</>}</button>{shareBusy && shareStage && <div className="share-upload-status" aria-live="polite"><span>{shareStage}</span>{shareProgress !== null && <><div className="share-upload-progress" role="progressbar" aria-label="Caricamento della copia condivisa" aria-valuemin={0} aria-valuemax={100} aria-valuenow={shareProgress}><span style={{ width: shareProgress + '%' }}/></div><small>{shareProgress}%</small></>}</div>}<div className="expiry-note"><ShieldCheck size={14}/> I link permettono soltanto la visualizzazione del singolo video. Puoi revocarli in qualsiasi momento; le copie già scaricate non possono essere richiamate.</div></div></div>}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
