"use strict";
// Normalización de direcciones, motores de búsqueda y páginas internas de QBIT Browser.

const SEARCH_ENGINES = Object.freeze({
  google: { id: "google", name: "Google", search: "https://www.google.com/search?q=%s", suggest: "https://suggestqueries.google.com/complete/search?client=firefox&hl=es&q=%s", home: "https://www.google.com/" },
  bing: { id: "bing", name: "Bing", search: "https://www.bing.com/search?q=%s", suggest: "https://api.bing.com/osjson.aspx?query=%s", home: "https://www.bing.com/" },
  duckduckgo: { id: "duckduckgo", name: "DuckDuckGo", search: "https://duckduckgo.com/?q=%s", suggest: "https://duckduckgo.com/ac/?type=list&q=%s", home: "https://duckduckgo.com/" },
  yahoo: { id: "yahoo", name: "Yahoo!", search: "https://search.yahoo.com/search?p=%s", suggest: "https://search.yahoo.com/sugg/os?command=%s&output=fxjson", home: "https://search.yahoo.com/" },
  ecosia: { id: "ecosia", name: "Ecosia", search: "https://www.ecosia.org/search?q=%s", suggest: "https://ac.ecosia.org/autocomplete?type=list&q=%s", home: "https://www.ecosia.org/" },
  brave: { id: "brave", name: "Brave Search", search: "https://search.brave.com/search?q=%s", suggest: "https://search.brave.com/api/suggest?q=%s", home: "https://search.brave.com/" }
});

// Páginas internas disponibles en qbit://<nombre>/
const INTERNAL_PAGES = Object.freeze({
  newtab: "Nueva pestaña",
  home: "Nueva pestaña",
  downloads: "Descargas",
  history: "Historial",
  bookmarks: "Favoritos",
  settings: "Configuración",
  extensions: "Extensiones",
  about: "Acerca de QBIT Browser",
  "browser-test": "Diagnóstico de QBIT Browser",
  error: "Error"
});

const NEW_TAB_URL = "qbit://newtab/";

// Esquemas que se abren con una aplicación externa (previa confirmación del usuario).
const EXTERNAL_SCHEMES = new Set([
  "mailto:", "tel:", "sms:", "callto:", "skype:", "zoommtg:", "zoomus:", "msteams:", "spotify:",
  "whatsapp:", "tg:", "slack:", "discord:", "steam:", "magnet:", "ms-settings:", "webcal:", "facetime:",
  "ms-word:", "ms-excel:", "ms-powerpoint:", "onenote:", "vscode:", "git:", "market:", "intent:"
]);

function engineFor(id) {
  return SEARCH_ENGINES[id] || SEARCH_ENGINES.google;
}

function searchUrl(text, engineId) {
  return engineFor(engineId).search.replace("%s", encodeURIComponent(String(text || "").trim()));
}

function parseUrl(raw) {
  try { return new URL(String(raw || "")); } catch { return null; }
}

function isInternalUrl(raw) {
  const url = parseUrl(raw);
  return !!url && url.protocol === "qbit:" && Object.prototype.hasOwnProperty.call(INTERNAL_PAGES, url.hostname);
}

function internalPageName(raw) {
  const url = parseUrl(raw);
  if (!url || url.protocol !== "qbit:") return null;
  const name = url.hostname === "home" ? "newtab" : url.hostname;
  return Object.prototype.hasOwnProperty.call(INTERNAL_PAGES, name) ? name : null;
}

function isNewTabUrl(raw) {
  return internalPageName(raw) === "newtab";
}

function isWebUrl(raw) {
  const url = parseUrl(raw);
  return !!url && (url.protocol === "http:" || url.protocol === "https:");
}

function isExternalScheme(raw) {
  const url = parseUrl(raw);
  return !!url && EXTERNAL_SCHEMES.has(url.protocol);
}

/**
 * ¿Puede una pestaña navegar (marco principal) a esta dirección?
 * isExtensionLoaded(id) permite abrir páginas de extensiones instaladas (opciones, etc.).
 */
function isAllowedTabUrl(raw, { isExtensionLoaded = () => false, allowFile = true } = {}) {
  const url = parseUrl(raw);
  if (!url) return false;
  switch (url.protocol) {
    case "http:":
    case "https:":
      return true;
    case "qbit:":
      return isInternalUrl(url.href);
    case "about:":
      return url.href === "about:blank";
    case "file:":
      return !!allowFile;
    case "view-source:": {
      const inner = url.href.slice("view-source:".length);
      return isWebUrl(inner) || isInternalUrl(inner);
    }
    case "chrome-extension:":
      return isExtensionLoaded(url.hostname);
    case "blob:":
    case "data:":
      // Solo permitido cuando lo inicia la propia página (Chromium aplica sus reglas).
      return true;
    default:
      return false;
  }
}

const QUICK_ALIASES = Object.freeze({
  "doc.new": "https://docs.new",
  "docs.new": "https://docs.new",
  "sheet.new": "https://sheets.new",
  "sheets.new": "https://sheets.new",
  "slide.new": "https://slides.new",
  "slides.new": "https://slides.new",
  "meet.new": "https://meet.new",
  "cal.new": "https://cal.new",
  "form.new": "https://forms.new"
});

