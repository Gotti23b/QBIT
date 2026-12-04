"use strict";
// Permisos de sitios (cámara, micrófono, ubicación, notificaciones, etc.),
// selección de pantalla para compartir y excepciones de certificado.

const { dialog, desktopCapturer, webContents: allWebContents } = require("electron");
const { JsonFile } = require("./store.cjs");
const U = require("./url.cjs");

// Permisos que se preguntan al usuario. El resto se permite (no sensibles) o se bloquea.
const PROMPTED = {
  camera: "usar tu cámara",
  microphone: "usar tu micrófono",
  geolocation: "conocer tu ubicación",
  notifications: "mostrar notificaciones",
  "clipboard-read": "ver el texto y las imágenes que copiás",
  midi: "usar tus dispositivos MIDI",
  midiSysex: "controlar y reprogramar tus dispositivos MIDI",
  "idle-detection": "saber cuándo estás usando el dispositivo",
  "window-management": "administrar ventanas en todas tus pantallas",
  "storage-access": "usar información guardada de otro sitio",
  "top-level-storage-access": "usar información guardada de otro sitio"
};
const ALWAYS_ALLOWED = new Set(["clipboard-sanitized-write", "fullscreen", "pointerLock", "keyboardLock", "persistent-storage", "background-sync", "speaker-selection", "fileSystem", "accessibility-events", "screen-wake-lock", "local-fonts", "display-capture"]);

const LABELS = {
  camera: "Cámara", microphone: "Micrófono", geolocation: "Ubicación", notifications: "Notificaciones",
  "clipboard-read": "Portapapeles", midi: "Dispositivos MIDI", midiSysex: "Control MIDI", "idle-detection": "Detección de inactividad",
  "window-management": "Administración de ventanas", "storage-access": "Datos de terceros", "top-level-storage-access": "Datos de terceros"
};

function permissionKeys(permission, details = {}) {
  if (permission === "media") {
    const types = Array.isArray(details.mediaTypes) && details.mediaTypes.length ? details.mediaTypes : [details.mediaType].filter(Boolean);
    const keys = types.map(t => t === "video" ? "camera" : t === "audio" ? "microphone" : null).filter(Boolean);
    return keys.length ? [...new Set(keys)] : ["camera", "microphone"];
  }
  return [permission];
}

class Permissions {
  constructor(browser, file) {
    this.browser = browser;
    this.store = new JsonFile(file, { sites: {} }, { normalize: v => ({ sites: v?.sites && typeof v.sites === "object" ? v.sites : {} }) });
    this.privateSites = new Map(); // decisiones de ventanas privadas (solo en memoria)
    this.certificateExceptions = new Set(); // hosts aceptados para esta sesión de QBIT
    this.pending = new Map(); // evita preguntar dos veces lo mismo a la vez
    this.capturePickerBusy = false;
  }

  decisions(isPrivate) {
    if (isPrivate) return this.privateSites;
    return {
      get: origin => this.store.data.sites[origin],
      set: (origin, value) => { this.store.data.sites[origin] = value; this.store.save(); },
      delete: origin => { delete this.store.data.sites[origin]; this.store.save(); }
    };
  }

  get(origin, key, isPrivate = false) {
    const site = this.decisions(isPrivate).get(origin);
    return site?.[key] || "ask";
  }

  set(origin, key, value, isPrivate = false) {
    const map = this.decisions(isPrivate);
    const site = { ...(map.get(origin) || {}) };
    if (value === "ask") delete site[key];
    else site[key] = value === "allow" ? "allow" : "block";
    if (Object.keys(site).length) map.set(origin, site);
    else map.delete(origin);
  }

  siteList() {
    return Object.entries(this.store.data.sites).map(([origin, perms]) => ({
      origin,
      permissions: Object.entries(perms).map(([key, value]) => ({ key, label: LABELS[key] || key, value }))
    })).sort((a, b) => a.origin.localeCompare(b.origin));
  }

  forSite(origin, isPrivate) {
    const site = this.decisions(isPrivate).get(origin) || {};
    return Object.keys(LABELS).filter(k => !k.startsWith("top-level")).map(key => ({ key, label: LABELS[key], value: site[key] || "ask" }));
  }

  clearSite(origin) { this.store.data.sites[origin] && this.decisions(false).delete(origin); }

  clearAll() { this.store.data.sites = {}; this.store.save(); }

