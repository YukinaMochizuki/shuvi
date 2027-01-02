#!/usr/bin/env bun
/**
 * A reading's process (`bun child.ts <request id> <attempt>`), started detached by the server's loop (index.ts), as a
 * turn's runner child is (runner/child.ts), and with the same environment: no bot token. SIGTERM stops it: its row goes
 * back, and the next server's loop reads on in the same conversation. The handler is installed before anything loads, so
 * this file has no static import.
 */
const stop = new AbortController();
process.on("SIGTERM", () => stop.abort());

const [id, attempt] = process.argv.slice(2).map(Number);
if (!Number.isSafeInteger(id) || !Number.isSafeInteger(attempt)) {
  console.error("usage: child.ts <request id> <attempt>");
  process.exit(2);
}

const { loadConfig } = await import("../../../env.ts");
const { openDb } = await import("../../../store/db.ts");
const { processStart } = await import("../../../server/spawn.ts");
const { driverModel, loadDriver } = await import("../../../agent/backend.ts");
const { lookoutConfig } = await import("../index.ts");
const { take } = await import("./store.ts");
const { runReading } = await import("./run.ts");

const db = openDb(loadConfig({ needToken: false }).dbPath);
const cfg = lookoutConfig(process.env)?.readings;
if (!cfg) {
  console.error("page reading: not configured");
  process.exit(2);
}
if (!take(db, id!, attempt!, process.pid, processStart(process.pid))) {
  console.log(`page reading ${id}: another process has it`);
  process.exit(0);
}
const line = await runReading({
  db,
  cfg,
  id: id!,
  pid: process.pid,
  stop: stop.signal,
  adapter: async (m) => {
    await loadDriver("claude");
    const { ClaudeBackend } = await import("agent-runtime/claude");
    const model = driverModel(m);
    return { adapter: new ClaudeBackend({ liveSystemPrompt: true, ...(m.provider.configDir ? { configDir: m.provider.configDir } : {}) }), ...(model ? { model } : {}) };
  },
});
console.log(`page reading ${id}: ${line}`);
process.exit(0);

export {};
