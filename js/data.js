// Reading every installed repo's tickets, and writing the board's answers and approvals back.
import { summarize, parseConversation, appendEntry, setFields, setTicks, parseTicket, idOf, nameOf, wordFor, nameFor, newTicket } from "./tickets.js";

const MARKER = ".stand-up.yaml";
const LIVE = /^openspec\/(changes|ideas|mine)\/([a-z0-9][a-z0-9-]*)\/(ticket|conversation)\.md$/;
const ARCHIVED = /^openspec\/changes\/archive\/((\d{4}-\d{2}-\d{2})-([a-z0-9-]+))\/(ticket|conversation)\.md$/;
const PLACES = { changes: "change", ideas: "idea", mine: "mine" };         // mine: the maintainer's own, with no change behind them
const ARTIFACTS = ["proposal.md", "design.md", "tasks.md"];
export const KEEP_ARCHIVED = 8;
/** Ends the first line of every commit from the board, which holds only ticket files. The mark keeps GitHub from running a check for each tap;
 *  the next push without it checks every ticket. */
const BOARD = "(board) [skip ci]";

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
      add(`${m[1]}/${m[2]}`, { name: m[2], place: PLACES[m[1]], folder: `openspec/${m[1]}/${m[2]}`, archived: false }, m[3], e.sha);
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

/** A project without a ticket, archived ones aside. False while that isn't known: it, or a ticket of it, couldn't be read. `data` has the tickets, and by
 *  name the projects that `failed` and those with tickets `missed`. */
export function isEmpty(data, full) {
  return ![data.failed, data.missed].some((some) => (some || []).includes(full)) && !data.tickets.some((t) => t.repo === full && !t.archived);
}

/** The projects of the live tickets that couldn't be read. */
export const missedIn = (missed) => [...new Set(missed.filter((t) => !t.folder.startsWith("openspec/changes/archive/")).map((t) => t.repo))];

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

/** The branch that a ticket names, when it has work that isn't on the main one; "" once it is merged or gone. */
async function openBranch(gh, repo, ticket) {
  if (!ticket.branch || ticket.branch === repo.branch || ticket.archived) return "";
  if (!await gh.ahead(repo.owner, repo.name, repo.branch, ticket.branch)) return "";
  // a squashed one still looks open. A token that may not read pull requests can't tell, so then it counts as open
  const squashed = await gh.squashed(repo.owner, repo.name, ticket.branch).catch((e) => { if (e.status === 401) throw e; return false; });
  return squashed ? "" : ticket.branch;
}

/** The change's own files for the ticket view, {files: {name: text}, branch}. The task list comes from the ticket's
 *  branch while that is open and has it, and `branch` says so; otherwise "". */
export async function loadArtifacts(gh, repo, ticket) {
  const get = (name, branch) => gh.file(repo.owner, repo.name, `${ticket.folder}/${name}`, branch);
  const [open, ...mine] = await Promise.all([openBranch(gh, repo, ticket), ...ARTIFACTS.map((name) => get(name, repo.branch))]);
  const files = {};
  ARTIFACTS.forEach((name, i) => { if (mine[i]) files[name] = mine[i].text; });
  const there = open ? await get("tasks.md", open) : null;
  if (there) files["tasks.md"] = there.text;
  return { files, branch: there ? open : "" };
}

const FOLDER = /^openspec\/(?:changes|ideas|mine)\/(?:archive\/(?:\d{4}-\d{2}-\d{2}-)?)?([^/]+)\//;

/**
 * Make a ticket: {title, details, priority, name, mine}. It starts in Triage; with `mine` it is one of the maintainer's own, on My list. Its history goes first, because a folder without
 * ticket.md is no ticket. `name` is the folder of a try that only got that far, and `onName` says it as soon as it did.
 * Never writes over a file of another ticket. Returns the ticket as the board shows it.
 */
