"use strict";
// Persistencia en disco de QBIT Browser: configuración, historial, favoritos,
// permisos, sesión y lista de descargas. Cada archivo se guarda de forma atómica
// (archivo temporal + rename) y con escritura diferida para no bloquear la UI.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

class JsonFile {
  constructor(file, defaults, { delay = 400, normalize = v => v } = {}) {
    this.file = file;
    this.delay = delay;
    this.normalize = normalize;
    this.timer = null;
    this.data = this.normalize(this.read(defaults));
  }
  read(defaults) {
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw);
      return parsed;
    } catch (error) {
      if (error && error.code !== "ENOENT") {
        // Archivo dañado: se conserva una copia para no perder datos y se arranca con valores por defecto.
        try { fs.copyFileSync(this.file, this.file + ".corrupto-" + Date.now()); } catch {}
      }
      return typeof defaults === "function" ? defaults() : JSON.parse(JSON.stringify(defaults));
    }
  }
  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delay);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = this.file + ".tmp";
      fs.writeFileSync(temp, JSON.stringify(this.data, null, 1), "utf8");
      fs.renameSync(temp, this.file);
    } catch (error) {
      console.warn("[QBIT Browser] No se pudo guardar", path.basename(this.file) + ":", error?.message || error);
    }
  }
}

const DEFAULT_SHORTCUTS = [
  { title: "Google", url: "https://www.google.com/" },
  { title: "YouTube", url: "https://www.youtube.com/" },
  { title: "ChatGPT", url: "https://chatgpt.com/" },
  { title: "Claude", url: "https://claude.ai/" },
  { title: "Gmail", url: "https://mail.google.com/" },
  { title: "Drive", url: "https://drive.google.com/" },
  { title: "GitHub", url: "https://github.com/" },
  { title: "Wikipedia", url: "https://es.wikipedia.org/" }
];

const DEFAULT_SETTINGS = Object.freeze({
  searchEngine: "google",
  searchSuggestions: true,
  startup: "newtab", // newtab | continue | urls
  startupUrls: [],
  showHomeButton: true,
  homePage: "newtab", // newtab | custom
  homeUrl: "",
  showBookmarksBar: true,
  defaultZoom: 1,
  downloadDir: "",
  askDownloadLocation: false,
  openDownloadsBubble: true,
  historyEnabled: true,
  doNotTrack: false,
  spellcheck: true,
  spellcheckLanguages: ["es", "en-US"],
  translateTarget: "es",
  shortcuts: DEFAULT_SHORTCUTS,
  windowBounds: null,
  migratedLegacy: false
});

function normalizeSettings(value) {
  const out = { ...DEFAULT_SETTINGS, ...(value && typeof value === "object" ? value : {}) };
  if (!["newtab", "continue", "urls"].includes(out.startup)) out.startup = "newtab";
  if (!Array.isArray(out.startupUrls)) out.startupUrls = [];
  out.startupUrls = out.startupUrls.filter(x => typeof x === "string").slice(0, 20);
  if (!Array.isArray(out.shortcuts)) out.shortcuts = DEFAULT_SHORTCUTS;
  out.shortcuts = out.shortcuts.filter(x => x && typeof x.url === "string" && typeof x.title === "string").slice(0, 24);
  const zoom = Number(out.defaultZoom);
  out.defaultZoom = Number.isFinite(zoom) ? Math.min(3, Math.max(0.25, zoom)) : 1;
  if (!["newtab", "custom"].includes(out.homePage)) out.homePage = "newtab";
  if (!Array.isArray(out.spellcheckLanguages)) out.spellcheckLanguages = ["es", "en-US"];
  return out;
}

const newId = () => crypto.randomUUID();

