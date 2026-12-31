// The stand-up board: choose a project, then its tickets, review deck, answers, timesheet and open pull requests.
import { GitHub } from "./github.js";
import { settings, drafts, saveSnapshot, loadSnapshot, saveTime, loadTime, BlobCache } from "./store.js";
import { loadBoard, loadArtifacts, loadPulls, act, saveTicks, addTicket, removeOwn, isEmpty, missedIn } from "./data.js";
import { parseRoute, hashOf, projectHash, ticketHash, reviewHash, newHash } from "./routes.js";
import {
  COLUMNS, PRIORITIES, compare, deckCards, columnCards, rightSwipe, spoken, stamp,
  openQuestion, parseQuestion, proposalApproved, goGiven, statusOf, nameOf, closed, last, asks, standing, latest, codeToTry,
  proposalQuestions, unanswered, pickedOption, dependencies, waitsFor, planTasks, goSince, underway, movesFor, moveMeans, moveTo,
  wordFor, lastNote, toDo, backTo, doneWith, doneMeans,
} from "./tickets.js";
import { timeTree, readWeek, notLogged, weekOf, addDays, dayKey, byDay, byProject, total, spell, KINDS } from "./time.js";
import { renderMarkdown } from "./md.js";
import { linked } from "./links.js";

const UNDO_MS = 5000;
const TICK_MS = 1500;                   // ticks this close together are saved as one
const $app = document.getElementById("app");
const TOKENS = "https://github.com/settings/personal-access-tokens";
const state = {
  gh: null, data: null, offline: false, loading: false, priority: "", hidden: new Set(), pending: null,
  route: { screen: "projects" }, deck: "", paused: "", dragging: false, pulls: new Map(), acted: new Map(), problem: "",
  time: new Map(), week: null, opened: new Set(),
  // while GitHub is read: per project {done, files (null until its list is in), waiting}; and what to draw, and when
  reading: new Map(), drawing: null, drew: 0, due: false, late: false, shown: null, top: "",
  // a proposal's questions: the ones answered on its card that aren't written yet, and the files asked for
  given: new Map(), asked: new Map(),
  ticks: new Map(),                     // task lists that were on screen, with the ticks that aren't saved yet
  moving: new Map(),                    // tickets whose move by hand, or Done, still has its Undo: the status they go to, or "gone"
  gone: new Map(),                      // tickets deleted here, and when: a read that began before that doesn't bring them back
  adding: new Set(),                    // projects a new ticket is being saved to
  unfolded: { of: "", names: new Set() },          // the files that are open on a ticket's page
};
const blobs = new BlobCache();

// ---------------------------------------------------------------- tiny DOM helper

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "text") el.textContent = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

/**
 * Make `el`'s children the same as `kids`, and leave alone what is the same already, so that a scroll, an open list
 * or a tap survives new cards coming in. A child with data-keep is matched by that name and updated inside.
 */
function patch(el, kids) {
  const old = [...el.childNodes];
  const now = kids.filter(Boolean).map((kid) => {
    const keep = kid.dataset && kid.dataset.keep;
    const at = old.findIndex((o) => (keep ? o.dataset && o.dataset.keep === keep && o.tagName === kid.tagName : o.isEqualNode(kid)));
    if (at < 0) return kid;
    const [same] = old.splice(at, 1);
    if (keep) {
      for (const { name, value } of kid.attributes) if (same.getAttribute(name) !== value) same.setAttribute(name, value);
      for (const { name } of [...same.attributes]) if (!kid.hasAttribute(name)) same.removeAttribute(name);
      patch(same, [...kid.childNodes]);
    }
    return same;
  });
  old.forEach((o) => o.remove());
  now.forEach((n, i) => { if (el.childNodes[i] !== n) el.insertBefore(n, el.childNodes[i] || null); });
}

function toast(text, { action, onAction, ms = 4000 } = {}) {
  const box = document.getElementById("toast");
  box.replaceChildren(h("span", { text }), ...(action ? [h("button", { class: "link", onclick: () => { box.hidden = true; onAction(); }, text: action })] : []));
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { box.hidden = true; }, ms);
}

function speak(t) {
  if (!("speechSynthesis" in window)) return toast("This browser can't read aloud.");
  speechSynthesis.cancel();
  speechSynthesis.speak(new SpeechSynthesisUtterance(spoken(t)));
}

const repoNamed = (full) => state.data && state.data.repos.find((r) => r.full === full);
const repoOf = (t) => repoNamed(t.repo);
const key = (t) => `${t.repo}/${t.name}`;
const ticketsOf = (full) => state.data.tickets.filter((t) => t.repo === full);
/** How many of a project's tickets need the maintainer; null until they have been read. */
const needs = (repo) => (repo.read === false ? null : deckCards(ticketsOf(repo.full)).length);

/** A project without tickets isn't shown, until it has one. While it is being read, the last read says; new to this device, it shows until its list is in. */
function hidden(repo) {
  if (unread(repo.full)) return false;                        // its tickets aren't known, so it isn't an empty one
  if (repo.read === false) return Boolean(repo.empty);
  return !(state.reading.get(repo.full) || {}).live && isEmpty(state.data, repo.full);
}
const showing = () => (state.data ? state.data.repos.filter((r) => !hidden(r)) : []);
const unread = (full) => [state.data.failed, state.data.missed].some((some) => (some || []).includes(full));

/** A count, which isn't the whole count while the project is still being read. */
const soFar = (full, n) => (state.reading.has(full) ? `${n} so far` : `${n}`);

// ---------------------------------------------------------------- loading

const DRAW_MS = 250;                    // while tickets come in, the page is drawn at most this often
const id = (t) => `${t.repo}/${t.folder}`;

/** Which changed tickets to read first: the one that is open, then those that waited on the maintainer or are new. */
function rankFrom(last) {
  const was = new Map(((last && last.tickets) || []).map((t) => [id(t), t.status]));
  return (full, f) => {
    if (state.route.repo === full && state.route.ticket === f.name) return 0;
    const status = was.get(`${full}/${f.folder}`);
    return status === "feedback" ? 1 : !status || status === "proposal" ? 2 : status === "testing" ? 3 : 4;
  };
}

async function refresh({ quiet = false } = {}) {
  if (!settings.token) return route();
  if (state.loading) return;
  state.loading = true;
  state.problem = "";
  const gh = state.gh = state.gh || new GitHub(settings.token, { blobCache: blobs });
  const began = Date.now();
  const first = state.route.repo || settings.project;
  const data = () => (state.data = state.data || { repos: [], tickets: [], errors: [], at: "" });
  const put = (repo) => { data().repos = [...data().repos.filter((r) => r.full !== repo.full), repo].sort((a, b) => a.project.localeCompare(b.project)); };
  const current = () => state.gh === gh;      // a new token, or forgetting it, ends this read
  const last = loadSnapshot();
  // something saved here while it was being read is newer than what was read
  const ours = (t) => (state.acted.get(id(t)) || 0) >= began;
  const gone = (t) => (state.gone.get(id(t)) || 0) >= began;
  state.reading = new Map([first, ...(state.data ? state.data.repos : []).map((r) => r.full)].filter(Boolean).map((full) => [full, { done: 0, files: null, waiting: [] }]));
  if (!quiet || !state.data) route();
  try {
    const got = await loadBoard(gh, {
      first, rank: rankFrom(last),
      onFound: (repo) => {
        if (!current()) return;
        const had = repoNamed(repo.full);
        put({ ...repo, read: had ? had.read !== false : false, empty: Boolean(had && had.empty) });
        if (!state.reading.has(repo.full)) state.reading.set(repo.full, { done: 0, files: null, waiting: [] });
        landed(repo.full, { whole: true });
      },
      onList: ({ repo, tickets, waiting, files }) => {
        if (!current()) return;
        put({ ...repo, read: true });
        state.reading.set(repo.full, { done: 0, files, waiting: waiting.map((f) => f.name), live: waiting.some((f) => !f.archived) });
        const mine = ticketsOf(repo.full).filter(ours);
        const kept = new Set(mine.map(id));
        data().tickets = [...data().tickets.filter((t) => t.repo !== repo.full), ...mine, ...tickets.filter((t) => !kept.has(id(t)) && !gone(t))];
        landed(repo.full, { whole: true });
      },
      onFile: (repo) => {
        if (!current()) return;
        state.reading.get(repo.full).done++;
        landed(repo.full);
      },
      onTicket: ({ repo, ticket }) => {
        if (!current()) return;
        const had = data().tickets.find((t) => id(t) === id(ticket));
        if ((had && ours(had)) || gone(ticket)) return;
        data().tickets = [...data().tickets.filter((t) => t !== had), ticket];
        landed(repo.full);
      },
      onRead: ({ repo, missed }) => {
        if (!current()) return;
        data().missed = [...(data().missed || []).filter((full) => full !== repo.full), ...missedIn(missed)];
        state.reading.delete(repo.full);
        landed(repo.full, { whole: true });
      },
      onFailed: (full) => {
        if (!current()) return;
        state.reading.delete(full);
        landed(full, { whole: true });
      },
    });
    if (!current()) return;
    const known = new Set([...got.repos.map((r) => r.full), ...got.failed]);
    data().repos = data().repos.filter((r) => known.has(r.full));
    data().tickets = data().tickets.filter((t) => known.has(t.repo));
    Object.assign(data(), { errors: got.errors, failed: got.failed, missed: missedIn(got.missed), at: new Date().toISOString() });
    if (!got.failed.length) blobs.inUse = new Set(got.shas);
    blobs.save();
    state.offline = false;
    state.loading = false;
    remember(last, got);
    if (got.missed.length) toast(`Couldn't read ${got.missed.map((t) => t.name).slice(0, 3).join(", ")}${got.missed.length > 3 ? ` and ${got.missed.length - 3} more` : ""}. Read again to retry.`);
    else if (got.failed.length) toast(`Couldn't read ${got.failed.map((full) => (repoNamed(full) || { project: full }).project).join(", ")}.`);
  } catch (e) {
    if (!current()) return;
    if (e.status === 401) { toast("GitHub didn't accept the token. Paste a new one."); location.hash = "#/settings"; }
    else if (last) { state.data = last; state.offline = true; toast("Offline: showing the last read."); }
    else { state.data = null; state.problem = `Couldn't read GitHub: ${e.message}`; }
  } finally {
    if (current()) { state.loading = false; state.reading.clear(); clearTimeout(state.drawing); state.drawing = null; }
  }
  redraw();
}

