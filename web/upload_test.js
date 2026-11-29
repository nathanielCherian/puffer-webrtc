'use strict';

// node --test web/upload_test.js   (no dependencies; fetch is replaced by a fake server)
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
const { Uploader } = require('./upload.js');

// A fake /client-log: stores records by seq like the server, and can be told
// to never answer (hang), to store but never answer (lostResponse), or to fail.
function fakeServer() {
  const srv = { stored: [], maxSeq: 0, requests: 0, gzipRequests: 0, bodyBytes: 0, mode: 'ok' };
  globalThis.fetch = (url, { body, signal, headers }) => new Promise((resolve, reject) => {
    srv.requests++;
    const gzip = headers['Content-Encoding'] === 'gzip';
    if (gzip) srv.gzipRequests++;
    srv.bodyBytes += gzip ? body.byteLength : body.length;
    const json = gzip ? zlib.gunzipSync(Buffer.from(body)).toString() : body;
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort);
    const store = () => {
      for (const r of JSON.parse(json).records) {
        if (r.seq <= srv.maxSeq) continue;
        srv.maxSeq = r.seq;
        srv.stored.push(r.seq);
      }
    };
    if (srv.mode === 'hang') return;
    if (srv.mode === 'lostResponse') { store(); return; }
    if (srv.mode === 'gone') return resolve({ ok: false, status: 404, statusText: 'Not Found' });
    if (srv.mode === 'error') return resolve({ ok: false, status: 502, statusText: 'Bad Gateway' });
    store();
    resolve({ ok: true, status: 200, statusText: 'OK' });
  });
  return srv;
}
const rec = (i) => ({ t: i, perf: i, kind: 'stats', data: { i, pad: 'x'.repeat(100) } });
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

test('a request that never answers does not stop later uploads', async () => {
  const srv = fakeServer();
  const errors = [];
  const up = new Uploader({ timeoutMs: 50, onError: (e) => errors.push(e.message) });
  up.setSession('s');
  for (let i = 0; i < 5; i++) up.push(rec(i));
  srv.mode = 'hang';
  assert.strictEqual(await up.flush(), false);
  assert.match(errors[0], /no response within 50 ms/);
  assert.strictEqual(up.queue.length, 5);
  srv.mode = 'ok';
  for (let i = 5; i < 8; i++) up.push(rec(i));
  assert.strictEqual(await up.flush(), true);
  assert.deepStrictEqual(srv.stored, range(1, 8));
  assert.strictEqual(up.uploadedRecords, 8);
});

test('finish is bounded when the upload path is dead', async () => {
  const srv = fakeServer();
  const up = new Uploader({ timeoutMs: 60000 });
  up.setSession('s');
  for (let i = 0; i < 5; i++) up.push(rec(i));
  srv.mode = 'hang';
  up.flush(); // periodic upload stuck in flight
  const t0 = performance.now();
  assert.strictEqual(await up.finish(100), false);
  assert.ok(performance.now() - t0 < 500, 'finish returned promptly');
  assert.strictEqual(up.queue.length, 5);
});

test('finish takes over from a stuck upload and delivers everything once', async () => {
  const srv = fakeServer();
  const up = new Uploader({ timeoutMs: 60000 });
  up.setSession('s');
  for (let i = 0; i < 5; i++) up.push(rec(i));
  srv.mode = 'lostResponse'; // server stored 1..5 but the browser never hears back
  up.flush();
  await new Promise((r) => setTimeout(r, 50));
  srv.mode = 'ok';
  up.push(rec(5));
  assert.strictEqual(await up.finish(1000), true);
  assert.deepStrictEqual(srv.stored, range(1, 6));
});

test('a failed batch keeps every record queued, in order', async () => {
  const srv = fakeServer();
  const up = new Uploader({ maxBatchBytes: 500 });
  up.setSession('s');
  for (let i = 0; i < 20; i++) up.push(rec(i));
  srv.mode = 'error';
  assert.strictEqual(await up.flush(), false);
  assert.strictEqual(srv.requests, 1);
  assert.strictEqual(up.queue.length, 20);
  srv.mode = 'ok';
  assert.strictEqual(await up.flush(), true);
  assert.ok(srv.requests > 5, 'backlog sent in several size-capped requests');
  assert.deepStrictEqual(srv.stored, range(1, 20));
});

test('nothing is sent before the session id is known; 404 stops retrying', async () => {
  const srv = fakeServer();
  const up = new Uploader();
  up.push(rec(0));
  await up.flush();
  assert.strictEqual(srv.requests, 0);
  up.setSession('s');
  srv.mode = 'gone';
  assert.strictEqual(await up.flush(), false);
  up.push(rec(1));
  await up.flush();
  assert.strictEqual(srv.requests, 1);
  assert.strictEqual(up.queue.length, 0);
});

test('bodies are gzipped, and plain when compression is off', async () => {
  let srv = fakeServer();
  let up = new Uploader();
  up.setSession('s');
  for (let i = 0; i < 200; i++) up.push(rec(i));
  assert.strictEqual(await up.flush(), true);
  assert.strictEqual(srv.gzipRequests, srv.requests);
  assert.deepStrictEqual(srv.stored, range(1, 200));
  assert.strictEqual(up.sentBytes, srv.bodyBytes);
  assert.ok(up.sentBytes * 3 < up.rawBytes, `gzip ${up.sentBytes} of ${up.rawBytes} bytes`);

  srv = fakeServer();
  up = new Uploader({ compress: false });
  up.setSession('s');
  for (let i = 0; i < 5; i++) up.push(rec(i));
  assert.strictEqual(await up.flush(), true);
  assert.strictEqual(srv.gzipRequests, 0);
  assert.strictEqual(up.sentBytes, up.rawBytes);
  assert.deepStrictEqual(srv.stored, range(1, 5));
});

test('a flush sends what was queued when it started, not what arrives meanwhile', async () => {
  const srv = fakeServer();
  const up = new Uploader();
  up.setSession('s');
  for (let i = 0; i < 5; i++) up.push(rec(i));
  const flushed = up.flush();
  up.push(rec(5)); // recorded while the request is in flight
  assert.strictEqual(await flushed, true);
  assert.strictEqual(srv.requests, 1);
  assert.deepStrictEqual(srv.stored, range(1, 5));
  assert.strictEqual(up.queue.length, 1);
  assert.strictEqual(await up.flush(), true);
  assert.deepStrictEqual(srv.stored, range(1, 6));
});

test('finish also sends what was recorded while it was uploading', async () => {
  const srv = fakeServer();
  const up = new Uploader();
  up.setSession('s');
  for (let i = 0; i < 5; i++) up.push(rec(i));
  const finished = up.finish(1000);
  up.push(rec(5));
  assert.strictEqual(await finished, true);
  assert.deepStrictEqual(srv.stored, range(1, 6));
  assert.strictEqual(up.queue.length, 0);
});
