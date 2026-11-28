import { request } from 'node:http';

const SOCKET = '/.sprite/api.sock';
const BEAT_MS = 60_000;
const HOLD = '5m';

export function tasks(method, path, body, { socketPath = SOCKET } = {}) {
  return new Promise((resolve, reject) => {
    const call = request({ socketPath, path, method, headers: { Host: 'sprite', 'Content-Type': 'application/json' }, timeout: 10_000 }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    call.on('timeout', () => call.destroy(new Error('the Sprite did not answer')));
    call.on('error', reject);
    call.end(body ? JSON.stringify(body) : undefined);
  });
}

// Holds the Sprite awake with a short task renewed every minute. A crash lets go by itself within five minutes, so a
// broken replica cannot keep the machine, and its bill, running.
export class Awake {
  #timer = null;

  constructor({ call = tasks } = {}) {
    this.call = call;
    this.held = false;
    this.problem = null;
  }

  async #beat() {
    try {
      const status = await this.call('PUT', '/v1/tasks/replica', { expire: HOLD });
      this.held = status >= 200 && status < 300;
      this.problem = this.held ? null : `the Sprite answered ${status}`;
    } catch (error) {
      this.held = false;
      this.problem = error.message;
    }
  }

  async set(on) {
    clearInterval(this.#timer);
    this.#timer = null;
    if (on) {
      this.#timer = setInterval(() => this.#beat(), BEAT_MS);
      this.#timer.unref();
      return this.#beat();
    }
    this.held = false;
    this.problem = null;
    try {
      await this.call('DELETE', '/v1/tasks/replica');
    } catch (error) {
      this.problem = error.message;
    }
  }
}
