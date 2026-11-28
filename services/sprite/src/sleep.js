// Nothing tells a Sprite's process that it slept, so sleeps are read off the beats: one every tick (30 s), and a gap of
// over two minutes means the machine was paused or stopped in between.
const GAP_MS = 2 * 60_000;
// A Sprite that is not held awake sleeps whenever it is idle, which can be many times a day. The page shows the latest.
const KEEP = 200;

// The log holds the sleeps, oldest first, and ends with the latest beat. That beat is rewritten every tick, so a machine
// stopped cold still leaves on disk when it was last awake.
export class SleepDiary {
  constructor({ log, started = new Date(performance.timeOrigin) }) {
    this.log = log;
    this.started = new Date(started).toISOString();
  }

  #last() {
    const last = this.log.records.at(-1);
    return last?.beat ? last : null;
  }

  #sleeps() {
    return this.log.records.filter((r) => r.from);
  }

  beat(at = new Date()) {
    const now = new Date(at).toISOString();
    const last = this.#last();
    const sleeps = this.#sleeps();
    let since = last?.since ?? now;
    if (last) {
      // A beat from this process means it was frozen and has just thawed. One from another process means this one
      // started after the machine came back, and the gap ended when it started, not at its first beat.
      const woke = last.started === this.started ? now : this.started;
      if (new Date(woke) - new Date(last.beat) > GAP_MS) {
        sleeps.push({ from: last.beat, to: woke });
        since = woke;
      }
    }
    // A diary written before `began` was kept starts at its oldest sleep, or else when it last woke.
    const began = last?.began ?? sleeps[0]?.from ?? last?.since ?? now;
    this.log.rewrite([...sleeps.slice(-KEEP), { beat: now, started: this.started, since, began }]);
  }

  // The last `n` sleeps, oldest first, when the machine last woke (or first beat, if it never slept), and when the diary
  // began: before that nothing is known.
  recent(n = 10) {
    const last = this.#last();
    return { sleeps: n > 0 ? this.#sleeps().slice(-n) : [], awakeSince: last?.since ?? null, began: last?.began ?? null };
  }
}
