// The addresses in a ticket's text, as links. Text stays text: nodes are made here, never HTML.

/** The apps that a link to a Claude page names on Android, by their package names. */
const APP = "com.anthropic.claude", CHROME = "com.android.chrome";

const LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()<>"]|\([^\s()<>"]*\))+)\)|https?:\/\/[^\s<>"`\u201c\u201d]+/gi;

/** A plain address as it is written in a sentence: without the full stop, quote or bracket that comes after it. */
function trimmed(raw) {
  for (;;) {
    const cut = raw.replace(/[.,;:!?'\u2019*\u2026]+$/, "");
    const [open, close] = { ")": ["(", ")"], "]": ["[", "]"], "}": ["{", "}"] }[cut.at(-1)] || [];
    if (!close || cut.split(open).length >= cut.split(close).length) return cut;       // it is part of the address
    raw = cut.slice(0, -1);
  }
}

/** The text in parts: a string, or {words, url} for an address. */
export function findLinks(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(LINK_RE)) {
    const url = m[2] || trimmed(m[0]);
    if (!URL.canParse(url)) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ words: m[1] || url, url });
    last = m.index + (m[2] ? m[0].length : url.length);
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Chrome's link to an app on Android, with the web page for when that app doesn't open it. Android splits it at the
 *  last #, so the address keeps its own. */
const intent = (url, app) => `intent://${url.host}${url.pathname}${url.search}${url.hash}#Intent;scheme=https;package=${app};S.browser_fallback_url=${encodeURIComponent(url.href)};end`;

/** Where a link goes on this device: {href, chrome}. `chrome` is there when the link asks for the Claude app: some
 *  things on a page work only in the browser. */
export function targets(address, agent = navigator.userAgent) {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.host !== "claude.ai" || !/Android.*Chrome\//.test(agent)) return { href: url.href, chrome: "" };
  return { href: intent(url, APP), chrome: intent(url, CHROME) };
}

function anchor(words, href, title) {
  const a = document.createElement("a");
  a.textContent = words; a.href = href; a.className = "link"; a.draggable = false;
  if (title) a.title = title;
  if (!href.startsWith("intent:")) { a.target = "_blank"; a.rel = "noopener noreferrer"; }       // an app opens over the board
  return a;
}

/** The text as nodes, with its addresses as links. */
export function linked(text) {
  return findLinks(text || "").flatMap((x) => {
    if (typeof x === "string") return [x];
    const { href, chrome } = targets(x.url);
    const a = anchor(x.words, href, x.words === x.url ? "" : x.url);
    return chrome ? [a, " (", anchor("In Chrome", chrome), ")"] : [a];
  });
}
