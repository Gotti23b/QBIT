"use strict";
// Extensiones de Chrome en QBIT Browser:
//  • QBIT Extension viene integrada y se carga siempre.
//  • Instalación real desde Chrome Web Store (botón "Agregar a Chrome" o pegando la URL).
//  • Extensiones descomprimidas (modo desarrollador).
//  • Habilitar / deshabilitar, fijar en la barra, opciones, panel lateral y desinstalar.
// La compatibilidad con las APIs chrome.* (tabs, windows, action, contextMenus,
// cookies, notifications, etc.) la aporta electron-chrome-extensions.

const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { app, dialog, nativeImage, session: electronSession } = require("electron");
const { ElectronChromeExtensions } = require("electron-chrome-extensions");
const { installChromeWebStore, installExtension, uninstallExtension, updateExtensions } = require("electron-chrome-web-store");
const { JsonFile } = require("./store.cjs");

const PERMISSION_TEXT = {
  "<all_urls>": "Leer y cambiar todos tus datos en todos los sitios web",
  tabs: "Leer tu historial de navegación",
  history: "Leer y cambiar tu historial de navegación",
  bookmarks: "Leer y cambiar tus favoritos",
  downloads: "Administrar tus descargas",
  cookies: "Leer y cambiar cookies de sitios",
  clipboardRead: "Leer los datos que copiás y pegás",
  clipboardWrite: "Modificar los datos que copiás y pegás",
  geolocation: "Detectar tu ubicación física",
  notifications: "Mostrar notificaciones",
  management: "Administrar tus apps, extensiones y temas",
  nativeMessaging: "Comunicarse con aplicaciones nativas",
  privacy: "Cambiar la configuración de privacidad",
  proxy: "Leer y cambiar la configuración del proxy",
  webRequest: "Bloquear o modificar solicitudes de red",
  declarativeNetRequest: "Bloquear contenido en cualquier página",
  storage: "Guardar datos propios",
  contextMenus: "Agregar opciones al menú contextual",
  scripting: "Insertar código en páginas permitidas",
  activeTab: "Acceder a la pestaña actual cuando la uses",
  identity: "Conocer tu identidad de cuenta",
  topSites: "Leer la lista de sitios más visitados",
  sidePanel: "Mostrar un panel lateral"
};

