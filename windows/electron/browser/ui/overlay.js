"use strict";
// Capa de menús emergentes de QBIT Browser: menú principal (⋮) con submenús,
// descargas, extensiones, información del sitio, favoritos, sugerencias de la
// barra de direcciones, inicio de sesión HTTP, código QR y búsqueda de pestañas.
(() => {
  const api = window.qbitOverlay;
  const I = window.QIcons;
  const root = document.getElementById("root");
  const backdrop = document.getElementById("backdrop");
  const params = new URLSearchParams(location.search);
  document.body.classList.toggle("private", params.get("private") === "1");

  let current = null; // { kind, data, anchor, windowWidth, windowHeight }
  let subPanel = null;
  let subTimer = null;
  let hotIndex = -1;
  const call = (m, ...a) => api.call(m, ...a);
  const close = () => call("close").catch(() => {});
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html !== undefined) n.innerHTML = html; return n; };
  const favicon = (url, fallback = "globe") => url ? `<img src="${esc(url)}" alt="">` : I.icon(fallback, 16);
  // Si un ícono de sitio no carga, se reemplaza por el ícono genérico.
  document.addEventListener("error", e => { if (e.target.tagName === "IMG" && !e.target.dataset.fallback) { e.target.dataset.fallback = "1"; e.target.outerHTML = I.icon("globe", 16); } }, true);

  backdrop.addEventListener("mousedown", () => close());
  api.on("show", payload => show(payload));
  api.on("update", ({ kind, data }) => { if (current && current.kind === kind) { current.data = { ...current.data, ...data }; render(); } });
  api.on("hide", () => { current = null; root.replaceChildren(); document.body.className = document.body.classList.contains("private") ? "private" : ""; });

  function show(payload) {
    current = payload;
    hotIndex = -1;
    render();
  }

  function render() {
    if (!current) return;
    const priv = document.body.classList.contains("private");
    document.body.className = (priv ? "private " : "") + current.kind + (["bookmark-edit", "bookmark-folder", "auth"].includes(current.kind) ? " modal" : "");
    root.replaceChildren();
    subPanel = null;
    const renderers = { appmenu: renderAppMenu, downloads: renderDownloads, extensions: renderExtensions, siteinfo: renderSiteInfo, bookmark: renderBookmark, "bookmark-edit": renderBookmarkEdit, "bookmark-folder": renderBookmarkFolder, omnibox: renderOmnibox, auth: renderAuth, qr: renderQr, tabsearch: renderTabSearch };
    const fn = renderers[current.kind];
    if (fn) fn(current.data || {});
  }

  // Posiciona un panel debajo del botón que lo abrió, alineado a la derecha.
  function place(panel, width, align = "right") {
    panel.style.width = width + "px";
    root.append(panel);
    const a = current.anchor || { x: current.windowWidth - 48, y: 40, width: 40, height: 40 };
    const W = window.innerWidth, H = window.innerHeight;
    let left = align === "left" ? a.x : a.x + a.width - width;
    left = Math.max(8, Math.min(W - width - 8, left));
    const top = Math.min(a.y + a.height + 4, H - 80);
    panel.style.left = left + "px";
    panel.style.top = top + "px";
    panel.style.maxHeight = (H - top - 10) + "px";
    return panel;
  }

  // ── Construcción de menús ───────────────────────────────────────────────
  function menuItem(item, onSub) {
    const b = el("button", "mi" + (item.checked ? " checked" : ""));
    b.innerHTML = `<span class="ico">${item.iconHtml || (item.icon ? I.icon(item.icon, 17) : "")}</span><span class="label">${esc(item.label)}</span>${item.accel ? `<span class="accel">${esc(item.accel)}</span>` : ""}${item.submenu ? `<span class="chev">${I.icon("chevronRight", 15)}</span>` : ""}`;
    if (item.disabled) b.disabled = true;
    if (item.title) b.title = item.title;
    if (item.submenu) {
      b.addEventListener("mouseenter", () => { clearTimeout(subTimer); subTimer = setTimeout(() => onSub(b, item), 140); });
      b.addEventListener("click", () => onSub(b, item));
    } else {
      b.addEventListener("mouseenter", () => { clearTimeout(subTimer); subTimer = setTimeout(() => closeSub(), 260); });
      b.addEventListener("click", e => item.run ? item.run(e) : call("menuAction", item.action, item.arg).catch(() => {}));
    }
    return b;
  }

  function closeSub() { if (subPanel) { subPanel.remove(); subPanel = null; } root.querySelectorAll(".mi.hot").forEach(n => n.classList.remove("hot")); }

  function openSub(button, item, parentPanel) {
    closeSub();
    button.classList.add("hot");
    const panel = el("div", "panel sub scroll");
    const width = item.width || 300;
    panel.style.width = width + "px";
    for (const child of item.submenu) panel.append(child.sep ? el("div", "sep") : child.header ? el("div", "section-label", esc(child.header)) : menuItem(child, () => {}));
    root.append(panel);
    const pr = parentPanel.getBoundingClientRect();
    const br = button.getBoundingClientRect();
    let left = pr.left - width - 4;
    if (left < 8) left = Math.min(window.innerWidth - width - 8, pr.right + 4);
    const h = panel.getBoundingClientRect().height;
    const top = Math.max(8, Math.min(window.innerHeight - h - 8, br.top - 6));
    panel.style.left = left + "px";
    panel.style.top = top + "px";
    panel.addEventListener("mouseenter", () => clearTimeout(subTimer));
    subPanel = panel;
  }

  // ── Menú principal (⋮) ──────────────────────────────────────────────────
  function renderAppMenu(d) {
    const panel = el("div", "panel scroll");
    panel.append(el("div", "brand-row", `<div class="brand-mark">Q</div><div><b>QBIT BROWSER</b><br><span>${d.private ? "Ventana privada" : "Tu navegador"}</span></div>`));
    const tiles = el("div", "tiles");
    for (const [label, icon, action, disabled] of [["Nueva pestaña", "plus", "newTab"], ["Nueva ventana", "window", "newWindow"], ["Ventana privada", "private", "newPrivateWindow"], ["Reabrir", "retry", "reopen", !d.canReopen]]) {
      const t = el("button", "tile", `<span class="ico">${I.icon(icon, 20)}</span>${esc(label)}`);
      if (disabled) t.disabled = true;
      t.addEventListener("click", () => call("menuAction", action).catch(() => {}));
      tiles.append(t);
    }
    panel.append(tiles);
    const sub = (b, item) => openSub(b, item, panel);
    const add = item => panel.append(item === "-" ? el("div", "sep") : menuItem(item, sub));

    panel.append(el("div", "section-label", "TU NAVEGADOR"));
    const historySub = [
      { label: "Historial", icon: "history", accel: "Ctrl+H", action: "history" },
      { sep: true },
      ...(d.recentlyClosed.length ? [{ header: "CERRADAS RECIENTEMENTE" }, ...d.recentlyClosed.map(r => ({ label: r.title || r.url, iconHtml: r.type === "window" ? I.icon("window", 16) : favicon(r.favicon), action: "reopen", arg: r.index, accel: r.index === 0 ? "Ctrl+Mayús+T" : "" }))] : []),
      ...(d.recentHistory.length ? [{ sep: true }, { header: "VISITADAS RECIENTEMENTE" }, ...d.recentHistory.map(h => ({ label: h.title, iconHtml: favicon(h.favicon), action: "openUrl", arg: h.url, title: h.url }))] : [])
    ];
    add({ label: "Historial", icon: "history", submenu: historySub, width: 340 });
    add({ label: "Descargas", icon: "download", accel: "Ctrl+J", action: "downloads" });
    const bmItems = node => node.type === "folder" ? { label: node.title, icon: "folder", action: "bookmarks" } : { label: node.title || node.url, iconHtml: favicon(node.favicon), action: "openUrl", arg: node.url, title: node.url };
    add({
      label: "Favoritos", icon: "bookmarks", width: 320, submenu: [
        { label: d.bookmarked ? "Editar favorito…" : "Agregar a favoritos…", icon: "star", accel: "Ctrl+D", action: "bookmarkPage", disabled: !d.canBookmark },
        { label: "Agregar todas las pestañas a favoritos…", icon: "tabs", accel: "Ctrl+Mayús+D", action: "bookmarkAllTabs" },
        { label: "Mostrar barra de favoritos", icon: "bookmarks", accel: "Ctrl+Mayús+B", action: "toggleBookmarksBar", checked: d.showBookmarksBar },
        { label: "Administrador de favoritos", icon: "settings", accel: "Ctrl+Mayús+O", action: "bookmarks" },
        ...(d.bookmarks.length ? [{ sep: true }, ...d.bookmarks.map(bmItems)] : []),
        ...(d.otherBookmarks.length ? [{ sep: true }, { header: "OTROS FAVORITOS" }, ...d.otherBookmarks.map(bmItems)] : [])
      ]
    });
    add({
      label: "Extensiones", icon: "puzzle", width: 300, disabled: d.private, title: d.private ? "Las extensiones no se usan en ventanas privadas" : "", submenu: [
        { label: "Administrar extensiones", icon: "settings", action: "extensions" },
        { label: "Visitar Chrome Web Store", icon: "external", action: "webStore" },
        ...(d.extensions.length ? [{ sep: true }, ...d.extensions.map(e => ({ label: e.name, iconHtml: e.icon ? `<img src="${esc(e.icon)}" alt="">` : I.icon("puzzle", 16), action: e.hasOptions ? "extensionOptions" : "extensions", arg: e.id, title: e.hasOptions ? "Abrir opciones" : "Administrar" }))] : [])
      ]
    });
    add("-");
    // Zoom en línea, como en Chrome
    const zoom = el("div", "inline-row");
    zoom.innerHTML = `<span class="row-label"><span class="ico">${I.icon("search", 17)}</span>Zoom</span>`;
    const minus = el("button", "pill-btn", I.icon("zoomOut", 16)); minus.title = "Reducir (Ctrl+-)";
    const value = el("span", "zoom-value", d.zoom + " %");
    const plus = el("button", "pill-btn", I.icon("zoomIn", 16)); plus.title = "Aumentar (Ctrl++)";
    const full = el("button", "pill-btn", I.icon("fullscreen", 16)); full.title = "Pantalla completa (F11)";
    minus.onclick = () => call("menuAction", "zoomOut").catch(() => {});
    plus.onclick = () => call("menuAction", "zoomIn").catch(() => {});
    value.ondblclick = () => call("menuAction", "zoomReset").catch(() => {});
    full.onclick = () => call("menuAction", "fullscreen").catch(() => {});
    zoom.append(minus, value, plus, full);
    panel.append(zoom);
    add("-");
    add({ label: "Imprimir…", icon: "print", accel: "Ctrl+P", action: "print" });
    add({ label: "Buscar en la página…", icon: "search", accel: "Ctrl+F", action: "find" });
    add({ label: "Guardar página como…", icon: "save", accel: "Ctrl+S", action: "savePage", disabled: !d.isWeb });
    add({ label: "Traducir al español", icon: "translate", action: "translate", disabled: !d.isWeb });
    add({ label: "Crear código QR", icon: "qr", action: "qr", disabled: !d.isWeb });
    add({
      label: "Más herramientas", icon: "settings", width: 310, submenu: [
        { label: "Guardar como PDF…", icon: "file", action: "savePdf", disabled: !d.isWeb },
        { label: "Abrir archivo…", icon: "folderOpen", accel: "Ctrl+O", action: "openFile" },
        { label: "Ver código fuente", icon: "code", accel: "Ctrl+U", action: "viewSource", disabled: !d.isWeb },
        { sep: true },
        { label: "Borrar datos de navegación…", icon: "trash", accel: "Ctrl+Mayús+Supr", action: "clearData" },
        { label: "Administrador de tareas", icon: "cpu", action: "taskManager" },
        { label: "Herramientas para desarrolladores", icon: "code", accel: "Ctrl+Mayús+I", action: "devtools" }
      ]
    });
    add("-");
    const edit = el("div", "inline-row");
    edit.innerHTML = `<span class="row-label"><span class="ico">${I.icon("edit", 17)}</span>Editar</span>`;
    for (const [label, action] of [["Cortar", "cut"], ["Copiar", "copy"], ["Pegar", "paste"]]) {
      const b = el("button", "pill-btn", esc(label));
      b.onclick = () => call("menuAction", action).catch(() => {});
      edit.append(b);
    }
    panel.append(edit);
    add("-");
    add({ label: "Configuración", icon: "settings", action: "settings" });
    add({
      label: "Ayuda", icon: "help", width: 280, submenu: [
        { label: "Acerca de QBIT Browser", icon: "info", action: "about" },
        { label: "Atajos de teclado", icon: "keyboard", accel: "F1", action: "shortcuts" },
        { label: "Centro de ayuda de QBIT", icon: "help", action: "support" }
      ]
    });
    add("-");
    add({ label: "Cerrar QBIT Browser", icon: "exit", action: "exit", title: "Cierra todas las ventanas y pestañas del navegador" });
    place(panel, 340);
    keyboardNav(panel);
  }

  // Navegación con teclado en menús
  function keyboardNav(panel) {
    panel.tabIndex = -1;
    panel.focus();
    panel.addEventListener("keydown", e => {
      const items = [...(subPanel || panel).querySelectorAll(".mi:not([disabled])")];
      if (!items.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        hotIndex = (hotIndex + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[hotIndex].focus();
      } else if (e.key === "ArrowLeft" && !subPanel) {
        const focused = document.activeElement;
        if (focused?.classList.contains("mi") && focused.querySelector(".chev")) { focused.click(); hotIndex = -1; setTimeout(() => subPanel?.querySelector(".mi:not([disabled])")?.focus(), 0); }
      } else if ((e.key === "ArrowRight" || e.key === "Backspace") && subPanel) {
        closeSub(); hotIndex = -1; panel.focus();
      }
    });
  }

  // ── Descargas ───────────────────────────────────────────────────────────
  const fmtBytes = n => { if (!n || n < 0) return "0 B"; const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + " " + u[i]; };
  function dlStatus(x) {
    if (x.state === "completed") return x.exists === false ? "Se eliminó" : fmtBytes(x.totalBytes || x.receivedBytes) + " · Listo";
    if (x.state === "cancelled") return "Cancelada";
    if (x.state === "interrupted") return (x.interruptReason || "Error") + (x.resumable ? " · se puede reanudar" : "");
    const parts = [fmtBytes(x.receivedBytes) + (x.totalBytes ? " de " + fmtBytes(x.totalBytes) : "")];
    if (x.state === "paused") parts.push("En pausa");
    else if (x.speed) { parts.push(fmtBytes(x.speed) + "/s"); if (x.totalBytes) { const s = Math.round((x.totalBytes - x.receivedBytes) / x.speed); parts.push(s > 90 ? "quedan " + Math.round(s / 60) + " min" : "quedan " + s + " s"); } }
    return parts.join(" · ");
  }
  function renderDownloads(d) {
    const panel = el("div", "panel");
    panel.append(el("div", "panel-head", `<span>Descargas recientes</span>`));
    const list = el("div", "scroll");
    list.style.maxHeight = "420px";
    if (!d.items?.length) list.append(el("div", "empty", "Todavía no hay descargas."));
    for (const x of d.items || []) {
      const row = el("div", "dl");
      const active = x.state === "progressing" || x.state === "paused";
      const pct = x.totalBytes ? Math.round(x.receivedBytes / x.totalBytes * 100) : -1;
      row.innerHTML = `<div class="dl-icon">${I.icon(x.state === "completed" ? "file" : x.state === "interrupted" || x.state === "cancelled" ? "warning" : "download", 18)}</div>
        <div style="min-width:0"><div class="dl-name ${x.exists === false ? "gone" : ""}" title="${esc(x.path || x.filename)}">${esc(x.filename)}</div><div class="dl-status ${x.state === "interrupted" ? "err" : ""}">${esc(dlStatus(x))}</div>${active ? `<div class="bar ${pct < 0 ? "indeterminate" : ""}"><i style="width:${Math.max(0, pct)}%"></i></div>` : ""}</div>
        <div class="dl-actions"></div>`;
      const actions = row.querySelector(".dl-actions");
      const btn = (icon, title, action) => { const b = el("button", "icon-btn", I.icon(icon, 16)); b.title = title; b.onclick = ev => { ev.stopPropagation(); call("downloadAction", x.id, action).catch(err => { row.querySelector(".dl-status").textContent = err.message; }); }; actions.append(b); };
      if (x.state === "progressing") { btn("pause", "Pausar", "pause"); btn("close", "Cancelar", "cancel"); }
      else if (x.state === "paused") { btn("play", "Reanudar", "resume"); btn("close", "Cancelar", "cancel"); }
      else if (x.state === "completed" && x.exists !== false) { btn("folderOpen", "Mostrar en la carpeta", "show"); }
      else if (x.state === "interrupted") { btn(x.resumable ? "play" : "retry", x.resumable ? "Reanudar" : "Reintentar", x.resumable ? "resume" : "retry"); btn("close", "Quitar de la lista", "remove"); }
      else if (x.state === "cancelled") { btn("retry", "Reintentar", "retry"); btn("close", "Quitar de la lista", "remove"); }
      if (x.state === "completed" && x.exists !== false) { row.style.cursor = "default"; row.title = "Abrir " + x.filename; row.addEventListener("click", () => call("downloadAction", x.id, "open").catch(err => { row.querySelector(".dl-status").textContent = err.message; })); }
      list.append(row);
    }
    panel.append(list, el("div", "sep"));
    panel.append(menuItem({ label: "Ver todas las descargas", icon: "download", accel: "Ctrl+J", run: () => call("downloadAction", "", "all").catch(() => {}) }, () => {}));
    place(panel, 380);
  }

  // ── Extensiones ─────────────────────────────────────────────────────────
  function renderExtensions(d) {
    const panel = el("div", "panel");
    panel.append(el("div", "panel-head", "<span>Extensiones</span>"));
    const list = el("div", "scroll");
    list.style.maxHeight = "380px";
    if (d.private) list.append(el("div", "note", "Las extensiones no están disponibles en las ventanas privadas."));
    else if (!d.items?.length) list.append(el("div", "note", "No hay extensiones instaladas."));
    for (const x of d.items || []) {
      const row = el("div", "ext" + (x.enabled ? "" : " disabled"));
      const main = el("button", "ext-main", `${x.icon ? `<img src="${esc(x.icon)}" alt="">` : `<span class="ext-letter">${esc(x.name.charAt(0))}</span>`}<span class="ext-name">${esc(x.name)}</span>${x.integrated ? '<span class="ext-tag">Integrada</span>' : ""}${x.enabled ? "" : '<span class="ext-tag">Deshabilitada</span>'}`);
      main.title = x.enabled ? (x.hasAction ? "Abrir " + x.name : x.name) : "Habilitala desde Administrar extensiones";
      main.onclick = () => {
        if (!x.enabled) { call("extensionManage", x.id).catch(() => {}); return; }
        if (x.hasAction) {
          const anchor = current.anchor || { x: window.innerWidth - 60, y: 40, width: 34, height: 34 };
          api.activateExtension(current.data.partition || "persist:qbit-browser", { eventType: "click", extensionId: x.id, tabId: -1, anchorRect: anchor, alignment: "bottom left" }).catch(() => {});
          close();
        } else if (x.hasSidePanel) call("extensionSidePanel", x.id).catch(() => {});
        else call("extensionManage", x.id).catch(() => {});
      };
      const pin = el("button", "icon-btn pin" + (x.pinned ? " on" : ""), I.icon("pin", 16));
      pin.title = x.pinned ? "No fijar en la barra" : "Fijar en la barra";
      pin.disabled = !x.enabled;
      pin.onclick = () => call("extensionPin", x.id, !x.pinned).then(data => { current.data = { ...current.data, ...data }; render(); }).catch(() => {});
      const more = el("button", "icon-btn", I.icon("menu", 16));
      more.title = "Más acciones";
      more.onclick = e => { const r = more.getBoundingClientRect(); call("extensionMenu", x.id, { x: r.left, y: r.bottom }).catch(() => {}); e.stopPropagation(); };
      row.append(main, pin, more);
      list.append(row);
    }
    panel.append(list, el("div", "sep"));
    panel.append(menuItem({ label: "Administrar extensiones", icon: "settings", run: () => call("extensionManage", "").catch(() => {}) }, () => {}));
    panel.append(menuItem({ label: "Buscar extensiones en Chrome Web Store", icon: "external", run: () => call("webStore").catch(() => {}) }, () => {}));
    place(panel, 340);
  }

  // ── Información del sitio ───────────────────────────────────────────────
  const PERM_ICONS = { camera: "camera", microphone: "mic", geolocation: "location", notifications: "bell", "clipboard-read": "clipboard", midi: "music", midiSysex: "music", "idle-detection": "devices", "window-management": "window", "storage-access": "cookie" };
  function renderSiteInfo(d) {
    const panel = el("div", "panel");
    const sec = d.security || { level: "none" };
    const text = { secure: "La conexión es segura", insecure: "La conexión no es segura: no ingreses información sensible (contraseñas o tarjetas).", danger: "El certificado de este sitio no es válido. Continuaste igual bajo tu responsabilidad.", internal: "Estás viendo una página interna de QBIT Browser.", file: "Estás viendo un archivo local o compartido.", extension: "Página de una extensión.", neutral: "Página local." }[sec.level] || "";
    const icon = { secure: "lock", insecure: "info", danger: "warning", internal: "q", file: "file", extension: "puzzle" }[sec.level] || "info";
    panel.append(el("div", "site-host", esc(d.host || d.url || "")));
    if (text) panel.append(el("div", "site-sec " + sec.level, `<span class="ico">${I.icon(icon, 18)}</span><span>${esc(text)}</span>`));
    if (d.origin && d.permissions?.length) {
      panel.append(el("div", "sep"), el("div", "section-label", "PERMISOS"));
      for (const p of d.permissions) {
        const row = el("div", "perm", `<span class="ico">${I.icon(PERM_ICONS[p.key] || "shield", 17)}</span><span class="name">${esc(p.label)}</span>`);
        const select = document.createElement("select");
        for (const [v, label] of [["ask", "Preguntar"], ["allow", "Permitir"], ["block", "Bloquear"]]) { const o = document.createElement("option"); o.value = v; o.textContent = label; o.selected = p.value === v; select.append(o); }
        select.onchange = () => call("sitePermission", d.origin, p.key, select.value).catch(() => {});
        row.append(select);
        panel.append(row);
      }
      panel.append(el("div", "note", "Los cambios se aplican la próxima vez que el sitio los solicite. Puede que tengas que volver a cargar la página."));
    }
    if (d.origin) {
      panel.append(el("div", "sep"));
      panel.append(menuItem({ label: "Borrar cookies y datos de este sitio", icon: "cookie", run: () => call("clearSiteData", d.origin).catch(() => {}) }, () => {}));
      panel.append(menuItem({ label: "Configuración de sitios", icon: "settings", run: () => call("openSiteSettings").catch(() => {}) }, () => {}));
    }
    place(panel, 360, "left");
  }

  // ── Favoritos ───────────────────────────────────────────────────────────
  function folderSelect(folders, selectedId) {
    const select = document.createElement("select");
    for (const f of folders) { const o = document.createElement("option"); o.value = f.id; o.textContent = "  ".repeat(f.depth) + f.title; o.selected = f.id === selectedId; select.append(o); }
    return select;
  }
  function renderBookmark(d) {
    const panel = el("div", "panel");
    panel.append(el("div", "panel-head", `<span>${d.created ? "Se agregó a favoritos" : "Editar favorito"}</span>`));
    const form = el("div", "form");
    const nameLabel = el("label", "", "Nombre");
    const name = document.createElement("input"); name.value = d.title || ""; nameLabel.append(name);
    const folderLabel = el("label", "", "Carpeta");
    const folder = folderSelect(d.folders, d.parentId); folderLabel.append(folder);
    form.append(nameLabel, folderLabel);
    const buttons = el("div", "buttons");
    const more = el("button", "btn", "Más…"); more.style.marginRight = "auto";
    more.onclick = () => call("bookmarkManager").catch(() => {});
    const remove = el("button", "btn danger", "Quitar");
    remove.onclick = () => call("bookmarkRemove", d.id).catch(() => {});
    const done = el("button", "btn primary", "Listo");
    const save = () => call("bookmarkSave", { id: d.id, title: name.value, parentId: folder.value }).catch(err => alertIn(panel, err.message));
    done.onclick = save;
    name.addEventListener("keydown", e => { if (e.key === "Enter") save(); });
    buttons.append(more, remove, done);
    panel.append(form, buttons);
    place(panel, 360);
    setTimeout(() => { name.focus(); name.select(); }, 30);
  }
  function renderBookmarkEdit(d) {
    const panel = el("div", "panel dialog");
    panel.append(el("h2", "", d.type === "folder" ? "Cambiar el nombre de la carpeta" : "Editar favorito"));
    const form = el("div", "form");
    const nameLabel = el("label", "", "Nombre");
    const name = document.createElement("input"); name.value = d.title || ""; nameLabel.append(name);
    form.append(nameLabel);
    let url = null;
    if (d.type !== "folder") {
      const urlLabel = el("label", "", "Dirección (URL)");
      url = document.createElement("input"); url.value = d.url || ""; urlLabel.append(url);
      form.append(urlLabel);
    }
    const folderLabel = el("label", "", "Carpeta");
    const folder = folderSelect(d.folders.filter(f => f.id !== d.id), d.parentId); folderLabel.append(folder);
    form.append(folderLabel);
    const buttons = el("div", "buttons");
    const cancel = el("button", "btn", "Cancelar"); cancel.onclick = close;
    const ok = el("button", "btn primary", "Guardar");
    const save = () => call("bookmarkSave", { id: d.id, title: name.value, url: url ? url.value : undefined, parentId: folder.value }).catch(err => alertIn(panel, err.message));
    ok.onclick = save;
    form.addEventListener("keydown", e => { if (e.key === "Enter") save(); });
    buttons.append(cancel, ok);
    panel.append(form, buttons);
    root.append(panel);
    setTimeout(() => { name.focus(); name.select(); }, 30);
  }
  function renderBookmarkFolder(d) {
    const panel = el("div", "panel dialog");
    panel.append(el("h2", "", "Carpeta nueva"));
    const form = el("div", "form");
    const nameLabel = el("label", "", "Nombre");
    const name = document.createElement("input"); name.value = "Carpeta nueva"; nameLabel.append(name);
    const folderLabel = el("label", "", "Dentro de");
    const folder = folderSelect(d.folders, d.parentId); folderLabel.append(folder);
    form.append(nameLabel, folderLabel);
    const buttons = el("div", "buttons");
    const cancel = el("button", "btn", "Cancelar"); cancel.onclick = close;
    const ok = el("button", "btn primary", "Guardar");
    const save = () => call("bookmarkNewFolder", { parentId: folder.value, title: name.value }).catch(err => alertIn(panel, err.message));
    ok.onclick = save;
    name.addEventListener("keydown", e => { if (e.key === "Enter") save(); });
    buttons.append(cancel, ok);
    panel.append(form, buttons);
    root.append(panel);
    setTimeout(() => { name.focus(); name.select(); }, 30);
  }
  function alertIn(panel, message) {
    let n = panel.querySelector(".note.err");
    if (!n) { n = el("div", "note err"); n.style.color = "var(--danger)"; panel.append(n); }
    n.textContent = message;
  }

  // ── Sugerencias de la barra de direcciones ──────────────────────────────
  function renderOmnibox(d) {
    const panel = el("div", "panel omni");
    (d.items || []).forEach((item, i) => {
      const row = el("div", "sg" + (i === d.selected ? " sel" : ""));
      const icon = item.type === "search" || item.type === "suggest" ? I.icon("search", 16) : item.type === "tab" ? I.icon("tabs", 16) : item.type === "bookmark" ? (item.favicon ? favicon(item.favicon) : I.icon("star", 16)) : item.type === "history" ? (item.favicon ? favicon(item.favicon) : I.icon("history", 16)) : I.icon("globe", 16);
      let text;
      if (item.type === "search") text = `${esc(item.title)} <span class="dim">— ${esc(item.display.split(" — ").pop())}</span>`;
      else if (item.type === "suggest") text = esc(item.title);
      else if (item.type === "url") text = `<span class="url">${esc(item.url)}</span>`;
      else text = `${esc(item.display || item.title)} <span class="dim">— </span><span class="url">${esc(item.url)}</span>`;
      row.innerHTML = `<span class="ico">${icon}</span><span class="text">${text}</span>${item.type === "tab" ? '<span class="chip">Cambiar a esta pestaña</span>' : ""}`;
      row.addEventListener("mousedown", e => { e.preventDefault(); call("omniboxPick", i, { ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey || e.button === 1 }).catch(() => {}); });
      panel.append(row);
    });
    root.append(panel);
  }

  // ── Inicio de sesión HTTP ───────────────────────────────────────────────
  function renderAuth(d) {
    const panel = el("div", "panel dialog");
    panel.append(el("h2", "", "Iniciar sesión"));
    panel.append(el("p", "", `${esc(d.proxy ? "El proxy " + d.host : "https://" + d.host)} requiere un nombre de usuario y una contraseña.${d.realm ? "<br>Mensaje del sitio: " + esc(d.realm) : ""}<br>Tu conexión a este sitio ${String(d.url || "").startsWith("https:") ? "es segura" : "no es privada"}.`));
    const form = el("div", "form");
    const userLabel = el("label", "", "Nombre de usuario");
    const user = document.createElement("input"); user.autocomplete = "username"; userLabel.append(user);
    const passLabel = el("label", "", "Contraseña");
    const pass = document.createElement("input"); pass.type = "password"; pass.autocomplete = "current-password"; passLabel.append(pass);
    form.append(userLabel, passLabel);
    const buttons = el("div", "buttons");
    const cancel = el("button", "btn", "Cancelar");
    cancel.onclick = () => call("authSubmit", null).catch(() => {});
    const ok = el("button", "btn primary", "Iniciar sesión");
    const submit = () => call("authSubmit", { username: user.value, password: pass.value }).catch(() => {});
    ok.onclick = submit;
    form.addEventListener("keydown", e => { if (e.key === "Enter") submit(); if (e.key === "Escape") cancel.click(); });
    buttons.append(cancel, ok);
    panel.append(form, buttons);
    root.append(panel);
    backdrop.onmousedown = null;
    setTimeout(() => user.focus(), 30);
  }

  // ── Código QR ───────────────────────────────────────────────────────────
  function renderQr(d) {
    const panel = el("div", "panel");
    panel.append(el("div", "panel-head", "<span>Escaneá el código QR</span>"));
    const box = el("div", "qr");
    box.innerHTML = `<img src="${esc(d.dataUrl)}" alt="Código QR de la página">`;
    const input = document.createElement("input"); input.className = "qr-url"; input.readOnly = true; input.value = d.url;
    box.append(input);
    const buttons = el("div", "buttons");
    const copy = el("button", "btn", "Copiar enlace"); copy.onclick = () => call("copyText", d.url).then(() => { copy.textContent = "Copiado ✓"; }).catch(() => {});
    const save = el("button", "btn primary", "Descargar"); save.onclick = () => call("qrSave", d.dataUrl).catch(() => {});
    buttons.append(copy, save);
    panel.append(box, buttons);
    place(panel, 300);
  }

  // ── Buscar pestañas ─────────────────────────────────────────────────────
  function renderTabSearch(d) {
    const panel = el("div", "panel");
    const input = document.createElement("input"); input.className = "ts-input"; input.placeholder = "Buscar pestañas";
    const list = el("div", "scroll"); list.style.maxHeight = "420px";
    let sel = 0;
    const draw = () => {
      const q = input.value.toLowerCase().trim();
      const items = (d.items || []).filter(t => !q || (t.title + " " + t.url).toLowerCase().includes(q));
      list.replaceChildren();
      sel = Math.min(sel, Math.max(0, items.length - 1));
      if (!items.length) list.append(el("div", "empty", "No hay pestañas que coincidan."));
      items.forEach((t, i) => {
        const row = el("div", "ts-row" + (i === sel ? " sel" : ""), `${t.favicon ? `<img src="${esc(t.favicon)}" alt="">` : `<span class="ico">${I.icon("globe", 16)}</span>`}<div class="ts-text"><div class="ts-title">${esc(t.title)}</div><div class="ts-url">${esc(t.url)}</div></div>`);
        const x = el("button", "icon-btn", I.icon("close", 14)); x.title = "Cerrar pestaña";
        x.onclick = e => { e.stopPropagation(); call("closeTab", t.id).then(data => { d.items = data; draw(); }).catch(() => {}); };
        row.append(x);
        row.onclick = () => call("switchTab", t.id).catch(() => {});
        list.append(row);
      });
      list.dataset.count = items.length;
      list._items = items;
    };
    input.addEventListener("input", () => { sel = 0; draw(); });
    input.addEventListener("keydown", e => {
      const items = list._items || [];
      if (e.key === "ArrowDown") { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); draw(); }
      if (e.key === "ArrowUp") { e.preventDefault(); sel = Math.max(0, sel - 1); draw(); }
      if (e.key === "Enter" && items[sel]) call("switchTab", items[sel].id).catch(() => {});
    });
    panel.append(input, list);
    place(panel, 420);
    draw();
    setTimeout(() => input.focus(), 30);
  }
})();
