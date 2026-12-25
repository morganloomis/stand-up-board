// What the board keeps on this device: the token, an optional expiry date, the last project opened, the last board read
// (for offline) and a cache of file contents by SHA. Nothing here is ever sent anywhere but GitHub.
const K = { token: "standup.token", expires: "standup.expires", project: "standup.project", snapshot: "standup.snapshot", blobs: "standup.blobs" };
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
  try { return JSON.parse(ls().getItem(K.snapshot) || "null"); } catch { return null; }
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
