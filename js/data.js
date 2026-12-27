// Reading every installed repo's tickets, and writing the board's answers and approvals back.
import { summarize, appendEntry, setFields, parseTicket, idOf, nameOf, wordFor } from "./tickets.js";

const MARKER = ".stand-up.yaml";
const LIVE = /^openspec\/(changes|ideas)\/([a-z0-9][a-z0-9-]*)\/(ticket|conversation)\.md$/;
const ARCHIVED = /^openspec\/changes\/archive\/((\d{4}-\d{2}-\d{2})-([a-z0-9-]+))\/(ticket|conversation)\.md$/;
const ARTIFACTS = ["proposal.md", "design.md", "tasks.md"];
export const KEEP_ARCHIVED = 8;

/** What a project's marker says: its name, and the status words its kit knows (null: a kit from before it said). */
export function readMarker(text) {
  const value = (key) => {
    const m = (text || "").match(new RegExp(`^${key}:\\s*(.*)$`, "m"));
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  };
  const words = value("statuses").split(/[\s,]+/).filter(Boolean);
  return { project: value("project"), words: words.length ? words : null };
}

/** Group a repo tree's ticket files, the archived ones among the last few or in `named`: [{name, place, folder, archived, planWritten, and the SHA of ticket, conversation, proposal}]. */
export function ticketFiles(tree, named = new Set()) {
  const by = new Map();
  const paths = new Map(tree.map((e) => [e.path, e.sha]));
  const add = (key, info, kind, sha) => {
    if (!by.has(key)) by.set(key, { ...info, ticket: null, conversation: null, proposal: paths.get(`${info.folder}/proposal.md`) || null, planWritten: paths.has(`${info.folder}/tasks.md`) });
    by.get(key)[kind] = sha;
  };
  const archived = [];
  for (const e of tree) {
    if (e.type !== "blob") continue;
    let m = e.path.match(ARCHIVED);
    if (m) {
      add(`archive/${m[1]}`, { name: m[3], place: "archive", folder: `openspec/changes/archive/${m[1]}`, archived: true, date: m[2] }, m[4], e.sha);
      continue;
    }
    m = e.path.match(LIVE);
    if (m && !(m[1] === "changes" && m[2] === "archive")) {
      add(`${m[1]}/${m[2]}`, { name: m[2], place: m[1] === "changes" ? "change" : "idea", folder: `openspec/${m[1]}/${m[2]}`, archived: false }, m[3], e.sha);
    }
  }
  const out = [];
  for (const f of by.values()) {
    if (!f.ticket) continue;
    (f.archived ? archived : out).push(f);
  }
  archived.sort((a, b) => b.folder.localeCompare(a.folder));
  return [...out, ...archived.filter((f, i) => i < KEEP_ARCHIVED || named.has(f.name))];
}

/**
 * One repo, read ticket by ticket; null when stand-up isn't installed there. The list of its files comes first
 * and says which tickets have changed since they were last read: `onList` gets the others at once, and `onTicket`
 * each changed one as soon as its own files are in, in the order of `rank`.
 */
async function readProject(gh, r, { rank, onFound, onList, onFile, onTicket }) {
  const tree = await gh.tree(r.owner.login, r.name, r.default_branch);
  const marker = tree.find((e) => e.path === MARKER && e.type === "blob");
  if (!marker) return null;
  const said = readMarker(await gh.blob(r.owner.login, r.name, marker.sha));
  const repo = {
    full: r.full_name, owner: r.owner.login, name: r.name, branch: r.default_branch,
    project: said.project || r.name, words: said.words,
  };
  onFound(repo);
  const files = ticketFiles(tree);
  const shas = (f) => [f.ticket, f.conversation].filter(Boolean);
  const missing = (f) => shas(f).filter((sha) => !gh.blobs.has(sha));
  const made = (f, ticketText, conversationText) => ({
    ...summarize({ repo: r.full_name, name: f.name, place: f.place, ticketText, conversationText, archived: f.archived, planWritten: f.planWritten }),
    folder: f.folder, proposalSha: f.proposal,
  });
  const errors = [];
  const missed = [];
  const failed = (f, e) => { errors.push(`${r.full_name} ${f.name}: ${e.message}`); missed.push({ repo: r.full_name, name: f.name, folder: f.folder }); };
  const kept = [];
  const changed = [];
  const named = new Set();                 // what the live tickets wait for
  const waits = (t) => { if (!t.archived) t.dependsOn.forEach((name) => named.add(name)); return t; };
  for (const f of files) {
    if (missing(f).length) { changed.push(f); continue; }
    try { kept.push(waits(made(f, gh.blobs.get(f.ticket), f.conversation ? gh.blobs.get(f.conversation) : ""))); } catch (e) { failed(f, e); }
  }
  changed.sort((a, b) => rank(r.full_name, a) - rank(r.full_name, b));
  onList({ repo, tickets: kept, waiting: changed, files: changed.reduce((n, f) => n + missing(f).length, 0) });
  await Promise.all(changed.map(async (f) => {
    const text = (sha) => {
      if (!sha) return "";
      const wasMissing = !gh.blobs.has(sha);
      return gh.blob(r.owner.login, r.name, sha).finally(() => { if (wasMissing) onFile(repo); });
    };
    try {
      const [ticketText, conversationText] = await Promise.all([text(f.ticket), text(f.conversation)]);
      onTicket({ repo, ticket: waits(made(f, ticketText, conversationText)) });
    } catch (e) {
      if (e.status === 401) throw e;
      failed(f, e);
    }
  }));
  // one archived long ago is read only when a live ticket names it, to tell a canceled one from one that was built
  const older = ticketFiles(tree, named).filter((f) => !files.some((x) => x.folder === f.folder));
  await Promise.all(older.map(async (f) => {
    try { onTicket({ repo, ticket: made(f, await gh.blob(r.owner.login, r.name, f.ticket), "") }); } catch (e) {
      if (e.status === 401) throw e;
      failed(f, e);
    }
  }));
  return { repo, errors, missed, shas: [marker.sha, ...[...files, ...older].flatMap((f) => [...shas(f), f.proposal].filter(Boolean))] };
}

