// Addresses: which project, tab or ticket the part after # names. Old forms still open.
const NAME = "[A-Za-z0-9._-]+";
const PROJECT = new RegExp(`^#/p/(${NAME})/(${NAME})(?:/(.*))?$`);
const REVIEW = /^review\/([a-z-]+)$/;
const TICKET = /^t\/([a-z0-9-]+)$/;
const OLD_TICKET = /^#\/t\/([^/]+(?:\/[^/]+)?)\/([a-z0-9-]+)$/;

export const projectHash = (repo, tab = "tickets") => `#/p/${repo}/${tab}`;
export const reviewHash = (repo, stage = "") => projectHash(repo, stage ? `review/${stage}` : "review");
export const newHash = (repo) => projectHash(repo, "new");
export const ticketHash = (repo, name) => `#/p/${repo}/t/${name}`;

function decode(s) { try { return decodeURIComponent(s); } catch { return ""; } }

/**
 * {screen: "projects" | "week" | "settings"} or {screen: "project", repo, tab, ticket[, stage]}; `stage` is
 * the one column a review is for. `last` is the project
 * opened last on this device; an address with no project of its own goes there.
 */
export function parseRoute(hash, last = "") {
  hash = hash || "";
  if (hash.startsWith("#/settings")) return { screen: "settings" };
  if (hash.startsWith("#/projects")) return { screen: "projects" };
  if (hash.startsWith("#/week")) return { screen: "week" };
  let m = hash.match(PROJECT);
  if (m) {
    const repo = `${m[1]}/${m[2]}`;
    const t = (m[3] || "").match(TICKET);
    if (t) return { screen: "project", repo, tab: "tickets", ticket: t[1] };
    const v = (m[3] || "").match(REVIEW);
    if (v) return { screen: "project", repo, tab: "review", stage: v[1], ticket: "" };
    return { screen: "project", repo, tab: m[3] || "tickets", ticket: "" };
  }
  m = hash.match(OLD_TICKET);
  if (m) return { screen: "project", repo: decode(m[1]), tab: "tickets", ticket: m[2] };
  if (!last) return { screen: "projects" };
  return { screen: "project", repo: last, tab: hash.startsWith("#/review") ? "review" : "tickets", ticket: "" };
}

/** The address a route is written as, so old forms are replaced by today's. */
export function hashOf(r) {
  if (r.screen !== "project") return `#/${r.screen}`;
  if (r.tab === "review") return reviewHash(r.repo, r.stage);
  return r.ticket ? ticketHash(r.repo, r.ticket) : projectHash(r.repo, r.tab);
}
