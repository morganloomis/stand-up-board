// Ticket files, read and written the same way as tickets.py (stand-up kit).
// ticket.md: front matter only. conversation.md: dated entries of `Kind: text` lines, only added to.
import { LIST } from "./statuses.js";

export const PRIORITIES = ["high", "medium", "low"];
export const FIELDS = ["title", "status", "back_to", "priority", "order", "branch", "depends_on", "spoken_summary", "created", "updated"];
export const KINDS = ["Q", "Question", "Answer", "Request", "Note", "Result", "Try"];
const KIND_RE = new RegExp(`^(?:- )?(${KINDS.join("|")}): (.*)$`);
const ENTRY_RE = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \u00b7 (\w+) \u00b7 (\w+)\s*$/;
const FENCE_RE = /^(`{3,})([^`]*)$/;                       // opens a block of code: ```python Maya
const QUESTION_RE = /^(.*?)\s*\[([^[\]]*\|[^[\]]*)\]\s*(?:pick:\s*(.*?))?\s*(\bmulti)?\s*$/;
export const CONV_HEAD = "# Conversation";

// ---------------------------------------------------------------- front matter

function parseValue(raw) {
  raw = raw.trim();
  if (raw.startsWith('"')) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw.startsWith("[") && raw.endsWith("]")) {
    return raw.slice(1, -1).split(",").map((p) => p.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  }
  if (raw.length > 1 && raw[0] === "'" && raw.at(-1) === "'") return raw.slice(1, -1).replace(/''/g, "'");
  return raw;
}

export function parseTicket(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const t = text.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  const m = t.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!m) throw new Error("no front matter between --- lines");
  const head = {};
  const order = [];
  for (const ln of m[1].split("\n")) {
    const km = ln.match(/^(\w+):(?:\s+(.*))?$/);
    if (km) { head[km[1]] = parseValue(km[2] || ""); order.push(km[1]); }
  }
  return { head, order, body: m[2], eol };
}

