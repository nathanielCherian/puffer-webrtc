'use strict';

// ---------------------------------------------------------------------------
// Record upload (POST /client-log → client.jsonl). One Uploader per session.
//
// Records are numbered (seq) and stay queued until the server has acknowledged
// the request that carried them, so a failed or timed-out request loses
// nothing: the next flush sends the same records again and the server drops
// the ones it already has (it only accepts seq above the highest it stored).
//
// Every request has a deadline. Without one, a single request stuck on a dead
// connection would hold the in-flight slot for good and nothing recorded after
// it would ever reach the server. Requests are also capped in size, so a
// backlog on a slow uplink drains in pieces that each fit inside the deadline
// instead of as one request that never does (the cap is on the JSON; what goes
// on the wire is its gzip, about a seventh of that).
// ---------------------------------------------------------------------------
class Uploader {
  // onError(err) is called for every failed request.
  constructor({ timeoutMs = 15000, maxBatchBytes = 256 * 1024, compress = true, onError = () => {} } = {}) {
    this.compress = compress;
    this.rawBytes = 0;    // JSON bytes acknowledged
    this.sentBytes = 0;   // request body bytes they took (after gzip)
    this.timeoutMs = timeoutMs;
    this.maxBatchBytes = maxBatchBytes;
    this.onError = onError;
    this.url = null;      // set once the session id is known; nothing is sent before
    this.queue = [];      // records not yet acknowledged, oldest first
    this.seq = 0;
    this.inFlight = null; // promise of the running drain
    this.abort = null;    // AbortController of the running request
    this.superseded = false;
    this.gone = false;    // the server no longer has the session
    this.errors = 0;
    this.uploadedRecords = 0;
    this.uploadedBatches = 0;
  }

  setSession(id) { this.url = `client-log?session=${id}`; }

  push(rec) {
    if (this.gone) return;
    rec.seq = ++this.seq;
    this.queue.push(rec);
  }

  // Periodic upload: sends everything queued now, unless a flush is still running.
  flush() {
    if (this.inFlight) return this.inFlight;
    return this.drain(Infinity, false);
  }

  // Last upload of the session: gives everything queued budgetMs to get out,
  // however the earlier uploads were doing. Resolves true if the queue emptied.
  async finish(budgetMs = 8000) {
    const deadline = performance.now() + budgetMs;
    if (this.inFlight) {
      // Whatever that request carried is still queued and goes out again below.
      this.superseded = true; // stops it before its next request, if it is between two
      if (this.abort) this.abort.abort(new Error('superseded by the final upload'));
      await this.inFlight;
      this.superseded = false;
    }
    let done = await this.drain(deadline, true);
    // Once more for what was recorded meanwhile (the connection's closing events).
    if (done && this.queue.length) done = await this.drain(deadline, true);
    return done;
  }

  // Page unload: the newest records, as a beacon.
  beacon() {
    if (!this.url || this.gone || !this.queue.length) return;
    const body = JSON.stringify({ records: this.queue.slice(-500) });
    navigator.sendBeacon(this.url, new Blob([body], { type: 'application/json' }));
  }

  drain(deadline, final) {
    // Only what is queued now: records keep arriving while requests are in
    // flight, and chasing them would follow every upload with tiny extra ones.
    const last = this.seq;
    const run = async () => {
      while (this.url && !this.gone && this.queue.length && this.queue[0].seq <= last) {
        const budget = Math.min(this.timeoutMs, deadline - performance.now());
        if (budget <= 0) return false;
        const { body, count } = this.nextBatch(last);
        try {
          const enc = await this.encode(body);
          if (this.superseded) return false; // finish() is taking over
          await this.post(enc, budget, final && enc.size < 60000);
          this.rawBytes += body.length;
          this.sentBytes += enc.size;
        } catch (err) {
          this.errors++;
          if (this.gone) this.queue = [];
          this.onError(err);
          return false;
        }
        this.queue.splice(0, count);
        this.uploadedRecords += count;
        this.uploadedBatches++;
      }
      return !this.queue.length || this.queue[0].seq > last;
    };
    const p = run().finally(() => { if (this.inFlight === p) this.inFlight = null; });
    this.inFlight = p;
    return p;
  }

  // The oldest queued records up to seq `last`, about maxBatchBytes of them
  // (always at least one).
  nextBatch(last) {
    const parts = [];
    let bytes = 0;
    for (const rec of this.queue) {
      if (rec.seq > last) break;
      let s;
      try { s = JSON.stringify(rec); } catch (err) {
        s = JSON.stringify({ t: rec.t, perf: rec.perf, seq: rec.seq, kind: 'unserializable', data: { kind: rec.kind, error: String(err) } });
      }
      if (parts.length && bytes + s.length > this.maxBatchBytes) break;
      parts.push(s);
      bytes += s.length;
    }
    return { body: `{"records":[${parts.join(',')}]}`, count: parts.length };
  }

  // The request body: gzip where the browser can (the records are repetitive
  // JSON and shrink about 7x, which matters because uploads share the uplink
  // with the RTCP feedback), the plain JSON otherwise.
  async encode(body) {
    if (this.compress && typeof CompressionStream !== 'undefined') {
      try {
        const gz = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
        return { payload: gz, size: gz.byteLength, gzip: true };
      } catch { /* fall through to the plain body */ }
    }
    return { payload: body, size: body.length, gzip: false };
  }

  async post(enc, timeoutMs, keepalive) {
    const ac = new AbortController();
    this.abort = ac;
    const timer = setTimeout(() => ac.abort(new Error(`no response within ${Math.round(timeoutMs)} ms`)), timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST', body: enc.payload, keepalive, signal: ac.signal,
        headers: enc.gzip ? { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' } : { 'Content-Type': 'application/json' },
      });
      if (res.status === 404) this.gone = true; // session closed and forgotten: retrying cannot help
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
    } finally {
      clearTimeout(timer);
      if (this.abort === ac) this.abort = null;
    }
  }
}

if (typeof module !== 'undefined') module.exports = { Uploader };