/** Keep what is on the board for when there is no connection. What couldn't be read is kept as it was `last` read. */
function remember(last = null, { failed = [], missed = [] } = {}) {
  if (state.loading || !state.data) return;                  // half a read isn't kept: the end of the read does it
  const lost = new Set(missed.map(id));
  const old = ((last && last.tickets) || []).filter((t) => (failed.includes(t.repo) || lost.has(id(t))) && !state.data.tickets.some((x) => id(x) === id(t)));
  const had = new Set(((last && last.repos) || []).filter((r) => r.read !== false).map((r) => r.full));
  saveSnapshot({ ...state.data, repos: state.data.repos.map((r) => ({ ...r, read: r.read !== false || had.has(r.full) })), tickets: [...state.data.tickets, ...old] });
}

/** Something new was read: draw it where it shows, now or with what else comes in shortly. */
function landed(full, { whole = false } = {}) {
  const r = state.route;
  const shows = r.screen === "projects" || (r.repo === full && (whole || ["tickets", "review"].includes(r.tab))) || (whole && r.screen === "week");
  state.due = state.due || shows;
  if (state.drawing) return;
  const draw = () => {
    state.drawing = null;
    if (Date.now() - state.drew < DRAW_MS) { state.drawing = setTimeout(draw, DRAW_MS - (Date.now() - state.drew)); return; }
    state.drew = Date.now();
    const all = state.due;
    state.due = false;
    all ? redraw() : refreshNav();
  };
  draw();
}

/** Draw again, unless that would wipe words being typed or a card being dragged. */
function redraw() {
  const r = state.route;
  const typing = [...$app.querySelectorAll("textarea")].some((t) => t.value.trim() || t === document.activeElement) || $app.querySelector(".moving");
  if (typing || state.dragging || r.screen === "settings") { state.late = state.dragging; return refreshNav(); }
  if (r.ticket && state.shown && ticketsOf(r.repo).includes(state.shown)) {      // nothing new in this one, perhaps in those it needs
    const old = $app.querySelector(".needing");
    if (old) old.replaceWith(needsList(repoNamed(r.repo), state.shown));
    return refreshNav();
  }
  if (r.tab === "review" && !r.ticket && state.shown && repoNamed(r.repo)) return renderDeck(repoNamed(r.repo), r.stage, { live: true });
  route();
}

// ---------------------------------------------------------------- frame

const TABS = [
  { id: "tickets", label: "Tickets", draw: renderTickets, also: ["review", "new"] },
  { id: "time", label: "Timesheet", draw: renderTimesheet },
  { id: "prs", label: "Open PRs", draw: renderPulls },
];

function nav() {
  const r = state.route;
  const repo = r.screen === "project" ? repoNamed(r.repo) : null;
  const elsewhere = state.data ? state.data.repos.some((x) => x.full !== r.repo && needs(x) > 0) : false;
  const top = h("div", { class: "bar" },
    repo ? h("a", { href: "#/projects", class: "project", "aria-label": `${repo.project}. All projects${elsewhere ? ", another one needs you" : ""}` },
      h("span", { "aria-hidden": "true", text: "\u2039 " }), h("span", { class: "name", text: repo.project }), elsewhere ? h("span", { class: "dot" }) : null)
      : h("a", { href: "#/projects", class: "project" }, h("span", { class: "name", text: r.screen === "projects" ? "stand-up" : "\u2039 Projects" })),
    h("a", { href: "#/settings", class: r.screen === "settings" ? "on" : "", "aria-current": r.screen === "settings" ? "page" : null, text: "Settings" }),
    h("button", { class: "icon", title: "Read again", "aria-label": "Read again", onclick: () => { state.pulls.clear(); staleTime(); refresh(); if (["prs", "time"].includes(state.route.tab) || state.route.screen === "week") route(); }, text: "\u21bb" }));
  const tabs = repo && !hidden(repo) ? h("div", { class: "tabs" }, ...TABS.map((t) => {
    const on = t.id === r.tab || (t.also || []).includes(r.tab);
    return h("a", { href: projectHash(repo.full, t.id), class: on ? "on" : "", "aria-current": on ? "page" : null, text: t.label });
  })) : null;
  return h("nav", { "data-keep": "nav" }, top, tabs, progress());
}

/** The bar under the tabs while tickets are being read: the open project's, or all of them on the project list. */
function progress() {
  const r = state.route;
  if (!state.loading || !(r.screen === "projects" || ["tickets", "review"].includes(r.tab))) return null;
  const parts = r.screen === "projects" ? [...state.reading.values()] : [state.reading.get(r.repo)].filter(Boolean);
  if (!parts.length && r.screen !== "projects") return null;
  const sized = parts.length > 0 && parts.every((p) => p.files != null);
  const files = parts.reduce((n, p) => n + (p.files || 0), 0), done = parts.reduce((n, p) => n + p.done, 0);
  const says = sized && files ? `Reading ${done} of ${files}` : "Reading your tickets";
  return h("progress", { "data-keep": "progress", "aria-label": says, title: says, max: sized && files ? files : null, value: sized && files ? String(done) : null });
}

function refreshNav() {
  const old = $app.querySelector("nav");
  if (old) patch(old, [...nav().childNodes]);
  const pick = $app.querySelector("#new-project");           // the projects found since the form was drawn
  if (pick && pick.options.length !== state.data?.repos.length && state.route.repo) pick.replaceChildren(...projectOptions(state.route.repo));
}

function banners() {
  const out = [];
  if (state.offline && state.data) out.push(h("div", { class: "banner", text: `Offline: tickets as read ${new Date(state.data.at).toLocaleString()}. Changes are off until GitHub can be reached.` }));
  const exp = (state.gh && state.gh.expires) || (settings.expires ? new Date(settings.expires) : null);
  if (exp && !isNaN(exp)) {
    const days = Math.ceil((exp - Date.now()) / 864e5);
    if (days <= 7) out.push(h("div", { class: "banner warn", text: days <= 0 ? "Your GitHub token has expired. Make a new one in Settings." : `Your GitHub token expires in ${days} day${days === 1 ? "" : "s"}.` }));
  }
  return out;
}

function render(...content) {
  state.shown = null;
  $app.replaceChildren(nav(), ...banners(), h("main", {}, ...content));
}

/** The same for a list that is drawn again as it grows: `name` says which, and what hasn't changed on it stays put. */
function renderList(name, ...content) {
  state.shown = null;
  patch($app, [nav(), ...banners(), h("main", { "data-keep": name }, ...content)]);
}

function route() {
  const was = state.route;
  let r = parseRoute(location.hash, settings.project);
  if (!settings.token) r = { screen: "settings" };
  if (r.screen === "project" && !["review", "new"].includes(r.tab) && !TABS.some((t) => t.id === r.tab)) r.tab = "tickets";
  if (r.stage && !COLUMNS.some(([id]) => id === r.stage)) r.stage = "";
  state.route = r;
  if (state.gh && r.repo) state.gh.queue.first = r.repo;
  sendTicks((e) => e.t.repo !== r.repo || e.t.name !== r.ticket);
  if (state.pending && (r.screen !== "project" || r.repo !== state.pending.repo)) state.pending.fire();
  if (r.ticket && r.repo === was.repo) state.paused = state.deck || state.paused;      // opened from a review: it keeps its place
  else if (r.tab !== "review") state.paused = "";
  if (r.tab !== "review" || r.ticket) state.deck = "";
  if (r.screen === "settings") return was.screen === "settings" && $app.querySelector("#token") ? refreshNav() : renderSettings();
  const again = h("div", { class: "center" }, h("button", { class: "primary", text: "Try again", onclick: () => refresh() }));
  if (!state.data && !state.loading) return state.problem ? render(h("p", { class: "center", text: state.problem }), again) : refresh();
  if (r.screen === "projects") return renderProjects();
  if (r.screen === "week") return renderWeek();
  const repo = repoNamed(r.repo);
  if (!repo || (repo.read === false && state.reading.has(r.repo) && ["tickets", "review"].includes(r.tab))) {
    if (state.loading) return render(h("p", { class: "muted center", text: "Reading your tickets\u2026" }));
    if (!repo && (state.data.failed || []).includes(r.repo)) return render(h("p", { class: "center", text: "This project couldn't be read." }), again);
    if (!repo) {                      // gone, or the token can't read it any more
      if (settings.project === r.repo) settings.project = "";
      history.replaceState(null, "", "#/projects");
      toast("This token can't read that project.");
      return route();
    }
  }
  if (repo.read !== false && hidden(repo) && r.tab !== "new" && !r.ticket) {
    if (settings.project === r.repo) settings.project = "";
    history.replaceState(null, "", "#/projects");
    toast(`${repo.project} has no tickets, so it isn't shown.`);
    return route();
  }
  if (!hidden(repo)) settings.project = r.repo;
  if (location.hash !== hashOf(r)) history.replaceState(null, "", hashOf(r));
  if (r.ticket) return renderTicket(repo, r.ticket);
  if (r.tab === "review") return renderDeck(repo, r.stage);
  if (r.tab === "new") {
    const form = was.tab === "new" && was.repo === r.repo && $app.querySelector(".form");       // drawn again only when that changes it
    return form && form.dataset.offline === String(state.offline) ? refreshNav() : renderNew(repo);
  }
  return TABS.find((t) => t.id === r.tab).draw(repo);
}

