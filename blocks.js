/**
 * blocks.js — helpers for Editor.js note content
 * (plain text → blocks for migration, blocks → text/Markdown for search, previews and export)
 */
(function () {
  "use strict";

  const parser = new DOMParser();

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /** Inline HTML from Editor.js → plain text. DOMParser never runs scripts or handlers. */
  function htmlToText(html) {
    if (!html) return "";
    if (!/[<&]/.test(html)) return html;
    return parser.parseFromString(String(html), "text/html").body.textContent || "";
  }

  /** Inline HTML → Markdown (bold, italic, code, links); everything else becomes text. */
  function htmlToMd(html) {
    if (!html) return "";
    const body = parser.parseFromString(String(html), "text/html").body;
    const walk = (node) => {
      let out = "";
      node.childNodes.forEach((n) => {
        if (n.nodeType === 3) { out += n.textContent; return; }
        if (n.nodeType !== 1) return;
        const inner = walk(n);
        const tag = n.tagName.toLowerCase();
        if (tag === "b" || tag === "strong") out += inner.trim() ? `**${inner}**` : inner;
        else if (tag === "i" || tag === "em") out += inner.trim() ? `*${inner}*` : inner;
        else if (tag === "code") out += "`" + inner + "`";
        else if (tag === "a") out += `[${inner}](${n.getAttribute("href") || ""})`;
        else if (tag === "br") out += "\n";
        else out += inner;
      });
      return out;
    };
    return walk(body);
  }

  const emptyDoc = () => ({ time: Date.now(), blocks: [], version: "2.31.7" });

  /** Old plain-text body → Editor.js blocks. Recognises "- " bullets, "1. " numbers and "[ ] " checkboxes. */
  function textToBlocks(text) {
    const doc = emptyDoc();
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    let list = null;
    const flush = () => { if (list) { doc.blocks.push({ type: "list", data: list }); list = null; } };
    const pushItem = (style, content, checked) => {
      if (!list || list.style !== style) { flush(); list = { style, meta: style === "ordered" ? { counterType: "numeric" } : {}, items: [] }; }
      list.items.push({ content: escapeHtml(content), meta: style === "checklist" ? { checked: !!checked } : {}, items: [] });
    };
    let para = [];
    const flushPara = () => {
      if (para.length) doc.blocks.push({ type: "paragraph", data: { text: para.map(escapeHtml).join("<br>") } });
      para = [];
    };
    lines.forEach((raw) => {
      const line = raw.replace(/\s+$/, "");
      let m;
      if ((m = line.match(/^\s*(?:[-*•]\s+)?\[( |x|X)\]\s+(.*)$/))) { flushPara(); pushItem("checklist", m[2], m[1] !== " "); }
      else if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) { flushPara(); pushItem("unordered", m[1]); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { flushPara(); pushItem("ordered", m[1]); }
      else if (!line.trim()) { flush(); flushPara(); }
      else { flush(); para.push(line); }
    });
    flush();
    flushPara();
    return doc;
  }

  function walkItems(items, fn, depth = 0) {
    (items || []).forEach((it) => {
      fn(it, depth);
      walkItems(it.items, fn, depth + 1);
    });
  }

  /** Plain text of a whole note (for search, previews, word count). */
  function toText(doc) {
    const out = [];
    ((doc && doc.blocks) || []).forEach((b) => {
      const d = b.data || {};
      if (b.type === "list") walkItems(d.items, (it) => out.push(htmlToText(it.content)));
      else if (b.type === "image") { if (d.caption) out.push(d.caption); }
      else if (typeof d.text === "string") out.push(htmlToText(d.text));
    });
    return out.join("\n");
  }

  /** Plain text with structure (bullets, checkboxes) for .txt export and sharing. */
  function toPlain(doc) {
    const out = [];
    ((doc && doc.blocks) || []).forEach((b) => {
      const d = b.data || {};
      if (b.type === "list") {
        const lines = [];
        const walk = (items, depth) => items.forEach((it, i) => {
          const mark = d.style === "ordered" ? `${i + 1}.` : d.style === "checklist" ? (it.meta && it.meta.checked ? "[x]" : "[ ]") : "•";
          lines.push(`${"   ".repeat(depth)}${mark} ${htmlToText(it.content)}`);
          walk(it.items || [], depth + 1);
        });
        walk(d.items || [], 0);
        out.push(lines.join("\n"));
      } else if (b.type === "image") out.push(`[Image${d.caption ? ": " + d.caption : ""}]`);
      else if (b.type === "drawing") out.push("[Drawing]");
      else if (typeof d.text === "string") out.push(htmlToText(d.text));
    });
    return out.join("\n\n");
  }

  /** Counts of images and drawings, for card badges. */
  function mediaStats(doc) {
    let images = 0;
    let drawings = 0;
    ((doc && doc.blocks) || []).forEach((b) => {
      if (b.type === "image" && b.data && b.data.att) images += 1;
      if (b.type === "drawing") drawings += 1;
    });
    return { images, drawings };
  }

  function attachmentIds(doc) {
    return ((doc && doc.blocks) || []).filter((b) => b.type === "image" && b.data && b.data.att).map((b) => b.data.att);
  }

  // ----- Safe HTML for printing -------------------------------------------------

  const ALLOWED = new Set(["b", "strong", "i", "em", "u", "s", "code", "mark", "br", "a"]);
  function cleanInline(html) {
    const body = parser.parseFromString(String(html || ""), "text/html").body;
    const walk = (node) => {
      let out = "";
      node.childNodes.forEach((n) => {
        if (n.nodeType === 3) { out += escapeHtml(n.textContent); return; }
        if (n.nodeType !== 1) return;
        const tag = n.tagName.toLowerCase();
        const inner = walk(n);
        if (!ALLOWED.has(tag)) { out += inner; return; }
        if (tag === "br") { out += "<br>"; return; }
        if (tag === "a") {
          const href = n.getAttribute("href") || "";
          out += /^(https?:|mailto:)/i.test(href) ? `<a href="${escapeHtml(href)}">${inner}</a>` : inner;
          return;
        }
        out += `<${tag}>${inner}</${tag}>`;
      });
      return out;
    };
    return walk(body);
  }

  /** Whole note as safe HTML. opts.images: { attId: url }, opts.ink: colour for drawings. */
  function toHTML(doc, opts = {}) {
    const out = [];
    ((doc && doc.blocks) || []).forEach((b) => {
      const d = b.data || {};
      if (b.type === "header") {
        const lv = Math.min(4, Math.max(1, d.level || 2)) + 1;
        out.push(`<h${lv}>${cleanInline(d.text)}</h${lv}>`);
      } else if (b.type === "list") {
        const tag = d.style === "ordered" ? "ol" : "ul";
        const walk = (items) => `<${tag}${d.style === "checklist" ? ' class="checklist"' : ""}>` + items.map((it) => {
          const box = d.style === "checklist" ? `<span class="cb">${it.meta && it.meta.checked ? "☑" : "☐"}</span> ` : "";
          return `<li>${box}${cleanInline(it.content)}${it.items && it.items.length ? walk(it.items) : ""}</li>`;
        }).join("") + `</${tag}>`;
        out.push(walk(d.items || []));
      } else if (b.type === "image") {
        const src = opts.images && opts.images[d.att];
        out.push(src ? `<figure><img src="${escapeHtml(src)}" alt="">${d.caption ? `<figcaption>${escapeHtml(d.caption)}</figcaption>` : ""}</figure>` : "<p>[Image]</p>");
      } else if (b.type === "drawing") {
        out.push(`<figure class="drawing">${window.SSDrawing ? window.SSDrawing.toSVG(d, opts.ink || "#111") : ""}</figure>`);
      } else if (typeof d.text === "string") {
        out.push(`<p>${cleanInline(d.text)}</p>`);
      }
    });
    return out.join("\n");
  }

  function toMarkdown(doc, opts = {}) {
    const out = [];
    ((doc && doc.blocks) || []).forEach((b) => {
      const d = b.data || {};
      if (b.type === "header") out.push("#".repeat(Math.min(6, d.level || 2)) + " " + htmlToMd(d.text));
      else if (b.type === "list") {
        const lines = [];
        const walk = (items, depth) => items.forEach((it, i) => {
          const pad = "  ".repeat(depth);
          const mark = d.style === "ordered" ? `${i + 1}.` : d.style === "checklist" ? (it.meta && it.meta.checked ? "- [x]" : "- [ ]") : "-";
          lines.push(`${pad}${mark} ${htmlToMd(it.content)}`);
          walk(it.items || [], depth + 1);
        });
        walk(d.items || [], 0);
        out.push(lines.join("\n"));
      } else if (b.type === "image") {
        const src = opts.images && opts.images[d.att];
        out.push(src ? `![${(d.caption || "image").replace(/[\[\]]/g, "")}](${src})` : `[Image${d.caption ? ": " + d.caption : ""}]`);
      } else if (b.type === "drawing") out.push("[Drawing]");
      else if (typeof d.text === "string") out.push(htmlToMd(d.text));
    });
    return out.join("\n\n");
  }

  /** { done, total } across all checklist items, or null when the note has none. */
  function checklistStats(doc) {
    let done = 0;
    let total = 0;
    ((doc && doc.blocks) || []).forEach((b) => {
      if (b.type === "list" && b.data && b.data.style === "checklist") {
        walkItems(b.data.items, (it) => { total += 1; if (it.meta && it.meta.checked) done += 1; });
      }
    });
    return total ? { done, total } : null;
  }

  window.SSBlocks = { escapeHtml, htmlToText, textToBlocks, toText, toPlain, toMarkdown, toHTML, checklistStats, mediaStats, attachmentIds, emptyDoc };
})();
