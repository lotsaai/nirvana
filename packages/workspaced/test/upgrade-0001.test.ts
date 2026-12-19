import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { newId } from "@nirvana/protocol";

// Builds the pre-0001 schema on purpose, so it names the dropped columns (excluded from check_no_seq.sh like drizzle/).
const ins = (id: string) =>
  `insert into sessions (id,task_id,lease_id,runner,task,state,dir,created_at,updated_at) values ('${id}','t','${newId()}','claude','{}','claimed','/d',0,0)`;

test("upgrading a worker.db from the seq schema keeps a queued result queued", async () => {
  const sqlite = new Database(":memory:");
  const apply = async (file: string) => {
    const sql = await Bun.file(new URL(`../drizzle/${file}`, import.meta.url)).text();
    for (const stmt of sql.split("--> statement-breakpoint")) if (stmt.trim()) sqlite.run(stmt);
  };
  await apply("0000_init.sql");
  const [queued, open] = [newId(), newId()];
  sqlite.run(ins(queued));
  sqlite.run(ins(open));
  sqlite.run(`update sessions set terminal_seq = 3, last_seq = 3 where id = '${queued}'`);
  await apply("0001_seq_free.sql");
  const flag = (id: string) => (sqlite.query("select result_queued r from sessions where id = ?").get(id) as { r: number }).r;
  expect([flag(queued), flag(open)]).toEqual([1, 0]);
});