// ---------------------------------------------------------------- settings

function startOver() {
  if (state.gh) state.gh.stop();
  clearTimeout(state.drawing);
  Object.assign(state, { gh: null, data: null, loading: false, offline: false, problem: "", drawing: null });
  state.reading.clear();
  state.pulls.clear();
  state.time.clear();
  state.given.clear();
  state.asked.clear();
  for (const e of state.ticks.values()) clearTimeout(e.timer);
  state.ticks.clear();
  state.moving.clear();
  state.gone.clear();
  blobs.clear();
}

function renderSettings() {
  const input = h("input", { type: "password", id: "token", autocomplete: "off", spellcheck: "false", placeholder: "github_pat_\u2026", value: settings.token });
  const exp = h("input", { type: "date", id: "expires", value: settings.expires });
  const who = h("p", { class: "muted" });
  if (state.gh) state.gh.user().then((u) => { who.textContent = `Signed in as ${u.login}.`; }).catch(() => {});
  render(
    h("h1", { text: "Settings" }),
    h("p", {}, "The board reads and writes your tickets with a fine-grained GitHub token that stays on this device. Make one at ",
      h("a", { href: "https://github.com/settings/personal-access-tokens/new", target: "_blank", rel: "noopener noreferrer", text: "GitHub, Settings, Fine-grained tokens" }), "."),
    h("ul", {},
      h("li", { text: "Repository access: only the repos with stand-up installed." }),
      h("li", { text: "Permissions: Contents, read and write. Pull requests, read-only. Metadata, read-only (added for you)." })),
    h("p", {}, "To change a token you already have, open it under ", h("a", { href: TOKENS, target: "_blank", rel: "noopener noreferrer", text: "your fine-grained tokens" }), "."),
    h("label", { for: "token", text: "Token" }), input,
    h("label", { for: "expires", text: "Expires on (optional, for a reminder)" }), exp,
    h("div", { class: "row" },
      h("button", { class: "primary", text: "Save", onclick: () => {
        settings.token = input.value; settings.expires = exp.value;
        startOver();
        if (!settings.token) return toast("Paste a token first.");
        location.hash = settings.project ? projectHash(settings.project) : "#/projects";
        route();
      } }),
      h("button", { text: "Forget this device's token", onclick: () => {
        settings.forget(); startOver(); input.value = ""; exp.value = "";
        toast("The token and the saved tickets and time are gone from this device.");
      } })),
    who,
    h("p", { class: "muted small", text: "The token is never written to a repo or sent anywhere but api.github.com." }),
  );
}

// ---------------------------------------------------------------- projects

function renderProjects() {
  const all = state.data ? state.data.repos : [], repos = showing();
  if (!all.length) {
    if (state.loading) return render(h("p", { class: "muted center", text: "Looking for your projects\u2026" }));
    return render(h("p", { class: "center", text: "No repos with stand-up installed are visible to this token." }),
      h("p", { class: "muted center", text: "A repo shows here once it has .stand-up.yaml and the token can read it." }), tokenLine());
  }
  renderList("projects", h("div", { class: "filters" }, h("h1", { text: "Projects" }), h("a", { class: "button", href: newHash(repoNamed(settings.project) ? settings.project : (repos[0] || all[0]).full), text: "New ticket" }),
    h("a", { class: "button", href: "#/week", text: "Whole week" })), h("div", { class: "projects", "data-keep": "list" }, ...repos.map((r) => {
    const n = needs(r), reading = state.reading.has(r.full);
    const what = n == null || (reading && !n) ? (reading ? "Still reading" : "Not read") : reading ? soFar(r.full, n) : n ? `${n} need${n === 1 ? "s" : ""} you` : "Nothing needs you";
    if (!n && !reading && unread(r.full)) return h("a", { class: "card", href: projectHash(r.full), "data-keep": r.full }, h("span", { class: "title", text: r.project }), h("span", { class: "warn small", text: "Couldn't be read" }));
    return h("a", { class: "card", href: projectHash(r.full), "data-keep": r.full }, h("span", { class: "title", text: r.project }),
      h("span", { class: n ? "chip ask" : "muted small", "aria-label": what, text: n == null || (reading && !n) ? "\u2013" : what }));
  }), repos.length || state.loading ? null : h("p", { class: "muted", text: "No project has a ticket." })), state.loading ? h("p", { class: "muted small", text: "Still reading\u2026" }) : tokenLine());
}

function tokenLine() {
  return h("p", { class: "muted small" }, "Only repos picked for the board's token show here. ",
    h("a", { href: TOKENS, target: "_blank", rel: "noopener noreferrer", text: "Change which on GitHub" }), ".");
}

// ---------------------------------------------------------------- tickets

function card(t, { compact = false } = {}) {
  const chips = [h("span", { class: `chip ${t.priority}`, text: t.priority })];
  if (asks(t)) chips.push(h("span", { class: "chip ask", text: "question" }));
  if (t.status === "artifacts-ready" && t.go) chips.push(h("span", { class: "chip low", text: "your go" }));
  const waits = waitsFor(t, ticketsOf(t.repo), state.reading.has(t.repo));
  const about = (t.status === "my-list" && toDo(t)) || t.spokenSummary;
  return h("a", { class: "card", href: ticketHash(t.repo, t.name) },
    h("div", { class: "meta" }, ...chips),
    h("div", { class: "title", text: t.title }),
    waits ? h("div", { class: "waits muted small", text: `Waits for: ${waits}` }) : null,
    !compact && about ? h("div", { class: "summary", text: about }) : null);
}

function renderTickets(repo) {
  const all = ticketsOf(repo.full);
  const list = all.filter((t) => !state.priority || t.priority === state.priority);
  const prSel = h("select", { "aria-label": "Priority", onchange: (e) => { state.priority = e.target.value; route(); } },
    h("option", { value: "", text: "Any priority" }),
    ...PRIORITIES.map((p) => h("option", { value: p, text: p, selected: p === state.priority })));
  const n = deckCards(all).length;
  const cols = COLUMNS.map(([id, label]) => {
    const ts = list.filter((t) => t.status === id).sort(compare);
    return h("section", { class: `col ${id}`, "data-keep": id }, h("h2", { "data-keep": "head" }, label, h("span", { class: "count", text: ts.length ? ` ${soFar(repo.full, ts.length)}` : "" }),
        ts.length ? h("a", { href: reviewHash(repo.full, id), "aria-label": `Review ${label}`, text: "Review" }) : null),
      ...ts.map((t) => card(t, { compact: ts.some(closed) })));
  });
  const reading = state.reading.has(repo.full);
  renderList(`tickets ${repo.full}`, h("div", { class: "filters", "data-keep": "filters" }, h("a", { class: n ? "button primary" : "button", href: reviewHash(repo.full), "data-keep": "review", text: n ? `Review (${soFar(repo.full, n)})` : "Review" }),
      h("a", { class: "button", href: newHash(repo.full), "data-keep": "new", text: "New ticket" }), prSel),
    all.length && !reading && unread(repo.full) ? h("p", { class: "warn small", "data-keep": "unread", text: "Some tickets couldn't be read. Try Read again." }) : null,
    all.length ? h("div", { class: "columns", "data-keep": "columns" }, ...cols)
      : h("p", { class: "muted center", text: reading ? "Reading your tickets\u2026" : repo.read === false || unread(repo.full) ? "This project couldn't be read. Try Read again." : "No tickets yet." }));
}

// ---------------------------------------------------------------- a new ticket

/** Every project, also those without tickets: this is where they get their first. */
const projectOptions = (full) => state.data.repos.map((r) => h("option", { value: r.full, text: r.project, selected: r.full === full }));

/** The form for a new ticket. What is typed is kept on the device until it is saved. */
function renderNew(repo) {
  const d = drafts.get(repo.full);
  const busy = () => state.adding.has(repo.full);
  const project = h("select", { id: "new-project" }, ...projectOptions(repo.full));
  project.addEventListener("change", () => {                // what is typed goes along, unless something is waiting there
    const to = drafts.get(project.value);
    if ((d.title || d.details) && !d.name && !to.title && !to.details) { drafts.set(project.value, { ...d }); drafts.clear(repo.full); }
    location.hash = newHash(project.value);
  });
  const title = h("input", { id: "new-title", maxlength: 140, autocomplete: "off", value: d.title });
  const details = h("textarea", { id: "new-details", rows: 6 });
  details.value = d.details;
  const priority = h("select", { id: "new-priority" }, ...PRIORITIES.map((p) => h("option", { value: p, text: p, selected: p === d.priority })));
  // a project whose kit is from before the column isn't offered it
  const mine = wordFor("my-list", repo.words) ? h("input", { type: "checkbox", id: "new-mine", checked: Boolean(d.mine) }) : null;
  const what = h("p", { class: "muted small" });
  const add = h("button", { class: "primary", id: "new-add" });
  const clear = h("button", { text: "Clear" });
  const look = () => {
    for (const x of [project, title, details, priority, mine].filter(Boolean)) x.disabled = busy();
    what.textContent = state.offline ? "Offline: it can be added once GitHub can be reached. What you type is kept."
      : mine && mine.checked ? "It's yours: it goes on My list, Claude does nothing with it, and Done deletes it. Whoever can read this repo can read it too."
        : "It starts in Triage. Claude writes its draft proposal at the next stand-up.";
    add.textContent = busy() ? "Saving\u2026" : "Add ticket";
    add.disabled = busy() || state.offline || !title.value.trim();
    clear.disabled = busy() || !(title.value || details.value);
  };
  const keep = () => { Object.assign(d, { title: title.value, details: details.value, priority: priority.value, mine: Boolean(mine && mine.checked) }); drafts.set(repo.full, d); look(); };
  for (const x of [title, details, priority, mine].filter(Boolean)) x.addEventListener("input", keep);
  clear.addEventListener("click", () => { drafts.clear(repo.full); renderNew(repo); });
  add.addEventListener("click", async () => {
    if (add.disabled || !state.gh) return;
    keep();
    state.adding.add(repo.full);
    look();
    const here = () => state.route.tab === "new" && state.route.repo === repo.full;
    try {
      const t = await addTicket(state.gh, repo, d, (name) => { d.name = name; drafts.set(repo.full, d); });
      drafts.clear(repo.full);
      state.adding.delete(repo.full);
      if (state.data) {                                    // unless the token was forgotten meanwhile
        state.acted.set(id(t), Date.now());
        state.data.tickets = [...state.data.tickets.filter((x) => id(x) !== id(t)), t];
        remember();
      }
      toast(`Added to ${nameOf(t.status)}.`);
      if (here()) location.hash = ticketHash(repo.full, t.name); else redraw();
    } catch (e) {
      state.adding.delete(repo.full);
      toast(`Not saved: ${e.message}. What you typed is still here.`, { ms: 7000 });
      if (here()) $app.contains(add) ? look() : renderNew(repo);
    }
  });
  look();
  render(hidden(repo) ? h("a", { href: "#/projects", class: "back", text: "\u2190 Projects" }) : h("a", { href: projectHash(repo.full), class: "back", text: "\u2190 Tickets" }), h("h1", { text: "New ticket" }),
    h("div", { class: "form", "data-offline": String(state.offline) }, h("label", { for: "new-project", text: "Project" }), project, h("label", { for: "new-title", text: "Title" }), title, h("label", { for: "new-details", text: "Details" }), details,
      h("label", { for: "new-priority", text: "Priority" }), priority,
      mine ? h("label", { class: "check" }, mine, "Something for me to do: put it on My list") : null,
      what,
      h("div", { class: "row" }, add, clear)));
}

