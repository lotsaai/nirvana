import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

// The migrations folder must be a native path. `new URL(...).pathname` leaves a space as %20 and Drizzle then
// cannot find meta/_journal.json. The copy lives under this package so it still resolves node_modules.
test("migrations apply from a checkout path that contains spaces", async () => {
  const base = mkdtempSync(join(import.meta.dir, "with space-"));
  try {
    const copy = join(base, "my db");
    mkdirSync(copy);
    cpSync(join(import.meta.dir, "../src"), join(copy, "src"), { recursive: true });
    cpSync(join(import.meta.dir, "../drizzle"), join(copy, "drizzle"), { recursive: true });
    const script = join(base, "run.ts");
    await Bun.write(
      script,
      `import { createDb, migrateDb, openSqlite } from ${JSON.stringify(join(copy, "src/index.ts"))};
       const s = openSqlite(":memory:"); migrateDb(createDb(s));
       console.log(JSON.stringify((s.query("select count(*) n from sqlite_master where type='table'").get())));`,
    );
    const p = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(await p.exited, err).toBe(0);
    expect(JSON.parse(out).n).toBe(6);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