export async function addTicket(gh, repo, draft, onName = nothing) {
  const status = draft.mine ? "my-list" : "triage", place = draft.mine ? "mine" : "idea", within = `openspec/${draft.mine ? "mine" : "ideas"}`;
  const word = wordFor(status, repo.words);
  if (!word) throw new Error(`this project's stand-up kit has no ${nameOf(status)}`);
  let mine = draft.name;
  for (let attempt = 0; ; attempt++) {
    const files = new Map((await gh.tree(repo.owner, repo.name, repo.branch)).filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
    if (!files.size) throw new Error("the project's files can't be read");
    const begun = mine && files.has(`${within}/${mine}/conversation.md`) && !files.has(`${within}/${mine}/ticket.md`);
    const taken = new Set([...files.keys()].map((p) => (p.match(FOLDER) || [])[1]).filter((x) => x && !(begun && x === mine)));
    const name = begun ? mine : nameFor(draft.title, taken);
    const folder = `${within}/${name}`, msg = `${name}: new ticket ${BOARD}`;
    const text = newTicket(draft, word);
    const write = (path, body) => gh.put(repo.owner, repo.name, `${folder}/${path}`, repo.branch, body, files.get(`${folder}/${path}`) || null, msg);
    try {
      await write("conversation.md", text.conversation);
      onName(mine = name);
      await write("ticket.md", text.ticket);
      return { ...summarize({ repo: repo.full, name, place, ticketText: text.ticket, conversationText: text.conversation, archived: false, planWritten: false }), folder, proposalSha: null };
    } catch (e) {
      if (attempt < 2 && (e.status === 409 || e.status === 422)) continue;        // somebody was faster: look again
      throw e;
    }
  }
}

/**
 * Done, on a ticket of the maintainer's own: delete it, both files in one commit. Its folder is read again first, and nothing is deleted unless it is in
 * `openspec/mine`, holds only the ticket and its conversation, stands on My list, and no change or idea has its name. As `tickets done`.
 */
export async function removeOwn(gh, repo, ticket) {
  const folder = `openspec/mine/${ticket.name}`;
  if (ticket.place !== "mine" || ticket.folder !== folder || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(ticket.name)) throw new Error("only a ticket of your own can be deleted");
  const now = await gh.file(repo.owner, repo.name, `${folder}/ticket.md`, repo.branch);
  if (!now) throw new Error("the ticket is gone already");
  if (idOf(parseTicket(now.text).head.status) !== "my-list") throw new Error("it isn't on My list any more, so nothing was deleted");
  await gh.remove(repo.owner, repo.name, repo.branch, (all) => {
    const files = all.filter((e) => e.type !== "tree").map((e) => e.path);
    const here = files.filter((p) => p.startsWith(`${folder}/`));
    const more = here.filter((p) => ![`${folder}/ticket.md`, `${folder}/conversation.md`].includes(p));
    if (more.length) throw new Error(`its folder also holds ${more[0].slice(folder.length + 1)}, so nothing was deleted`);
    if (files.some((p) => p !== folder && !p.startsWith(`${folder}/`) && (p.match(FOLDER) || [])[1] === ticket.name)) throw new Error("a change or an idea has its name too, so nothing was deleted");
    if (all.find((e) => e.path === `${folder}/ticket.md`)?.sha !== now.sha) throw new Error("it was changed a moment ago, so nothing was deleted");
    return here;
  }, `${ticket.name}: done ${BOARD}`);
}

/** Save the maintainer's ticks, a Map of task text -> done, in one commit on `branch`. The file is read again first, and
 *  a task that isn't there exactly once any more is left alone. Returns the list as it is now, and those: {text, lost}. */
export async function saveTicks(gh, repo, ticket, branch, ticks) {
  let got = null;
  const message = () => {
    const of = (done) => got.set.filter((task) => ticks.get(task) === done);
    const count = (n, verb) => (n ? `${verb} ${n} task${n === 1 ? "" : "s"}` : "");
    const what = [count(of(true).length, "ticked"), count(of(false).length, "unticked")].filter(Boolean).join(", ");
    const list = got.set.map((task) => `- [${ticks.get(task) ? "x" : " "}] ${task.length > 200 ? `${task.slice(0, 200)}\u2026` : task}`);
    return `${ticket.name}: ${what} ${BOARD}\n\n${list.join("\n")}`;
  };
  await gh.update(repo.owner, repo.name, `${ticket.folder}/tasks.md`, branch || repo.branch, (text) => {
    if (text == null) throw new Error("the task list is gone");
    got = setTicks(text, ticks);
    return got.text;
  }, message);
  return got;
}

/**
 * Write one board action: conversation lines from the maintainer, and optionally ticket fields.
 * `expect` lists the statuses the ticket must still be in; otherwise nothing is written. A status is
 * written in the project's own word, and left alone where its kit has none for it. Returns the word the
 * ticket has now. When the fields were saved and the lines weren't, the error has that word as `saved`.
 * `still` is given the ticket's entries as they are now, and says why nothing may be written, or "".
 */
export async function act(gh, repo, ticket, { lines = [], fields = null, expect = null, still = null, summary }) {
  const base = ticket.folder;
  const msg = `${ticket.name}: ${summary} ${BOARD}`;
  let word = ticket.word;
  const check = (now) => {              // the same word as when it was read is fine: an answer since may mean more than it says
    if (expect && now !== ticket.word && !expect.includes(idOf(now))) throw new Error(`it is ${idOf(now) === "in-progress" ? "in progress" : `in ${nameOf(idOf(now))}`} now, so nothing was changed`);
  };
  if (still) {
    const now = await gh.file(repo.owner, repo.name, `${base}/conversation.md`, repo.branch);
    const why = still(parseConversation(now ? now.text : ""));
    if (why) throw new Error(why);
  }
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
    try {
      await gh.update(repo.owner, repo.name, `${base}/conversation.md`, repo.branch,
        (text) => appendEntry(text, lines, { who: "maintainer", where: "board" }), msg);
    } catch (e) {
      if (fields) e.saved = word;                    // half of it is in: the status without its line in the conversation
      throw e;
    }
  }
  return word;
}
