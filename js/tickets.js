// Ticket files, read and written the same way as tickets.py (stand-up kit).
// ticket.md: front matter only. conversation.md: dated entries of `Kind: text` lines, only added to.
import { LIST } from "./statuses.js";

export const PRIORITIES = ["high", "medium", "low"];
export const FIELDS = ["title", "status", "priority", "order", "depends_on", "spoken_summary", "created", "updated"];
export const KINDS = ["Q", "Question", "Answer", "Request", "Note", "Result", "Try"];
const KIND_RE = new RegExp(`^(?:- )?(${KINDS.join("|")}): (.*)$`);
const ENTRY_RE = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \u00b7 (\w+) \u00b7 (\w+)\s*$/;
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
  if (key === "spoken_summary" || (value && !/^\w[^"#:\\[\]]*$/.test(value))) return JSON.stringify(value);
  return value;
}

export function writeTicket(t) {
  const keys = [...FIELDS, ...t.order.filter((k) => !FIELDS.includes(k))];
  const head = keys.filter((k) => k in t.head).map((k) => `${k}: ${formatValue(k, t.head[k])}`.trimEnd()).join("\n");
  return `---\n${head}\n---\n${t.body}`.replace(/\n/g, t.eol);
}

export function dependsOn(head) {
  const d = head.depends_on ?? [];
  return Array.isArray(d) ? d : String(d).split(",").map((x) => x.trim()).filter(Boolean);
}

// ---------------------------------------------------------------- conversation

/** Entries of conversation.md: [{at, who, where, lines: [[kind, text]]}]. */
export function parseConversation(text) {
  const entries = [];
  let cur = null;
  for (const ln of (text || "").replace(/\r\n/g, "\n").split("\n")) {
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

/** The last question with no answer or note after it. */
export function openQuestion(entries) {
  let q = "";
  for (const [kind, text] of flat(entries)) {
    if (kind === "Question") q = text;
    else if (kind === "Answer" || kind === "Note") q = "";
  }
  return q;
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
  return flat(entries).some(([k, x]) => k === "Answer" && x.trim().replace(/\.$/, "").toLowerCase() === "proposal approved");
}

/** The maintainer's go on a planned ticket, good until anything else is said about it. It starts nothing. */
export function goGiven(entries) {
  let go = false;
  for (const [k, x] of flat(entries)) {
    if (k === "Answer" && x.trim().replace(/\.$/, "").toLowerCase() === "go") go = true;
    else if (["Question", "Note", "Result"].includes(k)) go = false;
  }
  return go;
}

export function last(entries, kind) {
  const all = flat(entries).filter(([k]) => k === kind);
  return all.length ? all.at(-1)[1] : "";
}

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
  if (!known) return id === "in-progress" || id === "canceled" ? null : s.was[0] || s.id;
  return [s.word || s.id, s.id, ...s.was].find((w) => known.includes(w)) || null;
}

/** The maintainer put it aside: a note that starts with "Parked" or "Shelved", and nothing asked or answered since. */
function parked(entries) {
  let out = false;
  for (const [k, x] of flat(entries)) {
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
  const said = flat(entries).filter(([k]) => ["Question", "Answer", "Note"].includes(k)).at(-1);
  if (id === "feedback" && said && said[0] === "Answer") {
    return place === "idea" ? "triage" : planWritten ? "artifacts-ready" : ok ? "in-progress" : "proposal";
  }
  return id;
}

/** Signed off or canceled: nothing waits for it any more. */
export const closed = (t) => t.archived || t.status === "approved" || t.status === "canceled";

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
    note: last(entries, "Note"),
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

/** Cards that need the maintainer, in the order they are shown. */
export function deckCards(tickets, hidden = new Set()) {
  return cards(tickets, hidden, needed);
}

/** One column's cards, whether or not they need the maintainer, in the order of the column. */
export function columnCards(tickets, status, hidden = new Set()) {
  return cards(tickets.filter((t) => t.status === status), hidden, (t) => needed(t) || (t.status === "artifacts-ready" && !t.go ? "go" : "look"), false);
}

function needed(t) {
  return closed(t) ? null
    : t.status === "proposal" ? "proposal"
      : t.question ? "question"
        : t.status === "testing" ? "testing"
          : t.status === "feedback" ? "attention" : null;
}

function cards(tickets, hidden, kind, ranked = true) {
  const rank = { question: 0, attention: 0, proposal: 1, testing: 2 };
  return tickets
    .map((t) => ({ ticket: t, kind: kind(t), key: `${t.repo}/${t.name}` }))
    .filter((c) => c.kind && !hidden.has(c.key))
    .sort((a, b) => (ranked ? rank[a.kind] - rank[b.kind] : 0) || compare(a.ticket, b.ticket));
}

/** What a right swipe does to a card: {fields?, lines?, label} or null (open the ticket instead). */
export function rightSwipe(card) {
  const t = card.ticket;
  if (card.kind === "proposal") return { fields: { status: "in-progress" }, lines: ["Answer: Proposal approved"], label: "Proposal approved" };
  if (card.kind === "question") return t.pick ? { lines: [`Answer: ${t.pick}`], label: `Answered: ${t.pick}` } : null;
  if (card.kind === "testing") return { fields: { status: "approved" }, lines: ["Answer: Approved"], label: "Approved" };
  if (card.kind === "go") return { lines: ["Answer: Go"], label: "Go" };
  return null;
}

/** The words read aloud for a card. */
export function spoken(t) {
  const parts = [t.title.replace(/\.$/, "") + "."];
  if (t.spokenSummary) parts.push(t.spokenSummary);
  if (t.question) {
    parts.push(t.question);
    if (t.options.length) {
      const o = t.options;
      parts.push((o.length > 1 ? `${o.slice(0, -1).join(", ")}, or ${o.at(-1)}` : o[0]) + ".");
      if (t.multi) parts.push("Any of them.");
      if (t.pick) parts.push(`Claude's pick: ${t.pick}.`);
    }
  } else if (t.status === "testing" && t.try) {
    parts.push(`To try: ${t.try}`);
  }
  return parts.join(" ");
}