// ── Historial ───────────────────────────────────────────────────────────────
class History extends EventEmitter {
  constructor(file) {
    super();
    this.store = new JsonFile(file, { visits: [] }, { normalize: v => ({ visits: Array.isArray(v?.visits) ? v.visits.filter(x => x && typeof x.url === "string") : [] }) });
    this.max = 20000;
  }
  get visits() { return this.store.data.visits; }
  add({ url, title, time = Date.now(), transition = "link" }) {
    const visits = this.visits;
    const last = visits[visits.length - 1];
    // Evita entradas duplicadas por recargas o redirecciones inmediatas.
    if (last && last.url === url && time - last.time < 3000) {
      if (title) last.title = title;
      this.store.save();
      this.emit("changed");
      return last;
    }
    const entry = { id: newId(), url, title: title || "", time, transition };
    visits.push(entry);
    if (visits.length > this.max) visits.splice(0, visits.length - this.max);
    this.store.save();
    this.emit("changed");
    return entry;
  }
  updateTitle(url, title) {
    if (!title) return;
    for (let i = this.visits.length - 1, n = 0; i >= 0 && n < 30; i--, n++) {
      if (this.visits[i].url === url) {
        if (this.visits[i].title !== title) { this.visits[i].title = title; this.store.save(); this.emit("changed"); }
        return;
      }
    }
  }
  query({ text = "", limit = 200, before = Infinity } = {}) {
    const q = String(text || "").toLowerCase().trim();
    const out = [];
    for (let i = this.visits.length - 1; i >= 0 && out.length < limit; i--) {
      const v = this.visits[i];
      if (v.time >= before) continue;
      if (q && !(v.url.toLowerCase().includes(q) || String(v.title || "").toLowerCase().includes(q))) continue;
      out.push(v);
    }
    return out;
  }
  /** URLs agrupadas con puntuación por frecuencia y recencia (para sugerencias). */
  topMatches(text, limit = 6) {
    const q = String(text || "").toLowerCase().trim();
    if (!q) return [];
    const now = Date.now();
    const map = new Map();
    for (let i = this.visits.length - 1, n = 0; i >= 0 && n < 8000; i--, n++) {
      const v = this.visits[i];
      const urlLower = v.url.toLowerCase();
      const titleLower = String(v.title || "").toLowerCase();
      const stripped = urlLower.replace(/^https?:\/\/(www\.)?/, "");
      if (!(stripped.includes(q) || titleLower.includes(q))) continue;
      const ageDays = (now - v.time) / 86400000;
      const weight = ageDays < 1 ? 4 : ageDays < 4 ? 3 : ageDays < 14 ? 2 : ageDays < 90 ? 1 : 0.3;
      const prev = map.get(v.url);
      if (prev) { prev.score += weight; prev.count++; if (!prev.title && v.title) prev.title = v.title; }
      else map.set(v.url, { url: v.url, title: v.title || "", score: weight + (stripped.startsWith(q) ? 6 : 0), count: 1, prefix: stripped.startsWith(q) });
    }
    return [...map.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }
  remove(ids) {
    const set = new Set(ids);
    const before = this.visits.length;
    this.store.data.visits = this.visits.filter(v => !set.has(v.id));
    if (this.visits.length !== before) { this.store.save(); this.emit("changed"); }
  }
  removeUrl(url) {
    const before = this.visits.length;
    this.store.data.visits = this.visits.filter(v => v.url !== url);
    if (this.visits.length !== before) { this.store.save(); this.emit("changed"); }
  }
  clear(since = 0) {
    this.store.data.visits = since > 0 ? this.visits.filter(v => v.time < since) : [];
    this.store.save();
    this.emit("changed");
  }
  flush() { this.store.flush(); }
}

// ── Favoritos ───────────────────────────────────────────────────────────────
function emptyBookmarks() {
  return { roots: { bar: { id: "bar", type: "folder", title: "Barra de favoritos", children: [] }, other: { id: "other", type: "folder", title: "Otros favoritos", children: [] } } };
}
function normalizeNode(node) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "folder") {
    return { id: String(node.id || newId()), type: "folder", title: String(node.title || "Carpeta").slice(0, 200), dateAdded: Number(node.dateAdded) || Date.now(), children: (Array.isArray(node.children) ? node.children : []).map(normalizeNode).filter(Boolean) };
  }
  if (typeof node.url !== "string" || !node.url) return null;
  return { id: String(node.id || newId()), type: "url", title: String(node.title || node.url).slice(0, 500), url: node.url.slice(0, 8000), dateAdded: Number(node.dateAdded) || Date.now() };
}
function normalizeBookmarks(value) {
  const base = emptyBookmarks();
  if (value?.roots) {
    for (const key of ["bar", "other"]) {
      const node = normalizeNode({ ...(value.roots[key] || {}), type: "folder" });
      if (node) { node.id = key; node.title = base.roots[key].title; base.roots[key] = node; }
    }
  }
  return base;
}

