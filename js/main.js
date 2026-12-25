// The stand-up board: choose a project, then its tickets, review deck, answers and open pull requests.
import { GitHub } from "./github.js";
import { settings, saveSnapshot, loadSnapshot, BlobCache } from "./store.js";
import { loadBoard, loadArtifacts, loadPulls, act } from "./data.js";
import { parseRoute, hashOf, projectHash, ticketHash } from "./routes.js";
import {
  STAGES, PRIORITIES, compare, deckCards, rightSwipe, spoken, stamp,
  openQuestion, parseQuestion, proposalApproved, stageOf, last,
} from "./tickets.js";
import { renderMarkdown } from "./md.js";

const UNDO_MS = 5000;
const $app = document.getElementById("app");
const TOKENS = "https://github.com/settings/personal-access-tokens";
const state = {
  gh: null, data: null, offline: false, loading: false, priority: "", hidden: new Set(), pending: null,
  route: { screen: "projects" }, deck: "", dragging: false, pulls: new Map(), acted: new Map(), problem: "",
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

function toast(text, { action, onAction, ms = 4000 } = {}) {
  const box = document.getElementById("toast");
  box.replaceChildren(h("span", { text }), action ? h("button", { class: "link", onclick: () => { box.hidden = true; onAction(); }, text: action }) : null);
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

// ---------------------------------------------------------------- loading

async function refresh({ quiet = false } = {}) {
  if (!settings.token) return route();
  if (state.loading) return;
  state.loading = true;
  state.problem = "";
  const gh = state.gh = state.gh || new GitHub(settings.token, { blobCache: blobs });
  const began = Date.now();
  const first = state.route.repo || settings.project;
  if (!quiet || !state.data) route();
  const data = () => (state.data = state.data || { repos: [], tickets: [], errors: [], at: "" });
  const put = (repo) => { data().repos = [...data().repos.filter((r) => r.full !== repo.full), repo].sort((a, b) => a.project.localeCompare(b.project)); };
  const current = () => state.gh === gh;      // a new token, or forgetting it, ends this read
  try {
    const got = await loadBoard(gh, {
      first,
      onFound: (repo) => {
        if (!current()) return;
        const had = repoNamed(repo.full);
        put({ ...repo, read: had ? had.read !== false : false });
        landed(repo.full);
      },
      onRead: ({ repo, tickets }) => {
        if (!current()) return;
        put({ ...repo, read: true });
        // something saved here while this repo was being read is newer than what was read
        if ((state.acted.get(repo.full) || 0) < began) data().tickets = [...data().tickets.filter((t) => t.repo !== repo.full), ...tickets];
        landed(repo.full);
      },
    });
    if (!current()) return;
    const known = new Set([...got.repos.map((r) => r.full), ...got.failed]);
    data().repos = data().repos.filter((r) => known.has(r.full));
    data().tickets = data().tickets.filter((t) => known.has(t.repo));
    Object.assign(data(), { errors: got.errors, failed: got.failed, at: new Date().toISOString() });
    blobs.save();
    state.offline = false;
    saveSnapshot(state.data);
    if (got.errors.length) toast(`${got.errors.length} file${got.errors.length > 1 ? "s" : ""} could not be read.`);
  } catch (e) {
    if (!current()) return;
    const snap = loadSnapshot();
    if (e.status === 401) { toast("GitHub didn't accept the token. Paste a new one."); location.hash = "#/settings"; }
    else if (snap) { state.data = snap; state.offline = true; toast("Offline: showing the last read."); }
    else state.problem = `Couldn't read GitHub: ${e.message}`;
  } finally {
    if (current()) state.loading = false;
  }
  redraw();
}

/** Something new was read: draw it where it shows, and leave the rest of the screen alone. */
function landed(full) {
  if (state.route.screen === "projects" || state.route.repo === full) redraw();
  else refreshNav();
}

/** Draw again, unless that would wipe words being typed or a card being dragged. */
function redraw() {
  const typing = [...$app.querySelectorAll("textarea")].some((t) => t.value.trim() || t === document.activeElement);
  if (typing || state.dragging || state.route.screen === "settings") refreshNav();
  else route();
}

// ---------------------------------------------------------------- frame

const TABS = [
  { id: "tickets", label: "Tickets", draw: renderTickets, also: ["review"] },
  { id: "prs", label: "Open PRs", draw: renderPulls },
];

function nav() {
  const r = state.route;
  const repo = r.screen === "project" ? repoNamed(r.repo) : null;
  const elsewhere = state.data ? state.data.repos.some((x) => x.full !== r.repo && needs(x) > 0) : false;
  const top = h("div", { class: "bar" },
    repo ? h("a", { href: "#/projects", class: "project", "aria-label": `${repo.project}. All projects${elsewhere ? ", another one needs you" : ""}` },
      h("span", { "aria-hidden": "true", text: "\u2039 " }), h("span", { class: "name", text: repo.project }), elsewhere ? h("span", { class: "dot" }) : null)
      : h("a", { href: "#/projects", class: "project" }, h("span", { class: "name", text: r.screen === "settings" ? "\u2039 Projects" : "stand-up" })),
    h("a", { href: "#/settings", class: r.screen === "settings" ? "on" : "", "aria-current": r.screen === "settings" ? "page" : null, text: "Settings" }),
    h("button", { class: "icon", title: "Read again", "aria-label": "Read again", onclick: () => { state.pulls.clear(); refresh(); if (state.route.tab === "prs") route(); }, text: "\u21bb" }));
  const tabs = repo && h("div", { class: "tabs" }, ...TABS.map((t) => {
    const on = t.id === r.tab || (t.also || []).includes(r.tab);
    return h("a", { href: projectHash(repo.full, t.id), class: on ? "on" : "", "aria-current": on ? "page" : null, text: t.label });
  }));
  return h("nav", {}, top, tabs);
}

function refreshNav() {
  const old = $app.querySelector("nav");
  if (old) old.replaceWith(nav());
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
  $app.replaceChildren(nav(), ...banners(), h("main", {}, ...content));
}

function route() {
  const was = state.route;
  let r = parseRoute(location.hash, settings.project);
  if (!settings.token) r = { screen: "settings" };
  if (r.screen === "project" && r.tab !== "review" && !TABS.some((t) => t.id === r.tab)) r.tab = "tickets";
  state.route = r;
  if (state.pending && (r.screen !== "project" || r.repo !== state.pending.repo)) state.pending.fire();
  if (r.tab !== "review" || r.ticket) state.deck = "";
  if (r.screen === "settings") return was.screen === "settings" && $app.querySelector("#token") ? refreshNav() : renderSettings();
  const again = h("div", { class: "center" }, h("button", { class: "primary", text: "Try again", onclick: () => refresh() }));
  if (!state.data && !state.loading) return state.problem ? render(h("p", { class: "center", text: state.problem }), again) : refresh();
  if (r.screen === "projects") return renderProjects();
  const repo = repoNamed(r.repo);
  if (!repo || (repo.read === false && state.loading)) {
    if (state.loading) return render(h("p", { class: "muted center", text: "Reading your tickets\u2026" }));
    if (!repo && (state.data.failed || []).includes(r.repo)) return render(h("p", { class: "center", text: "This project couldn't be read." }), again);
    if (!repo) {                      // gone, or the token can't read it any more
      if (settings.project === r.repo) settings.project = "";
      history.replaceState(null, "", "#/projects");
      toast("This token can't read that project.");
      return route();
    }
  }
  settings.project = r.repo;
  if (location.hash !== hashOf(r)) history.replaceState(null, "", hashOf(r));
  if (r.ticket) return renderTicket(repo, r.ticket);
  if (r.tab === "review") return renderDeck(repo);
  return TABS.find((t) => t.id === r.tab).draw(repo);
}

// ---------------------------------------------------------------- settings

function startOver() {
  Object.assign(state, { gh: null, data: null, loading: false, offline: false, problem: "" });
  state.pulls.clear();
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
        toast("The token and the saved tickets are gone from this device.");
      } })),
    who,
    h("p", { class: "muted small", text: "The token is never written to a repo or sent anywhere but api.github.com." }),
  );
}

