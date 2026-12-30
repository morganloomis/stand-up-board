// A small GitHub REST client for the board. The token is only ever sent to api.github.com.
const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const AT_ONCE = 8;                     // GitHub allows 100 for one person; this leaves room for their other devices

/** Requests waiting their turn, a few at a time. Those of the group in `first` go before the others. */
export class Queue {
  constructor(limit = AT_ONCE) { this.limit = limit; this.first = ""; this.running = 0; this.jobs = []; }

  /** `now` puts it ahead of the others: the page is waiting for this one. */
  add(group, run, now = false) {
    return new Promise((done, fail) => { this.jobs[now ? "unshift" : "push"]({ group, run, done, fail }); this.next(); });
  }

  next() {
    while (this.running < this.limit && this.jobs.length) {
      const at = this.jobs.findIndex((j) => j.group === this.first);
      const [job] = this.jobs.splice(Math.max(at, 0), 1);
      this.running++;
      job.run().then(job.done, job.fail).finally(() => { this.running--; this.next(); });
    }
  }

  clear() { this.jobs = []; }
}

/** GitHub said something that asking again won't change: the token, a permission, too many requests, not there. */
const final = (e) => e.status >= 400 && e.status < 500;

export class GitHub {
  constructor(token, { fetchImpl = (...a) => fetch(...a), blobCache = new Map() } = {}) {
    this.token = token;
    this.fetch = fetchImpl;
    this.blobs = blobCache;            // sha -> text; a blob never changes, so it never goes stale
    this.queue = new Queue();
    this.expires = null;               // the token's expiry, when GitHub tells us
    this.rate = null;
  }

  async request(path, { method = "GET", body, allow404 = false } = {}) {
    const res = await this.fetch(API + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const exp = res.headers.get("github-authentication-token-expiration");
    if (exp) this.expires = new Date(exp.replace(" UTC", "Z").replace(" ", "T"));
    const left = res.headers.get("x-ratelimit-remaining");
    if (left) this.rate = Number(left);
    if (allow404 && res.status === 404) return null;
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).message || msg; } catch { /* not JSON */ }
      throw new GitHubError(res.status, msg);
    }
    return res.status === 204 ? null : res.json();
  }

  async user() { return this.request("/user"); }

  /** Every repo the token can read, newest push first. */
  async repos() {
    const out = [];
    for (let page = 1; page < 20; page++) {
      const batch = await this.request(`/user/repos?per_page=100&page=${page}&sort=pushed`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  /** Open pull requests, most recently changed first, up to 100. Needs "Pull requests: read" on private repos. */
  async pulls(owner, repo) {
    return this.request(`/repos/${owner}/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100`);
  }

  /** Whole tree of a branch: [{path, sha, type}]. */
  async tree(owner, repo, branch) {
    const t = await this.request(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { allow404: true });
    return t ? t.tree : [];
  }

  /** A file's text by its SHA, in turn with the others that are asked for. One that fails is tried once more. */
  async blob(owner, repo, sha, { now = false } = {}) {
    if (this.blobs.has(sha)) return this.blobs.get(sha);
    return this.queue.add(`${owner}/${repo}`, async () => {
      if (this.blobs.has(sha)) return this.blobs.get(sha);
      const ask = () => this.request(`/repos/${owner}/${repo}/git/blobs/${sha}`);
      const b = await ask().catch((e) => { if (final(e)) throw e; return ask(); });
      const text = b64decode(b.content);
      this.blobs.set(sha, text);
      return text;
    }, now);
  }

  /** Ask for nothing more, and keep nothing more: the token is being replaced or forgotten. */
  stop() { this.queue.clear(); this.blobs = new Map(); }

  /** {text, sha} of a file on a branch, or null when it is missing. */
  async file(owner, repo, path, branch) {
    const f = await this.request(`/repos/${owner}/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, { allow404: true });
    if (!f) return null;
    return { text: b64decode(f.content), sha: f.sha, bom: atob(f.content.slice(0, 4)) === "\u00ef\u00bb\u00bf" };
  }

  /** How many commits a branch has that `base` doesn't, or null when it is gone. Its second page leaves out the files. */
  async ahead(owner, repo, base, branch) {
    const c = await this.request(`/repos/${owner}/${repo}/compare/${encodePath(base)}...${encodePath(branch)}?per_page=1&page=2`, { allow404: true });
    return c ? c.ahead_by : null;
  }

  /** Was the branch, as it stands now, the head of a merged pull request (squashed, then)? */
  async squashed(owner, repo, branch) {
    const pulls = await this.request(`/repos/${owner}/${repo}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=20`);
    const merged = pulls.filter((p) => p.merged_at);
    if (!merged.length) return false;
    const ref = await this.request(`/repos/${owner}/${repo}/git/ref/heads/${encodePath(branch)}`, { allow404: true });
    return Boolean(ref) && merged.some((p) => p.head.sha === ref.object.sha);
  }

  async put(owner, repo, path, branch, text, sha, message) {
    const r = await this.request(`/repos/${owner}/${repo}/contents/${encodePath(path)}`, {
      method: "PUT",
      body: { message, content: b64encode(text), branch, ...(sha ? { sha } : {}) },
    });
    this.blobs.set(r.content.sha, text.replace(/^\ufeff/, ""));
    return r.content.sha;
  }

  /**
   * Delete files, all of them in one commit on `branch`, or none. `which(files)` is given every file there is on it now, [{path, sha, type}],
   * and says which ones go; it throws when they may not. If someone wrote first, look again and try once more; then give up.
   */
  async remove(owner, repo, branch, which, message) {
    const at = `/repos/${owner}/${repo}/git`;
    for (let attempt = 0; ; attempt++) {
      const head = (await this.request(`${at}/ref/heads/${encodePath(branch)}`)).object.sha;
      const commit = await this.request(`${at}/commits/${head}`);
      const all = await this.request(`${at}/trees/${commit.tree.sha}?recursive=1`);
      if (all.truncated) throw new Error("the project's files can't all be read");
      const paths = which(all.tree);
      const tree = await this.request(`${at}/trees`, { method: "POST", body: { base_tree: commit.tree.sha, tree: paths.map((path) => ({ path, mode: "100644", type: "blob", sha: null })) } });
      const made = await this.request(`${at}/commits`, { method: "POST", body: { message, tree: tree.sha, parents: [head] } });
      try {
        return await this.request(`${at}/refs/heads/${encodePath(branch)}`, { method: "PATCH", body: { sha: made.sha, force: false } });
      } catch (e) {
        if (attempt || !(e.status === 409 || e.status === 422)) throw e;
      }
    }
  }

  /**
   * Change one file: read it, apply change(text) -> text, write it with the SHA just read.
   * `message` may be a function, for one that depends on what was changed. If someone wrote first (409), read again and retry once; then give up.
   */
  async update(owner, repo, path, branch, change, message) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cur = await this.file(owner, repo, path, branch);
      const next = change(cur ? cur.text : null);
      if (cur && next === cur.text) return cur.sha;
      try {
        return await this.put(owner, repo, path, branch, (cur && cur.bom ? "\ufeff" : "") + next, cur && cur.sha, typeof message === "function" ? message() : message);
      } catch (e) {
        if (attempt === 0 && (e.status === 409 || e.status === 422)) continue;
        throw e;
      }
    }
    throw new GitHubError(409, "someone else changed it at the same moment");
  }
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

export { b64decode, b64encode };
