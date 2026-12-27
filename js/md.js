// A small, safe markdown renderer for OpenSpec files: builds DOM nodes, never parses HTML.
function inline(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("`")) {
      const c = document.createElement("code"); c.textContent = tok.slice(1, -1); parent.append(c);
    } else if (tok.startsWith("**")) {
      const b = document.createElement("strong"); b.textContent = tok.slice(2, -2); parent.append(b);
    } else {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (/^https:\/\//.test(lm[2])) {
        const a = document.createElement("a");
        a.textContent = lm[1]; a.href = lm[2]; a.rel = "noopener noreferrer"; a.target = "_blank";
        parent.append(a);
      } else parent.append(lm[1]);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

/** `boxes`: a Map of line number -> element, put in place of the drawn box there. Its text goes in its label. */
export function renderMarkdown(text, boxes = new Map()) {
  const root = document.createElement("div");
  root.className = "md";
  const lines = (text || "").replace(/^\ufeff/, "").replace(/\r\n/g, "\n").split("\n");
  let list = null, para = null, code = null;
  const close = () => { list = null; para = null; };
  let words = null;                        // where the words of the last list item go
  for (const [n, ln] of lines.entries()) {
    if (code) {
      if (/^```/.test(ln)) { code = null; continue; }
      code.textContent += (code.textContent ? "\n" : "") + ln;
      continue;
    }
    if (/^```/.test(ln)) {
      close();
      const pre = document.createElement("pre"); code = document.createElement("code");
      pre.append(code); root.append(pre); continue;
    }
    const h = ln.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      close();
      const el = document.createElement(`h${Math.min(h[1].length + 1, 5)}`);
      inline(el, h[2]); root.append(el); continue;
    }
    const li = ln.match(/^\s*(?:[-*]|\d+\.)\s+(?:\[([ xX])\]\s+)?(.*)$/);
    if (li) {
      para = null;
      if (!list) { list = document.createElement("ul"); root.append(list); }
      const item = document.createElement("li");
      words = item;
      if (boxes.has(n)) {
        words = document.createElement("label");
        item.className = "task";
        words.append(boxes.get(n), document.createElement("span"));
        item.append(words);
        words = words.lastChild;
      } else if (li[1] !== undefined) {
        const box = document.createElement("span");
        box.className = "box"; box.textContent = li[1] !== " " ? "\u2611 " : "\u2610 ";
        item.append(box);
      }
      inline(words, li[2]); list.append(item); continue;
    }
    if (!ln.trim()) { close(); continue; }
    if (list && /^\s{2,}\S/.test(ln)) { inline(words, " " + ln.trim()); continue; }
    list = null;
    if (!para) { para = document.createElement("p"); root.append(para); } else para.append(" ");
    inline(para, ln.trim());
  }
  return root;
}