// ---------------------------------------------------------------- projects

function renderProjects() {
  const { repos } = state.data || { repos: [] };
  if (!repos.length) {
    if (state.loading) return render(h("p", { class: "muted center", text: "Looking for your projects\u2026" }));
    return render(h("p", { class: "center", text: "No repos with stand-up installed are visible to this token." }),
      h("p", { class: "muted center", text: "A repo shows here once it has .stand-up.yaml and the token can read it." }), tokenLine());
  }
  render(h("h1", { text: "Projects" }), h("div", { class: "projects" }, ...repos.map((r) => {
    const n = needs(r);
    const what = n == null ? "Not read yet" : n ? `${n} need${n === 1 ? "s" : ""} you` : "Nothing needs you";
    return h("a", { class: "card", href: projectHash(r.full) }, h("span", { class: "title", text: r.project }),
      h("span", { class: n ? "chip ask" : "muted small", "aria-label": what, text: n == null ? "\u2013" : what }));
  })), state.loading ? h("p", { class: "muted small", text: "Still reading\u2026" }) : tokenLine());
}

function tokenLine() {
  return h("p", { class: "muted small" }, "Only repos picked for the board's token show here. ",
    h("a", { href: TOKENS, target: "_blank", rel: "noopener noreferrer", text: "Change which on GitHub" }), ".");
}

