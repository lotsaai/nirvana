/** The read-only page: workers, open questions and jobs. The admin token stays in the browser tab. */
export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>nirvana</title>
<style>
  body { font: 14px system-ui, sans-serif; margin: 2rem; max-width: 70rem; }
  table { border-collapse: collapse; width: 100%; margin-bottom: 2rem; }
  th, td { text-align: left; padding: .3rem .8rem .3rem 0; border-bottom: 1px solid #8884; vertical-align: top; }
  pre { white-space: pre-wrap; }
</style>
<h1>nirvana</h1>
<form id="login"><label>Admin token <input id="token" type="password" autocomplete="off" required></label> <button>Show</button></form>
<p id="message" role="status"></p>
<main hidden>
  <h2>Workers</h2><table id="workers"></table>
  <h2>Open questions</h2><table id="questions"></table>
  <h2>Jobs</h2><table id="jobs"></table>
  <pre id="detail"></pre>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  const get = async (path) => {
    const res = await fetch(path, { headers: { authorization: "Bearer " + $("token").value } });
    if (!res.ok) throw new Error(res.status === 401 ? "The token was refused." : "The request failed: " + res.status);
    return res.json();
  };
  const row = (tag, cells) => {
    const tr = document.createElement("tr");
    for (const cell of cells) {
      const el = document.createElement(tag);
      el.append(cell ?? "");
      tr.append(el);
    }
    return tr;
  };
  const fill = (id, head, rows) => $(id).replaceChildren(row("th", head), ...rows.map((r) => row("td", r)));
  const show = (id) => {
    const button = document.createElement("button");
    button.textContent = id;
    button.onclick = async () => ($("detail").textContent = JSON.stringify(await get("/jobs/" + id), null, 2));
    return button;
  };
  $("login").onsubmit = async (event) => {
    event.preventDefault();
    try {
      const [workers, questions] = await Promise.all([get("/workers"), get("/questions")]);
      const jobs = [];
      for (let after = ""; after !== null; ) {
        const page = await get("/jobs?limit=200" + (after && "&after=" + after));
        jobs.push(...page.jobs);
        after = page.next;
      }
      fill("workers", ["Host", "Active", "Version", "Tags", "Capacity", "Jobs"], workers.workers.map((w) =>
        [w.host, w.active ? "yes" : "no", w.version, JSON.stringify(w.tags), String(w.capacity ?? ""), w.jobs.join(", ")]));
      fill("questions", ["Job", "Title", "Question"], questions.questions.map((q) => [show(q.job_id), q.title, q.text]));
      fill("jobs", ["Job", "Title", "Status", "Repository"], jobs.reverse().map((j) => [show(j.id), j.title, j.status, j.repo]));
      document.querySelector("main").hidden = false;
      $("message").textContent = "";
    } catch (error) {
      $("message").textContent = error.message;
    }
  };
</script>
</html>
`;
