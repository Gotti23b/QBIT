"use strict";
// QBIT Browser — navegador integrado de QBIT Desktop.
//
// Punto de entrada del módulo. main.cjs lo crea con createQbitBrowser() y usa:
//   browser.open(url)            abrir/mostrar el navegador
//   browser.executeAction(p)     acciones del agente (desde el chat de QBIT)
//   browser.askAI(message)       consulta a una pestaña de IA abierta
//   browser.aiControl(task, ask) agente de navegación con IA
//   browser.integratedExtensionId()

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { EventEmitter } = require("node:events");
const { app, ipcMain, session, dialog, shell, clipboard, webContents: allWebContents, net } = require("electron");

const U = require("./url.cjs");
const { JsonFile, History, Bookmarks, normalizeSettings, DEFAULT_SETTINGS, bookmarksToHtml, htmlToBookmarks, chromiumBookmarksToNodes } = require("./store.cjs");
const { BrowserWindowController } = require("./window.cjs");
const { Downloads } = require("./downloads.cjs");
const { Extensions } = require("./extensions.cjs");
const { Permissions } = require("./permissions.cjs");
const { Menus } = require("./menus.cjs");
const { Shortcuts } = require("./shortcuts.cjs");
const { BrowserAI } = require("./ai.cjs");

const PAGES_DIR = path.join(__dirname, "ui", "pages");
const PARTITION = "persist:qbit-browser";
const ZOOM_LEVELS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };

class QbitBrowser extends EventEmitter {
  constructor(deps = {}) {
    super();
    this.deps = deps;
    this.partition = PARTITION;
    this.windows = [];
    this.tabsById = new Map();
    this.recentlyClosed = [];
    this.focusOrder = [];
    this.privatePartitionName = null;
    this.configuredSessions = new WeakSet();
    this.initialized = false;
    this.initPromise = null;
    this.quitting = false;
    this.testHooks = deps.testHooks || null;
    this.appRoot = deps.getAppRoot ? deps.getAppRoot() : path.join(__dirname, "..", "..", "..");
    this.iconPath = ["qbit-icon.ico", "qbit-favicon.png"].map(f => path.join(this.appRoot, f)).find(f => fs.existsSync(f)) || null;
    this.extensionDir = app.isPackaged ? path.join(process.resourcesPath, "browser-extension") : path.join(this.appRoot, "browser-extension");
  }

  // ── Inicialización ─────────────────────────────────────────────────────────
  init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const dataDir = path.join(app.getPath("userData"), "QBIT Browser");
      fs.mkdirSync(dataDir, { recursive: true });
      this.dataDir = dataDir;
      this.settingsFile = new JsonFile(path.join(dataDir, "settings.json"), () => ({ ...DEFAULT_SETTINGS }), { normalize: normalizeSettings });
      this.history = new History(path.join(dataDir, "history.json"));
      this.bookmarks = new Bookmarks(path.join(dataDir, "bookmarks.json"));
      this.sessionFile = new JsonFile(path.join(dataDir, "session.json"), { windows: [] }, { delay: 1000 });
      this.faviconsFile = new JsonFile(path.join(dataDir, "favicons.json"), { hosts: {} }, { delay: 3000, normalize: v => ({ hosts: v?.hosts && typeof v.hosts === "object" ? v.hosts : {} }) });
      this.downloads = new Downloads(this, path.join(dataDir, "downloads.json"));
      this.permissions = new Permissions(this, path.join(dataDir, "permissions.json"));
      this.menus = new Menus(this);
      this.shortcuts = new Shortcuts(this);
      this.ai = new BrowserAI(this, this.extensionDir);
      this.session = session.fromPartition(PARTITION);
      this.extensions = new Extensions(this, {
        session: this.session,
        dataFile: path.join(dataDir, "extensions.json"),
        webStorePath: path.join(dataDir, "Extensions"),
        integratedPath: this.extensionDir,
        legacyStoreFile: path.join(app.getPath("userData"), "browser-extensions.json"),
        legacyExtensionsDir: path.join(app.getPath("userData"), "extensions")
      });

      this.history.on("changed", () => this.pageBroadcast("history", "history-changed"));
      this.bookmarks.on("changed", () => { this.pageBroadcast("bookmarks", "bookmarks-changed"); this.pageBroadcast("newtab", "bookmarks-changed"); this.refreshAllWindows(); });
      this.downloads.on("changed", () => this.onDownloadsChanged());
      this.downloads.on("started", (entry, wc) => this.onDownloadStarted(entry, wc));
      this.extensions.on("changed", () => this.pageBroadcast("extensions", "extensions-changed"));

