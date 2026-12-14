export {}; // a module, so top-level await type-checks
// Run a test file N times in a row and report: `bun packages/workspaced/test/repeat.ts <N> <test file>` (the `test:m3` script).
// Exit code 0 only if every run passed.
const n = Number(process.argv[2]);
const file = process.argv[3];
if (!Number.isInteger(n) || n < 1 || !file) {
  console.error("usage: bun packages/workspaced/test/repeat.ts <N> <test file>");
  process.exit(2);
}
let passed = 0;
const started = Date.now();
for (let i = 1; i <= n; i++) {
  const t = Date.now();
  const p = Bun.spawn([process.execPath, "test", file], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  const summary = (out + err)
    .split("\n")
    .filter((l) => /^M3:|^\s*\d+ (pass|fail)/u.test(l))
    .map((l) => l.trim())
    .join(" | ");
  console.log(`run ${i}/${n}: ${code === 0 ? "pass" : "FAIL"} (${Date.now() - t} ms) ${summary}`);
  if (code === 0) passed++;
  else {
    console.log(out + err);
    break;
  }
}
console.log(`${passed}/${n} consecutive runs passed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exit(passed === n ? 0 : 1);