// ---------------------------------------------------------------- open pull requests

function changed(iso) {
  const at = new Date(iso);
  if (!iso || isNaN(at)) return "";
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((day(new Date()) - day(at)) / 864e5);
  if (days <= 0) return "Changed today";
  if (days === 1) return "Changed yesterday";
  return days < 14 ? `Changed ${days} days ago` : `Changed ${at.toLocaleDateString()}`;
}

/** GitHub said no for want of a permission, as opposed to being busy or out of reach. */
const refused = (e) => (e.status === 403 && !/rate limit/i.test(e.message)) || e.status === 404;

function renderPulls(repo) {
  const had = state.pulls.get(repo.full);
  render(h("h1", { text: "Open PRs" }), had && had.list ? pullList(had.list) : h("p", { class: "muted", text: had ? "" : "Asking GitHub\u2026" }), had && had.problem);
  if (had && (had.busy || Date.now() - had.at < 30000)) return;
  const entry = { at: Date.now(), busy: true, list: had && had.list, problem: null };
  state.pulls.set(repo.full, entry);
  if (!state.gh) state.gh = new GitHub(settings.token, { blobCache: blobs });
  loadPulls(state.gh, repo).then((list) => { entry.list = list; }).catch((e) => {
    if (refused(e)) {
      entry.list = null;
      entry.problem = h("div", { class: "decide" }, h("p", {}, h("strong", { text: "The board's token can't list pull requests yet." })),
        h("p", {}, "On GitHub, open the board's token under ", h("a", { href: TOKENS, target: "_blank", rel: "noopener noreferrer", text: "Fine-grained tokens" }),
          ", and under Repository permissions set Pull requests to Read-only. Then tap Read again here."));
    } else {
      entry.problem = h("p", { class: "muted", text: entry.list ? "GitHub couldn't be reached, so this is the last list read." : `Couldn't read the pull requests: ${e.message}` });
    }
  }).finally(() => {
    entry.busy = false;
    entry.at = Date.now();
    const r = state.route;
    if (state.pulls.get(repo.full) === entry && r.screen === "project" && r.repo === repo.full && r.tab === "prs") route();
  });
}

function pullList(list) {
  if (!list.length) return h("p", { class: "muted", text: "No open pull requests." });
  return h("div", { class: "pulls" }, ...list.map((p) => h(p.url ? "a" : "div", { class: "card", href: p.url || null, target: "_blank", rel: "noopener noreferrer" },
    h("div", { class: "meta" }, h("span", { class: "repo", text: `#${p.number}` }), h("span", { class: p.draft ? "chip" : "chip low", text: p.draft ? "draft" : "ready" }),
      h("span", { class: "muted", text: changed(p.updated) })),
    h("div", { class: "title", text: p.title }),
    h("div", { class: "branch muted small", text: p.branch }))));
}

// ---------------------------------------------------------------- timesheet

const TIME_FRESH_MS = 60000;
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayName = (d, more = {}) => d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short", ...more });

function staleTime() { for (const e of state.time.values()) e.at = 0; }

function timeOf(repo) {
  if (!state.time.has(repo.full)) {
    const saved = loadTime()[repo.full] || {};
    state.time.set(repo.full, { at: 0, tree: null, swept: saved.swept || "", weeks: saved.weeks || {}, busy: new Set(), problem: "" });
  }
  return state.time.get(repo.full);
}

/** Read a repo's week unless that was just done, then draw it if it is still on screen. */
async function readTime(repo, sunday) {
  const e = timeOf(repo), key = dayKey(sunday);
  const fresh = Date.now() - e.at < TIME_FRESH_MS;
  if (e.busy.has(key) || (fresh && (e.problem || (e.weeks[key] && e.weeks[key].at >= e.at)))) return;
  if (!state.gh) state.gh = new GitHub(settings.token, { blobCache: blobs });
  const gh = state.gh;
  e.busy.add(key);
  try {
    if (!fresh || !e.tree) { e.tree = await timeTree(gh, repo); e.at = Date.now(); }
    const got = await readWeek(gh, repo, e.tree, sunday);
    Object.assign(e, { swept: got.swept, problem: "" });
    e.weeks[key] = { at: Date.now(), rows: got.rows, log: got.log, bad: got.bad };
    if (state.time.get(repo.full) === e) { saveTime(state.time); blobs.save(); }
  } catch (x) {
    Object.assign(e, { at: Date.now(), tree: null, problem: x.message });
  }
  e.busy.delete(key);
  const r = state.route;
  if (state.time.get(repo.full) === e && (r.screen === "week" || (r.tab === "time" && r.repo === repo.full))) redraw();
}

function renderTimesheet(repo) { timesheet([repo], false); }
function renderWeek() { timesheet(state.data ? state.data.repos : [], true); }

function timesheet(repos, whole) {
  const now = weekOf(new Date());
  if (!state.week || state.week > now) state.week = now;
  const sunday = state.week, key = dayKey(sunday), saturday = addDays(sunday, 6);
  for (const r of repos) readTime(r, sunday);
  const parts = repos.map((repo) => ({ repo, e: timeOf(repo) }));
  const rows = parts.flatMap(({ repo, e }) => ((e.weeks[key] || {}).rows || []).map((r) => ({ ...r, repo })));
  const reading = parts.filter(({ e }) => e.busy.has(key) && !e.weeks[key]);
  const failed = parts.filter(({ e }) => e.problem);
  const bad = parts.some(({ e }) => (e.weeks[key] || {}).bad);
  const move = (n) => { state.week = addDays(sunday, n); route(); };
  const title = `${sunday.toLocaleDateString([], { day: "numeric", month: "short" })} to ${saturday.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })}`;
  const isNow = +sunday === +now;
  const quiet = (repo, e) => whole && hidden(repo) && !((e.weeks[key] || {}).rows || []).length;      // no tickets and no time: nothing to say about it
  const missing = parts.filter(({ repo, e }) => !quiet(repo, e)).flatMap(({ repo, e }) => Object.entries(notLogged((e.weeks[key] || {}).log, sunday)).map(([d, at]) => ({ repo, day: d, at })));
  const days = byDay(rows, missing.map((m) => m.day));
  render(
    h("h1", { text: whole ? "Whole week" : "Timesheet" }),
    h("div", { class: "week" },
      h("button", { class: "icon", "aria-label": "Earlier week", text: "\u2039", onclick: () => move(-7) }),
      h("div", { class: "which" }, h("strong", { text: isNow ? "This week" : title }), isNow ? h("span", { class: "muted small", text: title }) : h("button", { class: "link", text: "This week", onclick: () => { state.week = now; route(); } })),
      h("button", { class: "icon", "aria-label": "Later week", text: "\u203a", disabled: isNow, onclick: () => move(7) })),
    rows.length ? h("p", { class: "totals" }, ...totals(rows)) : null,
    days.length ? h("div", { class: whole ? "sheet whole" : "sheet" },
      h("div", { class: "sums3 head muted small", "aria-hidden": "true" }, ...[whole ? "Project" : "Day", "Conversation", "Machine"].map((t) => h("span", { text: t }))),
      ...days.map((d) => h("section", { class: "day" },
        whole ? h("h2", {}, h("span", { text: dayName(d.date) }), h("span", { class: "small sums" }, ...totals(d.rows, true))) : null,
        ...byProject(d.rows).map((p) => timeLine(p, d, whole ? p.repo.project : dayName(d.date))),
        gap(missing.filter((m) => m.day === d.key), d, whole))))
      : h("p", { class: "muted center", text: reading.length ? "Reading the time log\u2026" : failed.length ? "The time log couldn't be read." : `No time logged ${isNow ? "yet this week" : "in this week"}.` }),
    rows.length && reading.length ? h("p", { class: "muted small", text: "Still reading\u2026" }) : null,
    ...notes(parts, failed, bad, key),
  );
}