      this.setupSession(this.session, false);
      this.registerIpc();
      this.registerAppEvents();
      try { await this.extensions.init(); }
      catch (error) { console.error("[QBIT Browser] Error al iniciar las extensiones:", error); }
      this.initialized = true;
    })();
    return this.initPromise;
  }

  get settings() { return this.settingsFile.data; }

  setupSession(ses, isPrivate) {
    if (this.configuredSessions.has(ses)) return;
    this.configuredSessions.add(ses);
    // Las páginas internas (qbit://) se sirven desde los archivos de la aplicación.
    ses.protocol.handle("qbit", request => this.serveInternal(request));
    // Agente de usuario: el de Chromium sin "Electron" para los sitios en general (algunos bloquean
    // Electron), pero en las páginas de inicio de sesión de Google se usa el original, con
    // "Electron": Google rechaza a los navegadores que ocultan que son Electron (ver tab.cjs).
    const original = ses.getUserAgent();
    const ua = original.replace(/\sElectron\/\S+/i, "").replace(/\s(qbit-desktop|QBIT)\/\S+/gi, "");
    ses.setUserAgent(ua, "es-AR,es,en-US,en");
    this.userAgent = ua;
    // Para Google: el de Chromium con "Electron/x" (sin el nombre de la app).
    if (!this.signinUserAgent) this.signinUserAgent = ua.replace(/\sSafari\//, ` Electron/${process.versions.electron} Safari/`);
    // Encabezado en todas las solicitudes a esas páginas (incluidas las ventanas emergentes de
    // "Acceder con Google", cuya primera carga la arranca Chromium antes de crear la pestaña).
    const signinUA = this.signinUserAgent;
    ses.webRequest.onBeforeSendHeaders({ urls: ["https://accounts.google.com/*", "https://accounts.youtube.com/*"] }, (details, callback) => {
      callback({ requestHeaders: { ...details.requestHeaders, "User-Agent": signinUA } });
    });
    // Las solicitudes internas de Chromium (por ejemplo, los íconos de los sitios) usan el agente
    // de usuario general de la aplicación: también se quita "Electron" para que sea coherente.
    if (/\sElectron\//i.test(app.userAgentFallback)) app.userAgentFallback = app.userAgentFallback.replace(/\sElectron\/\S+/i, "").replace(/\s(qbit-desktop|QBIT)\/\S+/gi, "");
    try { ses.setSpellCheckerEnabled(!!this.settings.spellcheck); } catch {}
    try { if (process.platform !== "darwin") ses.setSpellCheckerLanguages(this.validSpellLanguages(ses)); } catch {}
    this.permissions.attach(ses, { isPrivate });
    this.downloads.attach(ses, { isPrivate });
  }

  validSpellLanguages(ses) {
    const available = new Set(ses.availableSpellCheckerLanguages || []);
    const wanted = (this.settings.spellcheckLanguages || ["es", "en-US"]).filter(l => !available.size || available.has(l));
    return wanted.length ? wanted : [...available].filter(l => /^es/.test(l)).slice(0, 1);
  }

  privatePartition() {
    if (!this.privatePartitionName) {
      this.privatePartitionName = "qbit-private-" + crypto.randomUUID();
      this.setupSession(session.fromPartition(this.privatePartitionName), true);
    }
    return this.privatePartitionName;
  }

  sessionFor(isPrivate) {
    return isPrivate ? session.fromPartition(this.privatePartition()) : this.session;
  }

  // ── API pública para main.cjs ──────────────────────────────────────────────
  async open(url) {
    await this.init();
    const visible = this.lastFocusedWindow({ normal: true });
    if (visible) {
      if (url && !U.isNewTabUrl(url)) visible.createTab({ url: this.resolveInput(url), active: true });
      this.showWindow(visible);
      return visible;
    }
    return this.createWindow({ restore: true, urls: url && !U.isNewTabUrl(url) ? [this.resolveInput(url)] : null });
  }

  async ensureWindow() {
    await this.init();
    const win = this.lastFocusedWindow({ normal: true });
    if (win) return win;
    const created = this.createWindow({ restore: true });
    await created.shellReady;
    return created;
  }

  executeAction(p) { return this.init().then(() => this.ai.executeAction(p)); }
  askAI(message) { return this.init().then(() => this.ai.ask(message)); }
  aiControl(task, askFn) { return this.init().then(() => this.ai.control(task, askFn)); }
  integratedExtensionId() { return this.extensions?.integratedId || null; }

  // ── Ventanas ───────────────────────────────────────────────────────────────
  createWindow({ private: isPrivate = false, popup = false, bounds = null, restore = false, blank = false, urls = null } = {}) {
    if (!this.initialized && !this.initPromise) throw new Error("QBIT Browser todavía no se inició.");
    const win = new BrowserWindowController(this, { private: isPrivate, popup, bounds });
    this.windows.push(win);
    this.windowFocused(win);
    if (!blank) {
      let opened = false;
      if (restore && !isPrivate) opened = this.restoreStartup(win);
      if (urls?.length) { urls.forEach((u, i) => win.createTab({ url: u, active: i === urls.length - 1 })); opened = true; }
      if (!opened) win.createTab({ active: true });
    }
    win.win.once("ready-to-show", () => { if (win.activeTab?.snapshot().isNewTab) win.sendShell("focus-address", { select: true }); });
    return win;
  }

  restoreStartup(win) {
    const s = this.settings;
    // Si el navegador ya se abrió en esta sesión de QBIT, solo se abre una pestaña nueva.
    if (this.startupDone) return false;
    this.startupDone = true;
    if (s.startup === "continue") {
      const saved = this.sessionFile.data.windows?.[0];
      if (saved?.tabs?.length) {
        saved.tabs.forEach((t, i) => {
          const tab = win.createTab({ url: t.url, active: i === saved.active, pinned: !!t.pinned, load: false });
          void tab.loadURL(U.isAllowedTabUrl(t.url, { isExtensionLoaded: id => this.extensions.isLoaded(id) }) ? t.url : this.newTabUrl());
        });
        if (!win.activeTab && win.tabs[0]) win.activate(win.tabs[0]);
        return true;
      }
    }
    if (s.startup === "urls" && s.startupUrls.length) {
      s.startupUrls.forEach((u, i) => { try { win.createTab({ url: this.resolveInput(u), active: i === 0 }); } catch {} });
      return win.tabs.length > 0;
    }
    return false;
  }

  showWindow(win) {
    if (!win?.isAlive()) return;
    if (win.win.isMinimized()) win.win.restore();
    win.win.show();
    win.win.focus();
  }

  windowFocused(win) {
    this.focusOrder = [win, ...this.focusOrder.filter(w => w !== win)];
  }

  lastFocusedWindow({ normal = false, visibleOnly = false } = {}) {
    return this.focusOrder.find(w => w.isAlive() && !w.closing && (!normal || (!w.private && !w.popup)) && (!visibleOnly || w.win.isVisible())) || null;
  }

  openInNewWindow(urls, { private: isPrivate = false } = {}) {
    const list = Array.isArray(urls) ? urls : [urls];
    return this.createWindow({ private: isPrivate, urls: list });
  }

  handleWindowClose(win, event) {
    if (this.quitting || win.forceClose) { win.closing = true; return; }
    const others = this.windows.filter(w => w !== win && w.isAlive() && !w.closing && !w.private);
    // La última ventana normal se oculta en lugar de cerrarse: así las pestañas
    // (por ejemplo, las de IA que usa QBIT) siguen funcionando en segundo plano.
    if (!win.private && !win.popup && others.length === 0) {
      event.preventDefault();
      win.closeOverlay();
      this.saveSession();
      win.win.hide();
      return;
    }
    win.closing = true;
    if (!win.private && win.tabs.length) {
      this.pushClosed({ type: "window", tabs: win.tabs.map(t => this.tabRecord(t)), bounds: win.win.getBounds() });
    }
  }

  handleWindowClosed(win) {
    win.destroyAllTabs();
    this.windows = this.windows.filter(w => w !== win);
    this.focusOrder = this.focusOrder.filter(w => w !== win);
    if (win.private && !this.windows.some(w => w.private)) this.endPrivateSession();
    this.saveSession();
  }

  closeWindow(win, { force = false } = {}) {
    if (!win?.isAlive()) return;
    if (force) win.forceClose = true;
    win.win.close();
  }

  /** Cierra todas las ventanas del navegador (y sus pestañas). */
  exitBrowser() {
    this.saveSession(true);
    for (const win of [...this.windows]) this.closeWindow(win, { force: true });
  }

  endPrivateSession() {
    const name = this.privatePartitionName;
    this.privatePartitionName = null;
    if (!name) return;
    const ses = session.fromPartition(name);
    this.downloads.clearPrivate();
    this.permissions.privateSites.clear();
    ses.clearStorageData().then(() => ses.clearCache()).catch(() => {});
  }

  // ── Pestañas ───────────────────────────────────────────────────────────────
  registerTab(tab) {
    this.tabsById.set(tab.id, tab);
    this.extensions.addTab(tab);
    tab.once("destroyed", () => this.onTabDestroyed(tab));
  }

  unregisterTab(tab) {
    this.tabsById.delete(tab.id);
  }

  tabByWebContents(wc) {
    if (!wc) return null;
    return this.tabsById.get(wc.id) || null;
  }

  tabById(id) { return this.tabsById.get(Number(id)) || null; }

  allTabs() { return this.windows.flatMap(w => w.tabs); }

  tabRecord(tab) {
    let entries = [];
    let index = 0;
    try {
      entries = tab.webContents.navigationHistory.getAllEntries().map(e => ({ url: e.url, title: e.title })).filter(e => e.url && !/^chrome-error:/.test(e.url)).slice(-50);
      index = Math.min(entries.length - 1, tab.webContents.navigationHistory.getActiveIndex());
    } catch {}
    return { url: tab.url, title: tab.title, pinned: tab.pinned, entries, index: Math.max(0, index) };
  }

  pushClosed(record) {
    this.recentlyClosed.unshift({ ...record, closedAt: Date.now() });
    this.recentlyClosed = this.recentlyClosed.slice(0, 25);
  }

  closeTab(tab, { force = false } = {}) {
    if (!tab || tab.destroyed || tab.closing) return;
    const wc = tab.webContents;
    if (force || wc.isDestroyed() || tab.crashed) { this.finalizeTabClose(tab); return; }
    tab.closing = true;
    tab.closeRecord = this.tabRecord(tab);
    // Si la página tiene cambios sin guardar, pregunta antes de salir (beforeunload).
    try { wc.close({ waitForBeforeUnload: true }); } catch { this.finalizeTabClose(tab); return; }
    // Si la página no responde, se cierra igual (como Chrome).
    setTimeout(() => { if (tab.closing && !tab.destroyed && !tab.finalized && !tab.promptingUnload) this.finalizeTabClose(tab); }, 3000);
  }

  finalizeTabClose(tab) {
    if (tab.finalized) return;
    tab.finalized = true;
    const win = tab.window;
    const index = win.tabs.indexOf(tab);
    const record = tab.closeRecord || (tab.webContents.isDestroyed() ? null : this.tabRecord(tab));
    if (!tab.private && record?.url && !U.isNewTabUrl(record.url)) {
      this.pushClosed({ type: "tab", ...record, windowId: win.id, tabIndex: index });
    }
    this.extensions.removeTab(tab);
    win.detachTab(tab);
    if (!tab.destroyed) tab.destroy();
    this.unregisterTab(tab);
    if (!win.tabs.length && win.isAlive()) {
      // Como Chrome: al cerrar la última pestaña se cierra la ventana.
      this.closeWindow(win);
      if (win.isAlive() && !win.closing) win.createTab({ active: true });
    }
    this.saveSession();
  }

  onTabDestroyed(tab) {
    if (!tab.finalized && tab.window) {
      if (tab.window.closing || !tab.window.isAlive()) { this.unregisterTab(tab); return; }
      this.finalizeTabClose(tab);
    }
  }

  confirmLeavePage(tab) {
    tab.promptingUnload = true;
    try {
      const parent = tab.window?.win;
      const choice = dialog.showMessageBoxSync(parent, { type: "question", title: "¿Salir del sitio?", message: "¿Querés salir del sitio?", detail: "Es posible que no se guarden los cambios que hiciste.", buttons: ["Salir", "Cancelar"], defaultId: 0, cancelId: 1, noLink: true });
      const leave = choice === 0;
      if (!leave) tab.closing = false;
      return leave;
    } finally { tab.promptingUnload = false; }
  }

  reopenClosed(window) {
    const record = this.recentlyClosed.shift();
    if (!record) return null;
    if (record.type === "window") {
      const win = this.createWindow({ blank: true, bounds: record.bounds });
      record.tabs.forEach((t, i) => this.restoreTab(win, t, { active: i === 0 }));
      return win;
    }
    const target = this.windows.find(w => w.id === record.windowId && w.isAlive() && !w.closing) || window || this.lastFocusedWindow({ normal: true }) || this.createWindow({ blank: true });
    this.showWindow(target);
    return this.restoreTab(target, record, { active: true, index: record.tabIndex });
  }

  restoreTab(win, record, { active = true, index = null } = {}) {
    const tab = win.createTab({ url: record.url, active, index, pinned: !!record.pinned, load: false });
    const entries = (record.entries || []).filter(e => U.isAllowedTabUrl(e.url, { isExtensionLoaded: id => this.extensions.isLoaded(id) }));
    if (entries.length) {
      tab.webContents.navigationHistory.restore({ entries, index: Math.min(record.index || 0, entries.length - 1) }).catch(() => tab.loadURL(record.url));
    } else void tab.loadURL(record.url || this.newTabUrl());
    return tab;
  }

  duplicateTab(tab) {
    const record = this.tabRecord(tab);
    return this.restoreTab(tab.window, record, { active: true, index: tab.window.tabs.indexOf(tab) + 1 });
  }

  moveTabToNewWindow(tab) {
    const from = tab.window;
    if (from.tabs.length < 2) return null;
    const to = this.createWindow({ private: from.private, blank: true });
    this.extensions.removeTab(tab);
    from.detachTab(tab);
    to.insertTab(tab, null, null);
    tab.window = to;
    this.extensions.addTab(tab);
    to.activate(tab);
    from.scheduleState();
    return to;
  }

  cycleTabs(win, dir) {
    if (win.tabs.length < 2) return;
    const i = win.tabs.indexOf(win.activeTab);
    win.activate(win.tabs[(i + dir + win.tabs.length) % win.tabs.length]);
  }

  moveActiveTab(win, dir) {
    if (!win.activeTab) return;
    win.moveTab(win.activeTab, win.tabs.indexOf(win.activeTab) + dir);
  }

  handleWindowOpen(opener, details) {
    const url = details.url || "about:blank";
    if (U.isExternalScheme(url)) { void this.openExternalProtocol(opener, url); return { action: "deny" }; }
    if (!U.isAllowedTabUrl(url, { isExtensionLoaded: id => this.extensions.isLoaded(id) && !opener.private })) return { action: "deny" };
    if (/^(qbit|file|chrome-extension):/i.test(url) && /^https?:/i.test(opener.url)) return { action: "deny" };
    const win = opener.window;
    const disposition = details.disposition;
    // Ventana emergente (window.open con tamaño): se abre en una ventana chica, conservando window.opener
    // (necesario para inicios de sesión con Google, Microsoft, etc.).
    const isPopup = disposition === "new-window" && details.features && /(width|height|popup)/i.test(details.features);
    return {
      action: "allow",
      outlivesOpener: true,
      createWindow: options => {
        let targetWin = win;
        if (isPopup || disposition === "new-window") {
          const f = parseFeatures(details.features);
          targetWin = this.createWindow({ private: win.private, popup: isPopup, blank: true, bounds: isPopup ? { width: (f.width || 520) + 16, height: (f.height || 640) + 110, x: f.left, y: f.top } : null });
        }
        const tab = targetWin.createTab({ url, webContents: options.webContents, webPreferences: options.webPreferences, active: disposition !== "background-tab", opener: targetWin === win ? opener : null, load: false });
        return tab.webContents;
      }
    };
  }

  // ── Navegación ─────────────────────────────────────────────────────────────
  newTabUrl() {
    const override = this.extensions?.urlOverrides?.newtab;
    return override || U.NEW_TAB_URL;
  }

  resolveInput(text) {
    const r = U.normalizeInput(text, this.settings.searchEngine);
    if (r.kind === "external") throw new Error("Esa dirección se abre con una aplicación externa.");
    return r.url;
  }

  async navigateFromShell(win, text, disposition = "current") {
    const r = U.normalizeInput(text, this.settings.searchEngine);
    if (r.kind === "external") { await this.openExternalProtocol(win.activeTab, r.url); return; }
    if (r.url.startsWith("chrome-extension://") && (win.private || !this.extensions.isLoaded(new URL(r.url).hostname))) throw new Error("Esa extensión no está instalada.");
    if (disposition === "newtab" || !win.activeTab) win.createTab({ url: r.url, active: true });
    else if (disposition === "background") win.createTab({ url: r.url, active: false });
    else if (disposition === "window") this.openInNewWindow(r.url, { private: win.private });
    else {
      await win.activeTab.loadURL(r.url);
      try { win.activeTab.webContents.focus(); } catch {}
    }
  }

  goHome(win) {
    const url = this.settings.homePage === "custom" && this.settings.homeUrl ? this.resolveInput(this.settings.homeUrl) : this.newTabUrl();
    if (win.activeTab) void win.activeTab.loadURL(url);
    else win.createTab({ url });
  }

  openInternal(win, page, suffix = "") {
    const url = "qbit://" + page + "/" + suffix;
    if (!win) win = this.lastFocusedWindow() || this.createWindow({ blank: true });
    if (win.private && ["settings", "extensions", "history", "bookmarks"].includes(page)) {
      // En ventanas privadas, la configuración se abre en una ventana normal.
      const normal = this.lastFocusedWindow({ normal: true }) || this.createWindow({ blank: true });
      win = normal;
      this.showWindow(win);
    }
    const existing = win.tabs.find(t => U.internalPageName(t.url) === page);
    if (existing) {
      win.activate(existing);
      if (suffix) void existing.loadURL(url);
      return existing;
    }
    if (win.activeTab && win.activeTab.snapshot().isNewTab) { void win.activeTab.loadURL(url); return win.activeTab; }
    return win.createTab({ url, active: true });
  }

  async openExternalProtocol(tab, url) {
    const parsed = U.parseUrl(url);
    if (!parsed || /^(javascript|data|file|vbscript):$/i.test(parsed.protocol)) return false;
    const win = tab?.window?.win || this.lastFocusedWindow()?.win;
    const site = tab ? U.hostOf(tab.url) || "Esta página" : "Esta página";
    const options = { type: "question", title: "Abrir aplicación externa", message: `${site} quiere abrir una aplicación`, detail: url.length > 200 ? url.slice(0, 200) + "…" : url, buttons: ["Abrir", "Cancelar"], defaultId: 0, cancelId: 1, noLink: true };
    const answer = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    if (answer.response !== 0) return false;
    try { await shell.openExternal(parsed.href); return true; } catch (error) { this.showError(tab?.window, new Error("No hay una aplicación para abrir este enlace.")); return false; }
  }

  handleUnresponsive(tab) {
    if (tab.unresponsivePrompt) return;
    tab.unresponsivePrompt = true;
    const win = tab.window?.win;
    dialog.showMessageBox(win, { type: "warning", title: "La página no responde", message: "La página " + (U.hostOf(tab.url) || "") + " no responde", detail: "Podés esperar a que responda o cerrarla.", buttons: ["Esperar", "Cerrar página"], defaultId: 0, cancelId: 0, noLink: true })
      .then(r => { if (r.response === 1) { try { tab.webContents.forcefullyCrashRenderer(); } catch {} tab.reload(); } })
      .finally(() => { tab.unresponsivePrompt = false; });
  }

  recordVisit(tab, url, code) {
    if (tab.private || !this.settings.historyEnabled) return;
    if (!U.isWebUrl(url) || (code && code >= 400 && code !== 404)) return;
    this.history.add({ url, title: tab.webContents.getTitle() });
    this.saveSession();
  }

  rememberFavicon(pageUrl, iconUrl) {
    const host = U.hostOf(pageUrl);
    if (!host || !/^https?:/i.test(iconUrl) || this.faviconsFile.data.hosts[host] === iconUrl) return;
    this.faviconsFile.data.hosts[host] = iconUrl;
    const keys = Object.keys(this.faviconsFile.data.hosts);
    if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete this.faviconsFile.data.hosts[k];
    this.faviconsFile.save();
  }

  faviconFor(url) {
    const host = U.hostOf(url);
    return host ? this.faviconsFile.data.hosts[host] || null : null;
  }

  faviconDataFor() { return null; }

  bookmarkView(node) {
    if (node.type === "folder") return { id: node.id, type: "folder", title: node.title, count: node.children.length };
    return { id: node.id, type: "url", title: node.title, url: node.url, favicon: this.faviconFor(node.url) };
  }

  // ── Herramientas de página ──────────────────────────────────────────────────
  zoom(tab, direction) {
    if (!tab || tab.webContents.isDestroyed()) return;
    const wc = tab.webContents;
    const current = wc.getZoomFactor();
    let next = 1;
    if (direction === "in") next = ZOOM_LEVELS.find(z => z > current + 0.001) || ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
    else if (direction === "out") next = [...ZOOM_LEVELS].reverse().find(z => z < current - 0.001) || ZOOM_LEVELS[0];
    else next = this.settings.defaultZoom || 1;
    wc.setZoomFactor(next);
    tab.changed("zoom");
    // El zoom se aplica por sitio: se actualizan las demás pestañas del mismo sitio.
    for (const other of this.allTabs()) if (other !== tab && U.hostOf(other.url) === U.hostOf(tab.url)) other.changed("zoom");
  }

  print(tab) {
    if (!tab || tab.webContents.isDestroyed()) return;
    tab.webContents.print({ silent: false, printBackground: true }, (success, reason) => {
      if (!success && reason && reason !== "cancelled" && reason !== "Print job canceled") this.showError(tab.window, new Error("No se pudo imprimir: " + reason));
    });
  }

  async savePage(tab) {
    if (!tab) return;
    const wc = tab.webContents;
    const url = tab.url;
    if (!U.isWebUrl(url) && !/^file:/i.test(url)) throw new Error("Esta página no se puede guardar.");
    const pdf = /\.pdf($|[?#])/i.test(url);
    const base = U.safeFileName(pdf ? decodeURIComponent(path.basename(new URL(url).pathname)) : tab.title || "pagina", "pagina");
    const pick = await dialog.showSaveDialog(tab.window.win, {
      title: "Guardar como",
      defaultPath: path.join(this.downloads.defaultDirectory(), pdf ? base : base.replace(/\.html?$/i, "") + ".html"),
      filters: pdf ? [{ name: "Documento PDF", extensions: ["pdf"] }] : [{ name: "Página web completa", extensions: ["html", "htm"] }, { name: "Página web, solo HTML", extensions: ["html", "htm"] }, { name: "Texto", extensions: ["txt"] }]
    });
    if (pick.canceled || !pick.filePath) return { ok: false };
    if (pdf) { this.downloads.forcePath = pick.filePath; wc.downloadURL(url); return { ok: true }; }
    if (/\.txt$/i.test(pick.filePath)) {
      const text = await wc.executeJavaScript("document.body ? document.body.innerText : ''", true);
      fs.writeFileSync(pick.filePath, text, "utf8");
    } else await wc.savePage(pick.filePath, "HTMLComplete");
    this.toast(tab.window, "Página guardada");
    return { ok: true, path: pick.filePath };
  }

  async savePdf(tab) {
    if (!tab) return;
    const pick = await dialog.showSaveDialog(tab.window.win, { title: "Guardar como PDF", defaultPath: path.join(this.downloads.defaultDirectory(), U.safeFileName(tab.title || "pagina") + ".pdf"), filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (pick.canceled || !pick.filePath) return { ok: false };
    const data = await tab.webContents.printToPDF({ printBackground: true, pageSize: "A4", margins: { marginType: "default" } });
    fs.writeFileSync(pick.filePath, data);
    this.toast(tab.window, "PDF guardado");
    return { ok: true, path: pick.filePath };
  }

  viewSource(tab) {
    if (!tab || !(U.isWebUrl(tab.url) || U.isInternalUrl(tab.url))) return;
    tab.window.createTab({ url: "view-source:" + tab.url, active: true, opener: tab });
  }

  translatePage(tab) {
    if (!tab || !U.isWebUrl(tab.url)) return;
    const target = this.settings.translateTarget || "es";
    void tab.loadURL("https://translate.google.com/translate?sl=auto&tl=" + encodeURIComponent(target) + "&u=" + encodeURIComponent(tab.url));
  }

  async showQr(win, url) {
    const QRCode = require("qrcode");
    const dataUrl = await QRCode.toDataURL(url, { margin: 2, width: 280, errorCorrectionLevel: "M", color: { dark: "#0b1118", light: "#ffffff" } });
    await win.openOverlay("qr", { url, dataUrl }, win.anchors?.qr || null);
  }

  async openFile(win) {
    const pick = await dialog.showOpenDialog(win.win, { title: "Abrir archivo", properties: ["openFile", "multiSelections"], filters: [{ name: "Todos los archivos compatibles", extensions: ["html", "htm", "pdf", "txt", "svg", "png", "jpg", "jpeg", "gif", "webp", "mp4", "webm", "mp3", "json", "xml"] }, { name: "Todos los archivos", extensions: ["*"] }] });
    if (pick.canceled) return;
    pick.filePaths.forEach((p, i) => win.createTab({ url: pathToFileURL(p).href, active: i === 0 }));
  }

  downloadUrl(tab, url, { ask = false } = {}) {
    if (ask) this.downloads.askNext = true;
    tab.webContents.downloadURL(url);
  }

  findNext(win, forward) {
    win.sendShell("find-next", { forward });
  }

  openHelp(win) { this.openInternal(win, "about", "#atajos"); }

  openExtensionOptions(win, id) {
    const url = this.extensions.optionsUrl(id);
    const normal = win.private ? this.lastFocusedWindow({ normal: true }) || this.createWindow({ blank: true }) : win;
    normal.createTab({ url, active: true });
    this.showWindow(normal);
  }

  openExtensionSidePanel(win, id) {
    if (win.private) throw new Error("Las extensiones no están disponibles en ventanas privadas.");
    if (win.sidePanel?.extensionId === id) { win.closeSidePanel(); return; }
    const info = this.extensions.info(id);
    win.openSidePanel({ id, name: info?.name || id }, this.extensions.sidePanelUrl(id));
  }

  // ── Favoritos ──────────────────────────────────────────────────────────────
  bookmarkTab(tab, { parentId = "bar", openEditor = true } = {}) {
    if (!tab || !(U.isWebUrl(tab.url) || /^file:/i.test(tab.url))) throw new Error("Esta página no se puede agregar a favoritos.");
    let node = this.bookmarks.findByUrl(tab.url);
    if (!node) node = this.bookmarks.add({ parentId, title: tab.title, url: tab.url });
    if (openEditor) void this.openBookmarkBubble(tab.window, node.id);
    return node;
  }

  async openBookmarkBubble(win, nodeId = null) {
    const tab = win.activeTab;
    if (!tab) return;
    let node = nodeId ? this.bookmarks.find(nodeId)?.node : this.bookmarks.findByUrl(tab.url);
    let created = false;
    if (!node) {
      if (!(U.isWebUrl(tab.url) || /^file:/i.test(tab.url))) { this.toast(win, "Esta página no se puede agregar a favoritos"); return; }
      node = this.bookmarks.add({ parentId: "bar", title: tab.title, url: tab.url });
      created = true;
    }
    const parent = this.bookmarks.find(node.id)?.parent;
    await win.openOverlay("bookmark", { id: node.id, title: node.title, url: node.url, parentId: parent?.id || "bar", created, folders: this.bookmarks.folders() }, win.anchors?.star || null);
  }

  async editBookmark(win, id) {
    const found = this.bookmarks.find(id);
    if (!found) return;
    await win.openOverlay("bookmark-edit", { id, type: found.node.type, title: found.node.title, url: found.node.url || "", parentId: found.parent?.id || "bar", folders: this.bookmarks.folders() });
  }

  async addBookmarkFolder(win, parentId = "bar") {
    await win.openOverlay("bookmark-folder", { parentId, folders: this.bookmarks.folders() });
  }

  bookmarkAllTabs(win) {
    const tabs = win.tabs.filter(t => U.isWebUrl(t.url));
    if (!tabs.length) return;
    const folder = this.bookmarks.addFolder({ parentId: "other", title: "Pestañas " + new Date().toLocaleDateString("es-AR") });
    for (const t of tabs) this.bookmarks.add({ parentId: folder.id, title: t.title, url: t.url });
    this.toast(win, `Se guardaron ${tabs.length} pestañas en "Otros favoritos"`);
  }

  // ── Configuración ──────────────────────────────────────────────────────────
  updateSettings(patch = {}) {
    const allowed = Object.keys(DEFAULT_SETTINGS);
    const next = { ...this.settings };
    for (const [k, v] of Object.entries(patch || {})) if (allowed.includes(k) && k !== "migratedLegacy") next[k] = v;
    if (next.searchEngine && !U.SEARCH_ENGINES[next.searchEngine]) next.searchEngine = "google";
    if (typeof next.downloadDir === "string" && next.downloadDir && !path.isAbsolute(next.downloadDir)) next.downloadDir = "";
    if (next.homePage === "custom" && next.homeUrl) { try { this.resolveInput(next.homeUrl); } catch { throw new Error("La página de inicio no es válida."); } }
    this.settingsFile.data = normalizeSettings(next);
    this.settingsFile.save();
    if ("spellcheck" in patch || "spellcheckLanguages" in patch) {
      for (const ses of [this.session, this.privatePartitionName ? session.fromPartition(this.privatePartitionName) : null].filter(Boolean)) {
        try { ses.setSpellCheckerEnabled(!!this.settings.spellcheck); if (process.platform !== "darwin") ses.setSpellCheckerLanguages(this.validSpellLanguages(ses)); } catch {}
      }
    }
    this.refreshAllWindows();
    this.pageBroadcast(null, "settings-changed", this.publicSettings());
    return this.publicSettings();
  }

  publicSettings() {
    const s = this.settings;
    return { ...s, windowBounds: undefined, migratedLegacy: undefined, effectiveDownloadDir: this.downloads.defaultDirectory(), engines: Object.values(U.SEARCH_ENGINES).map(e => ({ id: e.id, name: e.name })), spellcheckAvailable: this.session.availableSpellCheckerLanguages || [] };
  }

  resetSettings() {
    const keep = { windowBounds: this.settings.windowBounds, migratedLegacy: true };
    this.settingsFile.data = normalizeSettings({ ...DEFAULT_SETTINGS, ...keep });
    this.settingsFile.save();
    this.refreshAllWindows();
    this.pageBroadcast(null, "settings-changed", this.publicSettings());
  }

  async clearBrowsingData({ range = "all", history = false, downloads = false, cookies = false, cache = false, permissions = false } = {}) {
    const ranges = { hour: 3600e3, day: 86400e3, week: 7 * 86400e3, month: 28 * 86400e3 };
    const since = ranges[range] ? Date.now() - ranges[range] : 0;
    if (history) this.history.clear(since);
    if (downloads) {
      this.downloads.file.data.items = this.downloads.entries.filter(e => e.state === "progressing" || e.state === "paused" || (since && (e.startTime || 0) < since));
      this.downloads.file.save();
      this.downloads.emit("changed");
    }
    if (cookies) {
      // Se borran los datos de los sitios, pero no los de las extensiones (su service worker
      // y su almacenamiento): si no, QBIT Extension y las demás dejarían de funcionar.
      const excludeOrigins = this.extensions.sessionExtensions.getAllExtensions().map(e => "chrome-extension://" + e.id);
      await this.session.clearData({ dataTypes: ["cookies", "localStorage", "indexedDB", "webSQL", "serviceWorkers", "fileSystems", "backgroundFetch", "cache"], excludeOrigins }).catch(error => console.warn("[QBIT Browser] clearData:", error?.message || error));
    }
    if (cache) await this.session.clearCache().catch(() => {});
    if (permissions) this.permissions.clearAll();
    if (cookies) this.extensions.ensureKeepAliveWorkers();
    return { ok: true };
  }

  // ── Interfaz y avisos ──────────────────────────────────────────────────────
  refreshAllWindows() {
    for (const w of this.windows) w.scheduleState();
  }

  notifyAll(event, payload) {
    for (const w of this.windows) w.sendShell(event, payload);
  }

  toast(win, message) {
    (win || this.lastFocusedWindow())?.sendShell("toast", { message });
  }

  showError(win, error) {
    const message = error?.message || String(error || "Ocurrió un error.");
    console.warn("[QBIT Browser]", message);
    (win || this.lastFocusedWindow())?.sendShell("toast", { message, error: true });
  }

  pageBroadcast(page, event, payload) {
    for (const tab of this.allTabs()) {
      if (tab.webContents.isDestroyed()) continue;
      const name = U.internalPageName(tab.webContents.getURL());
      if (!name || (page && name !== page)) continue;
      try { tab.webContents.send("qbit-browser:page-event", event, payload); } catch {}
    }
  }

  onDownloadsChanged() {
    this.refreshAllWindows();
    this.pageBroadcast("downloads", "downloads-changed");
    for (const w of this.windows) if (w.overlayState?.kind === "downloads") w.updateOverlay("downloads", { items: this.downloads.list({ includePrivate: w.private }).slice(0, 8) });
  }

  onDownloadStarted(entry, wc) {
    const tab = this.tabByWebContents(wc);
    const win = tab?.window || this.lastFocusedWindow();
    // Si la descarga se abrió en una pestaña vacía (enlace con target=_blank), se cierra esa pestaña.
    if (tab && !tab.lastCommittedUrl && tab.window.tabs.length > 1) setTimeout(() => this.closeTab(tab, { force: true }), 100);
    if (win && this.settings.openDownloadsBubble && !win.overlayState) setTimeout(() => { void win.openOverlay("downloads", { items: this.downloads.list({ includePrivate: win.private }).slice(0, 8), auto: true }, win.anchors?.downloads || null); }, 150);
  }

  // ── Sesión (pestañas abiertas) ─────────────────────────────────────────────
  saveSession(immediate = false) {
    if (!this.sessionFile) return;
    clearTimeout(this.saveSessionTimer);
    const write = () => {
      const normal = this.windows.filter(w => w.isAlive() && !w.private && !w.popup && w.tabs.length);
      if (!normal.length && !immediate) return; // se conserva la última sesión guardada
      this.sessionFile.data = {
        savedAt: Date.now(),
        windows: normal.map(w => ({ active: Math.max(0, w.tabs.indexOf(w.activeTab)), tabs: w.tabs.filter(t => t.url && !/^chrome-error:/.test(t.url)).map(t => ({ url: t.url, title: t.title, pinned: t.pinned })) }))
      };
      const main = normal[0];
      if (main && !main.win.isMinimized() && !main.win.isFullScreen()) {
        const bounds = main.win.getNormalBounds();
        this.settingsFile.data.windowBounds = { ...bounds, maximized: main.win.isMaximized() };
        this.settingsFile.save();
      }
      this.sessionFile.save();
    };
    if (immediate) write(); else this.saveSessionTimer = setTimeout(write, 800);
  }

  flushAll() {
    this.saveSession(true);
    for (const f of [this.settingsFile, this.sessionFile, this.faviconsFile]) f?.flush();
    this.history?.flush();
    this.bookmarks?.flush();
    this.downloads?.flush();
    this.permissions?.flush();
    this.extensions?.flush();
  }

  // ── Migración desde la versión anterior del navegador ─────────────────────
  migrateLegacy(data) {
    if (this.settings.migratedLegacy) return { ok: true, skipped: true };
    const summary = { bookmarks: 0, history: 0 };
    try {
      const bookmarks = Array.isArray(data?.bookmarks) ? data.bookmarks : [];
      const byFolder = new Map();
      for (const b of bookmarks) {
        if (!b || typeof b.url !== "string" || !/^https?:/i.test(b.url) || this.bookmarks.findByUrl(b.url)) continue;
        const folder = String(b.folder || "General").slice(0, 60);
        if (!byFolder.has(folder)) byFolder.set(folder, []);
        byFolder.get(folder).push(b);
      }
      for (const [folder, items] of byFolder) {
        const parentId = folder === "General" ? "bar" : (this.bookmarks.roots.bar.children.find(n => n.type === "folder" && n.title === folder) || this.bookmarks.addFolder({ parentId: "bar", title: folder })).id;
        for (const b of items) { this.bookmarks.add({ parentId, title: String(b.title || b.url), url: b.url }); summary.bookmarks++; }
      }
      const history = Array.isArray(data?.history) ? data.history : [];
      for (const h of history.slice().reverse()) {
        if (!h || typeof h.url !== "string" || !/^https?:/i.test(h.url)) continue;
        this.history.add({ url: h.url, title: String(h.title || ""), time: Number(h.visitedAt) || Date.now() });
        summary.history++;
      }
    } catch (error) { console.warn("[QBIT Browser] Migración:", error?.message || error); }
    this.settingsFile.data.migratedLegacy = true;
    this.settingsFile.save();
    return { ok: true, ...summary };
  }

  // ── Sugerencias de la barra de direcciones ────────────────────────────────
  suggest(win, text) {
    const q = String(text || "").trim();
    if (!q) return { items: [], inline: "" };
    const engine = U.engineFor(this.settings.searchEngine);
    let typed;
    try { typed = U.normalizeInput(q, this.settings.searchEngine); } catch { typed = { url: U.searchUrl(q, this.settings.searchEngine), kind: "search" }; }
    const items = [];
    const seen = new Set();
    const push = item => { if (!item.url || seen.has(item.url)) return; seen.add(item.url); items.push(item); };
    const lower = q.toLowerCase();
    let inline = "";
    const matches = win.private ? [] : this.history.topMatches(q, 6);
    const prefixMatch = matches.find(m => m.prefix);
    if (prefixMatch && !/\s/.test(q)) {
      const stripped = prefixMatch.url.replace(/^https?:\/\/(www\.)?/i, "");
      const host = stripped.split("/")[0];
      const candidate = host.toLowerCase().startsWith(lower) ? host : stripped.toLowerCase().startsWith(lower) ? stripped.replace(/\/$/, "") : "";
      if (candidate && candidate.length > q.length) inline = candidate.slice(q.length);
    }
    if (inline) {
      const full = q + inline;
      const url = matches.find(m => m.url.replace(/^https?:\/\/(www\.)?/i, "").toLowerCase().startsWith(full.toLowerCase()))?.url || U.normalizeInput(full, this.settings.searchEngine).url;
      push({ type: "history", title: prefixMatch.title || full, url, display: full, completion: true });
    }
    if (typed.kind === "search") push({ type: "search", title: q, url: typed.url, display: q + " — Buscar en " + engine.name });
    else push({ type: "url", title: typed.url, url: typed.url, display: typed.url });
    for (const t of this.allTabs()) {
      if (t.window.private !== win.private || t === win.activeTab) continue;
      if ((t.title + " " + t.url).toLowerCase().includes(lower) && items.length < 4 && U.isWebUrl(t.url)) items.push({ type: "tab", title: t.title, url: t.url, tabId: t.id, display: t.title, favicon: t.favicon });
    }
    if (!win.private) {
      for (const b of this.bookmarks.all()) {
        if (items.length >= 7) break;
        if ((b.title + " " + b.url).toLowerCase().includes(lower)) push({ type: "bookmark", title: b.title, url: b.url, display: b.title, favicon: this.faviconFor(b.url) });
      }
    }
    for (const m of matches) push({ type: "history", title: m.title || m.url, url: m.url, display: m.title || m.url, favicon: this.faviconFor(m.url) });
    return { items: items.slice(0, 9), inline };
  }

  async suggestRemote(win, text) {
    const q = String(text || "").trim();
    if (!q || win.private || !this.settings.searchSuggestions || q.length > 200) return [];
    const engine = U.engineFor(this.settings.searchEngine);
    if (!engine.suggest) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await net.fetch(engine.suggest.replace("%s", encodeURIComponent(q)), { signal: controller.signal, session: this.session });
      if (!response.ok) return [];
      const textBody = await response.text();
      let list = [];
      try {
        const data = JSON.parse(textBody);
        if (Array.isArray(data) && Array.isArray(data[1])) list = data[1];
        else if (Array.isArray(data)) list = data.map(x => x?.phrase || x?.q || x).filter(x => typeof x === "string");
        else if (Array.isArray(data?.gossip?.results)) list = data.gossip.results.map(r => r.key);
      } catch {}
      return list.filter(s => typeof s === "string" && s.trim()).slice(0, 6).map(s => ({ type: "suggest", title: s, url: U.searchUrl(s, this.settings.searchEngine), display: s }));
    } catch { return []; }
    finally { clearTimeout(timer); }
  }

  // ── Páginas internas (qbit://) ──────────────────────────────────────────────
  async serveInternal(request) {
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
    let url;
    try { url = new URL(request.url); } catch { return new Response("Dirección no válida", { status: 400, headers }); }
    const page = url.hostname === "home" ? "newtab" : url.hostname;
    if (!Object.prototype.hasOwnProperty.call(U.INTERNAL_PAGES, page) || page === "error") return new Response("No encontrado", { status: 404, headers });
    let file;
    if (url.pathname === "/" || url.pathname === "") file = path.join(PAGES_DIR, page + ".html");
    else if (url.pathname.startsWith("/assets/")) file = path.join(PAGES_DIR, "assets", path.normalize(decodeURIComponent(url.pathname.slice(8))).replace(/^(\.\.[/\\])+/, ""));
    else return new Response("No encontrado", { status: 404, headers });
    if (!file.startsWith(PAGES_DIR + path.sep)) return new Response("No permitido", { status: 403, headers });
    try {
      const body = await fs.promises.readFile(file);
      const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
      const csp = "default-src 'self'; img-src 'self' data: https: http: qbit:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
      return new Response(body, { status: 200, headers: { ...headers, "content-type": type, "content-security-policy": csp } });
    } catch {
      return new Response("No encontrado", { status: 404, headers });
    }
  }

  // ── IPC ────────────────────────────────────────────────────────────────────
  windowForShell(sender) {
    return this.windows.find(w => w.isAlive() && w.win.webContents === sender) || null;
  }

  windowForOverlay(sender) {
    return this.windows.find(w => w.overlay && w.overlay.webContents === sender) || null;
  }

  registerIpc() {
    ipcMain.handle("qbit-browser:shell", async (event, method, args = []) => {
      const win = this.windowForShell(event.sender);
      if (!win) throw new Error("No autorizado.");
      const fn = this.shellMethods[method];
      if (!fn) throw new Error("Acción desconocida: " + method);
      return fn.call(this, win, ...(Array.isArray(args) ? args : []));
    });
    ipcMain.handle("qbit-browser:overlay", async (event, method, args = []) => {
      const win = this.windowForOverlay(event.sender);
      if (!win) throw new Error("No autorizado.");
      const fn = this.overlayMethods[method];
      if (!fn) throw new Error("Acción desconocida: " + method);
      return fn.call(this, win, ...(Array.isArray(args) ? args : []));
    });
    ipcMain.handle("qbit-browser:page", async (event, method, args = []) => {
      const tab = this.tabByWebContents(event.sender);
      const frameUrl = event.senderFrame?.url || "";
      if (!tab || event.senderFrame !== event.sender.mainFrame || !U.isInternalUrl(frameUrl)) throw new Error("No autorizado.");
      const fn = this.pageMethods[method];
      if (!fn) throw new Error("Acción desconocida: " + method);
      return fn.call(this, tab, ...(Array.isArray(args) ? args : []));
    });
    ipcMain.handle("qbit-browser:error-page", async (event, method) => {
      const tab = this.tabByWebContents(event.sender);
      // El puente qbitErrorPage solo existe en las páginas de error de Chromium (ver page-preload.cjs).
      // Chromium informa como dirección del marco la que falló.
      const frameUrl = event.senderFrame?.url || "";
      if (!tab || !tab.error || event.senderFrame !== event.sender.mainFrame || !(/^chrome-error:/.test(frameUrl) || frameUrl === tab.error.url)) throw new Error("No autorizado.");
      const url = tab.error.url;
      if (method === "retry") { tab.error = null; await tab.loadURL(url); return true; }
      if (method === "goBack") {
        const h = tab.webContents.navigationHistory;
        tab.error = null;
        if (h.canGoBack()) h.goBack(); else await tab.loadURL(this.newTabUrl());
        return true;
      }
      if (method === "proceed" && tab.error.certificate) {
        this.permissions.addCertificateException(url);
        tab.certificateBypassed = true;
        tab.error = null;
        await tab.loadURL(url);
        return true;
      }
      throw new Error("Acción desconocida.");
    });
  }

  registerAppEvents() {
    app.on("certificate-error", (event, wc, url, error, certificate, callback, isMainFrame) => {
      const tab = this.tabByWebContents(wc);
      if (!tab) return; // no es del navegador: comportamiento por defecto
      if (this.permissions.hasCertificateException(url)) { event.preventDefault(); callback(true); return; }
      callback(false);
      void isMainFrame; void certificate; void error;
    });
    app.on("login", (event, wc, details, authInfo, callback) => {
      const tab = this.tabByWebContents(wc);
      if (!tab) return;
      event.preventDefault();
      void this.askCredentials(tab, details, authInfo).then(creds => { if (creds) callback(creds.username, creds.password); else callback(); });
    });
    app.on("before-quit", () => { this.quitting = true; this.ai?.rejectAll("QBIT se cerró."); this.flushAll(); });
  }

  async askCredentials(tab, details, authInfo) {
    const win = tab.window;
    win.activate(tab);
    return new Promise(resolve => {
      void win.openOverlay("auth", { host: authInfo.host + (authInfo.port && ![80, 443].includes(authInfo.port) ? ":" + authInfo.port : ""), realm: authInfo.realm || "", proxy: !!authInfo.isProxy, url: details.url }).then(() => {
        if (win.overlayState?.kind === "auth") win.overlayState.resolve = resolve;
        else resolve(null);
      });
    });
  }
}

// ── Métodos invocables desde la interfaz de la ventana ───────────────────────
QbitBrowser.prototype.shellMethods = {
  getState(win) { return win.state(); },
  setChromeHeight(win, h) { win.setChromeHeight(h); return true; },
  setAnchors(win, anchors) { win.anchors = anchors && typeof anchors === "object" ? anchors : {}; return true; },
  async navigate(win, text, disposition) { await this.navigateFromShell(win, String(text || ""), disposition); return true; },
  back(win) { win.activeTab?.webContents.navigationHistory.goBack(); return true; },
  forward(win) { win.activeTab?.webContents.navigationHistory.goForward(); return true; },
  historyMenu(win, dir, point) {
    const tab = win.activeTab;
    if (!tab) return false;
    const h = tab.webContents.navigationHistory;
    const entries = h.getAllEntries();
    const index = h.getActiveIndex();
    const list = dir < 0 ? entries.slice(0, index).map((e, i) => ({ e, i })).reverse() : entries.slice(index + 1).map((e, i) => ({ e, i: index + 1 + i }));
    const template = list.slice(0, 15).map(({ e, i }) => ({ label: (e.title || e.url).slice(0, 60), click: () => h.goToIndex(i) }));
    template.push({ type: "separator" }, { label: "Mostrar historial completo", click: () => this.openInternal(win, "history") });
    if (this.testHooks?.onMenu) { this.testHooks.onMenu("history-nav", require("electron").Menu.buildFromTemplate(template), {}); return true; }
    this.menus.popup(template, win, point ? { x: Math.round(point.x), y: Math.round(point.y) } : {});
    return true;
  },
  reload(win, ignoreCache) { win.activeTab?.reload(!!ignoreCache); return true; },
  stop(win) { win.activeTab?.webContents.stop(); return true; },
  home(win) { this.goHome(win); return true; },
  newTab(win) { win.createTab({ active: true }); return true; },
  closeTab(win, id) { const t = win.getTab(id); if (t) this.closeTab(t); return true; },
  selectTab(win, id) { const t = win.getTab(id); if (!t) throw new Error("La pestaña ya no existe."); win.activate(t); return true; },
  moveTab(win, id, index) { const t = win.getTab(id); if (t) win.moveTab(t, index); return true; },
  tabMenu(win, id, point) { const t = win.getTab(id); if (t) this.menus.tabContextMenu(win, t, point); return true; },
  toggleMute(win, id) { const t = win.getTab(id); if (t) { t.webContents.setAudioMuted(!t.webContents.isAudioMuted()); t.changed("audio"); } return true; },
  reopenClosed(win) { this.reopenClosed(win); return true; },
  suggest(win, text) { return this.suggest(win, text); },
  suggestRemote(win, text) { return this.suggestRemote(win, text); },
  switchToTab(win, id) { const t = this.tabById(id); if (t) { t.window.activate(t); this.showWindow(t.window); } return true; },
  async openOverlay(win, kind, anchor) {
    if (win.overlayState?.kind === kind) { win.closeOverlay(); return false; }
    const data = this.overlayData(win, kind);
    await win.openOverlay(kind, data, anchor || null);
    return true;
  },
  closeOverlay(win) { win.closeOverlay(); return true; },
  async omniboxShow(win, anchor, items, selected) {
    if (!items?.length) { if (win.overlayState?.kind === "omnibox") win.closeOverlay(); return true; }
    const data = { items, selected, height: 12 + items.length * 34 };
    if (win.overlayState?.kind === "omnibox") { win.overlayState.anchor = anchor; win.updateOverlay("omnibox", data); }
    else await win.openOverlay("omnibox", data, anchor);
    return true;
  },
  omniboxHide(win) { if (win.overlayState?.kind === "omnibox") win.closeOverlay(); return true; },
  find(win, text, forward, findNext) {
    const t = win.activeTab;
    if (!t) return false;
    const q = String(text || "").slice(0, 500);
    if (!q) { t.webContents.stopFindInPage("clearSelection"); win.sendShell("find-result", { tabId: t.id, active: 0, matches: 0, final: true }); return true; }
    // En Electron, findNext:true inicia una búsqueda nueva y false busca la siguiente coincidencia.
    t.webContents.findInPage(q, { forward: forward !== false, findNext: !findNext, matchCase: false });
    return true;
  },
  stopFind(win, action) { win.activeTab?.webContents.stopFindInPage(action === "activate" ? "activateSelection" : "clearSelection"); return true; },
  setFindOpen(win, open) { win.findOpen = !!open; return true; },
  zoom(win, direction) { this.zoom(win.activeTab, direction); return true; },
  bookmarkClick(win, id, modifiers = {}) {
    const node = this.bookmarks.find(id)?.node;
    if (!node || node.type !== "url") return false;
    if (modifiers.ctrl || modifiers.middle) win.createTab({ url: node.url, active: !!modifiers.shift });
    else if (modifiers.shift) this.openInNewWindow(node.url, { private: win.private });
    else if (win.activeTab) void win.activeTab.loadURL(node.url);
    else win.createTab({ url: node.url });
    return true;
  },
  bookmarkMenu(win, id, point) { this.menus.bookmarkContextMenu(win, id, point); return true; },
  bookmarkFolder(win, id, point) { this.menus.bookmarkFolderMenu(win, id, point); return true; },
  otherBookmarks(win, point) { this.menus.bookmarkFolderMenu(win, "other", point); return true; },
  bookmarkStar(win) { return this.openBookmarkBubble(win); },
  extensionMenu(win, id, point) { this.menus.extensionContextMenu(win, id, point); return true; },
  closeSidePanel(win) { win.closeSidePanel(); return true; },
  reloadCrashed(win) { win.activeTab?.reload(); return true; },
  migrateLegacy(win, data) { return this.migrateLegacy(data); },
  openInternal(win, page) { if (!U.INTERNAL_PAGES[page]) throw new Error("Página desconocida."); this.openInternal(win, page); return true; },
  exitFullScreen(win) { if (win.htmlFullScreen) { win.activeTab?.webContents.executeJavaScript("document.fullscreenElement&&document.exitFullscreen()", true).catch(() => {}); win.setHtmlFullScreen(false); } else if (win.win.isFullScreen()) win.toggleBrowserFullScreen(); return true; },
  focusPage(win) { try { win.activeTab?.webContents.focus(); } catch {} return true; },
  setExtensionsBar(win, rect) { win.extensionsBar = rect; return true; }
};

// ── Datos de los menús emergentes ────────────────────────────────────────────
QbitBrowser.prototype.overlayData = function overlayData(win, kind) {
  const tab = win.activeTab;
  if (kind === "appmenu") {
    const recentHistory = win.private ? [] : this.history.query({ limit: 40 }).filter((v, i, arr) => arr.findIndex(x => x.url === v.url) === i).slice(0, 8).map(v => ({ title: v.title || v.url, url: v.url, favicon: this.faviconFor(v.url) }));
    return {
      private: win.private,
      zoom: tab ? Math.round(tab.webContents.getZoomFactor() * 100) : 100,
      fullscreen: win.win.isFullScreen(),
      canReopen: this.recentlyClosed.length > 0,
      recentlyClosed: this.recentlyClosed.slice(0, 8).map((r, i) => ({ index: i, type: r.type, title: r.type === "window" ? `${r.tabs.length} pestaña${r.tabs.length === 1 ? "" : "s"}` : r.title || r.url, url: r.url || null, favicon: r.url ? this.faviconFor(r.url) : null })),
      recentHistory,
      bookmarks: this.bookmarks.roots.bar.children.slice(0, 30).map(n => this.bookmarkView(n)),
      otherBookmarks: this.bookmarks.roots.other.children.slice(0, 30).map(n => this.bookmarkView(n)),
      showBookmarksBar: this.settings.showBookmarksBar,
      extensions: win.private ? [] : this.extensions.list().filter(e => e.enabled).map(e => ({ id: e.id, name: e.name, icon: e.icon, hasOptions: e.hasOptions })),
      canBookmark: !!tab && U.isWebUrl(tab.url),
      bookmarked: !!tab && !!this.bookmarks.findByUrl(tab.url),
      isWeb: !!tab && U.isWebUrl(tab.url),
      downloadsActive: this.downloads.summary(win.private).active
    };
  }
  if (kind === "downloads") return { items: this.downloads.list({ includePrivate: win.private }).slice(0, 8) };
  if (kind === "tabsearch") return { items: this.tabSearchItems(win) };
  if (kind === "extensions") return { private: win.private, partition: this.partition, items: win.private ? [] : this.extensions.list().map(e => ({ id: e.id, name: e.name, icon: e.icon, enabled: e.enabled, pinned: e.pinned, integrated: e.integrated, hasAction: e.hasAction, hasSidePanel: e.hasSidePanel })) };
  if (kind === "siteinfo") {
    const url = tab?.url || "";
    const origin = U.originOf(url);
    return {
      url, host: U.hostOf(url), origin, security: tab ? tab.security() : null,
      permissions: origin ? this.permissions.forSite(origin, win.private) : [],
      certificateBypassed: !!tab?.certificateBypassed,
      internal: U.isInternalUrl(url)
    };
  }
  return {};
};

// ── Métodos invocables desde los menús emergentes ────────────────────────────
QbitBrowser.prototype.overlayMethods = {
  close(win) { win.closeOverlay(true); return true; },
  resize(win, height) { win.setOverlayHeight(Number(height) || 60); return true; },
  omniboxPick(win, index, modifiers) { win.sendShell("omnibox-pick", { index, modifiers: modifiers || {} }); return true; },
  async menuAction(win, action, arg) {
    const tab = win.activeTab;
    win.closeOverlay();
    switch (action) {
      case "newTab": win.createTab({ active: true }); break;
      case "newWindow": this.createWindow({ restore: false }); break;
      case "newPrivateWindow": this.createWindow({ private: true }); break;
      case "reopen": {
        const index = Number(arg);
        if (Number.isInteger(index) && index > 0) { const [r] = this.recentlyClosed.splice(index, 1); if (r) this.recentlyClosed.unshift(r); }
        this.reopenClosed(win);
        break;
      }
      case "openUrl": if (arg) { if (tab) await tab.loadURL(String(arg)); else win.createTab({ url: String(arg) }); } break;
      case "openUrlNewTab": if (arg) win.createTab({ url: String(arg), active: true }); break;
      case "history": this.openInternal(win, "history"); break;
      case "downloads": this.openInternal(win, "downloads"); break;
      case "bookmarks": this.openInternal(win, "bookmarks"); break;
      case "bookmarkPage": await this.openBookmarkBubble(win); break;
      case "bookmarkAllTabs": this.bookmarkAllTabs(win); break;
      case "toggleBookmarksBar": this.updateSettings({ showBookmarksBar: !this.settings.showBookmarksBar }); break;
      case "zoomIn": this.zoom(tab, "in"); await win.openOverlay("appmenu", this.overlayData(win, "appmenu"), win.anchors?.menu || null); break;
      case "zoomOut": this.zoom(tab, "out"); await win.openOverlay("appmenu", this.overlayData(win, "appmenu"), win.anchors?.menu || null); break;
      case "zoomReset": this.zoom(tab, "reset"); break;
      case "fullscreen": win.toggleBrowserFullScreen(); break;
      case "print": this.print(tab); break;
      case "find": win.sendShell("open-find", {}); break;
      case "savePage": await this.savePage(tab); break;
      case "savePdf": await this.savePdf(tab); break;
      case "qr": if (tab && U.isWebUrl(tab.url)) await this.showQr(win, tab.url); break;
      case "translate": this.translatePage(tab); break;
      case "viewSource": this.viewSource(tab); break;
      case "devtools": tab?.webContents.openDevTools({ mode: "detach" }); break;
      case "taskManager": this.openInternal(win, "about", "#procesos"); break;
      case "clearData": this.openInternal(win, "settings", "#borrar-datos"); break;
      case "extensions": this.openInternal(win, "extensions"); break;
      case "webStore": (win.private ? (this.lastFocusedWindow({ normal: true }) || this.createWindow({ blank: true })) : win).createTab({ url: "https://chromewebstore.google.com/", active: true }); break;
      case "extensionOptions": this.openExtensionOptions(win, String(arg)); break;
      case "settings": this.openInternal(win, "settings"); break;
      case "about": this.openInternal(win, "about"); break;
      case "shortcuts": this.openInternal(win, "about", "#atajos"); break;
      case "support": win.createTab({ url: "https://qbit.uno/support.html", active: true }); break;
      case "cut": tab?.webContents.cut(); break;
      case "copy": tab?.webContents.copy(); break;
      case "paste": tab?.webContents.paste(); break;
      case "openFile": await this.openFile(win); break;
      case "exit": this.exitBrowser(); break;
      default: throw new Error("Acción desconocida.");
    }
    return true;
  },
  async downloadAction(win, id, action) {
    const d = this.downloads;
    switch (action) {
      case "open": await d.open(id); win.closeOverlay(); break;
      case "show": d.show(id); break;
      case "pause": d.pause(id); break;
      case "resume": await d.resume(id); break;
      case "cancel": d.cancel(id); break;
      case "retry": d.retry(id); break;
      case "remove": d.removeEntry(id); break;
      case "copyLink": { const e = d.find(id); if (e) await clipboard.writeText(e.url); break; }
      case "all": win.closeOverlay(); this.openInternal(win, "downloads"); break;
      default: throw new Error("Acción desconocida.");
    }
    return true;
  },
  sitePermission(win, origin, key, value) { this.permissions.set(origin, key, value, win.private); return this.overlayData(win, "siteinfo"); },
  async clearSiteData(win, origin) {
    if (!U.parseUrl(origin)) return false;
    const ses = this.sessionFor(win.private);
    await ses.clearStorageData({ origin, storages: ["cookies", "localstorage", "indexdb", "serviceworkers", "cachestorage", "filesystem", "websql"] });
    this.permissions.clearSite(origin);
    win.closeOverlay();
    win.activeTab?.reload();
    this.toast(win, "Se borraron los datos del sitio");
    return true;
  },
  openSiteSettings(win) { win.closeOverlay(); this.openInternal(win, "settings", "#sitios"); return true; },
  bookmarkSave(win, { id, title, url, parentId }) {
    const found = this.bookmarks.find(id);
    if (!found) throw new Error("El favorito ya no existe.");
    this.bookmarks.update(id, { title, url: found.node.type === "url" ? url : undefined });
    if (parentId && found.parent?.id !== parentId) this.bookmarks.move(id, parentId);
    win.closeOverlay(true);
    return true;
  },
  bookmarkRemove(win, id) { this.bookmarks.remove(id); win.closeOverlay(true); return true; },
  bookmarkNewFolder(win, { parentId, title }) { const f = this.bookmarks.addFolder({ parentId: parentId || "bar", title }); win.closeOverlay(true); return f.id; },
  bookmarkManager(win) { win.closeOverlay(); this.openInternal(win, "bookmarks"); return true; },
  authSubmit(win, creds) {
    const resolve = win.overlayState?.resolve;
    if (win.overlayState) win.overlayState.resolve = null;
    win.closeOverlay(true);
    if (resolve) resolve(creds && typeof creds.username === "string" ? { username: creds.username, password: String(creds.password || "") } : null);
    return true;
  },
  extensionPin(win, id, pinned) { this.extensions.pin(id, !!pinned); return this.overlayData(win, "extensions"); },
  extensionManage(win, id) { win.closeOverlay(); this.openInternal(win, "extensions", id ? "?id=" + id : ""); return true; },
  extensionSidePanel(win, id) { win.closeOverlay(); this.openExtensionSidePanel(win, id); return true; },
  extensionMenu(win, id, point) { this.menus.extensionContextMenu(win, id, point); return true; },
  webStore(win) { return this.overlayMethods.menuAction.call(this, win, "webStore"); },
  async qrSave(win, dataUrl) {
    const pick = await dialog.showSaveDialog(win.win, { title: "Guardar código QR", defaultPath: path.join(this.downloads.defaultDirectory(), "codigo-qr.png"), filters: [{ name: "Imagen PNG", extensions: ["png"] }] });
    if (pick.canceled || !pick.filePath) return false;
    fs.writeFileSync(pick.filePath, Buffer.from(String(dataUrl).replace(/^data:image\/png;base64,/, ""), "base64"));
    win.closeOverlay();
    this.toast(win, "Código QR guardado");
    return true;
  },
  async copyText(win, text) { await clipboard.writeText(String(text || "")); return true; },
  switchTab(win, id) { const t = this.tabById(id); if (!t) throw new Error("La pestaña ya no existe."); win.closeOverlay(); t.window.activate(t); this.showWindow(t.window); return true; },
  closeTab(win, id) { const t = this.tabById(id); if (t) this.closeTab(t, { force: true }); return this.tabSearchItems(win); }
};

QbitBrowser.prototype.tabSearchItems = function tabSearchItems(win) {
  return this.allTabs().filter(t => t.private === win.private && !t.destroyed).map(t => ({ id: t.id, title: t.title, url: t.url, favicon: t.favicon }));
};

// ── Métodos invocables desde las páginas internas (qbit://) ─────────────────
QbitBrowser.prototype.pageMethods = {
  async navigate(tab, text, disposition) { await this.navigateFromShell(tab.window, String(text || ""), disposition === "newtab" ? "newtab" : disposition === "background" ? "background" : "current"); return true; },
  openInternal(tab, page, suffix) { if (!U.INTERNAL_PAGES[page]) throw new Error("Página desconocida."); this.openInternal(tab.window, page, suffix || ""); return true; },
  getSettings() { return this.publicSettings(); },
  updateSettings(tab, patch) { return this.updateSettings(patch); },
  resetSettings() { this.resetSettings(); return this.publicSettings(); },
  async chooseDownloadDir(tab) {
    const pick = await dialog.showOpenDialog(tab.window.win, { title: "Carpeta de descargas", defaultPath: this.downloads.defaultDirectory(), properties: ["openDirectory", "createDirectory"] });
    if (pick.canceled || !pick.filePaths[0]) return this.publicSettings();
    return this.updateSettings({ downloadDir: pick.filePaths[0] });
  },
  clearBrowsingData(tab, options) { return this.clearBrowsingData(options || {}); },
  siteSettings() { return this.permissions.siteList(); },
  setSitePermission(tab, origin, key, value) { this.permissions.set(origin, key, value, false); return this.permissions.siteList(); },
  clearSitePermissions(tab, origin) { if (origin) this.permissions.clearSite(origin); else this.permissions.clearAll(); return this.permissions.siteList(); },
  async classroomConnect() {
    if (typeof this.deps.classroomConnect !== "function") throw new Error("La conexión con Google Classroom no está disponible.");
    return this.deps.classroomConnect();
  },
  newTabData(tab) {
    return { shortcuts: this.settings.shortcuts, engine: U.engineFor(this.settings.searchEngine).name, private: tab.private, favicons: Object.fromEntries(this.settings.shortcuts.map(s => [s.url, this.faviconFor(s.url)])) };
  },
  saveShortcuts(tab, list) {
    const clean = (Array.isArray(list) ? list : []).filter(s => s && typeof s.title === "string" && typeof s.url === "string").map(s => ({ title: s.title.trim().slice(0, 60) || s.url, url: this.resolveInput(s.url) })).slice(0, 24);
    return this.updateSettings({ shortcuts: clean }).shortcuts;
  },
  historyQuery(tab, opts) {
    const items = this.history.query({ text: opts?.text || "", limit: Math.min(500, Number(opts?.limit) || 150), before: Number(opts?.before) || Infinity });
    return { enabled: this.settings.historyEnabled, items: items.map(v => ({ ...v, favicon: this.faviconFor(v.url) })) };
  },
  historyRemove(tab, ids) { this.history.remove(Array.isArray(ids) ? ids.map(String) : []); return true; },
  historyClear(tab, range) { const ranges = { hour: 3600e3, day: 86400e3, week: 7 * 86400e3, month: 28 * 86400e3 }; this.history.clear(ranges[range] ? Date.now() - ranges[range] : 0); return true; },
  downloadsList(tab, text) { return this.downloads.list({ includePrivate: tab.private, text }); },
  async downloadAction(tab, id, action) {
    const d = this.downloads;
    switch (action) {
      case "open": await d.open(id); break;
      case "show": d.show(id); break;
      case "pause": d.pause(id); break;
      case "resume": await d.resume(id); break;
      case "cancel": d.cancel(id); break;
      case "retry": d.retry(id); break;
      case "remove": d.removeEntry(id); break;
      case "delete": await d.deleteFile(id, tab.window.win); break;
      case "copyLink": { const e = d.find(id); if (e) await clipboard.writeText(e.url); break; }
      default: throw new Error("Acción desconocida.");
    }
    return true;
  },
  downloadsClear() { this.downloads.clearFinished(); return true; },
  async openDownloadsFolder() { const err = await shell.openPath(this.downloads.defaultDirectory()); if (err) throw new Error(err); return true; },
  bookmarksTree() { return { roots: this.bookmarks.roots, favicons: Object.fromEntries(this.bookmarks.all().map(b => [b.url, this.faviconFor(b.url)])) }; },
  bookmarkAdd(tab, { parentId, title, url }) { return this.bookmarks.add({ parentId, title, url: this.resolveInput(url) }); },
  bookmarkAddFolder(tab, { parentId, title }) { return this.bookmarks.addFolder({ parentId, title }); },
  bookmarkUpdate(tab, id, { title, url }) { return this.bookmarks.update(id, { title, url: url ? this.resolveInput(url) : undefined }); },
  bookmarkMove(tab, id, parentId, index) { this.bookmarks.move(id, parentId, index); return true; },
  bookmarkRemove(tab, id) { return this.bookmarks.remove(id); },
  bookmarkOpenAll(tab, id) { const node = this.bookmarks.find(id)?.node; if (node?.type === "folder") node.children.filter(c => c.type === "url").forEach((c, i) => tab.window.createTab({ url: c.url, active: i === 0 })); return true; },
  async bookmarksExport(tab) {
    const pick = await dialog.showSaveDialog(tab.window.win, { title: "Exportar favoritos", defaultPath: path.join(app.getPath("documents"), "favoritos_" + new Date().toISOString().slice(0, 10) + ".html"), filters: [{ name: "Archivo HTML de favoritos", extensions: ["html"] }] });
    if (pick.canceled || !pick.filePath) return { ok: false };
    fs.writeFileSync(pick.filePath, bookmarksToHtml(this.bookmarks.roots), "utf8");
    return { ok: true, path: pick.filePath };
  },
  async bookmarksImportHtml(tab) {
    const pick = await dialog.showOpenDialog(tab.window.win, { title: "Importar favoritos", properties: ["openFile"], filters: [{ name: "Archivo HTML de favoritos", extensions: ["html", "htm"] }] });
    if (pick.canceled || !pick.filePaths[0]) return { ok: false };
    const nodes = htmlToBookmarks(fs.readFileSync(pick.filePaths[0], "utf8"));
    const count = this.bookmarks.importTree("Importados " + new Date().toLocaleDateString("es-AR"), nodes);
    if (!count) throw new Error("No se encontraron favoritos en ese archivo.");
    return { ok: true, count };
  },
  importSources() {
    const local = process.env.LOCALAPPDATA || "";
    const candidates = [
      { id: "chrome", name: "Google Chrome", file: path.join(local, "Google", "Chrome", "User Data", "Default", "Bookmarks") },
      { id: "edge", name: "Microsoft Edge", file: path.join(local, "Microsoft", "Edge", "User Data", "Default", "Bookmarks") },
      { id: "brave", name: "Brave", file: path.join(local, "BraveSoftware", "Brave-Browser", "User Data", "Default", "Bookmarks") }
    ];
    return candidates.filter(c => local && fs.existsSync(c.file)).map(({ id, name }) => ({ id, name }));
  },
  bookmarksImportBrowser(tab, id) {
    const local = process.env.LOCALAPPDATA || "";
    const files = { chrome: ["Google Chrome", path.join(local, "Google", "Chrome", "User Data", "Default", "Bookmarks")], edge: ["Microsoft Edge", path.join(local, "Microsoft", "Edge", "User Data", "Default", "Bookmarks")], brave: ["Brave", path.join(local, "BraveSoftware", "Brave-Browser", "User Data", "Default", "Bookmarks")] };
    const entry = files[id];
    if (!entry || !local || !fs.existsSync(entry[1])) throw new Error("No se encontraron favoritos de ese navegador.");
    const nodes = chromiumBookmarksToNodes(JSON.parse(fs.readFileSync(entry[1], "utf8")));
    const count = this.bookmarks.importTree("Importados de " + entry[0], nodes);
    if (!count) throw new Error("Ese navegador no tiene favoritos para importar.");
    return { ok: true, count };
  },
  extensionsList() { return { items: this.extensions.list(), ready: this.extensions.ready }; },
  async extensionSetEnabled(tab, id, enabled) { await this.extensions.setEnabled(id, !!enabled); return this.extensions.list(); },
  async extensionRemove(tab, id) { await this.extensions.remove(id, tab.window.win); return this.extensions.list(); },
  extensionPin(tab, id, pinned) { this.extensions.pin(id, !!pinned); return this.extensions.list(); },
  extensionOptions(tab, id) { this.openExtensionOptions(tab.window, id); return true; },
  extensionSidePanel(tab, id) { this.openExtensionSidePanel(tab.window, id); return true; },
  async extensionLoadUnpacked(tab) { return this.extensions.loadUnpacked(tab.window.win); },
  async extensionInstallUrl(tab, url) { return this.extensions.installFromStore(url, tab.window.win); },
  async extensionReload(tab, id) { await this.extensions.reload(id); return this.extensions.list(); },
  async extensionsCheckUpdates() { await this.extensions.checkUpdates(); return this.extensions.list(); },
  openWebStore(tab) { tab.window.createTab({ url: "https://chromewebstore.google.com/", active: true }); return true; },
  about() {
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      v8: process.versions.v8,
      platform: process.platform + " " + process.arch,
      userAgent: this.session.getUserAgent(),
      dataDir: this.dataDir
    };
  },
  processes() {
    const metrics = app.getAppMetrics();
    const byPid = new Map(metrics.map(m => [m.pid, m]));
    const rows = [];
    for (const tab of this.allTabs()) {
      if (tab.webContents.isDestroyed()) continue;
      const pid = tab.webContents.getOSProcessId();
      const m = byPid.get(pid);
      rows.push({ tabId: tab.id, title: tab.title, url: tab.url, pid, memory: m?.memory?.workingSetSize || 0, cpu: m?.cpu?.percentCPUUsage || 0, private: tab.private });
    }
    return rows;
  },
  endProcess(tab, tabId) {
    const target = this.tabById(tabId);
    if (!target) throw new Error("La pestaña ya no existe.");
    target.webContents.forcefullyCrashRenderer();
    return true;
  }
};

function parseFeatures(features) {
  const out = {};
  for (const part of String(features || "").split(",")) {
    const [k, v] = part.split("=").map(s => s && s.trim().toLowerCase());
    const n = parseInt(v, 10);
    if (["width", "height", "left", "top"].includes(k) && Number.isFinite(n)) out[k] = n;
  }
  return out;
}

function createQbitBrowser(deps) {
  return new QbitBrowser(deps);
}

module.exports = { createQbitBrowser, QbitBrowser, PARTITION };
