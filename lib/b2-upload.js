export function putBlobWithProgress(url, blob, options = {}) {
  if (typeof url !== 'string' || !url) throw new TypeError('URL di caricamento non valido.');
  if (!blob || typeof blob.size !== 'number') throw new TypeError('Blob da caricare non valido.');

  const createRequest = options.xhrFactory || (() => new XMLHttpRequest());

  return new Promise((resolve, reject) => {
    let xhr;
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };

    try {
      xhr = createRequest();
      xhr.open('PUT', url, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');

      xhr.upload.onprogress = event => {
        if (!event.lengthComputable || !Number.isFinite(event.total) || event.total <= 0) return;
        const loaded = Math.max(0, Math.min(Number(event.loaded) || 0, event.total));
        const total = Number(event.total);
        options.onProgress?.({
          loaded,
          total,
          percent: Math.min(100, Math.round((loaded / total) * 100)),
        });
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          finish(resolve, { status: xhr.status });
          return;
        }
        const error = new Error('Backblaze ha rifiutato il trasferimento (HTTP ' + xhr.status + ').');
        error.status = xhr.status;
        finish(reject, error);
      };

      xhr.onerror = () => {
        const error = new Error('La connessione con Backblaze è stata interrotta o bloccata dal browser.');
        error.isNetworkError = true;
        finish(reject, error);
      };

      xhr.onabort = () => {
        const error = new Error('Il trasferimento verso Backblaze è stato interrotto.');
        error.isNetworkError = true;
        finish(reject, error);
      };

      xhr.ontimeout = () => {
        const error = new Error('Il trasferimento verso Backblaze è scaduto.');
        error.isNetworkError = true;
        finish(reject, error);
      };

      xhr.send(blob);
    } catch (error) {
      finish(reject, error);
    }
  });
}
