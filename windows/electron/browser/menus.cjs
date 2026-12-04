"use strict";
// Menús contextuales de QBIT Browser (clic derecho), al estilo de Google Chrome.

const { Menu, MenuItem, clipboard, nativeImage } = require("electron");
const U = require("./url.cjs");

// En Electron 45 el portapapeles es asíncrono.
const copy = text => Promise.resolve(clipboard.writeText(String(text || ""))).catch(() => {});
const truncate = (s, n = 32) => { const v = String(s || "").replace(/\s+/g, " ").trim(); return v.length > n ? v.slice(0, n - 1) + "…" : v; };

class Menus {
  constructor(browser) {
    this.browser = browser;
  }

  popup(template, window, extra = {}) {
    const menu = Array.isArray(template) ? Menu.buildFromTemplate(clean(template)) : template;
    if (!menu.items.length) return null;
    if (window?.isAlive?.()) menu.popup({ window: window.win, ...extra });
    else menu.popup(extra);
    return menu;
  }

  // ── Menú de una página web ────────────────────────────────────────────────
  pageContextMenu(tab, params) {
    const template = this.pageTemplate(tab, params);
    const menu = Menu.buildFromTemplate(clean(template));
    // Opciones agregadas por extensiones (chrome.contextMenus).
    if (!tab.private) {
      const items = this.browser.extensions.contextMenuItems(tab.webContents, params);
      if (items.length) {
        menu.append(new MenuItem({ type: "separator" }));
        for (const item of items) menu.append(item);
      }
    }
    const inspect = new MenuItem({ label: "Inspeccionar", click: () => { tab.webContents.inspectElement(params.x, params.y); } });
    menu.append(new MenuItem({ type: "separator" }));
    menu.append(inspect);
    this.lastTemplate = { kind: "page", items: flatten(menu) };
    if (this.browser.testHooks?.onMenu) { this.browser.testHooks.onMenu("page", menu, params); return; }
    menu.popup({ window: tab.window.win, frame: params.frame || undefined, sourceType: params.menuSourceType });
  }

