// Mutation runner for the flood-hardening self-test.
// Usage: node _mutate.mjs <name>   → apply one named mutation
//        node _mutate.mjs restore  → restore every backed-up file
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const MUTATIONS = {
  // Host: delete the flush that keeps a late subscriber from replaying its snapshot.
  D: ['host/serial-session.js', `    // Flush first: the snapshot below already contains the unflushed lines, so
    // replaying them as a \`data\` frame would duplicate them in the new viewer.
    this.#flushDataFrame();
`, ''],
  // Host: delete the flush before TX/flash lines.
  G: ['host/serial-session.js', `    // Transmit and flash lines skip the batch, so anything received earlier
    // must reach viewers first; otherwise a TX line lands above the RX lines it
    // followed in the device stream.
    this.#flushDataFrame();
`, ''],
  // Host: delete the flush before a stats frame.
  F: ['host/serial-session.js', `    // Keep frames ordered: a viewer must not see "1 line/s" before the lines.
    this.#flushDataFrame();
`, ''],
  // Host: delete the flush before a state frame.
  E: ['host/serial-session.js', `    // A viewer must see the last received lines before the state frame that
    // ends the session, otherwise the pane looks empty right after a burst.
    this.#flushDataFrame();
`, ''],
  // Host: the coalescing interval collapses to a zero-delay timer.
  A: ['host/serial-session.js', 'const DEFAULT_DATA_FLUSH_INTERVAL_MS = 33;', 'const DEFAULT_DATA_FLUSH_INTERVAL_MS = 0;'],
  // Host: the tick never fires inside a test run.
  A2: ['host/serial-session.js', 'const DEFAULT_DATA_FLUSH_INTERVAL_MS = 33;', 'const DEFAULT_DATA_FLUSH_INTERVAL_MS = 100000;'],
  // Client: the deferred repaint never notifies.
  M: ['client-src/model/serial-log-model.js', `      this.#lastNotifyAt = Date.now();
      this.#notify();`, `      this.#lastNotifyAt = Date.now();`],
  // Client: the window is longer than any test waits.
  I2: ['client-src/lib/model-constants.js', 'export const DATA_NOTIFY_INTERVAL_MS = 100;', 'export const DATA_NOTIFY_INTERVAL_MS = 100000;'],
  // Client: no throttle at all, i.e. the pre-fix repaint rhythm (measurement only).
  I0: ['client-src/lib/model-constants.js', 'export const DATA_NOTIFY_INTERVAL_MS = 100;', 'export const DATA_NOTIFY_INTERVAL_MS = 0;'],
  // Client: dispose leaves the armed repaint timer behind.
  J: ['client-src/model/serial-log-model.js', `    this.#disposed = true;
    this.#clearNotifyTimer();
`, `    this.#disposed = true;
`],
};

const name = process.argv[2];

if (name === 'restore') {
  for (const entry of Object.values(MUTATIONS)) {
    const file = entry[0];
    const backup = `${file}.mutbak`;
    if (existsSync(backup)) {
      copyFileSync(backup, file);
      rmSync(backup);
    }
  }
  console.log('restored');
} else {
  const entry = MUTATIONS[name];
  if (entry === undefined) throw new Error(`unknown mutation ${name}`);
  const [file, from, to] = entry;
  const backup = `${file}.mutbak`;
  if (!existsSync(backup)) copyFileSync(file, backup);
  const source = readFileSync(backup, 'utf8');
  const occurrences = source.split(from).length - 1;
  if (occurrences !== 1) throw new Error(`${name}: expected 1 occurrence, found ${occurrences}`);
  writeFileSync(file, source.replace(from, to));
  console.log(`applied ${name} to ${file}`);
}