function formatValue(key, value) {
  if (Array.isArray(value)) return `[${value.join(", ")}]`;
  value = String(value ?? "");
  if (key === "spoken_summary" || (value && !/^[\p{L}\p{N}_][^"#:\\[\]]*$/u.test(value))) return JSON.stringify(value);
  return value;
}

export function writeTicket(t) {
  const keys = [...FIELDS, ...t.order.filter((k) => !FIELDS.includes(k))];
  const head = keys.filter((k) => k in t.head && (k !== "back_to" || t.head[k])).map((k) => `${k}: ${formatValue(k, t.head[k])}`.trimEnd()).join("\n");
  return `---\n${head}\n---\n${t.body}`.replace(/\n/g, t.eol);
}

export function dependsOn(head) {
  const d = head.depends_on ?? [];
  return Array.isArray(d) ? d : String(d).split(",").map((x) => x.trim()).filter(Boolean);
}

// ---------------------------------------------------------------- conversation

/** The index of the line that closes the block of code opened at `i`, or -1 when `i` opens none. One that isn't closed
 *  before the next entry is no block, so a forgotten fence never hides what comes after it. As tickets.py's code_end. */
function codeEnd(lines, i) {
  const m = lines[i].match(FENCE_RE);
  if (!m) return -1;
  const close = new RegExp("^`{" + m[1].length + ",}\\s*$");
  for (let n = i + 1; n < lines.length && !ENTRY_RE.test(lines[n]); n++) if (close.test(lines[n])) return n;
  return -1;
}

/** Entries of conversation.md: [{at, who, where, lines: [[kind, text]], code}]. `code` is there when it has blocks of code:
 *  [{label, text, after}], each with how many of the lines stand above it. */
export function parseConversation(text) {
  const entries = [];
  let cur = null;
  const all = (text || "").replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < all.length; i++) {
    const ln = all[i], end = codeEnd(all, i);
    if (end > 0) {
      const label = ln.replace(/^`+\s*\S*\s*/, "").trim();
      if (cur) (cur.code = cur.code || []).push({ label, text: all.slice(i + 1, end).join("\n"), after: cur.lines.length });
      i = end;
      continue;
    }
    const em = ln.match(ENTRY_RE);
    if (em) { cur = { at: em[1], who: em[2], where: em[3], lines: [] }; entries.push(cur); continue; }
    const km = ln.match(KIND_RE);
    if (km) {
      if (!cur) { cur = { at: "", who: "", where: "", lines: [] }; entries.push(cur); }
      cur.lines.push([km[1], km[2]]);
    }
  }
  return entries;
}

/** The old Planning log bullets still inside ticket.md, as one entry (before `tickets.py migrate`). */
export function legacyEntries(body) {
  const lines = [];
  for (const ln of (body || "").replace(/\r\n/g, "\n").split("\n")) {
    const m = ln.match(/^- (Q|Question|Answer|Request|Note|Result|Try): (.*)$/);
    if (m) lines.push([m[1], m[2]]);
  }
  return lines.length ? [{ at: "", who: "", where: "log", lines }] : [];
}

export function flat(entries) {
  return entries.flatMap((e) => e.lines);
}

/** The two lines that say a ticket went on My list or came off it. They are signposts: they answer nothing and take no OK or go back. */
export const TO_LIST = "Put on My list.", OFF_LIST = "Done on My list.";
const signpost = ([kind, text]) => kind === "Note" && (text.startsWith(TO_LIST) || text.startsWith(OFF_LIST));

/** The conversation without those, so that a ticket comes back from My list as it left. As tickets.py's counted. */
const counted = (entries) => entries.map((e) => (e.lines.some(signpost) ? { ...e, lines: e.lines.filter((l) => !signpost(l)) } : e));

/** The last question still open. What closes it: an answer, whoever logged it; a Q and A that repeats it; or a note
 *  by the maintainer. Claude's own note doesn't. tickets.py has the same rule. */
export function openQuestion(entries) {
  let q = "";
  for (const { who, lines } of counted(entries)) {
    for (const [kind, text] of lines) {
      if (kind === "Question") q = text;
      else if (kind === "Answer" || (kind === "Note" && who !== "claude") || (kind === "Q" && repeats(q, text))) q = "";
    }
  }
  return q;
}

const words = (raw) => parseQuestion(raw).text.replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
/** A `Q: ... A: ...` line asks the same as the question: the same words, whatever the options and marks. */
const repeats = (question, pair) => Boolean(question) && words(question) === words(pair.split(" A: ")[0]);

const MOVED_RE = /^(?:Parked\. )?Moved from .+ to .+/;

/** The conversation from the maintainer's last move by hand on: an older OK, go or answer doesn't count any more. As
 *  tickets.py's since_move. */
function sinceMove(entries) {
  entries = counted(entries);
  let from = [0, 0];
  entries.forEach(({ who, lines }, i) => lines.forEach(([kind, text], j) => { if (kind === "Note" && who !== "claude" && MOVED_RE.test(text)) from = [i, j]; }));
  return entries.slice(from[0]).map((e, i) => (i ? e : { ...e, lines: e.lines.slice(from[1]) }));
}

/** The maintainer's answer came last, after the question or the note with the reason. */
function answered(entries) {
  let said = "", q = "";
  for (let [kind, text] of flat(sinceMove(entries))) {
    if (kind === "Q" && repeats(q, text)) kind = "Answer";
    if (["Question", "Answer", "Note"].includes(kind)) said = kind;
    if (kind === "Question" || kind === "Answer") q = kind === "Question" ? text : "";
  }
  return said === "Answer";
}

/**
 * A proposal's open questions, from its `## Open questions`: one to a number, as written. "None" is none, and an item
 * that says it was answered is left out. A line that isn't in a numbered item belongs to the one before it.
 */
export function proposalQuestions(text) {
  const part = `${(text || "").replace(/\r\n/g, "\n")}\n## `.match(/^## Open questions[^\n]*\n([\s\S]*?)^## /im);
  if (!part) return [];
  const items = [];
  for (const line of part[1].split("\n").map((l) => l.trim()).filter(Boolean)) {
    const m = line.match(/^(?:\d+[.)]|[-*])\s+(.*)$/);
    if (m || !items.length) items.push(m ? m[1] : line);
    else items[items.length - 1] += ` ${line}`;
  }
  return items.map((x) => x.replace(/\*\*|`/g, "")).filter((x) => !/^\W*none\b/i.test(x) && !/\?\s*answered\b/i.test(x));
}

/** Those of a proposal's questions that no `Q:` and `A:` in the conversation has answered yet. */
export function unanswered(questions, entries) {
  const pairs = flat(entries).filter(([k]) => k === "Q").map(([, x]) => x);
  return questions.filter((q) => !pairs.some((p) => repeats(q, p)));
}

/** The option that is Claude's pick, also where the pick is the option cut short or with more words; "" when none is. */
export function pickedOption({ options, pick }) {
  if (!pick) return "";
  const p = pick.toLowerCase();
  const near = options.filter((o) => o.toLowerCase().startsWith(p) || p.startsWith(o.toLowerCase()));
  return options.includes(pick) ? pick : near.length === 1 ? near[0] : "";
}

export function parseQuestion(raw) {
  const m = (raw || "").match(QUESTION_RE);
  if (!m) return { text: raw || "", options: [], pick: "", multi: false };
  return {
    text: m[1],
    options: m[2].split("|").map((o) => o.trim()).filter(Boolean),
    pick: (m[3] || "").trim(),
    multi: Boolean(m[4]),
  };
}

export function proposalApproved(entries) {
  return flat(sinceMove(entries)).some(([k, x]) => k === "Answer" && x.trim().replace(/\.$/, "").toLowerCase() === "proposal approved");
}

/** The maintainer's go on a planned ticket, good until anything else is said about it. */
export function goGiven(entries) {
  let go = false;
  for (const [k, x] of flat(sinceMove(entries))) {
    if (k === "Answer" && x.trim().replace(/\.$/, "").toLowerCase() === "go") go = true;
    else if (["Question", "Note", "Result"].includes(k)) go = false;
  }
  return go;
}

/** Approved, not started: the day of the maintainer's go on a ticket in progress whose build hasn't begun, else "". Notes
 *  don't end it: the build reads them first. As tickets.py's go_since. */
export function goSince({ word, status, planWritten, entries }) {
  if (status !== "in-progress" || idOf(word) !== "in-progress" || !planWritten) return "";    // written so, not worked out from an OK
  let day = "";
  for (const { at, lines } of sinceMove(entries)) {
    for (const [k, x] of lines) {
      if (k === "Answer" && x.trim().replace(/\.$/, "").toLowerCase() === "go") day = at.slice(0, 10);
      else if (["Question", "Result"].includes(k) || (k === "Note" && x.startsWith("Build started"))) day = "";
    }
  }
  return day;
}

export function last(entries, kind) {
  const all = flat(entries).filter(([k]) => k === kind);
  return all.length ? all.at(-1)[1] : "";
}

/** The latest note that says something, and not only that the ticket was on My list. */
export const lastNote = (entries) => last(counted(entries), "Note");

function pad(n) { return String(n).padStart(2, "0"); }

export function stamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function today(date = new Date()) {
  return stamp(date).slice(0, 10);
}

/** conversation.md text with one entry added at the end. */
export function appendEntry(text, lines, { who = "maintainer", where = "board", date = new Date() } = {}) {
  const eol = (text || "").includes("\r\n") ? "\r\n" : "\n";
  const conv = (text || "").replace(/\r\n/g, "\n").replace(/\n+$/, "") || CONV_HEAD;
  const body = lines.map((l) => l.split(/\s+/).join(" ").trim()).join("\n");
  return `${conv}\n\n## ${stamp(date)} \u00b7 ${who} \u00b7 ${where}\n${body}\n`.replace(/\n/g, eol);
}

/** ticket.md text with fields changed and `updated` set to today. */
export function setFields(text, fields, date = new Date()) {
  const t = parseTicket(text);
  Object.assign(t.head, fields, { updated: today(date) });
  return writeTicket(t);
}

// ---------------------------------------------------------------- a new ticket

const SMALL = new Set(("a an the to of for in on at and or but with from by as it its is are be been was were do does can could should would will shall may "
  + "might i we you me my our your this that these those there here so if when please just also have has had want need").split(" "));

/** A folder name for a title, as `tickets new` takes them: its first four words that say something. `taken` are the names there are. */
export function nameFor(title, taken = new Set()) {
  const all = title.normalize("NFKD").replace(/[\u0300-\u036f'\u2019]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const said = all.filter((w) => !SMALL.has(w));
  const name = (said.length ? said : all).slice(0, 4).join("-").slice(0, 60).replace(/-$/, "") || "ticket";
  for (let n = 1; ; n++) {
    const it = n === 1 ? name : `${name}-${n}`;
    if (it !== "archive" && !taken.has(it)) return it;
  }
}

/** The two files of a new idea, or of a ticket of the maintainer's own, as `tickets new` writes them. `word` is the project's own for the status. */
export function newTicket({ title, details = "", priority = "medium" }, word = "triage", date = new Date()) {
  title = title.split(/\s+/).join(" ").trim();
  const said = details.split("\n").map((l) => l.trim()).filter(Boolean);
  const head = { title, status: word, priority, order: "", depends_on: [], spoken_summary: "", created: today(date), updated: today(date) };
  return {
    ticket: writeTicket({ head, order: [], body: "", eol: "\n" }),
    conversation: appendEntry("", (said.length ? said : [title]).map((l) => `Request: ${l}`), { date }),
  };
}

// ---------------------------------------------------------------- statuses

/** The board's columns, in order: [id, name]. A status without a column is Claude's own marker. */
export const COLUMNS = LIST.filter((s) => s.column !== false).map((s) => [s.id, s.name]);
const NAMES = new Map(LIST.map((s) => [s.id, s.name]));
const IDS = new Map(LIST.flatMap((s) => [s.id, s.word || s.id, ...s.was].map((w) => [w, s.id])));

export const nameOf = (id) => NAMES.get(id) || id;
/** A status word from a ticket file, of today's kit or an earlier one, as its id. */
export const idOf = (word) => IDS.get(word) || word || "";

/** The word for a project's files: one that its own kit knows. An earlier kit doesn't say which it knows, and has no
 *  word for a proposal that got its OK (null: leave the status as it is). */
export function wordFor(id, known) {
  const s = LIST.find((x) => x.id === id);
  if (!s) return id;
  if (!known) return ["in-progress", "canceled", "my-list"].includes(id) ? null : s.was[0] || s.id;
  return [s.word || s.id, s.id, ...s.was].find((w) => known.includes(w)) || null;
}

/** The maintainer put it aside: a note that starts with "Parked" or "Shelved", and nothing asked or answered since. */
function parked(entries) {
  let out = false;
  for (const [k, x] of flat(counted(entries))) {
    if (k === "Note" && /^(parked|shelved)\b/i.test(x)) out = true;
    else if (["Request", "Question", "Answer", "Q"].includes(k)) out = false;
  }
  return out;
}

/** Where a ticket stands, as tickets.py works it out: an OK or an answer moves it on, wherever it was given. */
export function statusOf({ word, place, entries, planWritten }) {
  if (word === "blocked" && parked(entries)) return "triage";
  const id = idOf(word);
  const ok = proposalApproved(entries);
  if (id === "proposal" && ok) return "in-progress";
  if (id === "feedback" && answered(entries)) {
    return place === "idea" ? "triage" : planWritten ? "artifacts-ready" : ok ? "in-progress" : "proposal";
  }
  return id;
}

/** Signed off or canceled: nothing waits for it any more. */
export const closed = (t) => t.archived || t.status === "approved" || t.status === "canceled";

/** Every ticket that this one names in depends_on: [{name, ticket, why}]. `why` it still waits: "waiting", "canceled" (until
 *  the maintainer says what to do), "missing", or "" once the other is in testing or approved. As tickets.py's `unmet`. */
export function dependencies(t, tickets) {
  return t.dependsOn.map((name) => {
    const same = tickets.filter((x) => x.name === name);
    const ticket = same.find((x) => !x.archived) || same[0] || null;
    const why = !ticket ? "missing" : ticket.status === "canceled" ? "canceled" : ["testing", "approved"].includes(ticket.status) ? "" : "waiting";
    return { name, ticket, why };
  });
}

/** What a card says a ticket waits for: two at most, by title, the canceled ones first. `partly`: some tickets aren't read yet. */
export function waitsFor(t, tickets, partly = false) {
  if (closed(t)) return "";
  const on = dependencies(t, tickets).filter((d) => d.why && !(partly && d.why === "missing"));
  on.sort((a, b) => (b.why === "canceled") - (a.why === "canceled"));
  const said = on.slice(0, 2).map((d) => (d.ticket ? d.ticket.title : d.name) + (d.why === "canceled" ? " (canceled)" : d.why === "missing" ? " (not found)" : ""));
  return said.join(on.length > 2 ? ", " : " and ") + (on.length > 2 ? ` and ${on.length - 2} more` : "");
}

const TASK_RE = /^\s*[-*] \[([ xX])\] (.*?)\s*$/;
const THEIRS_RE = /^(?:\d+(?:\.\d+)*[a-z]?\.? )?\*\*Maintainer(?::\*\*|\*\*:?)/i;

/** Every task of a tasks.md, in order: [{task, done, maintainer, line}]. As tickets.py's plan_tasks. */
export function planTasks(text) {
  const out = [];
  let fence = false, last = null;
  (text || "").replace(/^\ufeff/, "").split("\n").forEach((ln, n) => {
    if (ln.trimStart().startsWith("```")) { fence = !fence; last = null; return; }
    const m = fence ? null : ln.match(TASK_RE);
    if (m) {
      last = { task: m[2], done: m[1] !== " ", maintainer: THEIRS_RE.test(m[2]), line: n };
      out.push(last);
    } else if (last && /^\s+\S/.test(ln)) last.task += ` ${ln.trim()}`;
    else last = null;
  });
  return out;
}

/** tasks.md with the boxes of `ticks` (task text -> done) changed, and nothing else in it: {text, set, lost}. `lost`
 *  are the tasks that aren't there exactly once: they are left alone. */
export function setTicks(text, ticks) {
  const lines = (text || "").split("\n");
  const all = planTasks(text);
  const set = [], lost = [];
  for (const [task, done] of ticks) {
    const same = all.filter((x) => x.task === task);
    if (same.length !== 1) { lost.push(task); continue; }
    if (same[0].done === done) continue;
    const { line } = same[0];
    lines[line] = lines[line].replace(/\[[ xX]\]/, done ? "[x]" : "[ ]");
    set.push(task);
  }
  return { text: lines.join("\n"), set, lost };
}

/** A ticket summary for the views, from its two files. */
export function summarize({ repo, name, place, ticketText, conversationText, archived = false, planWritten = false }) {
  const t = parseTicket(ticketText);
  const entries = [...legacyEntries(t.body), ...parseConversation(conversationText)];
  const raw = openQuestion(entries);
  const q = parseQuestion(raw);
  const out = {
    repo, name, place, archived, planWritten,
    title: t.head.title || name,
    word: t.head.status || "",
    priority: String(t.head.priority || "medium"),
    order: t.head.order ?? "",
    dependsOn: dependsOn(t.head),
    branch: String(t.head.branch || ""),
    spokenSummary: t.head.spoken_summary || "",
    updated: t.head.updated || "",
    entries,
    rawQuestion: raw,
    question: q.text,
    options: q.options,
    pick: q.pick,
    multi: q.multi,
    proposalApproved: proposalApproved(entries),
    go: goGiven(entries),
    result: last(entries, "Result"),
    try: last(entries, "Try"),
    note: lastNote(entries),
    backTo: idOf(String(t.head.back_to || "")),
  };
  out.status = statusOf(out);
  if (archived && out.status !== "canceled") out.status = "approved";     // whatever word it was archived with
  return out;
}

export function sortKey(t) {
  const pr = PRIORITIES.indexOf(t.priority);
  const order = t.order === "" || isNaN(Number(t.order)) ? Infinity : Number(t.order);
  return [pr < 0 ? 99 : pr, order, t.repo, t.name];
}

export function compare(a, b) {
  const ka = sortKey(a), kb = sortKey(b);
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] < kb[i]) return -1;
    if (ka[i] > kb[i]) return 1;
  }
  return 0;
}

// ---------------------------------------------------------------- the review deck

/** The columns that wait on the maintainer, in the order Review shows them: a question holds up a build. */
export const WAITS = ["feedback", "proposal", "testing"];
/** A trial (27 Dec 2026): a right swipe on a proposal takes Claude's picks for the questions that aren't answered yet.
 *  false: with questions left, it opens the ticket instead. */
export const APPROVES_WITH_PICKS = true;

/** The maintainer is asked this ticket's question. In any other column it is an old one that was never closed. */
export const asks = (t) => Boolean(t.question) && (t.status === "feedback" || t.status === "proposal");

/** Every ticket that waits on the maintainer, column by column. */
export function deckCards(tickets, hidden = new Set()) {
  return cards(tickets.filter((t) => WAITS.includes(t.status)), hidden)
    .sort((a, b) => WAITS.indexOf(a.ticket.status) - WAITS.indexOf(b.ticket.status));
}

/** One column's cards, in the order of the column. */
export function columnCards(tickets, status, hidden = new Set()) {
  return cards(tickets.filter((t) => t.status === status), hidden);
}

/** What a card is for: the ticket's status decides, and nothing else. */
function kindOf(t) {
  if (closed(t)) return "look";
  if (t.status === "feedback") return t.question ? "question" : "attention";
  if (t.status === "artifacts-ready") return "go";
  if (t.status === "my-list") return "yours";
  return WAITS.includes(t.status) ? t.status : "look";
}

function cards(tickets, hidden) {
  return tickets.map((t) => ({ ticket: t, kind: kindOf(t), key: `${t.repo}/${t.name}` }))
    .filter((c) => !hidden.has(c.key)).sort((a, b) => compare(a.ticket, b.ticket));
}

/** The first words on a card: the ticket's column, and what it waits for there. */
export function standing(t) {
  const more = { feedback: "waits for your answer", proposal: "waits for your OK", testing: "waits for your test",
    "my-list": t.place === "mine" ? "yours to do" : "waits until you've done your part", "artifacts-ready": t.go ? "you gave your go" : "a go to build", "in-progress": goSince(t) && "approved, not started" }[t.status];
  return more ? `${nameOf(t.status)}: ${more}` : nameOf(t.status);
}

/** The code that goes with the line on how to test it: the blocks in the last entry that has one. */
export const codeToTry = (t) => (t.entries.findLast((e) => e.lines.some(([kind]) => kind === "Try")) || {}).code || [];

/** The last entry of the conversation, without what the card shows already: {who, at, text, code}, or null. */
export function latest(t) {
  const e = t.entries.at(-1);
  if (!e) return null;
  const shown = (kind, text) => (kind === "Question" && asks(t) && text === t.rawQuestion)
    || (kind === "Try" && t.status === "testing" && text === t.try)
    || (kind === "Note" && t.status === "feedback" && !t.question && text === t.note)
    || (t.status === "my-list" && (text === `${TO_LIST} ${toDo(t)}` || (kind === "Request" && t.place === "mine")));
  const text = e.lines.filter(([kind, x]) => !shown(kind, x))
    .map(([kind, x]) => (kind === "Q" ? x.replace(/ A: /, " ") : kind === "Question" ? parseQuestion(x).text : x)).join(" ");
  const code = t.status === "testing" && t.try && e.lines.some(([kind]) => kind === "Try") ? [] : e.code || [];
  return text || code.length ? { who: e.who, at: e.at, text, code } : null;
}

// ---------------------------------------------------------------- moving a ticket by hand

const IDEA_STATUSES = ["triage", "feedback", "my-list", "canceled"];

/** Claude is on it, so nobody moves it. One that only has the go can still be moved, which takes the go back. */
export const underway = (t) => t.status === "in-progress" && !goSince(t);

/** Where a ticket can be moved to from its page, where it is now among them: [[id, name]]. `words`: those the
 *  project's own kit knows. */
export function movesFor(t, words) {
  if (t.place === "mine") return [[t.status, nameOf(t.status)]];
  const here = t.status === "in-progress" ? [[t.status, nameOf(t.status)]] : [];
  return underway(t) ? here : [...here, ...COLUMNS].filter(([id]) => id === t.status || (wordFor(id, words)
    && (id !== "artifacts-ready" || t.planWritten) && (id !== "my-list" || !closed(t)) && (t.place !== "idea" || IDEA_STATUSES.includes(id))));
}

/** What a move sets off, in a line. */
export function moveMeans(t, to) {
  return {
    triage: "It is put aside, and no stand-up brings it up until you say something about it.",
    proposal: "It waits for your OK again.",
    "artifacts-ready": "It can be offered as one to build. Nothing starts without your go.",
    feedback: "The next stand-up asks about it first, so say why.",
    "my-list": `It waits until you've done your part, so say what that is. Done puts it back in ${nameOf(t.status)}.`,
    testing: "It waits for your test, and tickets that wait for it can go on.",
    approved: t.status === "proposal" ? "This closes the ticket. To let Claude write its plan, use Approve proposal."
      : "The next Claude session ticks what is still open and archives it.",
    canceled: "It is closed without being built. The next Claude session archives it; until then you can move it back.",
  }[to];
}

/** The lines and fields that move it, as `tickets move` writes them. */
export function moveTo(t, to, why = "") {
  why = why.split(/\s+/).join(" ").trim();
  if (to === "my-list") return { lines: [`Note: ${TO_LIST} ${why}`], fields: { status: to, back_to: t.status } };
  const usual = to === "approved" && t.status === "testing";       // what the Approve button does
  const note = [usual ? "" : `${to === "triage" ? "Parked. " : ""}Moved from ${nameOf(t.status)} to ${nameOf(to)}.`, why].filter(Boolean).join(" ");
  return { lines: [note && `Note: ${note}`, to === "approved" && "Answer: Approved"].filter(Boolean), fields: { status: to, ...(t.status === "my-list" ? { back_to: "" } : {}) } };
}

// ---------------------------------------------------------------- My list

/** What the maintainer has to do: the line it was put on the list with, or their own request. As tickets.py's to_do. */
export function toDo(t) {
  if (t.place === "mine") return flat(t.entries).filter(([k]) => k === "Request").map(([, x]) => x).join(" ");
  const said = flat(t.entries).filter(([k, x]) => k === "Note" && x.startsWith(TO_LIST));
  return said.length ? said.at(-1)[1].slice(TO_LIST.length).trim() : "";
}

/** The status that Done puts a project ticket back in. As tickets.py's back. */
export const backTo = (t) => t.backTo || (t.planWritten ? "artifacts-ready" : t.proposalSha ? "proposal" : "triage");

/** What Done does: a project ticket goes back to where it was, and one of the maintainer's own is deleted. null: it can't go back there. */
export function doneWith(t) {
  if (t.place === "mine") return { remove: true, label: "Done" };
  const to = backTo(t);
  return NAMES.has(to) && !["my-list", "approved", "canceled"].includes(to) ? { fields: { status: to, back_to: "" }, lines: [`Note: ${OFF_LIST}`], label: "Done" } : null;
}

/** What Done means for this ticket, in a few words. */
export const doneMeans = (t) => (t.place === "mine" ? "done, and it is deleted" : `done, and it goes back to ${nameOf(backTo(t))}`);

/** What a right swipe does to a card: {fields?, lines?, label} or null (open the ticket instead). `left` is how many
 *  of a proposal's questions aren't answered yet. */
export function rightSwipe(card, { left = 0, withPicks = APPROVES_WITH_PICKS } = {}) {
  const t = card.ticket;
  if (card.kind === "proposal") {
    return left && !withPicks ? null
      : { fields: { status: "in-progress" }, lines: ["Answer: Proposal approved"], label: left ? "Proposal approved with the picks" : "Proposal approved" };
  }
  if (card.kind === "question") {
    const pick = pickedOption(t);
    return pick ? { lines: [`Answer: ${pick}`], label: `Answered: ${pick}` } : null;
  }
  if (card.kind === "testing") return { fields: { status: "approved" }, lines: ["Answer: Approved"], label: "Approved" };
  if (card.kind === "yours") return doneWith(t);
  if (card.kind === "go") return { fields: { status: "in-progress" }, lines: ["Answer: Go"], label: "Go" };
  return null;
}

/** The words read aloud for a card. */
export function spoken(t) {
  const parts = [t.title.replace(/\.$/, "") + "."];
  if (t.spokenSummary) parts.push(t.spokenSummary);
  if (asks(t)) {
    parts.push(t.question);
    if (t.options.length) {
      const o = t.options;
      parts.push((o.length > 1 ? `${o.slice(0, -1).join(", ")}, or ${o.at(-1)}` : o[0]) + ".");
      if (t.multi) parts.push("Any of them.");
      if (t.pick) parts.push(`Claude's pick: ${t.pick}.`);
    }
  } else if (t.status === "testing" && t.try) {
    parts.push(`To try: ${t.try}`);
  } else if (t.status === "my-list" && toDo(t)) {
    parts.push(`To do: ${toDo(t)}`);
  }
  return parts.join(" ");
}
