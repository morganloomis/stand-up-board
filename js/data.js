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

/** Group a repo tree's ticket files: [{name, place, folder, ticket, conversation, archived}]. */
export function ticketFiles(tree) {
  const by = new Map();
  const paths = new Set(tree.map((e) => e.path));
  const add = (key, info, kind, sha) => {
    if (!by.has(key)) by.set(key, { ...info, ticket: null, conversation: null, planWritten: paths.has(`${info.folder}/tasks.md`) });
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
  return [...out, ...archived.slice(0, KEEP_ARCHIVED)];
}

/** One repo read whole: null when stand-up isn't installed there. `onFound` runs before its tickets are read. */
async function readProject(gh, r, onFound) {
  const tree = await gh.tree(r.owner.login, r.name, r.default_branch);
  const marker = tree.find((e) => e.path === MARKER && e.type === "blob");
  if (!marker) return null;
  const said = readMarker(await gh.blob(r.owner.login, r.name, marker.sha));
  const repo = {
    full: r.full_name, owner: r.owner.login, name: r.name, branch: r.default_branch,
    project: said.project || r.name, words: said.words,
  };
  onFound(repo);
  const tickets = [];
  const errors = [];
  for (const f of ticketFiles(tree)) {
    try {
      const ticketText = await gh.blob(r.owner.login, r.name, f.ticket);
      const conversationText = f.conversation ? await gh.blob(r.owner.login, r.name, f.conversation) : "";
      tickets.push({ ...summarize({ repo: r.full_name, name: f.name, place: f.place, ticketText, conversationText, archived: f.archived, planWritten: f.planWritten }), folder: f.folder });
    } catch (e) {
      errors.push(`${r.full_name} ${f.name}: ${e.message}`);
    }
  }
  return { repo, tickets, errors };
}

/**
 * Read every repo the token can see that has stand-up installed. The project named `first` is read
 * whole before any other, so it can be shown at once; the rest follow side by side.
 * `onFound(repo)` runs when a project is known, `onRead({repo, tickets, errors})` when it is read.
 * Returns {repos, errors}: every project found, and what could not be read.
 */
export async function loadBoard(gh, { first = "", onFound = () => {}, onRead = () => {} } = {}) {
  const all = (await gh.repos()).filter((r) => !r.archived);
  const repos = [];
  const errors = [];
  const failed = [];
  const read = async (r) => {
    try {
      const got = await readProject(gh, r, (repo) => { repos.push(repo); onFound(repo); });
      if (!got) return;
      errors.push(...got.errors);
      onRead(got);
    } catch (e) {
      if (e.status === 401) throw e;
      errors.push(`${r.full_name}: ${e.message}`);
      failed.push(r.full_name);
    }
  };
  const start = all.find((r) => r.full_name === first);
  if (start) await read(start);
  await Promise.all(all.filter((r) => r !== start).map(read));
  return { repos, errors, failed };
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