/** The line under a day that the app's log hasn't got in full: when it stopped, or which projects it is about. */
function gap(missing, d, whole) {
  if (!missing.length) return null;
  const at = missing[0].at, stopped = at && !isNaN(new Date(at));
  const upTo = stopped && dayKey(new Date(at)) === d.key ? clock(at) : stopped ? `${dayName(new Date(at))}, ${clock(at)}` : "";
  const text = whole ? `Not logged in full: ${missing.map((m) => m.repo.project).sort((a, b) => a.localeCompare(b)).join(", ")}`
    : upTo ? `Logged until ${upTo}` : "Not logged yet";
  return h("p", { class: "gap small" }, !whole && !d.rows.length ? h("span", { class: "name", text: dayName(d.date) }) : null, h("span", { class: "warn", text }));
}

/** The two totals side by side. They can overlap, so they are never added together. */
function totals(rows, some = false) {
  return KINDS.filter((k) => !some || total(rows, k)).map((k) => h("span", { class: `sum ${k}` }, k === "machine" ? "Machine " : "Conversation ", h("strong", { text: spell(total(rows, k)) })));
}

/** A project's day on one line, its two totals side by side. A tap opens the single starts and ends. */
function timeLine(p, d, name) {
  const id = `${d.key} ${p.repo.full}`;
  const sum = (kind) => h("span", { class: "sum", "aria-label": `${kind === "machine" ? "Machine" : "Conversation"}: ${p[kind] ? spell(p[kind]) : "none"}`, text: p[kind] ? spell(p[kind]) : "\u2013" });
  const box = h("details", { class: "line", open: state.opened.has(id) },
    h("summary", { class: "sums3" }, h("span", { class: "name", text: name }), sum("conversation"), sum("machine")),
    h("div", { class: "rows" }, ...p.rows.map(timeRow)));
  box.addEventListener("toggle", () => { box.open ? state.opened.add(id) : state.opened.delete(id); });
  return box;
}

function timeRow(r) {
  const id = `${r.repo.full}/${r.id}`;
  const where = { pc: "Claude Code on the PC", cloud: "Claude Code in the cloud", app: "The Claude app", hand: "Added by hand" }[r.source];
  const tickets = r.ticket.split(";").filter(Boolean);
  const known = (name) => ticketsOf(r.repo.full).some((t) => t.name === name);
  const box = h("details", { class: "work", open: state.opened.has(id) },
    h("summary", { class: "cells" },
      h("span", { class: `kind ${r.kind}`, text: r.kind === "machine" ? "Machine" : "Conversation" }),
      h("span", { text: clock(r.start) }), h("span", { text: clock(r.end) }),
      h("span", { class: "sum" }, h("strong", { text: spell(r.minutes) }), r.shared ? h("span", { class: "share", title: "Part of the time", "aria-label": ", part of the time", text: "*" }) : null)),
    h("div", { class: "more small" },
      r.shared ? h("p", { text: r.kind === "conversation"
        ? `* ${spell(r.minutes)} of the ${spell(r.span)} from start to end. The rest went to another project, or was a long pause on a question.`
        : `* ${spell(r.minutes)} of the ${spell(r.span)} from start to end. The rest was waiting on you.` }) : null,
      tickets.length ? h("p", {}, tickets.length > 1 ? "Tickets: " : "Ticket: ", ...tickets.flatMap((t, i) => [i ? ", " : "", known(t) ? h("a", { href: ticketHash(r.repo.full, t), text: t }) : t])) : null,
      r.note ? h("p", {}, ...linked(r.note)) : null,
      h("p", { class: "muted", text: [where, r.repo.full].filter(Boolean).join(" \u00b7 ") })));
  box.addEventListener("toggle", () => { box.open ? state.opened.add(id) : state.opened.delete(id); });
  return box;
}

function notes(parts, failed, bad, key) {
  const out = [];
  if (failed.length) {
    const seen = failed.map(({ e }) => (e.weeks[key] || {}).at).filter(Boolean);
    const which = failed.length < parts.length ? `${failed.map(({ repo }) => repo.project).join(", ")}: ` : "";
    out.push(h("p", { class: "banner", text: `${which}GitHub couldn't be read${seen.length ? `, so this is as read ${new Date(Math.min(...seen)).toLocaleString()}` : ""}.` }));
  }
  if (bad) out.push(h("p", { class: "muted small", text: "Part of the time log couldn't be read." }));
  const swept = parts.map(({ e }) => e.swept).filter(Boolean).sort((a, b) => new Date(a) - new Date(b))[0];
  out.push(h("p", { class: "muted small", text: swept
    ? `App calls and tasks were last logged ${dayName(new Date(swept))} at ${clock(swept)}. Later ones come in overnight.`
    : "App calls and tasks haven't been logged yet. They come in overnight." }));
  return out;
}

// ---------------------------------------------------------------- acting

function applyLocal(t, lines, fields, word) {
  if (lines.length) t.entries.push({ at: stamp(), who: "maintainer", where: "board", lines: lines.map((l) => { const i = l.indexOf(": "); return [l.slice(0, i), l.slice(i + 2)]; }) });
  const raw = openQuestion(t.entries);
  Object.assign(t, { rawQuestion: raw, ...(({ text, options, pick, multi }) => ({ question: text, options, pick, multi }))(parseQuestion(raw)) });
  t.proposalApproved = proposalApproved(t.entries);
  t.go = goGiven(t.entries);
  t.result = last(t.entries, "Result");
  t.note = lastNote(t.entries);
  t.word = word;
  if (fields && "back_to" in fields) t.backTo = fields.back_to;
  t.status = statusOf(t);
}

/** Done on one of the maintainer's own: it is deleted on GitHub, and then here. */
async function performRemove(t) {
  if (state.offline) { toast("Offline: nothing was changed."); return false; }
  try { await removeOwn(state.gh, repoOf(t), t); } catch (e) {
    toast(`Not deleted: ${e.message}`, { ms: 7000 });
    refresh({ quiet: true });
    return false;
  }
  if (!state.data) return true;                            // the token was forgotten meanwhile
  state.gone.set(id(t), Date.now());
  state.data.tickets = state.data.tickets.filter((x) => id(x) !== id(t));
  remember();
  const repo = repoNamed(t.repo);
  state.route.screen === "projects" || (repo && hidden(repo) && state.route.repo === t.repo && !state.route.ticket) ? route() : refreshNav();
  return true;
}

async function perform(t, { lines, fields = null, expect = null, still = null, summary }) {
  if (state.offline) { toast("Offline: nothing was changed."); return false; }
  try {
    let word;
    try { word = await act(state.gh, repoOf(t), t, { lines, fields, expect, still, summary }); } catch (e) {
      if (!e.saved) throw e;
      word = e.saved;                                      // the status is saved, its line in the conversation isn't
      const note = lines;
      const again = async () => { if (await perform(t, { lines: note, summary })) { toast("Note saved."); if (state.shown === t) renderTicket(repoOf(t), t.name); } };
      setTimeout(() => toast(`${nameOf(fields.status)} is saved, but the note about it isn't: ${e.message}`, { action: "Save the note", onAction: again, ms: 60000 }));
      lines = [];
    }
    applyLocal(t, lines, fields, word);
    if (!state.data) return true;                          // the token was forgotten meanwhile
    state.acted.set(id(t), Date.now());
    if (!state.data.tickets.includes(t)) state.data.tickets = [...state.data.tickets.filter((x) => id(x) !== id(t)), t];   // read again meanwhile: this is newer
    remember();
    state.route.screen === "projects" ? route() : refreshNav();
    return true;
  } catch (e) {
    toast(`Not saved: ${e.message}`, { ms: 7000 });
    refresh({ quiet: true });
    return false;
  }
}

/** Run an action after an Undo window. */
function later(repo, label, run, undo) {
  if (state.pending) state.pending.fire();
  const p = { done: false, repo };
  p.fire = async () => { if (p.done) return; p.done = true; clearTimeout(p.timer); state.pending = null; if (await run()) toast(`${label}. Saved.`); };
  p.timer = setTimeout(p.fire, UNDO_MS);
  state.pending = p;
  toast(label, { action: "Undo", ms: UNDO_MS, onAction: () => { p.done = true; clearTimeout(p.timer); state.pending = null; undo(); } });
}

// ---------------------------------------------------------------- review deck

