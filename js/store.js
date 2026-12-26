// What the board keeps on this device: the token, an optional expiry date, the last project opened, the last board and
// weeks of time read (for offline) and a cache of file contents by SHA. Nothing here is ever sent anywhere but GitHub.
const K = { token: "standup.token", expires: "standup.expires", project: "standup.project", snapshot: "standup.snapshot.2", blobs: "standup.blobs", time: "standup.time" };
const MAX_BLOBS = 600;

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

const KEEP_WEEKS = 4;

/** The weeks of time read last: {repo: {swept, weeks: {monday: {at, rows}}}}, a few for each project. */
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

/** A Map of sha -> text kept in local storage, newest last, capped. */
export class BlobCache extends Map {
  constructor() {
    super();
    try { for (const [k, v] of JSON.parse(ls().getItem(K.blobs) || "[]")) super.set(k, v); } catch { /* fresh */ }
    this.dirty = false;
  }
  set(k, v) { super.delete(k); super.set(k, v); this.dirty = true; return this; }
  save() {
    if (!this.dirty) return;
    const all = [...this.entries()].slice(-MAX_BLOBS);
    try { ls().setItem(K.blobs, JSON.stringify(all)); } catch { ls().removeItem(K.blobs); }
    this.dirty = false;
  }
}
