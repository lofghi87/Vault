const VLT1_MAGIC = new Uint8Array([86, 76, 84, 49]);
const VLT2_MAGIC = new Uint8Array([86, 76, 84, 50]);
const HEADER_SIZE = 32;
const NONCE_SIZE = 12;
const TAG_SIZE = 16;
const RECORD_OVERHEAD = NONCE_SIZE + TAG_SIZE;
const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;
const MIN_CHUNK_SIZE = 64 * 1024;
const MAX_CHUNK_SIZE = 16 * 1024 * 1024;

function getWorkerCount() {
  const agent = typeof navigator === 'undefined' ? '' : (navigator.userAgent || '');
  if (/iPhone|iPad|iPod/.test(agent)) return 2;
  const cores = typeof navigator === 'undefined' ? 4 : Number(navigator.hardwareConcurrency || 4);
  return Math.max(2, Math.min(4, Math.floor(cores / 2) || 2));
}

function hasMagic(bytes, magic) {
  return bytes?.length >= magic.length && magic.every((byte, index) => bytes[index] === byte);
}

export function isVlt2Header(value) {
  const bytes = value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array();
  return hasMagic(bytes, VLT2_MAGIC);
}

function createHeader(size, chunkSize) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Il video selezionato è vuoto o troppo grande.');
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error('Dimensione dei blocchi di cifratura non valida.');
  }
  const chunkCount = Math.ceil(size / chunkSize);
  if (!Number.isSafeInteger(chunkCount) || chunkCount <= 0 || chunkCount > 0xffffffff) {
    throw new Error('Il video contiene troppi blocchi da cifrare.');
  }
  const header = new Uint8Array(HEADER_SIZE);
  header.set(VLT2_MAGIC, 0);
  header.set(crypto.getRandomValues(new Uint8Array(12)), 20);
  const view = new DataView(header.buffer);
  view.setUint32(4, chunkSize, false);
  view.setBigUint64(8, BigInt(size), false);
  view.setUint32(16, chunkCount, false);
  return { header, chunkCount };
}

function parseHeader(value, actualFileSize) {
  const header = value instanceof Uint8Array ? value : new Uint8Array(value);
  if (header.length !== HEADER_SIZE || !hasMagic(header, VLT2_MAGIC)) {
    throw new Error('Formato VLT2 non riconosciuto.');
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const chunkSize = view.getUint32(4, false);
  const plainSizeBig = view.getBigUint64(8, false);
  const chunkCount = view.getUint32(16, false);
  if (plainSizeBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Dimensione video non supportata.');
  const plainSize = Number(plainSizeBig);
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error('Dimensione dei blocchi VLT2 non valida.');
  }
  const expectedChunks = Math.ceil(plainSize / chunkSize);
  if (!Number.isSafeInteger(plainSize) || plainSize <= 0 || chunkCount !== expectedChunks || chunkCount <= 0) {
    throw new Error('Intestazione VLT2 non valida.');
  }
  const expectedFileSize = HEADER_SIZE + plainSize + chunkCount * RECORD_OVERHEAD;
  if (!Number.isSafeInteger(expectedFileSize) || expectedFileSize !== actualFileSize) {
    throw new Error('Il file VLT2 è incompleto o ha una dimensione non valida.');
  }
  return { header, chunkSize, plainSize, chunkCount };
}

function createAdditionalData(header, index) {
  const aad = new Uint8Array(HEADER_SIZE + 4);
  aad.set(header, 0);
  new DataView(aad.buffer).setUint32(HEADER_SIZE, index, false);
  return aad;
}

async function readBlobRange(blob, start, endExclusive) {
  const part = blob.slice(start, endExclusive);
  try {
    return await part.arrayBuffer();
  } catch (arrayBufferError) {
    try {
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => reader.result instanceof ArrayBuffer
          ? resolve(reader.result)
          : reject(new Error('Il dispositivo non ha restituito i dati del video.'));
        reader.onerror = () => reject(reader.error || new Error('Lettura del video non riuscita.'));
        reader.onabort = () => reject(new Error('Lettura del video interrotta.'));
        reader.readAsArrayBuffer(part);
      });
    } catch (fileReaderError) {
      throw new Error(
        'Il dispositivo non riesce a leggere un blocco del video. ArrayBuffer: ' +
        (arrayBufferError?.message || 'errore di lettura') +
        '; FileReader: ' + (fileReaderError?.message || 'errore di lettura')
      );
    }
  }
}

async function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof Blob !== 'undefined' && value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error('Il provider non ha restituito un blocco binario valido.');
}

