"use strict";
// Ventana de QBIT Browser: interfaz (barra de pestañas y herramientas), pestañas,
// capa de menús emergentes (overlay) y panel lateral de extensiones.

const path = require("node:path");
const { BrowserWindow, WebContentsView, screen } = require("electron");
const { Tab } = require("./tab.cjs");
const U = require("./url.cjs");

const UI_DIR = path.join(__dirname, "ui");
const MIN_CHROME_HEIGHT = 40;

class BrowserWindowController {
  constructor(browser, { private: isPrivate = false, popup = false, bounds = null, show = true } = {}) {
    this.browser = browser;
    this.private = !!isPrivate;
    this.popup = !!popup;
    this.partition = isPrivate ? browser.privatePartition() : browser.partition;
    this.tabs = [];
    this.activeTab = null;
    this.chromeHeight = popup ? 76 : 120;
    this.htmlFullScreen = false;
    this.browserFullScreen = false;
    this.overlay = null;
    this.overlayState = null;
    this.sidePanel = null;
    this.stateTimer = null;
    this.closing = false;
    this.findOpen = false;

    const saved = !popup && !isPrivate ? browser.settings.windowBounds : null;
    const options = {
      width: 1280,
      height: 860,
      minWidth: 500,
      minHeight: 360,
      title: isPrivate ? "QBIT Browser (privada)" : "QBIT Browser",
      backgroundColor: isPrivate ? "#1b1530" : "#0b1118",
      autoHideMenuBar: true,
      show: false,
      icon: browser.iconPath || undefined,
      webPreferences: {
        preload: path.join(UI_DIR, "shell-preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false
      }
    };
    if (bounds) Object.assign(options, sanitizeBounds(bounds));
    else if (saved) Object.assign(options, sanitizeBounds(saved));
    // Al abrir una ventana nueva desde otra, se desplaza un poco para que no quede encima.
    const last = browser.lastFocusedWindow();
    if (!bounds && last && !last.win.isDestroyed()) {
      const b = last.win.getBounds();
      Object.assign(options, sanitizeBounds({ x: b.x + 28, y: b.y + 28, width: b.width, height: b.height }));
    }
    this.win = new BrowserWindow(options);
    this.id = this.win.id;
    this.win.setMenuBarVisibility(false);
    this.win.webContents.setBackgroundThrottling(false);
    if (saved?.maximized && !bounds && !last) this.win.maximize();

    const query = { private: this.private ? "1" : "0", popup: this.popup ? "1" : "0" };
    this.win.loadFile(path.join(UI_DIR, "shell.html"), { query });
    this.shellReady = new Promise(resolve => this.win.webContents.once("did-finish-load", resolve));
    if (show) this.win.once("ready-to-show", () => { if (!this.win.isDestroyed()) this.win.show(); });

    const relayout = () => this.layout();
    this.win.on("resize", relayout);
    this.win.on("maximize", relayout);
    this.win.on("unmaximize", relayout);
    this.win.on("restore", relayout);
    this.win.on("enter-full-screen", () => { this.layout(); this.scheduleState(); });
    this.win.on("leave-full-screen", () => {
      this.browserFullScreen = false;
      if (this.htmlFullScreen) { this.htmlFullScreen = false; try { this.activeTab?.webContents.executeJavaScript("document.fullscreenElement && document.exitFullscreen()", true).catch(() => {}); } catch {} }
      this.layout();
      this.scheduleState();
    });
    this.win.on("focus", () => { browser.windowFocused(this); });
    // Los menús se cierran al cambiar de aplicación (salvo las sugerencias y el inicio de sesión).
    this.win.on("blur", () => { if (this.overlayState && !["omnibox", "auth"].includes(this.overlayState.kind)) this.closeOverlay(); });
    this.win.on("app-command", (_event, command) => {
      if (command === "browser-backward") this.activeTab?.webContents.navigationHistory.goBack();
      if (command === "browser-forward") this.activeTab?.webContents.navigationHistory.goForward();
    });
    this.win.on("close", event => browser.handleWindowClose(this, event));
    this.win.on("closed", () => browser.handleWindowClosed(this));

    const shell = this.win.webContents;
    shell.on("before-input-event", (event, input) => {
      if (browser.shortcuts.handle(this, input, { source: "shell" })) event.preventDefault();
    });
    shell.on("context-menu", (_event, params) => browser.menus.shellContextMenu(this, params));
    shell.setWindowOpenHandler(() => ({ action: "deny" }));
    shell.on("will-navigate", event => event.preventDefault());
    shell.on("render-process-gone", () => {
      // Si la interfaz falla, se recarga sin perder las pestañas.
      if (!this.win.isDestroyed()) this.win.loadFile(path.join(UI_DIR, "shell.html"), { query });
    });
    shell.on("did-finish-load", () => { this.scheduleState(true); });
  }

  get webContents() { return this.win.webContents; }

  isAlive() { return !!this.win && !this.win.isDestroyed(); }

  sendShell(event, payload) {
    if (!this.isAlive() || this.win.webContents.isDestroyed()) return;
    try { this.win.webContents.send("qbit-browser:shell-event", event, payload); } catch {}
  }

  // ── Pestañas ───────────────────────────────────────────────────────────────
  createTab({ url = null, active = true, index = null, pinned = false, webContents = null, webPreferences = null, opener = null, load = true } = {}) {
    const tab = new Tab(this.browser, {
      window: this,
      partition: this.partition,
      private: this.private,
      webContents,
      webPreferences,
      pinned,
      openerTabId: opener?.id || null,
      initialUrl: url || ""
    });
    this.insertTab(tab, index, opener);
    this.browser.registerTab(tab);
    if (active || !this.activeTab) this.activate(tab);
    else this.layout();
    if (load) void tab.loadURL(url || this.browser.newTabUrl());
    this.scheduleState();
    return tab;
  }

  insertTab(tab, index, opener) {
    tab.window = this;
    this.win.contentView.addChildView(tab.view);
    let position = Number.isInteger(index) ? index : null;
    if (position === null && opener && this.tabs.includes(opener)) {
      // Como Chrome: las pestañas abiertas desde otra quedan a su derecha.
      position = this.tabs.indexOf(opener) + 1;
      while (position < this.tabs.length && this.tabs[position].openerTabId === opener.id) position++;
    }
    if (position === null) position = this.tabs.length;
    const pinnedCount = this.tabs.filter(t => t.pinned).length;
    position = tab.pinned ? Math.min(position, pinnedCount) : Math.max(position, pinnedCount);
    this.tabs.splice(Math.max(0, Math.min(position, this.tabs.length)), 0, tab);
    tab.on("changed", tab.__onChanged = kind => this.onTabChanged(tab, kind));
    this.keepOverlayOnTop();
  }

  detachTab(tab) {
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (tab.__onChanged) tab.off("changed", tab.__onChanged);
    try { this.win.contentView.removeChildView(tab.view); } catch {}
    if (this.activeTab === tab) {
      this.activeTab = null;
      const next = this.tabs[index] || this.tabs[index - 1];
      if (next) this.activate(next);
    }
    this.scheduleState();
  }

  onTabChanged(tab, kind) {
    if (tab === this.activeTab && (kind === "navigate" || kind === "crashed" || kind === "error")) {
      if (this.overlayState && this.overlayState.kind !== "auth") this.closeOverlay();
      this.layout();
    }
    if (kind === "title" && tab === this.activeTab && this.isAlive()) this.win.setTitle(tab.title + (this.private ? " — QBIT Browser (privada)" : " — QBIT Browser"));
    this.scheduleState();
  }

  getTab(id) {
    const n = Number(id);
    return this.tabs.find(t => t.id === n) || null;
  }

  activate(tab) {
    if (!tab || !this.tabs.includes(tab) || tab.destroyed) return false;
    const previous = this.activeTab;
    this.activeTab = tab;
    if (previous && previous !== tab) previous.lastActive = Date.now();
    this.layout();
    if (this.isAlive()) this.win.setTitle(tab.title + (this.private ? " — QBIT Browser (privada)" : " — QBIT Browser"));
    this.browser.extensions.tabActivated(tab);
    if (this.overlayState && this.overlayState.kind !== "auth") this.closeOverlay();
    // Si la pestaña está en una página nueva, el foco va a la barra de direcciones.
    if (tab.snapshot().isNewTab) this.sendShell("focus-address", { select: true });
    else if (this.win.isFocused()) { try { tab.webContents.focus(); } catch {} }
    if (this.findOpen) this.sendShell("find-reset", {});
    this.scheduleState();
    return true;
  }

  moveTab(tab, toIndex) {
    const from = this.tabs.indexOf(tab);
    if (from < 0) return;
    const pinnedCount = this.tabs.filter(t => t.pinned).length;
    let to = Math.max(0, Math.min(Number(toIndex) || 0, this.tabs.length - 1));
    to = tab.pinned ? Math.min(to, pinnedCount - 1) : Math.max(to, pinnedCount);
    this.tabs.splice(from, 1);
    this.tabs.splice(to, 0, tab);
    this.scheduleState();
  }

  setPinned(tab, pinned) {
    if (!this.tabs.includes(tab)) return;
    tab.pinned = !!pinned;
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    const pinnedCount = this.tabs.filter(t => t.pinned).length;
    this.tabs.splice(pinned ? pinnedCount : pinnedCount, 0, tab);
    this.scheduleState();
  }

  // ── Distribución de las vistas ─────────────────────────────────────────────
  layout() {
    if (!this.isAlive()) return;
    const { width, height } = this.win.getContentBounds();
    const fullscreenContent = this.htmlFullScreen;
    const top = fullscreenContent ? 0 : Math.max(MIN_CHROME_HEIGHT, Math.min(height - 40, this.chromeHeight));
    const sideWidth = this.sidePanel && !fullscreenContent ? Math.min(460, Math.max(300, Math.floor(width * 0.3))) : 0;
    const area = { x: 0, y: top, width: Math.max(1, width - sideWidth), height: Math.max(1, height - top) };
    for (const tab of this.tabs) {
      if (tab.destroyed || tab.webContents.isDestroyed()) continue;
      // Si la pestaña activa falló, se oculta para que la interfaz muestre el aviso con "Volver a cargar".
      if (tab === this.activeTab && !tab.crashed) tab.view.setBounds(area);
      // Las pestañas de fondo siguen activas (no se congelan) pero quedan fuera de la vista.
      else tab.view.setBounds({ x: -area.width - 2000, y: top, width: area.width, height: area.height });
    }
    if (this.sidePanel) this.sidePanel.view.setBounds({ x: width - sideWidth, y: top, width: sideWidth, height: area.height });
    if (this.overlay && this.overlayState) this.overlay.setBounds(this.overlayBounds());
    this.contentArea = area;
  }

  setChromeHeight(height) {
    const next = Math.round(Number(height));
    if (!Number.isFinite(next) || next < MIN_CHROME_HEIGHT || next > 600) return;
    if (next === this.chromeHeight) return;
    this.chromeHeight = next;
    this.layout();
  }

  setHtmlFullScreen(on) {
    this.htmlFullScreen = !!on;
    if (!this.isAlive()) return;
    if (on && !this.win.isFullScreen()) this.win.setFullScreen(true);
    if (!on && this.win.isFullScreen() && !this.browserFullScreen) this.win.setFullScreen(false);
    this.layout();
    this.scheduleState();
  }

  toggleBrowserFullScreen() {
    if (!this.isAlive()) return;
    const next = !this.win.isFullScreen();
    this.browserFullScreen = next;
    this.win.setFullScreen(next);
    this.scheduleState();
  }

  // ── Capa de menús emergentes ───────────────────────────────────────────────
  ensureOverlay() {
    if (this.overlay && !this.overlay.webContents.isDestroyed()) return this.overlay;
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(UI_DIR, "overlay-preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        transparent: true
      }
    });
    view.setBackgroundColor("#00000000");
    view.webContents.loadFile(path.join(UI_DIR, "overlay.html"), { query: { private: this.private ? "1" : "0" } });
    view.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape" && this.overlayState?.kind !== "auth") { this.closeOverlay(true); event.preventDefault(); return; }
      if (this.overlayState?.kind !== "auth" && this.browser.shortcuts.handle(this, input, { source: "overlay" })) event.preventDefault();
    });
    view.webContents.on("context-menu", (_event, params) => this.browser.menus.editableContextMenu(this, view.webContents, params));
    view.webContents.on("will-navigate", event => event.preventDefault());
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("render-process-gone", () => { this.overlay = null; this.overlayState = null; });
    this.overlayReady = new Promise(resolve => view.webContents.once("did-finish-load", resolve));
    this.overlay = view;
    return view;
  }

  overlayBounds() {
    const { width, height } = this.win.getContentBounds();
    const s = this.overlayState;
    if (s?.kind === "omnibox" && s.anchor) {
      const h = Math.min(height - s.anchor.y - s.anchor.height - 4, Math.max(40, Number(s.height) || 60));
      return { x: Math.max(0, Math.round(s.anchor.x - 6)), y: Math.round(s.anchor.y + s.anchor.height - 2), width: Math.round(Math.min(width - s.anchor.x + 6, s.anchor.width + 12)), height: Math.max(1, Math.round(h)) };
    }
    return { x: 0, y: 0, width, height };
  }

  async openOverlay(kind, data = {}, anchor = null) {
    if (!this.isAlive()) return;
    const view = this.ensureOverlay();
    this.overlayState = { kind, anchor, height: data.height || 60, id: Date.now() + Math.random() };
    this.win.contentView.addChildView(view);
    view.setBounds(this.overlayBounds());
    await this.overlayReady;
    if (!this.overlayState || view.webContents.isDestroyed()) return;
    view.webContents.send("qbit-browser:overlay-event", "show", { kind, anchor, data, windowWidth: this.win.getContentBounds().width, windowHeight: this.win.getContentBounds().height });
    if (kind !== "omnibox") view.webContents.focus();
  }

  updateOverlay(kind, data) {
    if (!this.overlayState || this.overlayState.kind !== kind || !this.overlay) return;
    if (data && data.height) { this.overlayState.height = data.height; this.overlay.setBounds(this.overlayBounds()); }
    this.overlay.webContents.send("qbit-browser:overlay-event", "update", { kind, data });
  }

  setOverlayHeight(height) {
    if (!this.overlayState || !this.overlay) return;
    this.overlayState.height = height;
    this.overlay.setBounds(this.overlayBounds());
  }

  closeOverlay(restoreFocus = false) {
    const state = this.overlayState;
    this.overlayState = null;
    if (state?.resolve) { try { state.resolve(null); } catch {} }
    if (this.overlay && this.isAlive()) {
      try { this.win.contentView.removeChildView(this.overlay); } catch {}
      if (!this.overlay.webContents.isDestroyed()) this.overlay.webContents.send("qbit-browser:overlay-event", "hide", {});
    }
    if (state) this.sendShell("overlay-closed", { kind: state.kind });
    if (restoreFocus && state?.kind !== "omnibox") { try { this.activeTab?.webContents.focus(); } catch {} }
  }

  keepOverlayOnTop() {
    if (this.overlay && this.overlayState) this.win.contentView.addChildView(this.overlay);
  }

  // ── Panel lateral de extensiones ───────────────────────────────────────────
  openSidePanel(extension, url) {
    this.closeSidePanel();
    const view = new WebContentsView({ webPreferences: { partition: this.browser.partition, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    this.win.contentView.addChildView(view);
    view.webContents.loadURL(url);
    view.webContents.setWindowOpenHandler(details => {
      this.createTab({ url: details.url, active: true });
      return { action: "deny" };
    });
    view.webContents.on("context-menu", (_e, params) => this.browser.menus.editableContextMenu(this, view.webContents, params));
    this.sidePanel = { view, extensionId: extension.id, name: extension.name };
    this.keepOverlayOnTop();
    this.layout();
    this.scheduleState();
  }

  closeSidePanel() {
    if (!this.sidePanel) return;
    const { view } = this.sidePanel;
    this.sidePanel = null;
    try { this.win.contentView.removeChildView(view); } catch {}
    try { view.webContents.close(); } catch {}
    this.layout();
    this.scheduleState();
  }

  // ── Estado enviado a la interfaz ───────────────────────────────────────────
  scheduleState(immediate = false) {
    if (immediate) { clearTimeout(this.stateTimer); this.stateTimer = null; this.publishState(); return; }
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => { this.stateTimer = null; this.publishState(); }, 16);
  }

  publishState() {
    if (!this.isAlive()) return;
    const state = this.state();
    this.sendShell("state", state);
    this.browser.emit("window-state", this, state);
  }

  state() {
    const b = this.browser;
    const active = this.activeTab;
    return {
      windowId: this.id,
      private: this.private,
      popup: this.popup,
      fullscreen: this.isAlive() && this.win.isFullScreen(),
      htmlFullScreen: this.htmlFullScreen,
      tabs: this.tabs.map(t => ({ ...t.snapshot(), active: t === active })),
      active: active ? active.snapshot() : null,
      showHomeButton: b.settings.showHomeButton,
      showBookmarksBar: b.settings.showBookmarksBar && !this.popup,
      bookmarksBar: b.bookmarks.roots.bar.children.map(n => b.bookmarkView(n)),
      otherBookmarksCount: b.bookmarks.roots.other.children.length,
      downloads: b.downloads.summary(this.private),
      sidePanel: this.sidePanel ? { extensionId: this.sidePanel.extensionId, name: this.sidePanel.name } : null,
      extensionsPartition: this.private ? null : b.partition,
      pinnedExtensions: this.private ? [] : b.extensions.pinnedIds(),
      searchEngine: U.engineFor(b.settings.searchEngine).name,
      canReopen: b.recentlyClosed.length > 0
    };
  }

  destroyAllTabs() {
    for (const tab of [...this.tabs]) {
      tab.destroy();
      this.browser.unregisterTab(tab);
    }
    this.tabs = [];
    this.activeTab = null;
  }
}

function sanitizeBounds(bounds) {
  const out = {};
  const width = Math.max(500, Math.min(10000, Number(bounds.width) || 1280));
  const height = Math.max(360, Math.min(10000, Number(bounds.height) || 860));
  out.width = Math.round(width);
  out.height = Math.round(height);
  if (Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) {
    // Solo se respeta la posición si la ventana queda visible en alguna pantalla.
    const visible = screen.getAllDisplays().some(d => {
      const a = d.workArea;
      return bounds.x + 80 > a.x && bounds.y + 40 > a.y && bounds.x < a.x + a.width - 80 && bounds.y < a.y + a.height - 40;
    });
    if (visible) { out.x = Math.round(bounds.x); out.y = Math.round(bounds.y); }
  }
  return out;
}

module.exports = { BrowserWindowController };