/**
 * Convierte lo que escribe el usuario en una URL navegable.
 * Devuelve { url, kind } donde kind es "url" | "search" | "internal".
 */
function normalizeInput(raw, engineId = "google") {
  let value = String(raw || "").trim();
  if (!value) throw new Error("Escribí una dirección o una búsqueda.");
  const lower = value.toLowerCase();
  if (QUICK_ALIASES[lower]) return { url: QUICK_ALIASES[lower], kind: "url" };
  if (/^(chrome|edge|brave|about):\/\/?(newtab|new-tab-page)\/?$/i.test(value) || lower === "about:newtab") return { url: NEW_TAB_URL, kind: "internal" };
  const chromeAlias = value.match(/^(?:chrome|edge|brave):\/\/(downloads|history|bookmarks|settings|extensions)\/?/i);
  if (chromeAlias) return { url: "qbit://" + chromeAlias[1].toLowerCase() + "/", kind: "internal" };
  if (/^qbit:/i.test(value)) {
    const url = parseUrl(value);
    if (!url || !isInternalUrl(url.href)) throw new Error("Esa página interna de QBIT Browser no existe.");
    if (url.hostname === "home") return { url: NEW_TAB_URL, kind: "internal" };
    return { url: url.href, kind: "internal" };
  }
  if (lower === "about:blank") return { url: "about:blank", kind: "url" };
  if (/^view-source:/i.test(value)) {
    const inner = normalizeInput(value.slice(12), engineId);
    if (inner.kind === "search") throw new Error("view-source necesita una dirección web.");
    return { url: "view-source:" + inner.url, kind: "url" };
  }
  if (/^javascript:/i.test(value)) throw new Error("Por seguridad, QBIT Browser no ejecuta código escrito en la barra de direcciones.");
  if (/^file:\/\//i.test(value)) {
    const url = parseUrl(value);
    if (!url) throw new Error("La ruta de archivo no es válida.");
    return { url: url.href, kind: "url" };
  }
  // Ruta de Windows (C:\carpeta\archivo.pdf)
  if (/^[a-z]:[\\/]/i.test(value)) {
    return { url: "file:///" + value.replace(/\\/g, "/").split("/").map((part, i) => i === 0 ? part : encodeURIComponent(part)).join("/"), kind: "url" };
  }
  if (/^chrome-extension:\/\/[a-p]{32}\//i.test(value)) return { url: value, kind: "url" };
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^(https?):/i.test(value)) {
    const url = parseUrl(value);
    if (url && EXTERNAL_SCHEMES.has(url.protocol)) return { url: url.href, kind: "external" };
    // "localhost:3000" o "ejemplo.com:8080" se interpretan como direcciones más abajo.
    if (!/^[\w.-]+:\d+(?:[/?#]|$)/.test(value)) {
      if (url && !/\s/.test(value) && url.protocol !== "http:" && url.protocol !== "https:") throw new Error("QBIT Browser no puede abrir direcciones " + url.protocol.replace(":", "") + ":");
    }
  }
  const hasScheme = /^https?:\/\//i.test(value);
  const looksLocal = /^(localhost|127\.\d+\.\d+\.\d+|\[[0-9a-f:]+\]|0\.0\.0\.0)(:\d+)?([/?#]|$)/i.test(value);
  const looksIp = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#]|$)/.test(value);
  const looksDomain = !/\s/.test(value) && /^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)*\.[\p{L}]{2,63}\.?(:\d+)?([/?#].*)?$/u.test(value);
  const looksHostWithPort = !/\s/.test(value) && /^[\w-]+(\.[\w-]+)*:\d{2,5}([/?#].*)?$/.test(value);
  if (hasScheme || looksLocal || looksIp || looksDomain || looksHostWithPort) {
    if (!hasScheme) value = (looksLocal || looksIp ? "http://" : "https://") + value;
    const url = parseUrl(value);
    if (url && (url.protocol === "http:" || url.protocol === "https:") && url.hostname) return { url: url.href, kind: "url" };
  }
  return { url: searchUrl(value, engineId), kind: "search" };
}

function originOf(raw) {
  const url = parseUrl(raw);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
  return url.origin;
}

function hostOf(raw) {
  const url = parseUrl(raw);
  return url ? url.host : "";
}

/** Texto que se muestra en la barra de direcciones. */
function displayUrl(raw) {
  const value = String(raw || "");
  if (isNewTabUrl(value)) return "";
  return value;
}

function safeFileName(name, fallback = "descarga") {
  const clean = String(name || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 180);
  return clean && clean !== "." && clean !== ".." ? clean : fallback;
}

module.exports = {
  SEARCH_ENGINES,
  INTERNAL_PAGES,
  NEW_TAB_URL,
  EXTERNAL_SCHEMES,
  engineFor,
  searchUrl,
  parseUrl,
  isInternalUrl,
  internalPageName,
  isNewTabUrl,
  isWebUrl,
  isExternalScheme,
  isAllowedTabUrl,
  normalizeInput,
  originOf,
  hostOf,
  displayUrl,
  safeFileName
};
