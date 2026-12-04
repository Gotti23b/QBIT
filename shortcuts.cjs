"use strict";
// Atajos de teclado de QBIT Browser (los mismos de Google Chrome en Windows).
// Se procesan en el proceso principal para que funcionen tanto con el foco en la
// página como en la barra de herramientas.

class Shortcuts {
  constructor(browser) {
    this.browser = browser;
  }

  /** Devuelve true si el atajo se manejó (y no debe llegar a la página). */
  handle(window, input, { source = "tab", tab = null } = {}) {
    if (!window || input.type !== "keyDown") return false;
    const b = this.browser;
    const key = String(input.key || "");
    const lower = key.toLowerCase();
    const code = String(input.code || "");
    const ctrl = !!(input.control || input.meta);
    const shift = !!input.shift;
    const alt = !!input.alt;
    const active = tab || window.activeTab;
    const run = fn => { try { const r = fn(); if (r && typeof r.catch === "function") r.catch(e => b.showError(window, e)); } catch (e) { b.showError(window, e); } return true; };

    // Sin modificadores
    if (!ctrl && !alt) {
      if (key === "F5") return run(() => active?.reload(shift));
      if (key === "F11") return run(() => window.toggleBrowserFullScreen());
      if (key === "F12") return run(() => active?.webContents.toggleDevTools());
      if (key === "F6") return run(() => window.sendShell("focus-address", { select: true }));
      if (key === "F3") return run(() => b.findNext(window, !shift));
      if (key === "F1") return run(() => b.openHelp(window));
      if (key === "Escape" && source === "tab" && window.findOpen) return false;
      if (key === "BrowserBack") return run(() => active?.webContents.navigationHistory.goBack());
      if (key === "BrowserForward") return run(() => active?.webContents.navigationHistory.goForward());
      if (key === "BrowserRefresh") return run(() => active?.reload());
      return false;
    }

    if (alt && !ctrl) {
      if (key === "ArrowLeft" && !shift) return run(() => active?.webContents.navigationHistory.goBack());
      if (key === "ArrowRight" && !shift) return run(() => active?.webContents.navigationHistory.goForward());
      if (key === "Home") return run(() => b.goHome(window));
      if (lower === "d" || code === "KeyD") return run(() => window.sendShell("focus-address", { select: true }));
      if (lower === "f" || lower === "e" || code === "KeyF" || code === "KeyE") return run(() => window.sendShell("open-app-menu", {}));
      if (key === "F4") return run(() => b.closeWindow(window));
      return false;
    }

    if (ctrl && !alt) {
      const k = code.startsWith("Key") ? code.slice(3).toLowerCase() : code.startsWith("Digit") ? code.slice(5) : lower;
      if (shift) {
        switch (k) {
          case "t": return run(() => b.reopenClosed(window));
          case "n": return run(() => b.createWindow({ private: true, restore: false }));
          case "b": return run(() => b.updateSettings({ showBookmarksBar: !b.settings.showBookmarksBar }));
          case "o": return run(() => b.openInternal(window, "bookmarks"));
          case "i": return run(() => active?.webContents.openDevTools({ mode: "detach" }));
          case "j": return run(() => active?.webContents.openDevTools({ mode: "detach", activate: true }));
          case "c": return run(() => { active?.webContents.openDevTools({ mode: "detach" }); });
          case "r": return run(() => active?.reload(true));
          case "w": return run(() => b.closeWindow(window));
          case "delete": return run(() => b.openInternal(window, "settings", "#borrar-datos"));
          case "a": return run(() => window.sendShell("open-tab-search", {}));
          case "d": return run(() => b.bookmarkAllTabs(window));
          case "g": return run(() => b.findNext(window, false));
          case "tab": return run(() => b.cycleTabs(window, -1));
          case "v": return false; // pegar sin formato: lo maneja la página
          case "=": case "+": case "equal": return run(() => b.zoom(active, "in"));
        }
        if (key === "Tab") return run(() => b.cycleTabs(window, -1));
        if (key === "Delete") return run(() => b.openInternal(window, "settings", "#borrar-datos"));
        if (key === "PageUp") return run(() => b.moveActiveTab(window, -1));
        if (key === "PageDown") return run(() => b.moveActiveTab(window, 1));
        return false;
      }
      switch (k) {
        case "t": return run(() => window.createTab({ active: true }));
        case "n": return run(() => b.createWindow({ private: window.private, restore: false }));
        case "w": return run(() => active && b.closeTab(active));
        case "l": return run(() => window.sendShell("focus-address", { select: true }));
        case "k": case "e": return run(() => window.sendShell("focus-address", { select: true, search: true }));
        case "r": return run(() => active?.reload());
        case "d": return run(() => b.openBookmarkBubble(window));
        case "h": return run(() => b.openInternal(window, "history"));
        case "j": return run(() => b.openInternal(window, "downloads"));
        case "f": case "g": if (k === "g") return run(() => b.findNext(window, true)); return run(() => window.sendShell("open-find", {}));
        case "p": return run(() => active && b.print(active));
        case "s": return run(() => active && b.savePage(active));
        case "u": return run(() => active && b.viewSource(active));
        case "o": return run(() => b.openFile(window));
        case "0": return run(() => b.zoom(active, "reset"));
        case "9": return run(() => window.activate(window.tabs[window.tabs.length - 1]));
        case "1": case "2": case "3": case "4": case "5": case "6": case "7": case "8": {
          const target = window.tabs[Number(k) - 1];
          if (target) return run(() => window.activate(target));
          return true;
        }
      }
      if (key === "Tab") return run(() => b.cycleTabs(window, 1));
      if (key === "PageDown") return run(() => b.cycleTabs(window, 1));
      if (key === "PageUp") return run(() => b.cycleTabs(window, -1));
      if (key === "F4") return run(() => active && b.closeTab(active));
      if (key === "F5") return run(() => active?.reload(true));
      if (key === "+" || key === "=" || code === "Equal" || code === "NumpadAdd") return run(() => b.zoom(active, "in"));
      if (key === "-" || code === "Minus" || code === "NumpadSubtract") return run(() => b.zoom(active, "out"));
      if (code === "Numpad0") return run(() => b.zoom(active, "reset"));
      if (key === "Enter" && source === "shell") return false; // Ctrl+Enter en la barra de direcciones lo maneja la interfaz
      return false;
    }
    return false;
  }
}

module.exports = { Shortcuts };