async function runWorkers(count, workerCount, worker) {
  let next = 0;
  const workers = Array.from({ length: Math.min(count, workerCount) }, async () => {
    while (true) {
      const index = next++;
      if (index >= count) return;
      await worker(index);
    }
  });
  await Promise.all(workers);
}

async function encryptVlt2(blob, key, chunkSize = DEFAULT_CHUNK_SIZE) {
  if (!blob || typeof blob.slice !== 'function') throw new Error('File video non valido.');
  const { header, chunkCount } = createHeader(Number(blob.size), chunkSize);
  const records = new Array(chunkCount);
  await runWorkers(chunkCount, getWorkerCount(), async index => {
    const start = index * chunkSize;
    const end = Math.min(blob.size, start + chunkSize);
    const plain = await readBlobRange(blob, start, end);
    const iv = crypto.getRandomValues(new Uint8Array(NONCE_SIZE));
    const cipher = await crypto.subtle.encrypt({
      name: 'AES-GCM',
      iv,
      additionalData: createAdditionalData(header, index),
      tagLength: 128,
    }, key, plain);
    const record = new Uint8Array(NONCE_SIZE + cipher.byteLength);
    record.set(iv, 0);
    record.set(new Uint8Array(cipher), NONCE_SIZE);
    records[index] = record;
  });
  return new Blob([header, ...records], { type: 'application/octet-stream' });
}

async function decryptVlt2FromRange(totalSize, key, mime, readRange) {
  if (!Number.isSafeInteger(Number(totalSize)) || Number(totalSize) <= HEADER_SIZE) {
    throw new Error('Dimensione del video cifrato non valida.');
  }
  const headerBytes = await toBytes(await readRange(0, HEADER_SIZE - 1));
  if (headerBytes.length !== HEADER_SIZE) throw new Error('Intestazione VLT2 incompleta.');
  const parsed = parseHeader(headerBytes, Number(totalSize));
  const parts = new Array(parsed.chunkCount);
  await runWorkers(parsed.chunkCount, getWorkerCount(), async index => {
    const plainOffset = index * parsed.chunkSize;
    const plainLength = Math.min(parsed.chunkSize, parsed.plainSize - plainOffset);
    const recordStart = HEADER_SIZE + index * (parsed.chunkSize + RECORD_OVERHEAD);
    const recordLength = plainLength + RECORD_OVERHEAD;
    const record = await toBytes(await readRange(recordStart, recordStart + recordLength - 1));
    if (record.length !== recordLength) throw new Error('Un blocco del video è incompleto.');
    const iv = record.subarray(0, NONCE_SIZE);
    const ciphertext = record.subarray(NONCE_SIZE);
    const plain = await crypto.subtle.decrypt({
      name: 'AES-GCM',
      iv,
      additionalData: createAdditionalData(parsed.header, index),
      tagLength: 128,
    }, key, ciphertext);
    parts[index] = plain;
  });
  return new Blob(parts, { type: mime || 'video/mp4' });
}

export async function encryptVideo(file, key, options = {}) {
  const chunkSize = Number(options.chunkSize || DEFAULT_CHUNK_SIZE);
  return encryptVlt2(file, key, chunkSize);
}

export async function decryptVideoFromRange(totalSize, key, mime, readRange) {
  if (typeof readRange !== 'function') throw new TypeError('È necessaria una funzione di lettura per intervalli.');
  return decryptVlt2FromRange(Number(totalSize), key, mime, readRange);
}

export async function decryptVideo(blob, key, mime) {
  if (!blob || typeof blob.slice !== 'function' || !Number.isSafeInteger(Number(blob.size))) {
    throw new Error('File cifrato non valido.');
  }
  if (blob.size < 4) throw new Error('Formato cifrato non riconosciuto.');
  const prefix = new Uint8Array(await readBlobRange(blob, 0, 4));
  if (hasMagic(prefix, VLT2_MAGIC)) {
    return decryptVlt2FromRange(blob.size, key, mime, (start, end) => readBlobRange(blob, start, end + 1));
  }
  if (!hasMagic(prefix, VLT1_MAGIC)) throw new Error('Formato cifrato non riconosciuto.');
  const data = new Uint8Array(await blob.arrayBuffer());
  if (data.length < 32) throw new Error('File VLT1 incompleto.');
  const plain = await crypto.subtle.decrypt({
    name: 'AES-GCM',
    iv: data.subarray(4, 16),
    tagLength: 128,
  }, key, data.subarray(16));
  return new Blob([plain], { type: mime || 'video/mp4' });
}
