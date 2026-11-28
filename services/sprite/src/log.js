import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// One JSON record per line. Writes are synchronous, so two requests in this single process cannot interleave.
export class Log {
  constructor(path) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.records = existsSync(path) ? this.#read() : [];
  }

  #read() {
    const text = readFileSync(this.path, 'utf8');
    const end = text.lastIndexOf('\n') + 1;
    // A stop in the middle of a write leaves a last line without its newline. That record was never confirmed to
    // anyone, so it is dropped; any other unreadable line is damage and must stop the start.
    if (end < text.length) truncateSync(this.path, Buffer.byteLength(text.slice(0, end)));
    return text.slice(0, end).split('\n').filter(Boolean).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`${this.path} line ${index + 1} is damaged`, { cause: error });
      }
    });
  }

  append(record) {
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, { mode: 0o600, flush: true });
    this.records.push(record);
  }

  // Forgetting has to remove the words from disk, so it rewrites the file instead of adding a "deleted" mark.
  rewrite(records) {
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, records.map((record) => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600, flush: true });
    renameSync(temp, this.path);
    this.records = records;
  }
}
