import { randomUUID } from 'node:crypto';

// Work the model or a reader does can take half a minute, and what stands between a browser and this machine may not
// keep a request open that long. So slow work is waited for only briefly, then answered with a ticket the page asks with.
const PATIENCE_MS = 6_000;
const KEEP_MS = 10 * 60_000;

export class Jobs {
  #jobs = new Map();

  constructor({ patienceMs = PATIENCE_MS, keepMs = KEEP_MS } = {}) {
    Object.assign(this, { patienceMs, keepMs });
  }

  begin(work) {
    const id = randomUUID();
    const job = { outcome: null };
    job.ended = Promise.resolve().then(work).then((value) => ({ value }), (error) => ({ error })).then((outcome) => {
      job.outcome = outcome;
      // A page that went away never comes for its answer.
      setTimeout(() => this.#jobs.delete(id), this.keepMs).unref();
    });
    this.#jobs.set(id, job);
    return this.wait(id);
  }

  // The result, the error it ended with, or a ticket when it is still going. Null for a ticket nobody holds.
  async wait(id) {
    const job = this.#jobs.get(id);
    if (!job) return null;
    let timer;
    const enough = new Promise((resolve) => { timer = setTimeout(resolve, this.patienceMs); });
    await Promise.race([job.ended, enough]);
    clearTimeout(timer);
    if (!job.outcome) return { job: id };
    this.#jobs.delete(id);
    if (job.outcome.error) throw job.outcome.error;
    return { value: job.outcome.value };
  }
}
