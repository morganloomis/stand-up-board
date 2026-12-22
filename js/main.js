// The stand-up board: every installed repo's tickets, a review deck, answers and approvals.
import { GitHub } from "./github.js";
import { settings, saveSnapshot, loadSnapshot, BlobCache } from "./store.js";
import { loadBoard, loadArtifacts, act } from "./data.js";
import {
  STAGES, PRIORITIES, compare, deckCards, rightSwipe, spoken, stamp,
  openQuestion, parseQuestion, proposalApproved, stageOf, last,
} from "./tickets.js";
import { renderMarkdown } from "./md.js";

const UNDO_MS = 5000;
const $app = document.getElementById("app");
const state = { gh: null, data: null, offline: false, loading: false, filters: { repo: "", priority: "" }, hidden: new Set(), pending: null };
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

const repoOf = (t) => state.data.repos.find((r) => r.full === t.repo);
const projectOf = (t) => (repoOf(t) || {}).project || t.repo;
const key = (t) => `${t.repo}/${t.name}`;
const ticketByKey = (k) => state.data.tickets.find((t) => key(t) === k);

// ---------------------------------------------------------------- loading

async function refresh({ quiet = false } = {}) {
  if (!settings.token) return route();
  state.loading = true;
  if (!quiet) render(h("p", { class: "muted center", text: "Reading your repos\u2026" }));
  try {
    state.gh = state.gh || new GitHub(settings.token, { blobCache: blobs });
    const data = await loadBoard(state.gh);
    blobs.save();
    state.data = { ...data, at: new Date().toISOString() };
    state.offline = false;
    saveSnapshot(state.data);
    if (data.errors.length) toast(`${data.errors.length} file${data.errors.length > 1 ? "s" : ""} could not be read.`);
  } catch (e) {
    const snap = loadSnapshot();
    if (e.status === 401) { toast("GitHub didn't accept the token. Paste a new one."); location.hash = "#/settings"; }
    else if (snap) { state.data = snap; state.offline = true; toast("Offline: showing the last read."); }
    else toast(`Couldn't read GitHub: ${e.message}`);
  } finally {
    state.loading = false;
  }
  route();
}

// ---------------------------------------------------------------- frame

function nav() {
  const here = location.hash || "#/board";
  const deckCount = state.data ? deckCards(state.data.tickets).length : 0;
  const link = (href, label) => h("a", { href, class: here.startsWith(href) ? "on" : "" }, label);
  return h("nav", {},
    link("#/board", "Board"),
    link("#/review", deckCount ? `Review (${deckCount})` : "Review"),
    link("#/settings", "Settings"),
    h("button", { class: "icon", title: "Read again", "aria-label": "Read again", onclick: () => refresh(), text: "\u21bb" }));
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
  const hash = location.hash || "#/board";
  if (!settings.token || hash.startsWith("#/settings")) return renderSettings();
  if (!state.data) return state.loading ? null : refresh();
  if (hash.startsWith("#/review")) return renderDeck();
  const m = hash.match(/^#\/t\/([^/]+(?:\/[^/]+)?)\/([a-z0-9-]+)$/);
  if (m) return renderTicket(`${decodeURIComponent(m[1])}/${m[2]}`);
  return renderBoard();
}

// ---------------------------------------------------------------- settings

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
      h("li", { text: "Permissions: Contents, read and write. Metadata, read-only (added for you)." })),
    h("label", { for: "token", text: "Token" }), input,
    h("label", { for: "expires", text: "Expires on (optional, for a reminder)" }), exp,
    h("div", { class: "row" },
      h("button", { class: "primary", text: "Save", onclick: () => {
        settings.token = input.value; settings.expires = exp.value;
        state.gh = null; state.data = null;
        if (!settings.token) return toast("Paste a token first.");
        location.hash = "#/board"; refresh();
      } }),
      h("button", { text: "Forget this device's token", onclick: () => {
        settings.forget(); state.gh = null; state.data = null; input.value = ""; exp.value = "";
        toast("The token and the saved tickets are gone from this device.");
      } })),
    who,
    h("p", { class: "muted small", text: "The token is never written to a repo or sent anywhere but api.github.com." }),
  );
}

// ---------------------------------------------------------------- board

function card(t, { compact = false } = {}) {
  const chips = [h("span", { class: `chip ${t.priority}`, text: t.priority })];
  if (t.question) chips.push(h("span", { class: "chip ask", text: "question" }));
  return h("a", { class: "card", href: `#/t/${encodeURIComponent(t.repo)}/${t.name}` },
    h("div", { class: "meta" }, h("span", { class: "repo", text: projectOf(t) }), ...chips),
    h("div", { class: "title", text: t.title }),
    !compact && t.spokenSummary ? h("div", { class: "summary", text: t.spokenSummary }) : null);
}

function renderBoard() {
  const { repo, priority } = state.filters;
  const list = state.data.tickets.filter((t) => (!repo || t.repo === repo) && (!priority || t.priority === priority));
  const repoSel = h("select", { "aria-label": "Repo", onchange: (e) => { state.filters.repo = e.target.value; renderBoard(); } },
    h("option", { value: "", text: "All repos" }),
    ...state.data.repos.map((r) => h("option", { value: r.full, text: r.project, selected: r.full === repo })));
  const prSel = h("select", { "aria-label": "Priority", onchange: (e) => { state.filters.priority = e.target.value; renderBoard(); } },
    h("option", { value: "", text: "Any priority" }),
    ...PRIORITIES.map((p) => h("option", { value: p, text: p, selected: p === priority })));
  const cols = STAGES.map(([id, label]) => {
    const ts = list.filter((t) => t.stage === id).sort(compare);
    if (!ts.length && ["blocked", "planning"].includes(id)) return null;
    return h("section", { class: `col ${id}` }, h("h2", {}, label, h("span", { class: "count", text: ts.length ? ` ${ts.length}` : "" })),
      ...ts.map((t) => card(t, { compact: id === "done" })));
  });
  if (!state.data.repos.length) {
    return render(h("p", { class: "center", text: "No repos with stand-up installed are visible to this token." }),
      h("p", { class: "muted center", text: "A repo shows here once it has .stand-up.yaml and the token can read it." }));
  }
  render(h("div", { class: "filters" }, repoSel, prSel), h("div", { class: "columns" }, ...cols));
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
    applyLocal(t, lines, fields);
    saveSnapshot(state.data);
    return true;
  } catch (e) {
    toast(`Not saved: ${e.message}`, { ms: 7000 });
    refresh({ quiet: true });
    return false;
  }
}