  pageTemplate(tab, params) {
    const b = this.browser;
    const wc = tab.webContents;
    const win = tab.window;
    const items = [];
    const hasLink = !!params.linkURL && !/^javascript:/i.test(params.linkURL);
    const media = params.mediaType;
    const hasImage = media === "image" && !!params.srcURL;
    const hasAV = (media === "video" || media === "audio") && !!params.srcURL;
    const selection = String(params.selectionText || "").trim();
    const editable = !!params.isEditable;
    const flags = params.editFlags || {};

    // Corrector ortográfico
    if (editable && params.misspelledWord) {
      const suggestions = params.dictionarySuggestions || [];
      if (suggestions.length) for (const s of suggestions.slice(0, 5)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
      else items.push({ label: "No hay sugerencias", enabled: false });
      items.push({ label: "Agregar al diccionario", click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord) });
      items.push({ type: "separator" });
    }

    if (hasLink) {
      items.push(
        { label: "Abrir el enlace en una pestaña nueva", click: () => win.createTab({ url: params.linkURL, active: false, opener: tab }) },
        { label: "Abrir el enlace en una ventana nueva", click: () => b.openInNewWindow(params.linkURL, { private: tab.private }) },
        { label: "Abrir el enlace en una ventana privada", click: () => b.openInNewWindow(params.linkURL, { private: true }) },
        { type: "separator" },
        { label: "Guardar enlace como…", click: () => b.downloadUrl(tab, params.linkURL, { ask: true }) },
        { label: "Copiar dirección del enlace", click: () => copy(params.linkURL) }
      );
      if (params.linkText && !hasImage) items.push({ label: "Copiar texto del enlace", click: () => copy(params.linkText) });
      items.push({ type: "separator" });
    }

    if (hasImage) {
      items.push(
        { label: "Abrir imagen en una pestaña nueva", click: () => win.createTab({ url: params.srcURL, active: false, opener: tab }) },
        { label: "Guardar imagen como…", click: () => b.downloadUrl(tab, params.srcURL, { ask: true }) },
        { label: "Copiar imagen", click: () => wc.copyImageAt(params.x, params.y) },
        { label: "Copiar dirección de la imagen", click: () => copy(params.srcURL) },
        { label: "Buscar imagen con Google Lens", enabled: /^https?:/i.test(params.srcURL), click: () => win.createTab({ url: "https://lens.google.com/uploadbyurl?url=" + encodeURIComponent(params.srcURL), active: true, opener: tab }) },
        { type: "separator" }
      );
    }

    if (hasAV) {
      const f = params.mediaFlags || {};
      const run = js => wc.executeJavaScript(`(()=>{const els=[...document.querySelectorAll('video,audio')];const el=els.find(e=>e.currentSrc===${JSON.stringify(params.srcURL)}||e.src===${JSON.stringify(params.srcURL)})||els[0];if(!el)return;${js}})()`, true).catch(() => {});
      items.push(
        { label: f.isPaused ? "Reproducir" : "Pausar", click: () => run(f.isPaused ? "el.play()" : "el.pause()") },
        { label: f.isMuted ? "Activar sonido" : "Silenciar", click: () => run("el.muted=!el.muted") },
        { label: "Repetir", type: "checkbox", checked: !!f.isLooping, click: () => run("el.loop=!el.loop") },
        { label: "Mostrar controles", type: "checkbox", checked: !!f.isControlsVisible, click: () => run("el.controls=!el.controls") }
      );
      if (media === "video") items.push({ label: "Pantalla en pantalla", enabled: f.canTogglePictureInPicture !== false, click: () => run("document.pictureInPictureElement?document.exitPictureInPicture():el.requestPictureInPicture()") });
      items.push(
        { type: "separator" },
        { label: media === "video" ? "Abrir video en una pestaña nueva" : "Abrir audio en una pestaña nueva", click: () => win.createTab({ url: params.srcURL, active: false, opener: tab }) },
        { label: media === "video" ? "Guardar video como…" : "Guardar audio como…", enabled: !!f.canSave || /^https?:/i.test(params.srcURL), click: () => b.downloadUrl(tab, params.srcURL, { ask: true }) },
        { label: media === "video" ? "Copiar dirección del video" : "Copiar dirección del audio", click: () => copy(params.srcURL) },
        { type: "separator" }
      );
    }

    if (editable) {
      items.push(
        { label: "Deshacer", accelerator: "CmdOrCtrl+Z", enabled: !!flags.canUndo, click: () => wc.undo() },
        { label: "Rehacer", accelerator: "CmdOrCtrl+Shift+Z", enabled: !!flags.canRedo, click: () => wc.redo() },
        { type: "separator" },
        { label: "Cortar", accelerator: "CmdOrCtrl+X", enabled: !!flags.canCut, click: () => wc.cut() },
        { label: "Copiar", accelerator: "CmdOrCtrl+C", enabled: !!flags.canCopy, click: () => wc.copy() },
        { label: "Pegar", accelerator: "CmdOrCtrl+V", enabled: !!flags.canPaste, click: () => wc.paste() },
        { label: "Pegar como texto sin formato", accelerator: "CmdOrCtrl+Shift+V", enabled: !!flags.canPaste, click: () => wc.pasteAndMatchStyle() },
        { label: "Seleccionar todo", accelerator: "CmdOrCtrl+A", enabled: flags.canSelectAll !== false, click: () => wc.selectAll() }
      );
      if (selection) items.push({ type: "separator" }, this.searchItem(tab, selection));
      items.push({ type: "separator" }, {
        label: "Corrector ortográfico",
        type: "checkbox",
        checked: b.settings.spellcheck,
        click: () => b.updateSettings({ spellcheck: !b.settings.spellcheck })
      }, { type: "separator" });
    } else if (selection) {
      items.push(
        { label: "Copiar", accelerator: "CmdOrCtrl+C", click: () => wc.copy() },
        this.searchItem(tab, selection),
        { label: `Traducir "${truncate(selection, 20)}" al español`, click: () => win.createTab({ url: "https://translate.google.com/?sl=auto&tl=" + encodeURIComponent(b.settings.translateTarget || "es") + "&op=translate&text=" + encodeURIComponent(selection.slice(0, 4000)), active: true, opener: tab }) }
      );
      if (/^https?:\/\/\S+$/i.test(selection) || /^[\w-]+(\.[\w-]+)+\/?\S*$/.test(selection)) {
        items.push({ label: `Ir a ${truncate(selection, 30)}`, click: () => win.createTab({ url: b.resolveInput(selection), active: true, opener: tab }) });
      }
      items.push({ label: "Imprimir…", accelerator: "CmdOrCtrl+P", click: () => b.print(tab) }, { type: "separator" });
    }

    if (!hasLink && !hasImage && !hasAV && !editable && !selection) {
      const history = wc.navigationHistory;
      items.push(
        { label: "Atrás", accelerator: "Alt+Left", enabled: history.canGoBack(), click: () => history.goBack() },
        { label: "Adelante", accelerator: "Alt+Right", enabled: history.canGoForward(), click: () => history.goForward() },
        { label: "Volver a cargar", accelerator: "CmdOrCtrl+R", click: () => tab.reload() },
        { type: "separator" },
        { label: "Guardar como…", accelerator: "CmdOrCtrl+S", click: () => b.savePage(tab) },
        { label: "Imprimir…", accelerator: "CmdOrCtrl+P", click: () => b.print(tab) },
        { label: "Crear código QR para esta página", enabled: U.isWebUrl(tab.url), click: () => b.showQr(win, tab.url) },
        { label: "Traducir al español", enabled: U.isWebUrl(tab.url), click: () => b.translatePage(tab) },
        { type: "separator" },
        { label: "Ver código fuente de la página", accelerator: "CmdOrCtrl+U", enabled: U.isWebUrl(tab.url), click: () => b.viewSource(tab) }
      );
    }
    return items;
  }