/** Every ticket that needs the maintainer, or with `stage` every ticket in that one column. */
function renderDeck(repo, stage = "", { live = false } = {}) {
  const deck = `${repo.full}/${stage}`;
  if (state.deck !== deck && state.paused !== deck) { state.hidden = new Set(); state.top = ""; }   // a left swipe lasts until the deck is opened again
  state.deck = deck;
  state.paused = "";
  const again = () => { if (state.deck === deck) renderDeck(repo, stage); };
  const all = ticketsOf(repo.full);
  const count = (n) => soFar(repo.full, n);
  const pick = h("select", { "aria-label": "Which tickets", onchange: (e) => { location.hash = reviewHash(repo.full, e.target.value); } },
    h("option", { value: "", selected: !stage, text: `Needs you (${count(deckCards(all).length)})` }),
    ...COLUMNS.map(([id, label]) => [id, label, columnCards(all, id).length]).filter(([id, , n]) => n || id === stage)
      .map(([id, label, n]) => h("option", { value: id, selected: id === stage, text: `${label} (${count(n)})` })));
  const back = h("div", { class: "filters" }, h("a", { href: projectHash(repo.full), class: "back", text: "\u2190 Tickets" }), pick);
  // a ticket that comes in while the deck is open goes behind the card on screen, whatever its place
  const settled = all.filter((t) => !state.moving.has(id(t)));       // one that is moving away has its Undo first
  const cards = stage ? columnCards(settled, stage, state.hidden) : deckCards(settled, state.hidden);
  cards.sort((a, b) => (b.key === state.top) - (a.key === state.top));
  state.top = cards.length ? cards[0].key : "";
  const place = `1 of ${count(cards.length)}`;
  if (live && cards.length && cards[0].ticket === state.shown) {       // the card on screen stays as it is
    $app.querySelector(".swipe .count").textContent = place;
    const old = $app.querySelector(".filters select");
    if (old !== document.activeElement) old.replaceWith(pick);
    return refreshNav();
  }
  if (!cards.length && state.reading.has(repo.full)) return render(back, h("p", { class: "muted center", text: "Reading your tickets\u2026" }));
  if (!cards.length) {
    return render(back, h("div", { class: "deck-empty" }, h("p", { class: "big", text: stage ? "That's all of them." : "Nothing needs you." }),
      h("p", { class: "muted", text: stage ? "Cards you left for later are back when you open this again." : "Feedback, proposals and things to test show here." })));
  }
  const c = cards[0];
  const t = c.ticket;
  const next = cards.find((x, i) => i && x.kind === "proposal");
  if (next) questionsOf(repo, next.ticket);                    // read ahead, so its card has them when it comes
  const open = c.kind === "proposal" ? questionsOf(repo, t) : { left: [], of: 0 };
  const right = rightSwipe(c, { left: open.left.length });
  const hide = () => { state.hidden.add(c.key); };
  const show = () => { state.hidden.delete(c.key); };
  // what was done shows at once and is written after the Undo time. Undo brings the card back; when the write fails it
  // comes back behind the card that is on screen by then, where something may be half typed
  const act = (what, { lines, fields = null, expect, remove = false }, mark, unmark) => {
    mark();
    again();
    later(t.repo, `${what}: ${t.title}`, async () => {
      const ok = remove ? await performRemove(t) : await perform(t, { lines, fields, expect, summary: what.toLowerCase() });
      unmark(ok);
      if (state.deck === deck) renderDeck(repo, stage, { live: true });
      return ok;
    }, () => { unmark(false); state.top = c.key; again(); });
  };
  const body = [];
  let ask = null;
  if (c.kind === "question") {
    ask = parseQuestion(t.rawQuestion);
    body.push(answerBox(ask, (answer) => act(`Answered: ${answer}`, { lines: [`Answer: ${answer}`], expect: ["feedback"] }, hide, (ok) => { if (!ok) show(); })));
  } else if (c.kind === "proposal" && open.left.length) {
    const { raw, line } = open.left[0];
    ask = parseQuestion(raw);
    const mark = () => state.given.set(id(t), [...(state.given.get(id(t)) || []), raw]);
    const unmark = () => state.given.set(id(t), (state.given.get(id(t)) || []).filter((x) => x !== raw));
    body.push(answerBox(ask, (answer) => act(`Answered: ${answer}`, { lines: [line(ask.text, answer)], expect: ["proposal"] }, mark, unmark),
      { heading: `Question ${open.of - open.left.length + 1} of ${open.of}` }));
  } else if (c.kind === "proposal" && open.note) {
    body.push(h("p", { class: "muted", text: open.note }));
  } else if (c.kind === "testing" && t.try) {
    body.push(h("p", {}, h("strong", { text: "Try: " }), ...linked(t.try)), copyButtons(codeToTry(t)));
  } else if (c.kind === "yours" && toDo(t)) {
    body.push(h("p", {}, h("strong", { text: "To do: " }), ...linked(toDo(t))));
  } else if (c.kind === "attention" && t.note) {
    body.push(h("p", {}, ...linked(t.note)));
  } else if (c.kind === "go") {
    body.push(h("p", { class: "muted", text: "Your go takes it off the board, as approved. Claude asks once more before it builds." }));
  }
  const waits = waitsFor(t, all, state.reading.has(repo.full));
  if (waits) body.unshift(h("p", { class: "muted small", text: `Waits for: ${waits}` }));
  const said = latest(t);
  if (said) {
    body.push(h("div", { class: "latest small" },
      h("div", { class: "muted", text: [said.who === "maintainer" ? "You" : said.who === "claude" ? "Claude" : "", said.at].filter(Boolean).join(", ") }),
      h("p", {}, ...linked(said.text)),
      said.text.length > 140 ? h("a", { href: ticketHash(t.repo, t.name), text: "More" }) : null, copyButtons(said.code)));
  }
  const does = right && (c.kind === "yours" ? doneMeans(t) : c.kind === "proposal" && open.left.length
    ? `approves it, with Claude's picks for the ${open.left.length === 1 ? "question" : `${open.left.length} questions`} left` : `${right.label[0].toLowerCase()}${right.label.slice(1)}`);
  const el = h("article", { class: "swipe" },
    h("div", { class: "meta" }, h("span", { class: `standing ${t.status}`, text: standing(t) }), h("span", { class: "count", text: place })),
    h("h1", { text: t.title }),
    t.spokenSummary ? h("p", { class: "summary" }, ...linked(t.spokenSummary)) : null,
    ...body,
    h("div", { class: "hint muted small", text: right ? `Swipe right: ${does}. Left: later.` : "Swipe right to open it. Left: later." }));
  const go = (dir) => {
    if (dir === "left") { hide(); again(); return; }
    if (!right) { location.hash = ticketHash(t.repo, t.name); return; }
    act(right.label, { ...right, expect: [t.status] }, hide, (ok) => { if (!ok) show(); });
  };
  swipeable(el, go);
  const press = right && c.kind !== "question" ? (c.kind === "proposal" ? (open.left.length ? "Approve with the picks" : "Approve proposal") : right.label) : "";
  render(back, el, h("div", { class: "row deck-buttons" },
    h("button", { text: "Later", onclick: () => go("left") }),
    h("button", { class: "icon", title: "Read aloud", "aria-label": "Read aloud", text: "\ud83d\udd0a", onclick: () => speak(ask ? { ...t, ...ask, question: ask.text } : t) }),
    h("a", { class: press ? "button" : "button primary", href: ticketHash(t.repo, t.name), text: "Open" }),
    press ? h("button", { class: "primary", text: press, onclick: () => go("right") }) : null));
  state.shown = t;
}

/**
 * A proposal's questions that nobody has answered, on the board or aloud: {left: [{raw, line}], of, note}. They are in its
 * proposal.md, which is read when its card comes up; until then `note` says so. `line` makes the line for the history.
 */
function questionsOf(repo, t) {
  const own = asks(t) ? [{ raw: t.rawQuestion, line: (q, a) => `Answer: ${a}` }] : [];
  const text = t.proposalSha ? blobs.get(t.proposalSha) : "";
  if (text == null && !state.asked.has(t.proposalSha)) {
    const landed = (problem) => {
      state.asked.set(t.proposalSha, problem);
      const typing = [...$app.querySelectorAll("textarea")].some((x) => x.value.trim() || x === document.activeElement);
      if (state.shown === t && state.route.tab === "review" && !state.dragging && !typing) renderDeck(repo, state.route.stage);
    };
    state.asked.set(t.proposalSha, "Reading its questions\u2026");
    if (!state.gh) state.gh = new GitHub(settings.token, { blobCache: blobs });
    state.gh.blob(repo.owner, repo.name, t.proposalSha, { now: true }).then(() => landed(""), () => landed("Its questions couldn't be read. Open the ticket to see the proposal."));
  }
  const all = proposalQuestions(text);
  const given = state.given.get(id(t)) || [];
  const left = [...own, ...unanswered(all, t.entries).map((raw) => ({ raw, line: (q, a) => `Q: ${q} A: ${a}` }))].filter((x) => !given.includes(x.raw));
  return { left, of: own.length + all.length, note: text == null ? state.asked.get(t.proposalSha) : "" };
}