  attach(ses, { isPrivate = false } = {}) {
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details = {}) => {
      if (ALWAYS_ALLOWED.has(permission)) return true;
      const origin = U.originOf(details.securityOrigin || requestingOrigin || details.requestingUrl || wc?.getURL?.());
      if (!origin) return /^chrome-extension:/.test(String(requestingOrigin || "")) && permission !== "media";
      const keys = permissionKeys(permission, details);
      return keys.every(key => this.get(origin, key, isPrivate) === "allow");
    });
    ses.setPermissionRequestHandler((wc, permission, callback, details = {}) => {
      let done = false;
      const finish = value => { if (done) return; done = true; try { callback(!!value); } catch {} };
      if (ALWAYS_ALLOWED.has(permission)) { finish(true); return; }
      if (permission === "openExternal") { finish(false); void this.browser.openExternalProtocol(this.browser.tabByWebContents(wc), details.externalURL); return; }
      const requestingUrl = details.requestingUrl || wc?.getURL?.() || "";
      if (/^chrome-extension:/.test(requestingUrl)) { finish(!["media", "geolocation"].includes(permission)); return; }
      const origin = U.originOf(details.securityOrigin || requestingUrl);
      const keys = permissionKeys(permission, details).filter(k => PROMPTED[k]);
      if (!origin || !keys.length) { finish(false); return; }
      this.request(wc, origin, keys, isPrivate).then(finish, () => finish(false));
    });
    ses.setDisplayMediaRequestHandler((request, callback) => this.pickDisplay(request, callback), { useSystemPicker: false });
  }

  async request(wc, origin, keys, isPrivate) {
    for (const key of keys) {
      const current = this.get(origin, key, isPrivate);
      if (current === "block") return false;
      if (current === "allow") continue;
      const pendingKey = origin + "|" + key + "|" + (isPrivate ? "p" : "n");
      let promise = this.pending.get(pendingKey);
      if (!promise) {
        promise = this.prompt(wc, origin, key).finally(() => this.pending.delete(pendingKey));
        this.pending.set(pendingKey, promise);
      }
      const { allow, remember } = await promise;
      if (remember) this.set(origin, key, allow ? "allow" : "block", isPrivate);
      if (!allow) return false;
    }
    return true;
  }

  async prompt(wc, origin, key) {
    const tab = this.browser.tabByWebContents(wc);
    const parent = tab?.window?.win && !tab.window.win.isDestroyed() ? tab.window.win : undefined;
    if (tab && tab.window.activeTab !== tab) {
      // Se muestra la pestaña que pide el permiso para que el usuario sepa quién pregunta.
      tab.window.activate(tab);
    }
    const options = {
      type: "question",
      title: "Permiso del sitio",
      message: `${U.hostOf(origin)} quiere ${PROMPTED[key]}`,
      detail: "Podés cambiar esta decisión en cualquier momento desde el ícono a la izquierda de la dirección.",
      buttons: ["Permitir", "Bloquear"],
      defaultId: 1,
      cancelId: 1,
      checkboxLabel: "Recordar mi decisión para este sitio",
      checkboxChecked: true,
      noLink: true
    };
    try {
      const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
      return { allow: result.response === 0, remember: !!result.checkboxChecked };
    } catch {
      return { allow: false, remember: false };
    }
  }

  async pickDisplay(request, callback) {
    let completed = false;
    const finish = streams => {
      if (completed) return;
      completed = true;
      this.capturePickerBusy = false;
      try { callback(streams || {}); } catch {}
    };
    try {
      const frame = request?.frame;
      const owner = frame ? allWebContents.fromFrame(frame) : null;
      const tab = this.browser.tabByWebContents(owner);
      if (!frame || !owner || !tab || this.capturePickerBusy) { finish(null); return; }
      this.capturePickerBusy = true;
      const sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 } });
      if (!sources.length) { finish(null); return; }
      const parent = tab.window.win;
      const pageSize = 7;
      let page = 0;
      let selected = null;
      while (!selected) {
        const start = page * pageSize;
        const visible = sources.slice(start, start + pageSize);
        const buttons = visible.map((s, i) => (start + i + 1) + ". " + String(s.name || (String(s.id).startsWith("screen:") ? "Pantalla" : "Ventana")).slice(0, 80));
        const prevIndex = page > 0 ? buttons.push("◀ Anterior") - 1 : -1;
        const nextIndex = start + pageSize < sources.length ? buttons.push("Siguiente ▶") - 1 : -1;
        const cancelIndex = buttons.push("Cancelar") - 1;
        const result = await dialog.showMessageBox(parent, { type: "question", title: "Compartir pantalla", message: U.hostOf(owner.getURL()) + " quiere compartir el contenido de tu pantalla", detail: "Elegí qué querés compartir.", buttons, defaultId: 0, cancelId: cancelIndex, noLink: true });
        if (owner.isDestroyed()) { finish(null); return; }
        if (result.response < visible.length) selected = visible[result.response];
        else if (result.response === prevIndex) page--;
        else if (result.response === nextIndex) page++;
        else { finish(null); return; }
      }
      let audio = false;
      if (request.audioRequested && process.platform === "win32") {
        const result = await dialog.showMessageBox(parent, { type: "question", title: "Audio del sistema", message: "¿Compartir también el audio del sistema?", detail: "Puede incluir sonidos de otras aplicaciones.", buttons: ["Compartir sin audio", "Incluir audio", "Cancelar"], defaultId: 0, cancelId: 2, noLink: true });
        if (result.response === 2) { finish(null); return; }
        audio = result.response === 1;
      }
      finish(audio ? { video: selected, audio: "loopback" } : { video: selected });
    } catch (error) {
      console.warn("[QBIT Browser] No se pudo compartir la pantalla:", error?.message || error);
      finish(null);
    }
  }

  // ── Certificados ─────────────────────────────────────────────────────────
  addCertificateException(url) {
    const host = U.hostOf(url);
    if (host) this.certificateExceptions.add(host);
  }

  hasCertificateException(url) {
    return this.certificateExceptions.has(U.hostOf(url));
  }

  flush() { this.store.flush(); }
}

module.exports = { Permissions, PERMISSION_LABELS: LABELS };
