// Reading every installed repo's tickets, and writing the board's answers and approvals back.
import { summarize, appendEntry, setFields, parseTicket } from "./tickets.js";

const MARKER = ".stand-up.yaml";
const LIVE = /^openspec\/(changes|ideas)\/([a-z0-9][a-z0-9-]*)\/(ticket|conversation)\.md$/;
const ARCHIVED = /^openspec\/changes\/archive\/((\d{4}-\d{2}-\d{2})-([a-z0-9-]+))\/(ticket|conversation)\.md$/;
const ARTIFACTS = ["proposal.md", "design.md", "tasks.md"];
export const KEEP_ARCHIVED = 8;

function markerName(text) {
  const m = (text || "").match(/^project:\s*(.*)$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
}

/** Group a repo tree's ticket files: [{name, place, folder, ticket, conversation, archived}]. */
export function ticketFiles(tree) {
  const by = new Map();
  const add = (key, info, kind, sha) => {
    if (!by.has(key)) by.set(key, { ...info, ticket: null, conversation: null });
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
  const repo = {
    full: r.full_name, owner: r.owner.login, name: r.name, branch: r.default_branch,
    project: markerName(await gh.blob(r.owner.login, r.name, marker.sha)) || r.name,
  };
  onFound(repo);
  const tickets = [];
  const errors = [];
  for (const f of ticketFiles(tree)) {
    try {
      const ticketText = await gh.blob(r.owner.login, r.name, f.ticket);
      const conversationText = f.conversation ? await gh.blob(r.owner.login, r.name, f.conversation) : "";
      tickets.push({ ...summarize({ repo: r.full_name, name: f.name, place: f.place, ticketText, conversationText, archived: f.archived }), folder: f.folder });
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
 * `expect` lists the statuses the ticket must still be in; otherwise nothing is written.
 */
export async function act(gh, repo, ticket, { lines = [], fields = null, expect = null, summary }) {
  const base = ticket.folder;
  const msg = `${ticket.name}: ${summary} (board)`;
  if (fields) {
    await gh.update(repo.owner, repo.name, `${base}/ticket.md`, repo.branch, (text) => {
      if (text == null) throw new Error("the ticket is gone");
      const status = parseTicket(text).head.status;
      if (expect && !expect.includes(status)) throw new Error(`it is ${status} now, so nothing was changed`);
      return setFields(text, fields);
    }, msg);
  } else if (expect) {
    const cur = await gh.file(repo.owner, repo.name, `${base}/ticket.md`, repo.branch);
    const status = cur && parseTicket(cur.text).head.status;
    if (!cur || !expect.includes(status)) throw new Error(`it is ${status || "gone"} now, so nothing was changed`);
  }
  if (lines.length) {
    await gh.update(repo.owner, repo.name, `${base}/conversation.md`, repo.branch,
      (text) => appendEntry(text, lines, { who: "maintainer", where: "board" }), msg);
  }
}
