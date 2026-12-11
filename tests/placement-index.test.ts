import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { ArenaBlockStore, blockHistoryQueries } from "../src/store.ts";

test("physical placement reservations use indexed journals at scale", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-scale-"));
  const path = join(directory, "state.sqlite");
  new ArenaBlockStore(path).close();
  let db = new Database(path);
  let store: ArenaBlockStore | undefined;
  try {
    for (const table of ["remote_saves", "remote_connection_migrations", "existing_block_placements"])
      db.exec(`DROP INDEX IF EXISTS ${table}_block`);
    db.transaction(() => {
      for (let i = 1; i <= 10_000; i++) {
        const record = JSON.stringify({ blockId: i, attemptedChannels: [], attempted: [], confirmed: [], fromChannelId: 1, toChannelId: 2 });
        db.query("INSERT INTO remote_saves VALUES (?, '', '', ?, NULL)").run(String(i), record);
        db.query("INSERT INTO remote_connection_migrations VALUES (?, ?)").run(String(i), record);
        db.query("INSERT INTO existing_block_placements VALUES (?, ?)").run(String(i), record);
      }
    })();
    db.close();
    store = new ArenaBlockStore(path);
    db = new Database(path);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    store.reserveBlockConnectionAttempt(1, 3, "warmup");
    const times: number[] = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      expect(store.reserveBlockConnectionAttempt(5000 + i, 3, "fixture")).toBe(true);
      times.push(performance.now() - start);
    }
    const plans = Object.values(blockHistoryQueries).map(sql =>
      db.query(`EXPLAIN QUERY PLAN ${sql}`).get(5000) as { detail: string });
    console.log("10k rows per journal", plans.map(plan => plan.detail), "median/max ms", times.sort((a, b) => a - b)[12], Math.max(...times));
    expect(plans.every(plan => plan.detail.startsWith("SEARCH") && plan.detail.includes("INDEX"))).toBe(true);
    expect(Math.max(...times)).toBeLessThan(5);
    expect(store.reserveBlockConnectionAttempt(5000, 2, "other")).toBe(false);
  } finally { db.close(); store?.close(); await rm(directory, { recursive: true, force: true }); }
});