class Bookmarks extends EventEmitter {
  constructor(file) {
    super();
    this.store = new JsonFile(file, emptyBookmarks, { normalize: normalizeBookmarks });
  }
  get roots() { return this.store.data.roots; }
  changed() { this.store.save(); this.emit("changed"); }
  *walk(node = null, parents = []) {
    const nodes = node ? [node] : [this.roots.bar, this.roots.other];
    for (const n of nodes) {
      yield { node: n, parents };
      if (n.type === "folder") for (const child of n.children) yield* this.walk(child, [...parents, n]);
    }
  }
  find(id) {
    for (const { node, parents } of this.walk()) if (node.id === id) return { node, parent: parents[parents.length - 1] || null };
    return null;
  }
  findByUrl(url) {
    for (const { node } of this.walk()) if (node.type === "url" && node.url === url) return node;
    return null;
  }
  all() {
    const out = [];
    for (const { node, parents } of this.walk()) if (node.type === "url") out.push({ ...node, path: parents.map(p => p.title).join(" / ") });
    return out;
  }
  folders() {
    const out = [];
    for (const { node, parents } of this.walk()) if (node.type === "folder") out.push({ id: node.id, title: node.title, depth: parents.length, path: [...parents.map(p => p.title), node.title].join(" / ") });
    return out;
  }
  add({ parentId = "bar", title, url, index }) {
    const parent = this.find(parentId)?.node;
    if (!parent || parent.type !== "folder") throw new Error("La carpeta de destino no existe.");
    const node = normalizeNode({ type: "url", title, url });
    if (!node) throw new Error("El favorito necesita una dirección válida.");
    if (Number.isInteger(index) && index >= 0 && index <= parent.children.length) parent.children.splice(index, 0, node);
    else parent.children.push(node);
    this.changed();
    return node;
  }
  addFolder({ parentId = "bar", title = "Carpeta nueva" }) {
    const parent = this.find(parentId)?.node;
    if (!parent || parent.type !== "folder") throw new Error("La carpeta de destino no existe.");
    const node = normalizeNode({ type: "folder", title: String(title || "Carpeta nueva").trim() || "Carpeta nueva", children: [] });
    parent.children.push(node);
    this.changed();
    return node;
  }
  update(id, { title, url }) {
    const found = this.find(id);
    if (!found || ["bar", "other"].includes(id)) throw new Error("No se encontró el favorito.");
    if (typeof title === "string") found.node.title = title.trim().slice(0, 500) || found.node.title;
    if (found.node.type === "url" && typeof url === "string" && url.trim()) found.node.url = url.trim().slice(0, 8000);
    this.changed();
    return found.node;
  }
  move(id, parentId, index) {
    if (["bar", "other"].includes(id)) throw new Error("No se puede mover esta carpeta.");
    const found = this.find(id);
    const target = this.find(parentId)?.node;
    if (!found || !target || target.type !== "folder") throw new Error("No se pudo mover el favorito.");
    // No se puede mover una carpeta dentro de sí misma.
    for (const { node } of this.walk(found.node)) if (node.id === target.id) throw new Error("No se puede mover una carpeta dentro de sí misma.");
    const from = found.parent.children;
    const fromIndex = from.indexOf(found.node);
    from.splice(fromIndex, 1);
    let to = Number.isInteger(index) ? Math.max(0, Math.min(index, target.children.length)) : target.children.length;
    if (from === target.children && fromIndex < to) to--;
    target.children.splice(Math.max(0, to), 0, found.node);
    this.changed();
  }
  remove(id) {
    if (["bar", "other"].includes(id)) throw new Error("No se puede eliminar esta carpeta.");
    const found = this.find(id);
    if (!found) return false;
    found.parent.children.splice(found.parent.children.indexOf(found.node), 1);
    this.changed();
    return true;
  }
  removeUrl(url) {
    let removed = false;
    for (const { node, parents } of [...this.walk()]) {
      if (node.type === "url" && node.url === url) {
        const parent = parents[parents.length - 1];
        const i = parent.children.indexOf(node);
        if (i >= 0) { parent.children.splice(i, 1); removed = true; }
      }
    }
    if (removed) this.changed();
    return removed;
  }
  importTree(folderTitle, nodes) {
    const folder = normalizeNode({ type: "folder", title: folderTitle, children: nodes });
    if (!folder || !folder.children.length) return 0;
    this.roots.other.children.push(folder);
    this.changed();
    let count = 0;
    for (const { node } of this.walk(folder)) if (node.type === "url") count++;
    return count;
  }
  flush() { this.store.flush(); }
}

