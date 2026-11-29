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
// instead of as one request that never does.
// ---------------------------------------------------------------------------
class Uploader {
  // onError(err) is called for every failed request.
  constructor({ timeoutMs = 15000, maxBatchBytes = 256 * 1024, onError = () => {} } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxBatchBytes = maxBatchBytes;
    this.onError = onError;
    this.url = null;      // set once the session id is known; nothing is sent before
    this.queue = [];      // records not yet acknowledged, oldest first
    this.seq = 0;
    this.inFlight = null; // promise of the running drain
    this.abort = null;    // AbortController of the running request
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

  // Periodic upload: sends everything queued, unless a flush is still running.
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
      if (this.abort) this.abort.abort(new Error('superseded by the final upload'));
      await this.inFlight;
    }
    return this.drain(deadline, true);
  }

  // Page unload: the newest records, as a beacon.
  beacon() {
    if (!this.url || this.gone || !this.queue.length) return;
    const body = JSON.stringify({ records: this.queue.slice(-500) });
    navigator.sendBeacon(this.url, new Blob([body], { type: 'application/json' }));
  }

  drain(deadline, final) {
    const run = async () => {
      while (this.url && !this.gone && this.queue.length) {
        const budget = Math.min(this.timeoutMs, deadline - performance.now());
        if (budget <= 0) return false;
        const { body, count } = this.nextBatch();
        try {
          await this.post(body, budget, final && body.length < 60000);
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
      return this.queue.length === 0;
    };
    const p = run().finally(() => { if (this.inFlight === p) this.inFlight = null; });
    this.inFlight = p;
    return p;
  }

  // The oldest queued records, up to about maxBatchBytes (always at least one).
  nextBatch() {
    const parts = [];
    let bytes = 0;
    for (const rec of this.queue) {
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

  async post(body, timeoutMs, keepalive) {
    const ac = new AbortController();
    this.abort = ac;
    const timer = setTimeout(() => ac.abort(new Error(`no response within ${Math.round(timeoutMs)} ms`)), timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive, signal: ac.signal,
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