const nothing = () => {};

/**
 * Read every repo the token can see that has stand-up installed. The changed files of the project named `first`
 * are asked for before any other's. The callbacks say what is in as it comes: `onFound(repo)`;
 * `onList({repo, tickets, waiting, files})` with the tickets that haven't changed, the ones to come and how many
 * files that takes; `onFile(repo)`; `onTicket({repo, ticket})`; `onRead({repo})`; `onFailed(full name)`.
 * Returns {repos, errors, failed, missed, shas}: every project found, what could not be read, and the files in use.
 */
export async function loadBoard(gh, { first = "", rank = () => 0, onFound = nothing, onList = nothing, onFile = nothing, onTicket = nothing, onRead = nothing, onFailed = nothing } = {}) {
  const all = (await gh.repos()).filter((r) => !r.archived);
  const out = { repos: [], errors: [], failed: [], missed: [], shas: [] };
  let unreachable = null;
  const read = async (r, on = {}) => {
    try {
      const got = await readProject(gh, r, { rank, onFile, onTicket, onFound: (repo) => { out.repos.push(repo); onFound(repo); }, onList: (x) => { onList(x); if (on.listed) on.listed(); } });
      if (!got) return;
      out.errors.push(...got.errors);
      out.missed.push(...got.missed);
      out.shas.push(...got.shas);
      onRead(got);
    } catch (e) {
      if (e.status === 401) throw e;
      if (!e.status) unreachable = e;
      out.errors.push(`${r.full_name}: ${e.message}`);
      out.failed.push(r.full_name);
      onFailed(r.full_name);
    }
  };
  // the others start once the first one's files are all asked for, so they never go ahead of it
  gh.queue.first = first;
  const start = all.find((r) => r.full_name === first);
  let whole;
  if (start) await new Promise((listed, broke) => { whole = read(start, { listed }); whole.then(listed, broke); });
  await Promise.all([whole, ...all.filter((r) => r !== start).map((r) => read(r))]);
  if (unreachable && out.failed.length === all.length) throw unreachable;      // the connection went after the first answer
  return out;
}

/** A project's open pull requests, most recently changed first. */
export async function loadPulls(gh, repo) {
  const list = await gh.pulls(repo.owner, repo.name);
  return list.map((p) => ({
    number: p.number, title: p.title || "", draft: Boolean(p.draft), branch: (p.head && p.head.ref) || "",
    updated: p.updated_at || "", url: /^https:\/\/github\.com\//.test(p.html_url || "") ? p.html_url : "",
  }));
}

/** The change's own files (proposal, design, tasks) for the ticket view. */
export async function loadArtifacts(gh, repo, ticket) {
  const out = {};
  for (const name of ARTIFACTS) {
    const f = await gh.file(repo.owner, repo.name, `${ticket.folder}/${name}`, repo.branch);
    if (f) out[name] = f.text;
  }
  return out;
}

/**
 * Write one board action: conversation lines from the maintainer, and optionally ticket fields.
 * `expect` lists the statuses the ticket must still be in; otherwise nothing is written. A status is
 * written in the project's own word, and left alone where its kit has none for it. Returns the word the
 * ticket has now.
 */
export async function act(gh, repo, ticket, { lines = [], fields = null, expect = null, summary }) {
  const base = ticket.folder;
  const msg = `${ticket.name}: ${summary} (board)`;
  let word = ticket.word;
  const check = (now) => {              // the same word as when it was read is fine: an answer since may mean more than it says
    if (expect && now !== ticket.word && !expect.includes(idOf(now))) throw new Error(`it is in ${nameOf(idOf(now))} now, so nothing was changed`);
  };
  if (fields && fields.status) {
    const to = wordFor(fields.status, repo.words);
    const { status, ...rest } = fields;
    fields = to ? { ...rest, status: to } : Object.keys(rest).length ? rest : null;
    if (to) word = to;
  }
  if (fields) {
    await gh.update(repo.owner, repo.name, `${base}/ticket.md`, repo.branch, (text) => {
      if (text == null) throw new Error("the ticket is gone");
      check(parseTicket(text).head.status);
      return setFields(text, fields);
    }, msg);
  } else if (expect) {
    const cur = await gh.file(repo.owner, repo.name, `${base}/ticket.md`, repo.branch);
    if (!cur) throw new Error("the ticket is gone");
    check(parseTicket(cur.text).head.status);
  }
  if (lines.length) {
    await gh.update(repo.owner, repo.name, `${base}/conversation.md`, repo.branch,
      (text) => appendEntry(text, lines, { who: "maintainer", where: "board" }), msg);
  }
  return word;
}