// ── Conversión HTML (formato Netscape, compatible con Chrome, Edge y Firefox) ──
function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
function bookmarksToHtml(roots) {
  const lines = ["<!DOCTYPE NETSCAPE-Bookmark-file-1>", "<!-- Exportado por QBIT Browser -->", '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">', "<TITLE>Bookmarks</TITLE>", "<H1>Bookmarks</H1>", "<DL><p>"];
  const write = (node, depth) => {
    const pad = "    ".repeat(depth);
    const added = Math.floor((node.dateAdded || Date.now()) / 1000);
    if (node.type === "folder") {
      const extra = node.id === "bar" ? ' PERSONAL_TOOLBAR_FOLDER="true"' : "";
      lines.push(`${pad}<DT><H3 ADD_DATE="${added}"${extra}>${escapeHtml(node.title)}</H3>`, `${pad}<DL><p>`);
      for (const child of node.children) write(child, depth + 1);
      lines.push(`${pad}</DL><p>`);
    } else lines.push(`${pad}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${added}">${escapeHtml(node.title)}</A>`);
  };
  write(roots.bar, 1);
  for (const child of roots.other.children) write(child, 1);
  lines.push("</DL><p>");
  return lines.join("\n");
}
function htmlToBookmarks(html) {
  const decode = s => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const root = { type: "folder", title: "Importados", children: [] };
  const stack = [root];
  let pendingFolder = null;
  const tokenRe = /<DT>\s*<H3[^>]*>([\s\S]*?)<\/H3>|<DT>\s*<A\s+([^>]*)>([\s\S]*?)<\/A>|<DL>|<\/DL>/gi;
  let m;
  while ((m = tokenRe.exec(html))) {
    if (m[1] !== undefined) {
      pendingFolder = { type: "folder", title: decode(m[1].replace(/<[^>]+>/g, "")).trim() || "Carpeta", children: [] };
      stack[stack.length - 1].children.push(pendingFolder);
    } else if (m[2] !== undefined) {
      const href = /HREF="([^"]*)"/i.exec(m[2]);
      if (href && /^(https?|file|ftp):/i.test(decode(href[1]))) stack[stack.length - 1].children.push({ type: "url", url: decode(href[1]), title: decode(m[3].replace(/<[^>]+>/g, "")).trim() });
    } else if (/^<DL>/i.test(m[0])) {
      if (pendingFolder) { stack.push(pendingFolder); pendingFolder = null; }
      else if (stack.length === 1 && root.children.length === 0) { /* DL raíz */ }
    } else if (/^<\/DL>/i.test(m[0])) {
      if (stack.length > 1) stack.pop();
    }
  }
  return root.children;
}
/** Convierte el archivo "Bookmarks" (JSON) de Chrome/Edge/Brave. */
function chromiumBookmarksToNodes(json) {
  const convert = node => {
    if (!node) return null;
    if (node.type === "folder") return { type: "folder", title: node.name || "Carpeta", children: (node.children || []).map(convert).filter(Boolean) };
    if (node.type === "url" && /^(https?|file|ftp):/i.test(node.url || "")) return { type: "url", title: node.name || node.url, url: node.url };
    return null;
  };
  const roots = json?.roots || {};
  const out = [];
  if (roots.bookmark_bar) out.push({ ...convert(roots.bookmark_bar), title: "Barra de favoritos" });
  if (roots.other?.children?.length) out.push({ ...convert(roots.other), title: "Otros favoritos" });
  if (roots.synced?.children?.length) out.push({ ...convert(roots.synced), title: "Favoritos del móvil" });
  return out.filter(Boolean);
}

module.exports = {
  JsonFile,
  History,
  Bookmarks,
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
  normalizeSettings,
  bookmarksToHtml,
  htmlToBookmarks,
  chromiumBookmarksToNodes,
  newId
};