/** Follow a finger or the mouse sideways. A drag may start on a button; under ten pixels it is a tap on it. */
function swipeable(el, go) {
  let x0 = null, dx = 0, moved = false;
  el.addEventListener("pointerdown", (e) => {
    if (e.target.closest && e.target.closest("textarea")) return;      // there it marks words
    x0 = e.clientX; dx = 0; moved = false; state.dragging = true;
  });
  el.addEventListener("pointermove", (e) => {
    if (x0 == null) return;
    dx = e.clientX - x0;
    if (!moved && Math.abs(dx) < 10) return;
    if (!moved) { moved = true; el.setPointerCapture(e.pointerId); el.style.transition = "none"; }
    el.style.transform = `translateX(${dx}px) rotate(${dx / 30}deg)`;
    el.dataset.lean = dx > 40 ? "right" : dx < -40 ? "left" : "";
  });
  const end = (e) => {
    if (x0 == null) return;
    x0 = null;
    state.dragging = false;
    el.style.transition = "";
    const width = el.offsetWidth || 300;
    if (moved && e.type === "pointerup" && Math.abs(dx) > width * 0.3) {
      el.style.transform = `translateX(${Math.sign(dx) * width * 1.5}px)`;
      setTimeout(() => go(dx > 0 ? "right" : "left"), 150);
    } else {
      el.style.transform = ""; el.dataset.lean = "";
      if (state.late) { state.late = false; setTimeout(redraw); }      // something came in while the card was held
    }
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  el.addEventListener("click", (e) => { if (moved) { e.preventDefault(); e.stopPropagation(); moved = false; } }, true);
}

// ---------------------------------------------------------------- ticking tasks

/** Nobody but Claude changes a list that is being worked through, and one that is closed stays as it is. */
const locked = (t) => state.offline || t.archived || t.status === "in-progress" || t.status === "canceled";

/** The task list of a ticket's page: the maintainer's own checks can be ticked, Claude's show where they stand. */
function taskList(repo, t, text, branch) {
  const had = state.ticks.get(id(t));
  const e = had || { want: new Map(), sending: null, at: 0 };
  // what was just saved here is newer than what GitHub may still answer
  if (!had || !(e.sending || (e.branch === branch && Date.now() - e.at < 10000))) e.text = text;
  Object.assign(e, { repo, t, branch, host: h("div") });
  state.ticks.set(id(t), e);
  drawTasks(e);
  return e.host;
}

/** Where a task's box stands: as tapped, else as it is being saved, else as in the file. */
const ticked = (e, x) => e.want.get(x.task) ?? (e.sending && e.sending.get(x.task)) ?? x.done;

function drawTasks(e) {
  const tasks = planTasks(e.text), lock = locked(e.t);
  e.boxes = new Map(tasks.map((x) => {
    const box = h("input", { type: "checkbox", disabled: lock || !x.maintainer, onchange: () => tick(e, x, box.checked) });
    box.checked = ticked(e, x);
    return [x.line, box];
  }));
  e.drawn = tasks;
  const theirs = tasks.some((x) => x.maintainer);
  const says = goSince(e.t) ? "It is approved to build, so nothing can be ticked until it comes back." : e.t.status === "in-progress" ? "Claude is on it, so nothing can be ticked now." : theirs && !lock ? "You can tick your own checks, the ones marked Maintainer. Claude ticks the others." : "";
  e.host.replaceChildren(...[
    e.branch ? h("p", { class: "muted small" }, "From the branch ", h("strong", { text: e.branch }), ", not merged yet.") : null,
    says ? h("p", { class: "muted small", text: says }) : null, renderMarkdown(e.text, e.boxes)].filter(Boolean));
}

function tick(e, x, done) {
  const saved = (e.sending && e.sending.get(x.task)) ?? x.done;
  if (done === saved) e.want.delete(x.task); else e.want.set(x.task, done);
  clearTimeout(e.timer);
  if (e.want.size) e.timer = setTimeout(() => saveTicked(e), TICK_MS);
}

/** Save what was ticked, one save at a time for a list: what is tapped meanwhile goes in the next one. */
async function saveTicked(e) {
  clearTimeout(e.timer);
  if (e.sending || !e.want.size || !state.gh) return;
  e.sending = e.want;
  e.want = new Map();
  let problem = "";
  try {
    const got = await saveTicks(state.gh, e.repo, e.t, e.branch, e.sending);
    Object.assign(e, { text: got.text, at: Date.now() });
    const [first] = got.lost;
    if (first) problem = `The list has changed on GitHub, so ${got.lost.length === 1 ? `\u201c${first.replace(/\*\*|`/g, "").slice(0, 60)}\u201d wasn't` : `${got.lost.length} tasks weren't`} changed.`;
  } catch (x) { problem = `Not saved: ${x.message}`; }
  e.sending = null;
  const now = planTasks(e.text);
  for (const [task, done] of e.want) if (now.some((x) => x.task === task && x.done === done)) e.want.delete(task);
  if (now.length === e.drawn.length && now.every((x, i) => x.task === e.drawn[i].task && x.line === e.drawn[i].line)) {
    now.forEach((x, i) => { e.drawn[i].done = x.done; e.boxes.get(x.line).checked = ticked(e, x); });
  } else drawTasks(e);
  if (problem) toast(problem, { ms: 7000 });
  else if (!state.pending) toast("Saved.", { ms: 1500 });
  if (e.want.size) saveTicked(e);
}

/** Don't wait any longer with the ticks of these lists: their page is being left. */
function sendTicks(which = () => true) { for (const e of state.ticks.values()) if (which(e)) saveTicked(e); }

// ---------------------------------------------------------------- ticket view

function renderTicket(repo, name) {
  const t = ticketsOf(repo.full).find((x) => x.name === name);
  if (!t && state.reading.has(repo.full) && state.reading.get(repo.full).waiting.includes(name)) return render(h("p", { class: "muted center", text: "Reading this ticket\u2026" }));
  if (!t) return render(h("p", { text: "That ticket isn't on the board any more." }), h("a", { href: projectHash(repo.full), text: `Back to ${repo.project}` }));
  const done = () => {
    if (state.route.repo !== repo.full) return;
    if (state.route.ticket === name) renderTicket(repo, name);
    else if (state.deck) renderDeck(repo, state.route.stage, { live: true });         // back in its review before it was saved
  };
  const moveBox = h("div");
  const moving = state.moving.get(id(t));
  const parts = [
    h("div", { class: "meta" }, h("span", { class: `chip ${t.priority}`, text: t.priority }), statusPicker(repo, t, moveBox, done),
      h("button", { class: "icon", title: "Read aloud", "aria-label": "Read aloud", text: "\ud83d\udd0a", onclick: () => speak(t) })),
    moveBox,
    h("h1", { text: t.title }),
    t.spokenSummary ? h("p", { class: "summary" }, ...linked(t.spokenSummary)) : null,
  ];
  if (t.dependsOn.length) parts.push(needsList(repo, t));

  if (moving) parts.push(h("p", { class: "muted", text: moving === "gone" ? "It is deleted once the time to undo is over." : `Moves to ${nameOf(moving)} once the time to undo is over.` }));
  else parts.push(...decisions(t, done));

  const arts = t.place === "mine" ? null : h("div", { class: "artifacts" }, h("p", { class: "muted", text: "Reading the change\u2026" }));
  if (!arts) { /* one of the maintainer's own has no change */ } else if (t.place === "change" || t.place === "archive") {
    if (state.unfolded.of !== id(t)) state.unfolded = { of: id(t), names: new Set(t.status === "proposal" ? ["proposal.md"] : []) };
    const open = state.unfolded.names;
    loadArtifacts(state.gh, repo, t).then(({ files, branch }) => {
      const names = Object.keys(files);
      arts.replaceChildren(...(names.length ? names.map((n) => h("details", { open: open.has(n), ontoggle: (e) => { e.target.open ? open.add(n) : open.delete(n); } },
        h("summary", { text: n.replace(".md", "") }), n === "tasks.md" ? taskList(repo, t, files[n], branch) : renderMarkdown(files[n]))) : [h("p", { class: "muted", text: "No proposal yet." })]));
    }).catch(() => arts.replaceChildren(h("p", { class: "muted", text: "Couldn't read the change's files." })));
  } else arts.replaceChildren(h("p", { class: "muted", text: "An idea: no proposal yet." }));
  if (arts) parts.push(h("h2", { text: "The change" }), arts);
  parts.push(h("h2", { text: "Conversation" }), conversation(t));
  const stage = state.paused.slice(repo.full.length + 1);
  render(state.paused ? h("a", { href: reviewHash(repo.full, stage), class: "back", text: "\u2190 Review" }) : h("a", { href: projectHash(repo.full), class: "back", text: "\u2190 Tickets" }), ...parts);
  state.shown = t;
}

/** What the maintainer can answer, approve or note on a ticket, where it stands now. */
function decisions(t, done) {
  const parts = [];
  if (asks(t)) parts.push(questionBox(t, done));
  if (t.status === "feedback" && !t.question) {
    parts.push(decisionBox(t.note ? `Needs your attention: ${t.note}` : "Needs your attention.", [],
      (note) => perform(t, { lines: [`Answer: ${note}`], expect: ["feedback"], summary: "answered" }), done, "Your notes are the answer: Claude goes on from them."));
  }
  if (t.status === "proposal") {
    parts.push(decisionBox("The proposal waits for your OK. Approving lets Claude write the design, specs and tasks.", [
      ["Approve proposal", () => perform(t, { lines: ["Answer: Proposal approved"], fields: { status: "in-progress" }, expect: ["proposal"], summary: "proposal approved" })],
    ], (note) => perform(t, { lines: [`Note: ${note}`], summary: "notes on the proposal" }), done));
  }
  if (t.status === "testing") {
    parts.push(decisionBox(t.try ? `To try: ${t.try}` : "Ready to test at the desk.", [
      ["Approve", () => perform(t, { lines: ["Answer: Approved"], fields: { status: "approved" }, expect: ["testing"], summary: "approved" })],
    ], (note) => perform(t, { lines: [`Note: ${note}`], fields: { status: "artifacts-ready" }, expect: ["testing"], summary: "notes from testing" }), done,
    "Notes send it back to be fixed.", t.try ? codeToTry(t) : []));
  }
  if (t.status === "artifacts-ready") {
    parts.push(decisionBox(t.go ? "You gave this your go when that didn't move a ticket yet. Go again takes it off the board."
      : "Planned and ready to build. Your go takes it off the board, as approved. Claude asks once more before it builds.",
      [["Go", () => perform(t, { lines: ["Answer: Go"], fields: { status: "in-progress" }, expect: ["artifacts-ready"], summary: "go" })]],
      (note) => perform(t, { lines: [`Note: ${note}`], expect: ["artifacts-ready"], summary: "notes on the plan" }), done, t.go ? "Notes take the go back." : ""));
  }
  if (t.status === "my-list") {
    const end = doneWith(t);
    const box = decisionBox(`To do: ${toDo(t) || t.title}`, [], (note) => perform(t, { lines: [`Note: ${note}`], expect: ["my-list"], summary: "notes" }), done,
      t.place === "mine" ? "Notes stay with the ticket until it is deleted." : "Say here what Claude needs to know, such as where the file is, before you tap Done.");
    if (end) {
      box.firstElementChild.after(h("div", { class: "row" }, h("button", { class: "primary", text: end.label, disabled: state.offline, onclick: () => finish(t, end, done) })),
        h("p", { class: "muted small", text: t.place === "mine" ? "Done deletes it." : `Done puts it back in ${nameOf(backTo(t))}.` }));
    }
    parts.push(box);
  }
  const since = goSince(t);
  if (since) {
    parts.push(decisionBox(`You approved this build on ${dayName(new Date(`${since}T12:00`))}. It hasn't started: Claude asks once more before it builds.`, [],
      (note) => perform(t, { lines: [`Note: ${note}`], expect: ["in-progress"], summary: "notes on the plan" }), done,
      "Claude reads your notes before it builds. To take your go back, move it to Artifacts ready."));
  } else if (t.status === "in-progress") parts.push(h("p", { class: "muted", text: "Claude is on it: its plan is being written, or it is being built. It comes back in Artifacts ready, Feedback or Testing." }));
  if (t.status === "approved" && !t.archived) parts.push(h("p", { class: "muted", text: "Approved. The next Claude session archives it." }));
  return parts;
}

