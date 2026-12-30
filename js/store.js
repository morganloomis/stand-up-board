// What the board keeps on this device: the token, a new ticket being typed, an optional expiry date, the last project opened, the last board and
// weeks of time read (for offline) and a cache of file contents by SHA. Nothing here is ever sent anywhere but GitHub.
const K = { token: "standup.token", expires: "standup.expires", project: "standup.project", snapshot: "standup.snapshot.2", blobs: "standup.blobs", time: "standup.time", drafts: "standup.drafts" };
const MAX_BLOBS = 1500;

const ls = () => globalThis.localStorage;

export const settings = {
  get token() { return ls().getItem(K.token) || ""; },
  set token(v) { v ? ls().setItem(K.token, v.trim()) : ls().removeItem(K.token); },
  get expires() { return ls().getItem(K.expires) || ""; },
  set expires(v) { v ? ls().setItem(K.expires, v) : ls().removeItem(K.expires); },
  get project() { return ls().getItem(K.project) || ""; },
  set project(v) { v ? ls().setItem(K.project, v) : ls().removeItem(K.project); },
  forget() { for (const k of Object.values(K)) ls().removeItem(k); },
};

export function saveSnapshot(data) {
  try { ls().setItem(K.snapshot, JSON.stringify({ at: new Date().toISOString(), ...data })); } catch { /* full */ }
}

export function loadSnapshot() {
  ls().removeItem("standup.snapshot");          // kept with the columns from before; read again instead
  try { return JSON.parse(ls().getItem(K.snapshot) || "null"); } catch { return null; }
}

/** New tickets being typed: {repo: {title, details, priority, name}}. `name` once the first of its files is saved. */
export const drafts = {
  all() { try { return JSON.parse(ls().getItem(K.drafts) || "{}"); } catch { return {}; } },
  get(repo) { return this.all()[repo] || { title: "", details: "", priority: "medium", name: "" }; },
  set(repo, d) { try { ls().setItem(K.drafts, JSON.stringify({ ...this.all(), [repo]: d })); } catch { /* full */ } },
  clear(repo) { const { [repo]: gone, ...rest } = this.all(); ls().setItem(K.drafts, JSON.stringify(rest)); },
};

const KEEP_WEEKS = 4;

/** The weeks of time read last: {repo: {swept, weeks: {its first day: {at, rows, log}}}}, a few for each project. */
export function saveTime(all) {
  const out = {};
  for (const [repo, e] of all) {
    const weeks = Object.entries(e.weeks).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP_WEEKS);
    if (weeks.length) out[repo] = { swept: e.swept, weeks: Object.fromEntries(weeks) };
  }
  try { ls().setItem(K.time, JSON.stringify(out)); } catch { ls().removeItem(K.time); }
}

export function loadTime() {
  try { return JSON.parse(ls().getItem(K.time) || "{}"); } catch { return {}; }
}

/**
 * A Map of sha -> text kept in local storage, newest last. When there are too many, or the browser has no room
 * for them, the ones that aren't in `inUse` (the files the projects have now) go first, then the oldest.
 */
export class BlobCache extends Map {
  constructor() {
    super();
    try { for (const [k, v] of JSON.parse(ls().getItem(K.blobs) || "[]")) super.set(k, v); } catch { /* fresh */ }
    this.dirty = false;
    this.inUse = new Set();
  }
  set(k, v) { super.delete(k); super.set(k, v); this.dirty = true; return this; }
  save() {
    if (!this.dirty) return;
    const used = (e) => this.inUse.has(e[0]);
    const all = [...this.entries()];
    let keep = [...all.filter((e) => !used(e)), ...all.filter(used)].slice(-MAX_BLOBS);
    for (; keep.length; keep = keep.slice(Math.ceil(keep.length / 4))) {
      try { ls().setItem(K.blobs, JSON.stringify(keep)); break; } catch { ls().removeItem(K.blobs); }      // full
    }
    this.dirty = false;
  }
}