function describePermissions(manifest) {
  const perms = [...(manifest.permissions || []), ...(manifest.host_permissions || [])];
  const content = (manifest.content_scripts || []).flatMap(c => c.matches || []);
  const lines = new Set();
  for (const p of perms) {
    if (typeof p !== "string") continue;
    if (PERMISSION_TEXT[p]) lines.add(PERMISSION_TEXT[p]);
    else if (/^(\*|https?|file):\/\//.test(p) || p === "<all_urls>") lines.add(/^\*:\/\/\*\/\*$|^<all_urls>$|^https?:\/\/\*\/\*$/.test(p) ? PERMISSION_TEXT["<all_urls>"] : "Leer y cambiar tus datos en " + p.replace(/^\*?:?\/\//, "").replace(/\/\*$/, ""));
  }
  for (const m of content) if (/^\*:\/\/\*\/\*$|^<all_urls>$|^https?:\/\/\*\/\*$/.test(m)) lines.add(PERMISSION_TEXT["<all_urls>"]);
  return [...lines];
}

function manifestIconPath(dir, manifest, size = 48) {
  const icons = manifest.icons || manifest.action?.default_icon || manifest.browser_action?.default_icon;
  if (!icons) return null;
  if (typeof icons === "string") return path.join(dir, icons);
  const sizes = Object.keys(icons).map(Number).filter(Boolean).sort((a, b) => a - b);
  const best = sizes.find(s => s >= size) || sizes[sizes.length - 1];
  return best ? path.join(dir, icons[best]) : null;
}

function localizedName(dir, manifest, field = "name") {
  const value = String(manifest[field] || "");
  const match = value.match(/^__MSG_(.+)__$/);
  if (!match) return value;
  const key = match[1].toLowerCase();
  const locales = ["es_419", "es", manifest.default_locale || "en", "en", "en_US"];
  for (const locale of locales) {
    try {
      const messages = JSON.parse(fs.readFileSync(path.join(dir, "_locales", locale, "messages.json"), "utf8"));
      for (const [k, v] of Object.entries(messages)) if (k.toLowerCase() === key && v?.message) return v.message;
    } catch {}
  }
  return value;
}

class Extensions extends EventEmitter {
  constructor(browser, { session, dataFile, webStorePath, integratedPath, legacyStoreFile, legacyExtensionsDir }) {
    super();
    this.browser = browser;
    this.session = session;
    this.webStorePath = webStorePath;
    this.integratedPath = integratedPath;
    this.legacyStoreFile = legacyStoreFile;
    this.legacyExtensionsDir = legacyExtensionsDir;
    this.data = new JsonFile(dataFile, { disabled: [], pinned: null, unpacked: [], records: {} }, {
      normalize: v => ({
        disabled: Array.isArray(v?.disabled) ? v.disabled.filter(x => typeof x === "string") : [],
        pinned: Array.isArray(v?.pinned) ? v.pinned.filter(x => typeof x === "string") : null,
        unpacked: Array.isArray(v?.unpacked) ? v.unpacked.filter(x => typeof x === "string") : [],
        records: v?.records && typeof v.records === "object" ? v.records : {}
      })
    });
    this.integratedId = null;
    this.ready = false;
    this.keepAlive = new Set();
    this.reloadingKeepAlive = new Set();
    this.installedFired = new Set();
    this.pendingInstalls = new Set();
    this.lastWorkerRestart = new Map();
    this.quitting = false;
    this.urlOverrides = {};
    app.on("before-quit", () => { this.quitting = true; clearInterval(this.keepAliveTimer); });
  }

  get sessionExtensions() { return this.session.extensions || this.session; }

  async init() {
    const b = this.browser;
    this.api = new ElectronChromeExtensions({
      license: "MIT",
      session: this.session,
      createTab: async details => {
        const win = (typeof details.windowId === "number" && b.windows.find(w => w.id === details.windowId && !w.private)) || b.lastFocusedWindow({ normal: true }) || b.createWindow({ restore: false, blank: true });
        await win.shellReady;
        const tab = win.createTab({ url: details.url ? this.resolveUrl(details.url) : null, active: details.active !== false, index: Number.isInteger(details.index) ? details.index : null, pinned: !!details.pinned });
        return [tab.webContents, win.win];
      },
      selectTab: wc => {
        const tab = b.tabByWebContents(wc);
        if (tab) { tab.window.activate(tab); tab.window.win.focus(); }
      },
      removeTab: wc => {
        // La librería también llama a esto cuando QBIT quita la pestaña de su registro
        // (al cerrarla o al moverla a otra ventana): en ese caso no hay que cerrar nada.
        if (this.internalRemoval === wc) return;
        const tab = b.tabByWebContents(wc);
        if (tab && !tab.destroyed && !tab.finalized && !tab.webContents.isDestroyed()) b.closeTab(tab, { force: true });
      },
      createWindow: async details => {
        const urls = Array.isArray(details.url) ? details.url : details.url ? [details.url] : [];
        const popup = details.type === "popup";
        const bounds = Number.isFinite(details.width) || Number.isFinite(details.left) ? { x: details.left, y: details.top, width: details.width || 500, height: details.height || 600 } : null;
        const win = b.createWindow({ restore: false, blank: true, popup, bounds });
        await win.shellReady;
        if (!urls.length) win.createTab({});
        urls.forEach((url, i) => win.createTab({ url: this.resolveUrl(url), active: i === 0 }));
        if (details.focused === false) win.win.blur();
        return win.win;
      },
      removeWindow: bw => {
        const win = b.windows.find(w => w.win === bw);
        if (win) b.closeWindow(win, { force: true });
      },
      assignTabDetails: (details, wc) => {
        const tab = b.tabByWebContents(wc);
        if (!tab) return;
        details.pinned = !!tab.pinned;
        details.discarded = false;
        details.frozen = false;
        details.autoDiscardable = false;
        details.incognito = !!tab.private;
        if (tab.favicon) details.favIconUrl = tab.favicon;
      },
      requestPermissions: async (extension, permissions) => {
        const list = describePermissions({ permissions: permissions.permissions || [], host_permissions: permissions.origins || [] });
        const parent = b.lastFocusedWindow()?.win;
        const options = { type: "question", title: "Permisos de extensión", message: `"${extension.name}" solicita permisos adicionales`, detail: list.length ? "Podrá:\n• " + list.join("\n• ") : "", buttons: ["Permitir", "Rechazar"], defaultId: 1, cancelId: 1, noLink: true };
        const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
        return answer.response === 0;
      }
    });

    // Preload propio de los service workers (emula chrome.runtime.onInstalled).
    try { this.session.registerPreloadScript({ id: "qbit-sw-preload", type: "service-worker", filePath: path.join(__dirname, "ui", "sw-preload.cjs") }); }
    catch (error) { console.warn("[QBIT Browser] No se pudo registrar el preload de service workers:", error?.message || error); }

    this.api.on("browser-action-popup-created", popup => {
      this.popup = popup;
      popup.on?.("destroyed", () => { if (this.popup === popup) this.popup = null; });
    });
    this.api.on("url-overrides-updated", overrides => { this.urlOverrides = { ...(overrides || {}) }; });

    // Íconos de las extensiones en la barra de herramientas (la interfaz usa la sesión por defecto).
    ElectronChromeExtensions.handleCRXProtocol(electronSession.defaultSession);

    // Cada extensión MV3 con service worker se inicia al cargarla.
    this.sessionExtensions.on("extension-loaded", (_event, extension) => {
      this.rememberRecord(extension);
      if (this.pendingInstalls.delete(extension.id)) setTimeout(() => this.afterInstall(extension.id), 0);
      void this.startWorker(extension);
      this.changed();
    });
    this.sessionExtensions.on("extension-unloaded", (_event, extension) => { this.installedFired.delete(extension.id); this.changed(); });

    // Mantener vivo el service worker de QBIT Extension: así el conector con QBIT Desktop
    // y el chat siguen funcionando aunque no haya actividad.
    this.session.serviceWorkers.on("running-status-changed", ({ runningStatus }) => {
      if (runningStatus !== "stopped" || this.quitting) return;
      setTimeout(() => this.ensureKeepAliveWorkers(), 300);
    });
    this.keepAliveTimer = setInterval(() => this.ensureKeepAliveWorkers(), 15000);

    await installChromeWebStore({
      session: this.session,
      extensionsPath: this.webStorePath,
      loadExtensions: false,
      autoUpdate: true,
      minimumManifestVersion: 2,
      beforeInstall: details => this.confirmInstall(details)
    });

    await this.loadIntegrated();
    await this.loadWebStoreExtensions();
    await this.loadUnpackedAndLegacy();
    if (this.data.data.pinned === null) {
      this.data.data.pinned = this.integratedId ? [this.integratedId] : [];
      this.data.save();
    }
    this.ready = true;
    this.changed();
  }

  // chrome.runtime.onInstalled: "install" la primera vez, "update" si cambió la versión y
  // "chrome_update" en los demás inicios (así las extensiones vuelven a crear sus menús).
  fireInstalled(extension, worker) {
    if (!worker || this.installedFired.has(extension.id)) return;
    this.installedFired.add(extension.id);
    const record = this.data.data.records[extension.id] || {};
    const previous = record.notifiedVersion;
    const details = !previous ? { reason: "install" } : previous !== extension.version ? { reason: "update", previousVersion: previous } : { reason: "chrome_update" };
    this.data.data.records[extension.id] = { ...record, notifiedVersion: extension.version };
    this.data.save();
    try { worker.send("qbit-browser:sw-installed", details); } catch (error) { console.warn("[QBIT Browser] onInstalled:", error?.message || error); }
  }

  ensureKeepAliveWorkers() {
    if (this.quitting) return;
    let running = {};
    try { running = this.session.serviceWorkers.getAllRunning(); } catch {}
    const scopes = new Set(Object.values(running).map(w => String(w.scope || "")));
    for (const id of this.keepAlive) {
      const ext = this.sessionExtensions.getExtension(id);
      if (!ext || scopes.has(ext.url)) continue;
      const last = this.lastWorkerRestart.get(id) || 0;
      if (Date.now() - last < 1000) continue;
      this.lastWorkerRestart.set(id, Date.now());
      this.session.serviceWorkers.startWorkerForScope(ext.url).catch(() => {
        // Si el registro del worker se perdió, se vuelve a cargar la extensión para recrearlo.
        if (this.reloadingKeepAlive.has(id) || this.quitting) return;
        this.reloadingKeepAlive.add(id);
        const dir = ext.path;
        try { this.sessionExtensions.removeExtension(id); } catch {}
        this.sessionExtensions.loadExtension(dir, { allowFileAccess: false })
          .catch(error => console.warn("[QBIT Browser] No se pudo recuperar", ext.name + ":", error?.message || error))
          .finally(() => this.reloadingKeepAlive.delete(id));
      });
    }
  }

  resolveUrl(url) {
    // chrome.tabs.create con rutas relativas a la extensión ya las resuelve la librería.
    if (/^chrome:\/\/newtab\/?$/i.test(url)) return this.browser.newTabUrl();
    if (/^chrome:\/\/extensions/i.test(url)) return "qbit://extensions/";
    return url;
  }

  async startWorker(extension) {
    const manifest = extension.manifest || {};
    if (manifest.manifest_version !== 3 || !manifest.background?.service_worker) return;
    // Chromium a veces todavía está registrando el worker: se reintenta unas veces.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const worker = await this.session.serviceWorkers.startWorkerForScope(extension.url);
        this.fireInstalled(extension, worker);
        return;
      }
      catch (error) {
        if (attempt === 4) console.warn("[QBIT Browser] No se pudo iniciar el service worker de", extension.name + ":", error?.message || error);
        await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
        if (!this.sessionExtensions.getExtension(extension.id)) return;
      }
    }
  }

  rememberRecord(extension) {
    const records = this.data.data.records;
    const prev = records[extension.id] || {};
    const source = prev.source || this.sourceForPath(extension.path);
    records[extension.id] = { ...prev, path: extension.path, source, name: extension.name, version: extension.version };
    this.data.save();
  }

  sourceForPath(dir) {
    const p = path.resolve(dir || "");
    if (this.integratedPath && p === path.resolve(this.integratedPath)) return "integrated";
    if (p.startsWith(path.resolve(this.webStorePath) + path.sep)) return "webstore";
    if (this.legacyExtensionsDir && p.startsWith(path.resolve(this.legacyExtensionsDir) + path.sep)) return "legacy";
    return "unpacked";
  }

  async loadIntegrated() {
    if (!this.integratedPath || !fs.existsSync(path.join(this.integratedPath, "manifest.json"))) {
      console.warn("[QBIT Browser] No se encontró QBIT Extension en", this.integratedPath);
      return;
    }
    try {
      const ext = await this.sessionExtensions.loadExtension(this.integratedPath, { allowFileAccess: false });
      this.integratedId = ext.id;
      this.keepAlive.add(ext.id);
      this.data.data.records[ext.id] = { path: this.integratedPath, source: "integrated", name: ext.name, version: ext.version };
      this.data.save();
    } catch (error) {
      console.error("[QBIT Browser] No se pudo cargar QBIT Extension:", error?.message || error);
    }
  }

  discoverWebStore() {
    const out = [];
    let ids = [];
    try { ids = fs.readdirSync(this.webStorePath, { withFileTypes: true }).filter(d => d.isDirectory() && /^[a-p]{32}$/.test(d.name)).map(d => d.name); } catch { return out; }
    for (const id of ids) {
      const base = path.join(this.webStorePath, id);
      let versions = [];
      try { versions = fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory() && fs.existsSync(path.join(base, d.name, "manifest.json"))).map(d => d.name); } catch {}
      if (!versions.length) continue;
      versions.sort((a, b) => compareVersions(b.replace(/_\d+$/, ""), a.replace(/_\d+$/, "")));
      out.push({ id, path: path.join(base, versions[0]) });
    }
    return out;
  }

  async loadWebStoreExtensions() {
    for (const { id, path: dir } of this.discoverWebStore()) {
      this.data.data.records[id] = { ...(this.data.data.records[id] || {}), path: dir, source: "webstore" };
      if (this.isDisabled(id) || this.sessionExtensions.getExtension(id)) continue;
      try { await this.sessionExtensions.loadExtension(dir); }
      catch (error) { console.warn("[QBIT Browser] No se pudo cargar la extensión", id + ":", error?.message || error); }
    }
    this.data.save();
  }

  async loadUnpackedAndLegacy() {
    const legacy = [];
    try {
      const value = JSON.parse(fs.readFileSync(this.legacyStoreFile, "utf8"));
      if (Array.isArray(value.paths)) legacy.push(...value.paths.filter(p => typeof p === "string" && path.isAbsolute(p)));
    } catch {}
    const all = [...new Set([...this.data.data.unpacked, ...legacy])];
    for (const dir of all) {
      if (!fs.existsSync(path.join(dir, "manifest.json"))) continue;
      const known = Object.entries(this.data.data.records).find(([, r]) => r.path && path.resolve(r.path) === path.resolve(dir));
      if (known && this.isDisabled(known[0])) continue;
      if (this.sessionExtensions.getAllExtensions().some(e => path.resolve(e.path) === path.resolve(dir))) continue;
      try {
        const ext = await this.sessionExtensions.loadExtension(dir, { allowFileAccess: false });
        if (this.isDisabled(ext.id)) this.sessionExtensions.removeExtension(ext.id);
      } catch (error) { console.warn("[QBIT Browser] No se pudo cargar la extensión", dir + ":", error?.message || error); }
    }
    if (legacy.length) {
      // Las extensiones de versiones anteriores pasan a la lista nueva.
      this.data.data.unpacked = [...new Set([...this.data.data.unpacked, ...legacy])];
      this.data.save();
    }
  }

  async confirmInstall(details) {
    const manifest = details.manifest || {};
    const list = describePermissions(manifest);
    let parent = null;
    try {
      const { webContents } = require("electron");
      const wc = details.frame ? webContents.fromFrame(details.frame) : null;
      parent = this.browser.tabByWebContents(wc)?.window?.win || null;
    } catch {}
    parent = parent || details.browserWindow || this.browser.lastFocusedWindow()?.win || null;
    const options = {
      type: "question",
      title: "Agregar extensión",
      message: `¿Agregar "${details.localizedName}"?`,
      detail: (list.length ? "Podrá:\n• " + list.join("\n• ") + "\n\n" : "") + "Instalá solamente extensiones en las que confíes.",
      buttons: ["Agregar extensión", "Cancelar"],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    };
    if (details.icon && !details.icon.isEmpty?.()) options.icon = details.icon;
    const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    if (answer.response === 0) {
      // Cuando la extensión termine de descargarse y cargarse, se fija y se avisa (ver extension-loaded).
      this.pendingInstalls.add(details.id);
      return { action: "allow" };
    }
    return { action: "deny" };
  }

  afterInstall(id) {
    const ext = this.sessionExtensions.getExtension(id);
    if (!ext) return;
    this.setDisabled(id, false);
    this.pin(id, true);
    this.data.data.records[id] = { ...(this.data.data.records[id] || {}), path: ext.path, source: "webstore", name: ext.name, version: ext.version };
    this.data.save();
    this.browser.notifyAll("toast", { message: `Se agregó "${ext.name}" a QBIT Browser` });
    this.changed();
  }

  parseStoreId(raw) {
    const value = String(raw || "").trim();
    if (/^[a-p]{32}$/.test(value)) return value;
    let url;
    try { url = new URL(value); } catch { throw new Error("Pegá la dirección de la extensión en Chrome Web Store o su ID de 32 letras."); }
    if (url.protocol !== "https:" || !["chromewebstore.google.com", "chrome.google.com"].includes(url.hostname)) throw new Error("Solo se aceptan direcciones de Chrome Web Store (chromewebstore.google.com).");
    const match = url.pathname.match(/\/detail\/(?:[^/]+\/)?([a-p]{32})(?:\/|$)/);
    if (!match) throw new Error("No encontré el ID de la extensión en esa dirección.");
    return match[1];
  }

  async installFromStore(raw, parentWindow) {
    const id = this.parseStoreId(raw);
    if (this.sessionExtensions.getExtension(id)) return { ok: true, already: true, name: this.sessionExtensions.getExtension(id).name };
    const options = { type: "question", title: "Agregar extensión", message: "¿Descargar e instalar la extensión " + id + " desde Chrome Web Store?", detail: "Después de instalarla vas a ver sus permisos en la página de Extensiones. Instalá solamente extensiones en las que confíes.", buttons: ["Instalar", "Cancelar"], defaultId: 1, cancelId: 1, noLink: true };
    const answer = parentWindow ? await dialog.showMessageBox(parentWindow, options) : await dialog.showMessageBox(options);
    if (answer.response !== 0) return { ok: false, cancelled: true };
    const ext = await installExtension(id, { session: this.session, extensionsPath: this.webStorePath });
    this.afterInstall(ext.id);
    return { ok: true, name: ext.name, id: ext.id };
  }

  async loadUnpacked(parentWindow) {
    const pick = await dialog.showOpenDialog(parentWindow, { title: "Seleccionar la carpeta de la extensión", properties: ["openDirectory"], buttonLabel: "Seleccionar carpeta" });
    if (pick.canceled || !pick.filePaths[0]) return { ok: false, cancelled: true };
    const dir = pick.filePaths[0];
    if (!fs.existsSync(path.join(dir, "manifest.json"))) throw new Error("Esa carpeta no tiene un archivo manifest.json.");
    const existing = this.sessionExtensions.getAllExtensions().find(e => path.resolve(e.path) === path.resolve(dir));
    if (existing) this.sessionExtensions.removeExtension(existing.id);
    const ext = await this.sessionExtensions.loadExtension(dir, { allowFileAccess: false });
    this.data.data.unpacked = [...new Set([...this.data.data.unpacked, dir])];
    this.data.data.records[ext.id] = { path: dir, source: "unpacked", name: ext.name, version: ext.version };
    this.setDisabled(ext.id, false);
    this.pin(ext.id, true);
    this.data.save();
    this.changed();
    return { ok: true, id: ext.id, name: ext.name };
  }

  async reload(id) {
    const record = this.data.data.records[id];
    if (!record?.path) throw new Error("No se encontró la extensión.");
    if (this.sessionExtensions.getExtension(id)) this.sessionExtensions.removeExtension(id);
    await this.sessionExtensions.loadExtension(record.path, { allowFileAccess: false });
    this.changed();
  }

  isDisabled(id) { return this.data.data.disabled.includes(id); }

  setDisabled(id, disabled) {
    const set = new Set(this.data.data.disabled);
    if (disabled) set.add(id); else set.delete(id);
    this.data.data.disabled = [...set];
    this.data.save();
  }

  async setEnabled(id, enabled) {
    if (id === this.integratedId && !enabled) throw new Error("QBIT Extension está integrada en el navegador y no se puede deshabilitar.");
    const record = this.data.data.records[id];
    if (!record?.path) throw new Error("No se encontró la extensión.");
    if (enabled) {
      this.setDisabled(id, false);
      if (!this.sessionExtensions.getExtension(id)) await this.sessionExtensions.loadExtension(record.path, { allowFileAccess: false });
    } else {
      this.setDisabled(id, true);
      if (this.sessionExtensions.getExtension(id)) this.sessionExtensions.removeExtension(id);
      for (const w of this.browser.windows) if (w.sidePanel?.extensionId === id) w.closeSidePanel();
    }
    this.changed();
  }

  async remove(id, parentWindow, { confirm = true } = {}) {
    if (id === this.integratedId) throw new Error("QBIT Extension está integrada en el navegador y no se puede desinstalar.");
    const record = this.data.data.records[id];
    const ext = this.sessionExtensions.getExtension(id);
    const name = ext?.name || record?.name || id;
    if (confirm) {
      const options = { type: "warning", title: "Quitar extensión", message: `¿Quitar "${name}"?`, buttons: ["Quitar", "Cancelar"], defaultId: 1, cancelId: 1, noLink: true };
      const answer = parentWindow ? await dialog.showMessageBox(parentWindow, options) : await dialog.showMessageBox(options);
      if (answer.response !== 0) return { ok: false, cancelled: true };
    }
    for (const w of this.browser.windows) if (w.sidePanel?.extensionId === id) w.closeSidePanel();
    const source = record?.source || (ext ? this.sourceForPath(ext.path) : "unpacked");
    if (source === "webstore") await uninstallExtension(id, { session: this.session, extensionsPath: this.webStorePath });
    else {
      if (ext) this.sessionExtensions.removeExtension(id);
      const dir = record?.path || ext?.path;
      this.data.data.unpacked = this.data.data.unpacked.filter(p => path.resolve(p) !== path.resolve(dir || ""));
      // Las de versiones anteriores de QBIT se guardaban en la carpeta de datos: se borran.
      if (source === "legacy" && dir && this.legacyExtensionsDir && path.resolve(dir).startsWith(path.resolve(this.legacyExtensionsDir) + path.sep)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
      try {
        const legacy = JSON.parse(fs.readFileSync(this.legacyStoreFile, "utf8"));
        if (Array.isArray(legacy.paths)) {
          legacy.paths = legacy.paths.filter(p => path.resolve(p) !== path.resolve(dir || ""));
          fs.writeFileSync(this.legacyStoreFile, JSON.stringify(legacy, null, 2));
        }
      } catch {}
    }
    delete this.data.data.records[id];
    this.setDisabled(id, false);
    this.pin(id, false);
    this.data.save();
    this.changed();
    return { ok: true, name };
  }

  async checkUpdates() {
    await updateExtensions(this.session);
    this.changed();
  }

  pinnedIds() {
    const pinned = this.data.data.pinned || [];
    return pinned.filter(id => this.sessionExtensions.getExtension(id));
  }

  pin(id, value) {
    const list = new Set(this.data.data.pinned || []);
    if (value) list.add(id); else list.delete(id);
    this.data.data.pinned = [...list];
    this.data.save();
    this.browser.refreshAllWindows();
  }

  isLoaded(id) { return !!this.sessionExtensions.getExtension(id); }

  info(id) {
    const ext = this.sessionExtensions.getExtension(id);
    const record = this.data.data.records[id] || {};
    const dir = ext?.path || record.path;
    let manifest = ext?.manifest;
    if (!manifest && dir) { try { manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")); } catch { manifest = null; } }
    if (!manifest) return null;
    let icon = null;
    try {
      const iconPath = manifestIconPath(dir, manifest, 48);
      if (iconPath && fs.existsSync(iconPath)) {
        const img = nativeImage.createFromPath(iconPath);
        if (!img.isEmpty()) icon = img.resize({ width: 48, height: 48 }).toDataURL();
      }
    } catch {}
    const options = manifest.options_ui?.page || manifest.options_page || null;
    const source = record.source || this.sourceForPath(dir);
    return {
      id,
      name: ext?.name || localizedName(dir, manifest) || record.name || id,
      version: ext?.version || manifest.version || "",
      description: localizedName(dir, manifest, "description"),
      manifestVersion: manifest.manifest_version,
      enabled: !!ext,
      source,
      integrated: source === "integrated",
      pinned: (this.data.data.pinned || []).includes(id),
      permissions: describePermissions(manifest),
      hasOptions: !!options,
      hasSidePanel: !!manifest.side_panel?.default_path,
      hasAction: !!(manifest.action || manifest.browser_action),
      homepage: manifest.homepage_url || (source === "webstore" ? "https://chromewebstore.google.com/detail/" + id : null),
      path: dir,
      icon
    };
  }

  list() {
    const ids = new Set([...this.sessionExtensions.getAllExtensions().map(e => e.id), ...Object.keys(this.data.data.records)]);
    const out = [];
    for (const id of ids) {
      const info = this.info(id);
      if (info) out.push(info);
      else if (!this.sessionExtensions.getExtension(id)) { delete this.data.data.records[id]; this.data.save(); }
    }
    return out.sort((a, b) => (b.integrated - a.integrated) || a.name.localeCompare(b.name, "es"));
  }

  optionsUrl(id) {
    const ext = this.sessionExtensions.getExtension(id);
    if (!ext) throw new Error("La extensión está deshabilitada.");
    const page = ext.manifest.options_ui?.page || ext.manifest.options_page;
    if (!page) throw new Error("Esta extensión no tiene página de opciones.");
    return ext.url + page.replace(/^\//, "");
  }

  sidePanelUrl(id) {
    const ext = this.sessionExtensions.getExtension(id);
    if (!ext) throw new Error("La extensión está deshabilitada.");
    const page = ext.manifest.side_panel?.default_path;
    if (!page) throw new Error("Esta extensión no tiene panel lateral.");
    return ext.url + page.replace(/^\//, "");
  }

  actionMenuItems(id) {
    try { return this.api.ctx.store.buildMenuItems(id, "browser_action") || []; } catch { return []; }
  }

  contextMenuItems(webContents, params) {
    try { return this.api.getContextMenuItems(webContents, params) || []; } catch { return []; }
  }

  addTab(tab) {
    if (tab.private || !this.api) return;
    try { this.api.addTab(tab.webContents, tab.window.win); } catch (error) { console.warn("[QBIT Browser] addTab:", error?.message || error); }
  }

  removeTab(tab) {
    if (tab.private || !this.api || tab.webContents.isDestroyed()) return;
    this.internalRemoval = tab.webContents;
    try { this.api.removeTab(tab.webContents); } catch {}
    finally { this.internalRemoval = null; }
  }

  tabActivated(tab) {
    if (tab.private || !this.api || tab.webContents.isDestroyed()) return;
    try { this.api.selectTab(tab.webContents); } catch {}
  }

  closePopup() {
    try { if (this.popup && !this.popup.isDestroyed()) this.popup.destroy(); } catch {}
    this.popup = null;
  }

  changed() {
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => { this.emit("changed"); this.browser.refreshAllWindows(); }, 50);
  }

  flush() { this.data.flush(); }
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

module.exports = { Extensions, describePermissions };