  searchItem(tab, text) {
    const b = this.browser;
    const engine = U.engineFor(b.settings.searchEngine);
    return { label: `Buscar "${truncate(text, 24)}" en ${engine.name}`, click: () => tab.window.createTab({ url: U.searchUrl(text, b.settings.searchEngine), active: true, opener: tab }) };
  }

  // ── Menú de edición genérico (barra de direcciones, cuadros de la interfaz) ──
  editableContextMenu(window, wc, params, extraAfterPaste = []) {
    if (!params.isEditable && !params.selectionText) return;
    const flags = params.editFlags || {};
    const template = params.isEditable ? [
      { label: "Deshacer", enabled: !!flags.canUndo, click: () => wc.undo() },
      { label: "Rehacer", enabled: !!flags.canRedo, click: () => wc.redo() },
      { type: "separator" },
      { label: "Cortar", enabled: !!flags.canCut, click: () => wc.cut() },
      { label: "Copiar", enabled: !!flags.canCopy, click: () => wc.copy() },
      { label: "Pegar", enabled: !!flags.canPaste, click: () => wc.paste() },
      ...extraAfterPaste,
      { label: "Eliminar", enabled: !!flags.canDelete, click: () => wc.delete() },
      { type: "separator" },
      { label: "Seleccionar todo", enabled: flags.canSelectAll !== false, click: () => wc.selectAll() }
    ] : [{ label: "Copiar", click: () => wc.copy() }];
    if (this.browser.testHooks?.onMenu) { this.browser.testHooks.onMenu("editable", Menu.buildFromTemplate(clean(template)), params); return; }
    this.popup(template, window);
  }

  async shellContextMenu(window, params) {
    const text = String(await Promise.resolve(clipboard.readText()).catch(() => "")).trim();
    const extra = [];
    if (params.isEditable) {
      extra.push({ label: text && (U.isWebUrl(text) || /^[\w-]+(\.[\w-]+)+/.test(text)) ? "Pegar e ir a " + truncate(text, 24) : "Pegar y buscar", enabled: !!text, click: () => this.browser.navigateFromShell(window, text) });
    }
    this.editableContextMenu(window, window.webContents, params, extra);
  }