/** Run an action after an Undo window. */
function later(label, run, undo) {
  if (state.pending) state.pending.fire();
  const p = { done: false };
  p.fire = async () => { if (p.done) return; p.done = true; clearTimeout(p.timer); state.pending = null; if (await run()) toast(`${label}. Saved.`); };
  p.timer = setTimeout(p.fire, UNDO_MS);
  state.pending = p;
  toast(label, { action: "Undo", ms: UNDO_MS, onAction: () => { p.done = true; clearTimeout(p.timer); state.pending = null; undo(); } });
}

// ---------------------------------------------------------------- review deck

function renderDeck(fresh = true) {
  if (fresh && !renderDeck.open) state.hidden = new Set();   // a left swipe lasts until the deck is opened again
  renderDeck.open = true;
  const cards = deckCards(state.data.tickets, state.hidden);
  if (!cards.length) {
    return render(h("div", { class: "deck-empty" }, h("p", { class: "big", text: "Nothing needs you." }),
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
    h("div", { class: "meta" }, h("span", { class: "repo", text: projectOf(t) }), h("span", { class: "chip", text: kindText }), h("span", { class: "count", text: `1 of ${cards.length}` })),
    h("h1", { text: t.title }),
    t.spokenSummary ? h("p", { class: "summary", text: t.spokenSummary }) : null,
    ...body,
    h("div", { class: "hint muted small", text: right ? `Swipe right: ${right.label.toLowerCase()}. Left: later.` : "Swipe right to open it. Left: later." }));
  const go = (dir) => {
    if (dir === "left") { state.hidden.add(c.key); renderDeck(false); return; }
    if (!right) { location.hash = `#/t/${encodeURIComponent(t.repo)}/${t.name}`; return; }
    state.hidden.add(c.key);
    renderDeck(false);
    later(`${t.title}: ${right.label}`, () => perform(t, {
      lines: right.lines, fields: right.fields || null, summary: right.label.toLowerCase(),
      expect: c.kind === "testing" ? ["testing"] : c.kind === "proposal" ? ["proposed"] : null,
    }).then((ok) => { renderDeck.open && route(); return ok; }), () => { state.hidden.delete(c.key); renderDeck(false); });
  };
  swipeable(el, go);
  render(el, h("div", { class: "row deck-buttons" },
    h("button", { text: "Later", onclick: () => go("left") }),
    h("button", { class: "icon", title: "Read aloud", "aria-label": "Read aloud", text: "\ud83d\udd0a", onclick: () => speak(t) }),
    h("a", { class: "button", href: `#/t/${encodeURIComponent(t.repo)}/${t.name}`, text: "Open" }),
    h("button", { class: "primary", text: right ? right.label.replace(/^Answered: /, "Answer: ").replace("Proposal approved", "Approve proposal") : "Open", onclick: () => go("right") })));
}

function swipeable(el, go) {
  let x0 = null, dx = 0;
  el.addEventListener("pointerdown", (e) => { x0 = e.clientX; dx = 0; el.setPointerCapture(e.pointerId); el.style.transition = "none"; });
  el.addEventListener("pointermove", (e) => {
    if (x0 == null) return;
    dx = e.clientX - x0;
    el.style.transform = `translateX(${dx}px) rotate(${dx / 30}deg)`;
    el.dataset.lean = dx > 40 ? "right" : dx < -40 ? "left" : "";
  });
  const end = () => {
    if (x0 == null) return;
    x0 = null;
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

function renderTicket(k) {
  renderDeck.open = false;
  const t = ticketByKey(k);
  if (!t) return render(h("p", { text: "That ticket isn't on the board any more." }), h("a", { href: "#/board", text: "Back to the board" }));
  const repo = repoOf(t);
  const status = h("span", { class: "chip", text: t.status });
  const parts = [
    h("div", { class: "meta" }, h("span", { class: "repo", text: projectOf(t) }), h("span", { class: `chip ${t.priority}`, text: t.priority }), status,
      h("button", { class: "icon", title: "Read aloud", "aria-label": "Read aloud", text: "\ud83d\udd0a", onclick: () => speak(t) })),
    h("h1", { text: t.title }),
    t.spokenSummary ? h("p", { class: "summary", text: t.spokenSummary }) : null,
  ];
  const done = () => renderTicket(k);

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
  render(h("a", { href: "#/board", class: "back", text: "\u2190 Board" }), ...parts);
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

window.addEventListener("hashchange", () => { if (!(location.hash || "").startsWith("#/review")) renderDeck.open = false; route(); });
window.addEventListener("pagehide", () => { if (state.pending) state.pending.fire(); blobs.save(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
const snap = loadSnapshot();
if (settings.token) state.gh = new GitHub(settings.token, { blobCache: blobs });
if (snap && settings.token) { state.data = snap; state.offline = false; }
route();
if (settings.token) refresh({ quiet: Boolean(snap) });