/** The ticket's status, as a list of the columns it can be moved to. Picking one opens a box in `slot`: what the move
 *  sets off, room to say why, and nothing written before Move. */
function statusPicker(repo, t, slot, done) {
  if (t.archived || t.place === "mine") return h("span", { class: "chip", text: nameOf(t.status) });
  const to = state.moving.get(id(t)) || t.status;
  const options = movesFor(t, repo.words);
  const pick = h("select", { class: "status", "aria-label": "Status", disabled: state.offline || underway(t) || state.moving.has(id(t)), onchange: () => open(pick.value) },
    ...options.map(([v, label]) => h("option", { value: v, text: label, selected: v === to })));
  const close = () => { pick.value = t.status; slot.replaceChildren(); };
  const open = (status) => {
    if (status === t.status) return close();
    const needed = status === "feedback" || status === "my-list";
    const why = h("textarea", { rows: 2, placeholder: status === "my-list" ? "What you have to do" : needed ? "Why" : "Why (optional)", "aria-label": "Why", oninput: () => { go.disabled = needed && !why.value.trim(); } });
    const go = h("button", { class: "primary", text: "Move", disabled: needed, onclick: () => move(repo, t, status, why.value, done) });
    slot.replaceChildren(h("section", { class: "decide moving" }, h("p", {}, h("strong", { text: `Move to ${nameOf(status)}` })), h("p", { class: "small", text: moveMeans(t, status) }),
      why, h("div", { class: "row" }, go, h("button", { text: "Cancel", onclick: () => { close(); pick.focus(); } }))));
  };
  return pick;
}

/** Move a ticket by hand: it shows at once and is written after the same Undo as a swipe. */
function move(repo, t, status, why, done) {
  const from = t.status;
  state.moving.set(id(t), status);
  done();
  later(t.repo, `Moved to ${nameOf(status)}: ${t.title}`, async () => {
    const still = from === "in-progress" ? (entries) => (goSince({ ...t, entries }) ? "" : "its build has started, so nothing was changed") : null;
    const ok = await perform(t, { ...moveTo(t, status, why), expect: [from], still, summary: `moved to ${nameOf(status)}` });
    state.moving.delete(id(t));
    done();
    return ok;
  }, () => { state.moving.delete(id(t)); done(); });
}

/** Done, from a ticket's page: it shows at once and is written after the same Undo as a swipe. */
function finish(t, end, done) {
  state.moving.set(id(t), end.remove ? "gone" : backTo(t));
  done();
  const over = () => { state.moving.delete(id(t)); done(); };
  later(t.repo, `Done: ${t.title}`, async () => {
    const ok = end.remove ? await performRemove(t) : await perform(t, { ...end, expect: ["my-list"], summary: "done" });
    if (ok && end.remove && state.route.repo === t.repo && state.route.ticket === t.name) {
      state.moving.delete(id(t));
      location.hash = projectHash(t.repo);
    } else over();
    return ok;
  }, over);
}

/** Every ticket this one depends on, where each stands, and a way to it. */
function needsList(repo, t) {
  const on = dependencies(t, ticketsOf(repo.full));
  const reading = state.reading.has(repo.full);
  return h("section", { class: "needing" }, h("h2", { text: on.some((d) => d.why) && !closed(t) ? "Waits for" : "Built on" }),
    h("ul", { class: "needs" }, ...on.map((d) => h("li", { class: d.why ? "" : "done" },
      d.ticket ? h("a", { href: ticketHash(repo.full, d.name), text: d.ticket.title }) : h("span", { text: d.name }),
      h("span", { class: "small", text: d.ticket ? `${d.why ? "" : "\u2713 "}${nameOf(d.ticket.status)}` : reading ? "Still reading" : "Not found" })))));
}

/** A question with a button for each answer it suggests, Claude's pick marked, and a box for other words. */
function answerBox(q, send, { heading = "" } = {}) {
  const picked = pickedOption(q);
  const box = h("section", { class: "decide" }, heading ? h("p", { class: "muted small", text: heading }) : null, h("p", { class: "question" }, ...linked(q.text)));
  const say = (answer) => { if (answer.trim()) send(answer.trim(), box); };
  if (q.options.length && !q.multi) {
    box.append(h("div", { class: "answers" }, ...q.options.map((o) => h("button", { class: o === picked ? "primary" : "", onclick: () => say(o), text: o === picked ? `${o}\u00a0\u2605` : o }))));
  } else if (q.options.length) {
    const boxes = q.options.map((o) => h("label", { class: "check" }, h("input", { type: "checkbox", value: o, checked: o === picked }), o));
    box.append(h("div", { class: "checks" }, ...boxes),
      h("button", { class: "primary", text: "Send", onclick: () => say(boxes.map((l) => l.firstChild).filter((i) => i.checked).map((i) => i.value).join("; ")) }));
  }
  if (q.pick && !picked.toLowerCase().startsWith(q.pick.toLowerCase())) box.append(h("p", { class: "muted small", text: `Claude's pick: ${q.pick}` }));
  const free = h("textarea", { rows: 1, placeholder: q.options.length ? "Or answer in your own words" : "Your answer" });
  const own = h("div", { class: "own" }, free, h("button", { text: "Send answer", onclick: () => say(free.value) }));
  free.addEventListener("focus", () => { free.rows = 3; own.classList.add("open"); });
  box.append(own);
  return box;
}

function questionBox(t, done) {
  const lock = (box, on) => box.querySelectorAll("button, input, textarea").forEach((b) => { b.disabled = on; });
  return answerBox(parseQuestion(t.rawQuestion), async (answer, box) => {
    lock(box, true);
    if (await perform(t, { lines: [`Answer: ${answer}`], summary: "answered" })) { toast("Answer saved."); done(); }
    else lock(box, false);
  });
}

function decisionBox(text, buttons, onNote, done, noteHint = "", code = []) {
  const note = h("textarea", { rows: 2, placeholder: "Notes" });
  const box = h("section", { class: "decide" }, h("p", {}, ...linked(text)), copyButtons(code));
  const lock = (on) => box.querySelectorAll("button, textarea").forEach((b) => { b.disabled = on; });
  const run = async (fn, msg) => { lock(true); if (await fn()) { toast(msg); done(); } else lock(false); };
  box.append(...[buttons.length ? h("div", { class: "row" }, ...buttons.map(([label, fn]) => h("button", { class: "primary", text: label, onclick: () => run(fn, `${label}: saved.`) }))) : null,
    note, noteHint ? h("p", { class: "muted small", text: noteHint }) : null,
    h("button", { text: "Send notes", onclick: () => note.value.trim() && run(() => onNote(note.value.trim()), "Notes saved.") })].filter(Boolean));
  return box;
}

/** Put text on the clipboard, exactly as it is. False when the browser doesn't let us. */
async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* refused, or there is none: the older way */ }
  const field = h("textarea", { class: "offscreen", readonly: true });
  field.value = text;
  document.body.append(field);
  field.select();
  try { return document.execCommand("copy"); } catch { return false; } finally { field.remove(); }
}

/** A button that copies a block of code, and says on itself whether it did: the message at the bottom may hold an Undo. */
function copyButton({ label, text }) {
  const name = label ? `Copy ${label} code` : "Copy code";
  const b = h("button", { class: "copy", "aria-live": "polite", text: name, onclick: async () => {
    const ok = await copy(text);
    b.textContent = ok ? "Copied" : "Couldn't copy: open the ticket and mark the code";
    clearTimeout(b.timer);
    b.timer = setTimeout(() => { b.textContent = name; }, ok ? 1500 : 6000);
  } });
  return b;
}

/** An entry's blocks of code that stand under its first `n` lines, each with its button. */
const codeAfter = (e, n) => (e.code || []).filter((c) => c.after === n)
  .map((c) => h("div", { class: "code" }, copyButton(c), h("pre", {}, h("code", { text: c.text }))));

const copyButtons = (code) => (code.length ? h("div", { class: "copies" }, ...code.map(copyButton)) : null);

function conversation(t) {
  if (!t.entries.length) return h("p", { class: "muted", text: "Nothing yet." });
  return h("ol", { class: "conversation" }, ...t.entries.map((e) => h("li", { class: e.who || "log" },
    h("div", { class: "when muted small", text: [e.at, e.who === "maintainer" ? "you" : e.who, e.where].filter(Boolean).join(" \u00b7 ") }),
    ...codeAfter(e, 0),
    ...e.lines.flatMap(([kind, text], i) => {
      const shown = kind === "Question" ? parseQuestion(text) : null;
      return [h("p", {}, h("strong", { text: `${{ Q: "Asked", A: "Answer", Try: "To try" }[kind] || kind}: ` }),
        ...linked(shown ? shown.text + (shown.options.length ? ` (${shown.options.join(" / ")})` : "") : text)), ...codeAfter(e, i + 1)];
    }))));
}

// ---------------------------------------------------------------- start

window.addEventListener("hashchange", route);
window.addEventListener("pagehide", () => { if (state.pending) state.pending.fire(); sendTicks(); blobs.save(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") sendTicks(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
const snap = loadSnapshot();
if (settings.token) state.gh = new GitHub(settings.token, { blobCache: blobs });
// The last read isn't shown: it may be out of date. Only the projects' names are, until GitHub has said what changed.
if (snap && settings.token) state.data = { repos: snap.repos.map((r) => ({ ...r, read: false, empty: r.read !== false && isEmpty(snap, r.full) })), tickets: [], errors: [], at: snap.at };
if (settings.token) refresh(); else route();