  // ── Menú de una pestaña (clic derecho en la barra de pestañas) ─────────────
  tabContextMenu(window, tab, point) {
    const b = this.browser;
    const index = window.tabs.indexOf(tab);
    const muted = tab.webContents.isAudioMuted();
    const template = [
      { label: "Nueva pestaña a la derecha", click: () => window.createTab({ index: index + 1, active: true }) },
      { type: "separator" },
      { label: "Volver a cargar", accelerator: "CmdOrCtrl+R", click: () => tab.reload() },
      { label: "Duplicar", click: () => b.duplicateTab(tab) },
      { label: tab.pinned ? "No fijar" : "Fijar", click: () => window.setPinned(tab, !tab.pinned) },
      { label: muted ? "Activar sonido del sitio" : "Silenciar sitio", click: () => { tab.webContents.setAudioMuted(!muted); tab.changed("audio"); } },
      { type: "separator" },
      { label: "Mover pestaña a una ventana nueva", enabled: window.tabs.length > 1, click: () => b.moveTabToNewWindow(tab) },
      { label: "Agregar pestaña a favoritos", enabled: U.isWebUrl(tab.url), click: () => b.bookmarkTab(tab) },
      { label: "Herramientas para desarrolladores", click: () => tab.webContents.openDevTools({ mode: "detach" }) },
      { type: "separator" },
      { label: "Cerrar", accelerator: "CmdOrCtrl+W", click: () => b.closeTab(tab) },
      { label: "Cerrar otras pestañas", enabled: window.tabs.length > 1, click: () => { for (const t of [...window.tabs]) if (t !== tab && !t.pinned) b.closeTab(t, { force: true }); } },
      { label: "Cerrar las pestañas de la derecha", enabled: index < window.tabs.length - 1, click: () => { for (const t of window.tabs.slice(index + 1)) b.closeTab(t, { force: true }); } },
      { type: "separator" },
      { label: "Volver a abrir la pestaña cerrada", accelerator: "CmdOrCtrl+Shift+T", enabled: b.recentlyClosed.length > 0, click: () => b.reopenClosed() }
    ];
    if (b.testHooks?.onMenu) { b.testHooks.onMenu("tab", Menu.buildFromTemplate(clean(template)), { tab }); return; }
    this.popup(template, window, point ? { x: Math.round(point.x), y: Math.round(point.y) } : {});
  }

  // ── Menú de un favorito o carpeta de la barra de favoritos ────────────────
  bookmarkContextMenu(window, id, point) {
    const b = this.browser;
    const found = id ? b.bookmarks.find(id) : null;
    const node = found?.node;
    const urls = node ? (node.type === "url" ? [node.url] : node.children.filter(c => c.type === "url").map(c => c.url)) : [];
    const template = [];
    if (node?.type === "url") {
      template.push(
        { label: "Abrir en una pestaña nueva", click: () => window.createTab({ url: node.url, active: false }) },
        { label: "Abrir en una ventana nueva", click: () => b.openInNewWindow(node.url, { private: window.private }) },
        { label: "Abrir en una ventana privada", click: () => b.openInNewWindow(node.url, { private: true }) },
        { type: "separator" },
        { label: "Editar…", click: () => b.editBookmark(window, node.id) },
        { label: "Copiar dirección", click: () => copy(node.url) },
        { label: "Eliminar", click: () => b.bookmarks.remove(node.id) }
      );
    } else if (node?.type === "folder") {
      template.push(
        { label: `Abrir todos (${urls.length})`, enabled: urls.length > 0, click: () => urls.forEach((u, i) => window.createTab({ url: u, active: i === 0 })) },
        { label: `Abrir todos en una ventana nueva`, enabled: urls.length > 0, click: () => b.openInNewWindow(urls, { private: window.private }) },
        { type: "separator" },
        { label: "Cambiar nombre…", click: () => b.editBookmark(window, node.id) },
        { label: "Eliminar", click: () => b.bookmarks.remove(node.id) }
      );
    }
    if (template.length) template.push({ type: "separator" });
    template.push(
      { label: "Agregar página…", enabled: !!window.activeTab && U.isWebUrl(window.activeTab.url), click: () => b.bookmarkTab(window.activeTab, { parentId: node?.type === "folder" ? node.id : "bar" }) },
      { label: "Agregar carpeta…", click: () => b.addBookmarkFolder(window, node?.type === "folder" ? node.id : "bar") },
      { type: "separator" },
      { label: "Mostrar barra de favoritos", type: "checkbox", checked: b.settings.showBookmarksBar, accelerator: "CmdOrCtrl+Shift+B", click: () => b.updateSettings({ showBookmarksBar: !b.settings.showBookmarksBar }) },
      { label: "Administrador de favoritos", accelerator: "CmdOrCtrl+Shift+O", click: () => b.openInternal(window, "bookmarks") }
    );
    if (b.testHooks?.onMenu) { b.testHooks.onMenu("bookmark", Menu.buildFromTemplate(clean(template)), { id }); return; }
    this.popup(template, window, point ? { x: Math.round(point.x), y: Math.round(point.y) } : {});
  }

