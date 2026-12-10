import test from 'node:test';
import assert from 'node:assert/strict';
import { putBlobWithProgress } from '../lib/b2-upload.js';

class FakeXMLHttpRequest {
  constructor() {
    this.upload = {};
    this.headers = {};
    this.status = 0;
  }
  open(method, url, async) {
    this.method = method;
    this.url = url;
    this.async = async;
  }
  setRequestHeader(name, value) {
    this.headers[name] = value;
  }
  send(blob) {
    this.body = blob;
  }
}

test('uploads a Blob with PUT and reports byte progress', async () => {
  const xhr = new FakeXMLHttpRequest();
  const progress = [];
  const blob = new Blob(['hello']);
  const pending = putBlobWithProgress('https://b2.example/upload', blob, {
    xhrFactory: () => xhr,
    onProgress: value => progress.push(value),
  });

  assert.equal(xhr.method, 'PUT');
  assert.equal(xhr.async, true);
  assert.equal(xhr.headers['Content-Type'], 'application/octet-stream');
  assert.equal(xhr.body, blob);

  xhr.upload.onprogress({ lengthComputable: true, loaded: 2, total: 5 });
  xhr.status = 200;
  xhr.onload();

  assert.deepEqual(await pending, { status: 200 });
  assert.deepEqual(progress, [{ loaded: 2, total: 5, percent: 40 }]);
});

test('rejects HTTP errors with the returned status code', async () => {
  const xhr = new FakeXMLHttpRequest();
  const pending = putBlobWithProgress('https://b2.example/upload', new Blob(['x']), {
    xhrFactory: () => xhr,
  });
  xhr.status = 403;
  xhr.onload();

  await assert.rejects(pending, error => {
    assert.equal(error.status, 403);
    assert.match(error.message, /HTTP 403/);
    return true;
  });
});

test('marks browser/network upload failures as retryable network errors', async () => {
  const xhr = new FakeXMLHttpRequest();
  const pending = putBlobWithProgress('https://b2.example/upload', new Blob(['x']), {
    xhrFactory: () => xhr,
  });
  xhr.onerror();

  await assert.rejects(pending, error => {
    assert.equal(error.isNetworkError, true);
    assert.match(error.message, /connessione/);
    return true;
  });
});
