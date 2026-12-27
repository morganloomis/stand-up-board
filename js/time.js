// The time rows the kit keeps on each repo's `time-log` branch: reading one week, and adding it up.
const BRANCH = "time-log";
const FILE = /^time\/\d{4}-\d{2}\/(\d{4}-\d{2}-\d{2})-(?:pc|cloud|app|hand)(?:-[\w-]+)?\.csv$/;
const SWEEPS = "time/sweeps.csv";
export const KINDS = ["conversation", "machine"];

const day = (d, n = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** 2026-12-25 in the device's own calendar. */
export const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** The first day of a week: the Sunday on or before `d`. The kit's `clock report` has the same. */
export const weekOf = (d) => day(d, -d.getDay());
export const addDays = day;

/** Rows of a CSV file as objects, quoted fields included. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const end = () => { row.push(field); field = ""; };
  const src = (text || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") end();
    else if (c === "\n") { end(); rows.push(row); row = []; } else field += c;
  }
  if (field || row.length) { end(); rows.push(row); }
  const head = rows.shift() || [];
  return rows.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((k, i) => [k, r[i]])));
}

/** A row the board can show, or null. `shared` says that the minutes are fewer than start to end. */
function shown(r) {
  const start = new Date(r.start), end = new Date(r.end), minutes = Number(r.minutes);
  if (!KINDS.includes(r.kind) || isNaN(start) || isNaN(end) || !(minutes > 0)) return null;
  const span = Math.floor(end / 6e4) - Math.floor(start / 6e4);
  return { id: r.id, kind: r.kind, start: r.start, end: r.end, minutes, span, shared: minutes < span,
    ticket: r.ticket || "", source: r.source || "", note: r.note || "" };
}

/** The files on the branch that can hold rows of the week: a day either side, for other time zones. */
export function weekFiles(tree, sunday) {
  const from = dayKey(day(sunday, -1)), to = dayKey(day(sunday, 7));
  return tree.filter((e) => { const m = e.type === "blob" && e.path.match(FILE); return m && m[1] >= from && m[1] <= to; });
}

export const timeTree = (gh, repo) => gh.tree(repo.owner, repo.name, BRANCH);

/** One repo's week by the device's clock: {rows, swept, bad}. `swept` is when the app's time was last logged. */
export async function readWeek(gh, repo, tree, sunday) {
  const text = (e) => gh.blob(repo.owner, repo.name, e.sha);
  const sweeps = tree.find((e) => e.path === SWEEPS);
  const [log, ...files] = await Promise.all([sweeps ? text(sweeps) : "", ...weekFiles(tree, sunday).map(text)]);
  const by = new Map();
  let bad = 0;
  for (const f of files) {
    if (!f.startsWith("id,")) { bad++; continue; }
    for (const raw of parseCsv(f)) {
      const r = shown(raw);
      if (!r) bad++;
      else by.set(r.id, r);
    }
  }
  const next = day(sunday, 7);
  const rows = [...by.values()].filter((r) => { const s = new Date(r.start); return s >= sunday && s < next; });
  const swept = parseCsv(log).map((s) => s.at).filter((at) => !isNaN(new Date(at))).sort((a, b) => new Date(a) - new Date(b)).pop() || "";
  return { rows, swept, bad };
}

export const total = (rows, kind) => rows.reduce((n, r) => n + (r.kind === kind ? r.minutes : 0), 0);

/** [{key, date, rows}] with the latest day first and each day's rows in order. */
export function byDay(rows) {
  const days = new Map();
  for (const r of [...rows].sort((a, b) => new Date(a.start) - new Date(b.start) || a.kind.localeCompare(b.kind))) {
    const date = day(new Date(r.start)), key = dayKey(date);
    if (!days.has(key)) days.set(key, { key, date, rows: [] });
    days.get(key).rows.push(r);
  }
  return [...days.values()].sort((a, b) => b.key.localeCompare(a.key));
}

/** One line for each project in a day's rows: [{repo, conversation, machine, rows}], the most conversation first and a
 *  project that was only built last. The two totals can overlap, so they stay apart. */
export function byProject(rows) {
  const by = new Map();
  for (const r of rows) by.set(r.repo, [...(by.get(r.repo) || []), r]);
  return [...by].map(([repo, own]) => ({ repo, conversation: total(own, "conversation"), machine: total(own, "machine"), rows: own }))
    .sort((a, b) => b.conversation - a.conversation || b.machine - a.machine || a.repo.project.localeCompare(b.repo.project));
}

/** 5 min, 1 h, 1 h 5 min */
export function spell(minutes) {
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return [h ? `${h} h` : "", m || !h ? `${m} min` : ""].filter(Boolean).join(" ");
}