  /** Lista desplegable de una carpeta de la barra de favoritos. */
  bookmarkFolderMenu(window, id, point) {
    const b = this.browser;
    const node = b.bookmarks.find(id)?.node;
    if (!node || node.type !== "folder") return;
    const build = folder => {
      const items = folder.children.map(child => child.type === "folder"
        ? { label: truncate(child.title, 48), submenu: build(child) }
        : { label: truncate(child.title || child.url, 48), icon: this.faviconImage(child.url), click: (_m, _w, e) => this.openBookmark(window, child.url, e) });
      const urls = folder.children.filter(c => c.type === "url");
      if (!items.length) items.push({ label: "(vacía)", enabled: false });
      else if (urls.length > 1) items.push({ type: "separator" }, { label: `Abrir todos (${urls.length})`, click: () => urls.forEach((u, i) => window.createTab({ url: u.url, active: i === 0 })) });
      return items;
    };
    const template = build(node);
    if (b.testHooks?.onMenu) { b.testHooks.onMenu("bookmark-folder", Menu.buildFromTemplate(clean(template)), { id }); return; }
    this.popup(template, window, point ? { x: Math.round(point.x), y: Math.round(point.y) } : {});
  }

  openBookmark(window, url, event) {
    if (event && (event.ctrlKey || event.metaKey || event.triggeredByAccelerator === false && event.button === 1)) window.createTab({ url, active: false });
    else if (event?.shiftKey) this.browser.openInNewWindow(url, { private: window.private });
    else if (window.activeTab) void window.activeTab.loadURL(url);
    else window.createTab({ url });
  }

  faviconImage(url) {
    const data = this.browser.faviconDataFor(url);
    if (!data) return undefined;
    try { const img = nativeImage.createFromDataURL(data); return img.isEmpty() ? undefined : img.resize({ width: 16, height: 16 }); } catch { return undefined; }
  }

  // ── Menú de un ícono de extensión de la barra ─────────────────────────────
  extensionContextMenu(window, id, point) {
    const b = this.browser;
    const info = b.extensions.info(id);
    if (!info) return;
    const template = [
      { label: info.name, enabled: !!info.homepage, click: () => info.homepage && window.createTab({ url: info.homepage, active: true }) },
      { type: "separator" }
    ];
    const actionItems = b.extensions.actionMenuItems(id);
    const menu = Menu.buildFromTemplate([]);
    for (const t of clean(template)) menu.append(new MenuItem(t));
    for (const item of actionItems) menu.append(item);
    if (actionItems.length) menu.append(new MenuItem({ type: "separator" }));
    const rest = [
      { label: "Opciones", enabled: info.hasOptions, click: () => b.openExtensionOptions(window, id) },
      { label: "Abrir panel lateral", visible: info.hasSidePanel, click: () => b.openExtensionSidePanel(window, id) },
      { label: info.pinned ? "No fijar en la barra" : "Fijar en la barra", click: () => b.extensions.pin(id, !info.pinned) },
      { label: "Administrar extensión", click: () => b.openInternal(window, "extensions", "?id=" + id) },
      { type: "separator" },
      { label: "Quitar de QBIT Browser…", enabled: !info.integrated, click: () => b.extensions.remove(id, window.win).catch(e => b.showError(window, e)) }
    ];
    for (const t of clean(rest)) menu.append(new MenuItem(t));
    if (b.testHooks?.onMenu) { b.testHooks.onMenu("extension", menu, { id }); return; }
    menu.popup({ window: window.win, ...(point ? { x: Math.round(point.x), y: Math.round(point.y) } : {}) });
  }
}

function clean(template) {
  // Quita separadores repetidos o en los extremos y elementos invisibles.
  const out = [];
  for (const item of template) {
    if (!item || item.visible === false) continue;
    if (item.type === "separator" && (!out.length || out[out.length - 1].type === "separator")) continue;
    out.push(item);
  }
  while (out.length && out[out.length - 1].type === "separator") out.pop();
  return out;
}

function flatten(menu) {
  return menu.items.map(i => ({ label: i.label, type: i.type, enabled: i.enabled }));
}

module.exports = { Menus, clean };