// ---------------------------------------------------------------- tickets

function card(t, { compact = false } = {}) {
  const chips = [h("span", { class: `chip ${t.priority}`, text: t.priority })];
  if (t.question) chips.push(h("span", { class: "chip ask", text: "question" }));
  return h("a", { class: "card", href: ticketHash(t.repo, t.name) },
    h("div", { class: "meta" }, ...chips),
    h("div", { class: "title", text: t.title }),
    !compact && t.spokenSummary ? h("div", { class: "summary", text: t.spokenSummary }) : null);
}

function renderTickets(repo) {
  const all = ticketsOf(repo.full);
  const list = all.filter((t) => !state.priority || t.priority === state.priority);
  const prSel = h("select", { "aria-label": "Priority", onchange: (e) => { state.priority = e.target.value; route(); } },
    h("option", { value: "", text: "Any priority" }),
    ...PRIORITIES.map((p) => h("option", { value: p, text: p, selected: p === state.priority })));
  const n = deckCards(all).length;
  const cols = STAGES.map(([id, label]) => {
    const ts = list.filter((t) => t.stage === id).sort(compare);
    if (!ts.length && ["blocked", "planning"].includes(id)) return null;
    return h("section", { class: `col ${id}` }, h("h2", {}, label, h("span", { class: "count", text: ts.length ? ` ${ts.length}` : "" })),
      ...ts.map((t) => card(t, { compact: id === "done" })));
  });
  render(h("div", { class: "filters" }, h("a", { class: n ? "button primary" : "button", href: projectHash(repo.full, "review"), text: n ? `Review (${n})` : "Review" }), prSel),
    all.length ? h("div", { class: "columns" }, ...cols)
      : h("p", { class: "muted center", text: repo.read === false ? "This project couldn't be read. Try Read again." : "No tickets yet." }));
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

// ---------------------------------------------------------------- acting

function applyLocal(t, lines, fields) {
  t.entries.push({ at: stamp(), who: "maintainer", where: "board", lines: lines.map((l) => { const i = l.indexOf(": "); return [l.slice(0, i), l.slice(i + 2)]; }) });
  if (fields && fields.status) t.status = fields.status;
  const raw = openQuestion(t.entries);
  Object.assign(t, { rawQuestion: raw, ...(({ text, options, pick, multi }) => ({ question: text, options, pick, multi }))(parseQuestion(raw)) });
  t.proposalApproved = proposalApproved(t.entries);
  t.result = last(t.entries, "Result");
  t.stage = stageOf(t);
}

async function perform(t, { lines, fields = null, expect = null, summary }) {
  if (state.offline) { toast("Offline: nothing was changed."); return false; }
  try {
    await act(state.gh, repoOf(t), t, { lines, fields, expect, summary });
    state.acted.set(t.repo, Date.now());
    applyLocal(t, lines, fields);
    saveSnapshot(state.data);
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

function renderDeck(repo) {
  if (state.deck !== repo.full) state.hidden = new Set();   // a left swipe lasts until the deck is opened again
  state.deck = repo.full;
  const again = () => { if (state.deck === repo.full) renderDeck(repo); };
  const back = h("a", { href: projectHash(repo.full), class: "back", text: "\u2190 Tickets" });
  const cards = deckCards(ticketsOf(repo.full), state.hidden);
  if (!cards.length) {
    return render(back, h("div", { class: "deck-empty" }, h("p", { class: "big", text: "Nothing needs you." }),
      h("p", { class: "muted", text: "Questions, proposals and things to test show here." })));
  }
  const c = cards[0];
  const t = c.ticket;
  const kindText = { proposal: "Proposal waiting for your OK", question: "Question", testing: "Ready to test" }[c.kind];
  const right = rightSwipe(c);
  const body = [];
  if (c.kind === "question") {
    body.push(h("p", { class: "question", text: t.question }));
    if (t.options.length) body.push(h("ul", { class: "options" }, ...t.options.map((o) => h("li", { class: o === t.pick ? "pick" : "", text: o === t.pick ? `${o} (Claude's pick)` : o }))));
  } else if (c.kind === "testing" && t.try) {
    body.push(h("p", {}, h("strong", { text: "Try: " }), t.try));
  }
  const el = h("article", { class: "swipe" },
    h("div", { class: "meta" }, h("span", { class: "chip", text: kindText }), h("span", { class: "count", text: `1 of ${cards.length}` })),
    h("h1", { text: t.title }),
    t.spokenSummary ? h("p", { class: "summary", text: t.spokenSummary }) : null,
    ...body,
    h("div", { class: "hint muted small", text: right ? `Swipe right: ${right.label[0].toLowerCase()}${right.label.slice(1)}. Left: later.` : "Swipe right to open it. Left: later." }));
  const go = (dir) => {
    if (dir === "left") { state.hidden.add(c.key); again(); return; }
    if (!right) { location.hash = ticketHash(t.repo, t.name); return; }
    state.hidden.add(c.key);
    again();
    later(t.repo, `${t.title}: ${right.label}`, () => perform(t, {
      lines: right.lines, fields: right.fields || null, summary: right.label.toLowerCase(),
      expect: c.kind === "testing" ? ["testing"] : c.kind === "proposal" ? ["proposed"] : null,
    }).then((ok) => { if (!ok) state.hidden.delete(c.key); again(); return ok; }), () => { state.hidden.delete(c.key); again(); });
  };
  swipeable(el, go);
  render(back, el, h("div", { class: "row deck-buttons" },
    h("button", { text: "Later", onclick: () => go("left") }),
    h("button", { class: "icon", title: "Read aloud", "aria-label": "Read aloud", text: "\ud83d\udd0a", onclick: () => speak(t) }),
    h("a", { class: "button", href: ticketHash(t.repo, t.name), text: "Open" }),
    h("button", { class: "primary", text: right ? right.label.replace(/^Answered: /, "Answer: ").replace("Proposal approved", "Approve proposal") : "Open", onclick: () => go("right") })));
}

function swipeable(el, go) {
  let x0 = null, dx = 0;
  el.addEventListener("pointerdown", (e) => { x0 = e.clientX; dx = 0; state.dragging = true; el.setPointerCapture(e.pointerId); el.style.transition = "none"; });
  el.addEventListener("pointermove", (e) => {
    if (x0 == null) return;
    dx = e.clientX - x0;
    el.style.transform = `translateX(${dx}px) rotate(${dx / 30}deg)`;
    el.dataset.lean = dx > 40 ? "right" : dx < -40 ? "left" : "";
  });
  const end = () => {
    if (x0 == null) return;
    x0 = null;
    state.dragging = false;
    el.style.transition = "";
    const width = el.offsetWidth || 300;
    if (Math.abs(dx) > width * 0.3) {
      el.style.transform = `translateX(${Math.sign(dx) * width * 1.5}px)`;
      setTimeout(() => go(dx > 0 ? "right" : "left"), 150);
    } else {
      el.style.transform = ""; el.dataset.lean = "";
    }
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
}

// ---------------------------------------------------------------- ticket view

function renderTicket(repo, name) {
  const t = ticketsOf(repo.full).find((x) => x.name === name);
  if (!t) return render(h("p", { text: "That ticket isn't on the board any more." }), h("a", { href: projectHash(repo.full), text: `Back to ${repo.project}` }));
  const status = h("span", { class: "chip", text: t.status });
  const parts = [
    h("div", { class: "meta" }, h("span", { class: `chip ${t.priority}`, text: t.priority }), status,
      h("button", { class: "icon", title: "Read aloud", "aria-label": "Read aloud", text: "\ud83d\udd0a", onclick: () => speak(t) })),
    h("h1", { text: t.title }),
    t.spokenSummary ? h("p", { class: "summary", text: t.spokenSummary }) : null,
  ];
  const done = () => { if (state.route.repo === repo.full && state.route.ticket === name) renderTicket(repo, name); };

  if (t.question && !["approved", "archived"].includes(t.status)) parts.push(questionBox(t, done));
  if (t.status === "proposed" && !t.proposalApproved) {
    parts.push(decisionBox("The proposal waits for your OK. Approving lets Claude write the design, specs and tasks.", [
      ["Approve proposal", () => perform(t, { lines: ["Answer: Proposal approved"], expect: ["proposed"], summary: "proposal approved" })],
    ], (note) => perform(t, { lines: [`Note: ${note}`], summary: "notes on the proposal" }), done));
  }
  if (t.status === "testing") {
    parts.push(decisionBox(t.try ? `To try: ${t.try}` : "Ready to test at the desk.", [
      ["Approve", () => perform(t, { lines: ["Answer: Approved"], fields: { status: "approved" }, expect: ["testing"], summary: "approved" })],
    ], (note) => perform(t, { lines: [`Note: ${note}`], fields: { status: "planned" }, expect: ["testing"], summary: "notes from testing" }), done,
    "Notes send it back to be fixed."));
  }
  if (t.status === "approved") parts.push(h("p", { class: "muted", text: "Approved. The next Claude session archives it." }));

  const arts = h("div", { class: "artifacts" }, h("p", { class: "muted", text: "Reading the change\u2026" }));
  if (t.place === "change" || t.place === "archive") {
    loadArtifacts(state.gh, repo, t).then((files) => {
      const names = Object.keys(files);
      arts.replaceChildren(...(names.length ? names.map((n) => h("details", { open: n === "proposal.md" && t.stage === "proposal" },
        h("summary", { text: n.replace(".md", "") }), renderMarkdown(files[n]))) : [h("p", { class: "muted", text: "No proposal yet." })]));
    }).catch(() => arts.replaceChildren(h("p", { class: "muted", text: "Couldn't read the change's files." })));
  } else arts.replaceChildren(h("p", { class: "muted", text: "An idea: no proposal yet." }));
  parts.push(h("h2", { text: "The change" }), arts);
  parts.push(h("h2", { text: "Conversation" }), conversation(t));
  render(h("a", { href: projectHash(repo.full), class: "back", text: "\u2190 Tickets" }), ...parts);
}

function questionBox(t, done) {
  const box = h("section", { class: "decide" }, h("p", { class: "question", text: t.question }));
  const send = async (answer) => {
    if (!answer.trim()) return;
    box.querySelectorAll("button, input, textarea").forEach((b) => { b.disabled = true; });
    if (await perform(t, { lines: [`Answer: ${answer.trim()}`], summary: "answered" })) { toast("Answer saved."); done(); }
    else box.querySelectorAll("button, input, textarea").forEach((b) => { b.disabled = false; });
  };
  if (t.options.length && !t.multi) {
    box.append(h("div", { class: "row wrap" }, ...t.options.map((o) => h("button", { class: o === t.pick ? "primary" : "", onclick: () => send(o), text: o === t.pick ? `${o} \u2605` : o }))));
  } else if (t.options.length) {
    const boxes = t.options.map((o) => h("label", { class: "check" }, h("input", { type: "checkbox", value: o, checked: o === t.pick }), o));
    box.append(h("div", { class: "checks" }, ...boxes),
      h("button", { class: "primary", text: "Send", onclick: () => send(boxes.map((l) => l.firstChild).filter((i) => i.checked).map((i) => i.value).join("; ")) }));
  }
  const free = h("textarea", { rows: 2, placeholder: t.options.length ? "Or answer in your own words" : "Your answer" });
  box.append(free, h("button", { text: "Send answer", onclick: () => send(free.value) }));
  return box;
}

function decisionBox(text, buttons, onNote, done, noteHint = "") {
  const note = h("textarea", { rows: 2, placeholder: "Notes" });
  const box = h("section", { class: "decide" }, h("p", { text }));
  const lock = (on) => box.querySelectorAll("button, textarea").forEach((b) => { b.disabled = on; });
  const run = async (fn, msg) => { lock(true); if (await fn()) { toast(msg); done(); } else lock(false); };
  box.append(h("div", { class: "row" }, ...buttons.map(([label, fn]) => h("button", { class: "primary", text: label, onclick: () => run(fn, `${label}: saved.`) }))),
    note, noteHint ? h("p", { class: "muted small", text: noteHint }) : null,
    h("button", { text: "Send notes", onclick: () => note.value.trim() && run(() => onNote(note.value.trim()), "Notes saved.") }));
  return box;
}

function conversation(t) {
  if (!t.entries.length) return h("p", { class: "muted", text: "Nothing yet." });
  return h("ol", { class: "conversation" }, ...[...t.entries].reverse().map((e) => h("li", { class: e.who || "log" },
    h("div", { class: "when muted small", text: [e.at, e.who === "maintainer" ? "you" : e.who, e.where].filter(Boolean).join(" \u00b7 ") }),
    ...e.lines.map(([kind, text]) => {
      const shown = kind === "Question" ? parseQuestion(text) : null;
      return h("p", {}, h("strong", { text: `${{ Q: "Asked", A: "Answer", Try: "To try" }[kind] || kind}: ` }),
        shown ? shown.text + (shown.options.length ? ` (${shown.options.join(" / ")})` : "") : text);
    }))));
}

// ---------------------------------------------------------------- start

window.addEventListener("hashchange", route);
window.addEventListener("pagehide", () => { if (state.pending) state.pending.fire(); blobs.save(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
const snap = loadSnapshot();
if (settings.token) state.gh = new GitHub(settings.token, { blobCache: blobs });
if (snap && settings.token) { state.data = snap; state.offline = false; }
if (settings.token) refresh(); else route();
