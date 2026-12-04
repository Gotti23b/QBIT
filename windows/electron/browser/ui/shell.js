"use strict";
// Interfaz de la ventana de QBIT Browser: pestañas, barra de direcciones,
// botones, barra de favoritos, búsqueda en la página y avisos.
(() => {
  const $ = id => document.getElementById(id);
  const api = window.qbitShell;
  const I = window.QIcons;
  const params = new URLSearchParams(location.search);
  const IS_PRIVATE = params.get("private") === "1";
  const IS_POPUP = params.get("popup") === "1";
  document.body.classList.toggle("private", IS_PRIVATE);
  document.body.classList.toggle("popup", IS_POPUP);
  $("private-badge").hidden = !IS_PRIVATE;

  let state = null;
  let activeTabId = null;
  const call = (method, ...args) => api.call(method, ...args).catch(error => { showNotice(error?.message || String(error), true); throw error; });
  const quiet = (method, ...args) => api.call(method, ...args).catch(() => {});

  // ── Íconos fijos ─────────────────────────────────────────────────────────
  const setIcon = (id, name, size) => { $(id).insertAdjacentHTML("afterbegin", I.icon(name, size)); };
  setIcon("new-tab", "plus");
  setIcon("back", "back");
  setIcon("forward", "forward");
  setIcon("reload", "reload");
  setIcon("home", "home");
  setIcon("star", "star", 17);
  setIcon("puzzle", "puzzle");
  setIcon("downloads", "download");
  setIcon("sidepanel", "sidepanel");
  setIcon("menu", "menu");
  setIcon("find-prev", "chevronUp", 16);
  setIcon("find-next", "chevronDown", 16);
  setIcon("find-close", "close", 16);
  setIcon("notice-close", "close", 15);
  I.hydrate();

  const rectOf = el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; };

  // La altura de la interfaz define dónde empieza la página.
  const chrome = $("chrome");
  let lastHeight = 0;
  const reportHeight = () => {
    const h = Math.ceil(chrome.getBoundingClientRect().height);
    if (h && h !== lastHeight) { lastHeight = h; quiet("setChromeHeight", h); }
    reportAnchors();
  };
  const reportAnchors = () => {
    quiet("setAnchors", { star: rectOf($("star")), downloads: rectOf($("downloads").hidden ? $("menu") : $("downloads")), menu: rectOf($("menu")), puzzle: rectOf($("puzzle")), qr: rectOf($("omnibox")), siteInfo: rectOf($("site-info")) });
  };
  new ResizeObserver(reportHeight).observe(chrome);
  window.addEventListener("resize", () => { reportAnchors(); if (state) renderTabs(state); });

  // ── Estado ───────────────────────────────────────────────────────────────
  api.on("state", s => render(s));
  call("getState").then(render).catch(() => {});

  function render(s) {
    if (!s) return;
    const prev = state;
    state = s;
    document.body.classList.toggle("fullscreen-content", !!s.htmlFullScreen);
    renderTabs(s);
    renderToolbar(s, prev);
    renderBookmarksBar(s);
    renderDownloads(s.downloads);
    $("sidepanel").hidden = !s.sidePanel;
    $("sidepanel").title = s.sidePanel ? "Cerrar " + s.sidePanel.name : "";
    $("puzzle").hidden = !!s.private;
    renderActions();
    $("sadtab").hidden = !(s.active && s.active.crashed);
    requestAnimationFrame(reportHeight);
  }

  // ── Pestañas ─────────────────────────────────────────────────────────────
  const tabsEl = $("tabs");
  const tabNodes = new Map();
  function renderTabs(s) {
    const ids = new Set(s.tabs.map(t => t.id));
    for (const [id, node] of tabNodes) if (!ids.has(id)) { node.remove(); tabNodes.delete(id); }
    const width = (tabsEl.parentElement.clientWidth || window.innerWidth) - (IS_PRIVATE ? 330 : 150);
    const pinned = s.tabs.filter(t => t.pinned).length;
    const normal = s.tabs.length - pinned;
    const tabWidth = normal ? Math.max(52, Math.min(220, (width - pinned * 46) / normal)) : 220;
    s.tabs.forEach((t, index) => {
      let node = tabNodes.get(t.id);
      if (!node) { node = createTabNode(t.id); tabNodes.set(t.id, node); }
      if (tabsEl.children[index] !== node) tabsEl.insertBefore(node, tabsEl.children[index] || null);
      updateTabNode(node, t, tabWidth);
    });
    const active = s.tabs.find(t => t.active);
    if (active && active.id !== activeTabId) {
      activeTabId = active.id;
      const node = tabNodes.get(active.id);
      node?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function createTabNode(id) {
    const node = document.createElement("div");
    node.className = "tab";
    node.setAttribute("role", "tab");
    node.draggable = true;
    node.dataset.id = id;
    node.innerHTML = '<span class="fav"></span><span class="title"></span><button class="audio" tabindex="-1" hidden></button><button class="close" tabindex="-1" title="Cerrar pestaña (Ctrl+W)">' + I.icon("close", 14) + "</button>";
    node.addEventListener("mousedown", e => {
      if (e.button === 0 && !e.target.closest(".close,.audio")) quiet("selectTab", id);
      if (e.button === 1) e.preventDefault();
    });
    node.addEventListener("auxclick", e => { if (e.button === 1) { e.preventDefault(); quiet("closeTab", id); } });
    node.querySelector(".close").addEventListener("click", e => { e.stopPropagation(); quiet("closeTab", id); });
    node.querySelector(".audio").addEventListener("click", e => { e.stopPropagation(); quiet("toggleMute", id); });
    node.addEventListener("contextmenu", e => { e.preventDefault(); quiet("tabMenu", id, { x: e.clientX, y: e.clientY }); });
    node.addEventListener("dragstart", e => { dragId = id; node.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/qbit-tab", String(id)); });
    node.addEventListener("dragend", () => { dragId = null; node.classList.remove("dragging"); clearDrop(); });
    node.addEventListener("dragover", e => {
      if (dragId === null || dragId === id) return;
      e.preventDefault();
      const r = node.getBoundingClientRect();
      clearDrop();
      node.classList.add(e.clientX < r.left + r.width / 2 ? "drop-before" : "drop-after");
    });
    node.addEventListener("drop", e => {
      if (dragId === null) return;
      e.preventDefault();
      const after = node.classList.contains("drop-after");
      const order = state.tabs.map(t => t.id);
      let target = order.indexOf(id) + (after ? 1 : 0);
      if (order.indexOf(dragId) < target) target--;
      clearDrop();
      quiet("moveTab", dragId, target);
    });
    return node;
  }
  let dragId = null;
  const clearDrop = () => tabsEl.querySelectorAll(".drop-before,.drop-after").forEach(n => n.classList.remove("drop-before", "drop-after"));

  function updateTabNode(node, t, width) {
    node.classList.toggle("active", !!t.active);
    node.classList.toggle("pinned", !!t.pinned);
    node.classList.toggle("crashed", !!t.crashed);
    node.classList.toggle("narrow", !t.pinned && width < 86);
    node.setAttribute("aria-selected", t.active ? "true" : "false");
    if (!t.pinned) { node.style.width = width + "px"; node.style.flexBasis = width + "px"; } else { node.style.width = ""; node.style.flexBasis = ""; }
    node.title = (t.title || "Nueva pestaña") + (t.url && !t.isNewTab ? "\n" + t.url : "") + (t.audible ? "\nReproduciendo audio" : "");
    const title = node.querySelector(".title");
    if (title.textContent !== t.title) title.textContent = t.title || "Nueva pestaña";
    const fav = node.querySelector(".fav");
    const favKey = t.loading ? "loading" : t.crashed ? "crash" : t.favicon ? "img:" + t.favicon : t.isInternal ? "internal" : "globe";
    if (fav.dataset.key !== favKey) {
      fav.dataset.key = favKey;
      if (t.loading) fav.innerHTML = '<span class="spinner"></span>';
      else if (t.crashed) fav.innerHTML = I.icon("warning", 16);
      else if (t.favicon) { fav.innerHTML = ""; const img = new Image(); img.src = t.favicon; img.onerror = () => { fav.innerHTML = I.icon("globe", 16); }; fav.append(img); }
      else fav.innerHTML = t.isInternal ? '<span style="color:var(--accent)">' + I.icon("q", 16) + "</span>" : I.icon("globe", 16);
    }
    const audio = node.querySelector(".audio");
    const showAudio = t.audible || t.muted;
    audio.hidden = !showAudio;
    if (showAudio) {
      const key = t.muted ? "mute" : "volume";
      if (audio.dataset.key !== key) { audio.dataset.key = key; audio.innerHTML = I.icon(key, 15); }
      audio.title = t.muted ? "Activar el sonido de esta pestaña" : "Silenciar esta pestaña";
    }
  }

  tabsEl.addEventListener("wheel", e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { tabsEl.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
  $("strip-fill").addEventListener("dblclick", () => quiet("newTab"));
  $("new-tab").addEventListener("click", () => quiet("newTab"));

  // ── Barra de herramientas ───────────────────────────────────────────────
  const address = $("address");
  let editing = false;
  let userTyped = "";

  function renderToolbar(s) {
    const a = s.active;
    $("back").disabled = !a?.canGoBack;
    $("forward").disabled = !a?.canGoForward;
    const reload = $("reload");
    const loading = !!a?.loading;
    if (reload.dataset.mode !== (loading ? "stop" : "reload")) {
      reload.dataset.mode = loading ? "stop" : "reload";
      reload.innerHTML = I.icon(loading ? "stop" : "reload");
      reload.title = loading ? "Detener la carga de esta página (Esc)" : "Volver a cargar esta página (Ctrl+R)";
    }
    $("progress").classList.toggle("loading", loading);
    $("home").hidden = !s.showHomeButton;
    // Si la barra ya no tiene el foco, deja de considerarse "en edición".
    if (document.activeElement !== address) editing = false;
    if (!editing) address.value = a ? a.displayUrl : "";
    address.readOnly = IS_POPUP;
    const star = $("star");
    star.classList.toggle("active", !!a?.bookmarked);
    star.innerHTML = I.icon(a?.bookmarked ? "starFill" : "star", 17);
    star.title = a?.bookmarked ? "Editar favorito (Ctrl+D)" : "Agregar esta pestaña a favoritos (Ctrl+D)";
    star.hidden = !a || !(a.security?.level && ["secure", "insecure", "neutral", "file", "danger"].includes(a.security.level)) || a.isInternal;
    const zoom = $("zoom-badge");
    zoom.hidden = !a || a.zoom === 100;
    zoom.textContent = a ? a.zoom + " %" : "";
    const info = $("site-info");
    const sec = a?.security || { level: "none", label: "" };
    info.className = sec.level;
    const iconName = { secure: "lock", insecure: "info", danger: "warning", internal: "q", file: "file", extension: "puzzle", neutral: "info" }[sec.level] || "search";
    if (info.dataset.icon2 !== iconName) { info.dataset.icon2 = iconName; info.querySelector(".ico").innerHTML = I.icon(iconName, 16); }
    info.querySelector(".label").textContent = sec.level === "insecure" || sec.level === "danger" ? sec.label : sec.level === "internal" ? "QBIT" : "";
    info.title = sec.level === "secure" ? "La conexión es segura" : sec.level === "insecure" ? "La conexión a este sitio no es segura" : sec.level === "danger" ? "El certificado no es válido" : "Ver información del sitio";
    address.placeholder = "Buscar en " + (s.searchEngine || "Google") + " o escribir una dirección";
    document.title = (a?.title || "Nueva pestaña") + " — QBIT Browser";
  }

  $("back").addEventListener("click", e => quiet(e.ctrlKey || e.button === 1 ? "back" : "back"));
  $("forward").addEventListener("click", () => quiet("forward"));
  $("back").addEventListener("contextmenu", e => { e.preventDefault(); quiet("historyMenu", -1, { x: e.clientX, y: e.clientY }); });
  $("forward").addEventListener("contextmenu", e => { e.preventDefault(); quiet("historyMenu", 1, { x: e.clientX, y: e.clientY }); });
  $("reload").addEventListener("click", e => quiet($("reload").dataset.mode === "stop" ? "stop" : "reload", e.shiftKey || e.ctrlKey));
  $("home").addEventListener("click", () => quiet("home"));
  $("star").addEventListener("click", () => quiet("bookmarkStar"));
  $("zoom-badge").addEventListener("click", () => quiet("zoom", "reset"));
  $("site-info").addEventListener("click", () => quiet("openOverlay", "siteinfo", rectOf($("omnibox"))));
  $("menu").addEventListener("click", () => quiet("openOverlay", "appmenu", rectOf($("menu"))));
  $("puzzle").addEventListener("click", () => quiet("openOverlay", "extensions", rectOf($("puzzle"))));
  $("downloads").addEventListener("click", () => quiet("openOverlay", "downloads", rectOf($("downloads"))));
  $("sidepanel").addEventListener("click", () => quiet("closeSidePanel"));
  $("sad-reload").addEventListener("click", () => quiet("reloadCrashed"));

  // ── Barra de direcciones y sugerencias ──────────────────────────────────
  let suggestions = [];
  let selected = -1;
  let suggestSeq = 0;
  let inlineCompletion = "";
  let hideTimer = null;

  address.addEventListener("focus", () => {
    editing = true;
    $("omnibox").classList.add("focused");
    clearTimeout(hideTimer);
    requestAnimationFrame(() => address.select());
  });
  address.addEventListener("blur", () => {
    $("omnibox").classList.remove("focused");
    hideTimer = setTimeout(() => {
      editing = false;
      closeSuggestions();
      if (state?.active) address.value = state.active.displayUrl;
      address.setSelectionRange(0, 0);
    }, 220);
  });
  address.addEventListener("mouseup", e => { if (address.dataset.justFocused) { e.preventDefault(); delete address.dataset.justFocused; } });
  address.addEventListener("mousedown", () => { if (document.activeElement !== address) address.dataset.justFocused = "1"; });

  address.addEventListener("input", e => {
    editing = true;
    const deleting = /^delete/.test(e.inputType || "");
    userTyped = address.value;
    inlineCompletion = "";
    requestSuggestions(userTyped, !deleting && address.selectionStart === address.value.length);
  });

  function requestSuggestions(text, allowInline) {
    const seq = ++suggestSeq;
    if (!text.trim()) { closeSuggestions(); return; }
    api.call("suggest", text).then(r => {
      if (seq !== suggestSeq || document.activeElement !== address) return;
      suggestions = r.items || [];
      selected = 0;
      if (allowInline && r.inline && address.value === text) {
        inlineCompletion = r.inline;
        address.value = text + r.inline;
        address.setSelectionRange(text.length, address.value.length);
      }
      showSuggestions();
      api.call("suggestRemote", text).then(remote => {
        if (seq !== suggestSeq || document.activeElement !== address || !remote?.length) return;
        const seen = new Set(suggestions.map(s => s.url));
        suggestions = [...suggestions, ...remote.filter(x => !seen.has(x.url))].slice(0, 10);
        showSuggestions();
      }).catch(() => {});
    }).catch(() => {});
  }

  function showSuggestions() {
    $("omnibox").classList.toggle("suggesting", suggestions.length > 0);
    quiet("omniboxShow", rectOf($("omnibox")), suggestions, selected);
  }
  function closeSuggestions() {
    suggestions = [];
    selected = -1;
    suggestSeq++;
    $("omnibox").classList.remove("suggesting");
    quiet("omniboxHide");
  }

  function moveSelection(dir) {
    if (!suggestions.length) return;
    selected = (selected + dir + suggestions.length) % suggestions.length;
    const item = suggestions[selected];
    inlineCompletion = "";
    address.value = item.type === "search" || item.type === "suggest" ? item.title : item.completion ? item.display : item.url;
    address.setSelectionRange(address.value.length, address.value.length);
    showSuggestions();
  }

  function disposition(mods) {
    if (mods.alt || mods.ctrl && mods.shift) return "newtab";
    if (mods.shift) return "window";
    return "current";
  }

  function go(text, mods = {}) {
    const value = String(text || "").trim();
    if (!value) return;
    editing = false;
    closeSuggestions();
    address.blur();
    call("navigate", value, disposition(mods)).catch(() => {});
  }

  function pick(index, mods = {}) {
    const item = suggestions[index];
    if (!item) return go(address.value, mods);
    if (item.type === "tab" && !mods.alt) { closeSuggestions(); address.blur(); quiet("switchToTab", item.tabId); return; }
    go(item.url, mods);
  }

  address.addEventListener("keydown", e => {
    const mods = { alt: e.altKey, ctrl: e.ctrlKey, shift: e.shiftKey };
    if (e.key === "ArrowDown") { e.preventDefault(); moveSelection(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); moveSelection(-1); }
    else if (e.key === "Enter") {
      e.preventDefault();
      let value = address.value;
      if (e.ctrlKey && !e.shiftKey && !/[.\s/:]/.test(value)) { go("www." + value + ".com", mods); return; }
      if (selected > 0 && suggestions[selected]) { pick(selected, mods); return; }
      if (selected === 0 && suggestions[0] && (inlineCompletion || suggestions[0].completion)) { pick(0, mods); return; }
      go(value, mods);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (suggestions.length || address.value !== (state?.active?.displayUrl || "")) {
        closeSuggestions();
        address.value = state?.active?.displayUrl || "";
        address.select();
      } else { address.blur(); quiet("focusPage"); }
    } else if (e.key === "Delete" && e.shiftKey && suggestions[selected]?.type === "history") {
      e.preventDefault();
    } else if (e.key === "Tab" && suggestions.length && !e.shiftKey && inlineCompletion) {
      e.preventDefault();
      address.setSelectionRange(address.value.length, address.value.length);
      inlineCompletion = "";
    }
  });
  api.on("omnibox-pick", ({ index, modifiers }) => pick(index, modifiers || {}));
  api.on("overlay-closed", ({ kind }) => { if (kind === "omnibox") $("omnibox").classList.remove("suggesting"); });
  api.on("focus-address", ({ select, search }) => {
    if (IS_POPUP) return;
    address.focus();
    if (search) { address.value = ""; }
    if (select !== false) address.select();
  });

  // Pegar y buscar / soltar texto en la barra
  address.addEventListener("drop", e => {
    const text = e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain");
    if (text) { e.preventDefault(); go(text.split("\n")[0]); }
  });

  // ── Botones de extensiones ──────────────────────────────────────────────
  let actionState = { actions: [], activeTabId: -1 };
  let observing = false;
  async function loadActions() {
    if (!state || state.private || !state.extensionsPartition) { actionState = { actions: [], activeTabId: -1 }; drawActions(); return; }
    try {
      if (!observing) { observing = true; await window.qbitActions.addObserver(state.extensionsPartition); }
      actionState = await window.qbitActions.getState(state.extensionsPartition) || { actions: [] };
    } catch { actionState = { actions: [] }; }
    drawActions();
  }
  let actionTimer = null;
  function renderActions() { clearTimeout(actionTimer); actionTimer = setTimeout(loadActions, 30); }
  window.qbitActions.onUpdate(renderActions);

  function drawActions() {
    const holder = $("actions");
    const pinned = state?.pinnedExtensions || [];
    const tabId = state?.active?.id ?? actionState.activeTabId ?? -1;
    const list = (actionState.actions || []).filter(a => pinned.includes(a.id));
    const keep = new Set(list.map(a => a.id));
    holder.querySelectorAll(".action-btn").forEach(b => { if (!keep.has(b.dataset.id)) b.remove(); });
    list.sort((a, b) => pinned.indexOf(a.id) - pinned.indexOf(b.id)).forEach((action, i) => {
      let btn = holder.querySelector('.action-btn[data-id="' + action.id + '"]');
      if (!btn) {
        btn = document.createElement("button");
        btn.className = "action-btn";
        btn.dataset.id = action.id;
        btn.addEventListener("click", () => {
          const r = rectOf(btn);
          window.qbitActions.activate(state.extensionsPartition, { eventType: "click", extensionId: action.id, tabId: state?.active?.id ?? -1, anchorRect: r, alignment: "bottom left" }).catch(err => showNotice(err?.message || "La extensión no respondió.", true));
        });
        btn.addEventListener("contextmenu", e => { e.preventDefault(); quiet("extensionMenu", action.id, { x: e.clientX, y: e.clientY }); });
      }
      if (holder.children[i] !== btn) holder.insertBefore(btn, holder.children[i] || null);
      const info = { ...action, ...((action.tabs && action.tabs[tabId]) || {}) };
      btn.title = info.title || action.title || "";
      const t = info.iconModified || action.iconModified || "";
      const url = "crx://extension-icon/" + action.id + "/32/2?tabId=" + tabId + "&partition=" + encodeURIComponent(state.extensionsPartition) + (t ? "&t=" + t : "");
      if (btn.dataset.icon !== url) {
        btn.dataset.icon = url;
        const img = new Image();
        img.onload = () => { btn.classList.remove("no-icon"); btn.style.backgroundImage = "url(" + JSON.stringify(url) + ")"; };
        img.onerror = () => { btn.classList.add("no-icon"); btn.dataset.letter = (btn.title || "?").charAt(0).toUpperCase(); };
        img.src = url;
      }
      let badge = btn.querySelector(".badge");
      if (info.text) {
        if (!badge) { badge = document.createElement("span"); badge.className = "badge"; btn.append(badge); }
        badge.textContent = info.text;
        badge.style.background = info.color || "#5f6368";
      } else if (badge) badge.remove();
    });
  }

  // ── Barra de favoritos ──────────────────────────────────────────────────
  function renderBookmarksBar(s) {
    const bar = $("bookmarks-bar");
    bar.hidden = !s.showBookmarksBar || IS_POPUP;
    if (bar.hidden) return;
    const items = $("bookmarks-items");
    const key = JSON.stringify(s.bookmarksBar) + s.otherBookmarksCount;
    if (items.dataset.key === key) return;
    items.dataset.key = key;
    items.replaceChildren();
    if (!s.bookmarksBar.length) {
      const empty = document.createElement("div");
      empty.className = "bm-empty";
      empty.innerHTML = "Para acceder rápidamente, agregá tus favoritos a esta barra con la estrella o Ctrl+D. <a id='bm-import'>Importar favoritos</a>";
      items.append(empty);
      empty.querySelector("#bm-import").addEventListener("click", () => quiet("openInternal", "bookmarks"));
    }
    for (const node of s.bookmarksBar) {
      const b = document.createElement("button");
      b.className = "bm";
      b.title = node.type === "url" ? node.title + "\n" + node.url : node.title;
      if (node.type === "folder") b.innerHTML = '<span class="ico">' + I.icon("folder", 16) + "</span>";
      else if (node.favicon) { const img = new Image(); img.src = node.favicon; img.onerror = () => img.replaceWith(Object.assign(document.createElement("span"), { className: "ico", innerHTML: I.icon("globe", 16) })); b.append(img); }
      else b.innerHTML = '<span class="ico">' + I.icon("globe", 16) + "</span>";
      const label = document.createElement("span");
      label.textContent = node.title || (node.type === "url" ? node.url : "Carpeta");
      b.append(label);
      if (node.type === "folder") b.addEventListener("click", () => { const r = rectOf(b); quiet("bookmarkFolder", node.id, { x: r.x, y: r.y + r.height }); });
      else {
        b.addEventListener("click", e => quiet("bookmarkClick", node.id, { ctrl: e.ctrlKey, shift: e.shiftKey }));
        b.addEventListener("auxclick", e => { if (e.button === 1) quiet("bookmarkClick", node.id, { middle: true }); });
      }
      b.addEventListener("contextmenu", e => { e.preventDefault(); quiet("bookmarkMenu", node.id, { x: e.clientX, y: e.clientY }); });
      items.append(b);
    }
    $("other-bookmarks").hidden = !s.otherBookmarksCount;
  }
  $("bookmarks-bar").addEventListener("contextmenu", e => { if (e.target.closest(".bm")) return; e.preventDefault(); quiet("bookmarkMenu", null, { x: e.clientX, y: e.clientY }); });
  $("other-bookmarks").addEventListener("click", () => { const r = rectOf($("other-bookmarks")); quiet("otherBookmarks", { x: r.x, y: r.y + r.height }); });

  // ── Descargas ───────────────────────────────────────────────────────────
  let lastActive = 0;
  function renderDownloads(d) {
    const btn = $("downloads");
    if (!d) { btn.hidden = true; return; }
    btn.hidden = !d.show || IS_POPUP;
    btn.classList.toggle("active", d.active > 0 && d.progress >= 0);
    btn.classList.toggle("indeterminate", d.active > 0 && d.progress < 0);
    btn.querySelector(".ring").style.setProperty("--p", Math.max(0, Math.min(1, d.progress || 0)));
    if (lastActive > 0 && d.active === 0) { btn.classList.add("done"); setTimeout(() => btn.classList.remove("done"), 2500); }
    lastActive = d.active;
    btn.title = d.active ? `Descargando ${d.active} archivo${d.active === 1 ? "" : "s"}${d.progress >= 0 ? " · " + Math.round(d.progress * 100) + " %" : ""}` : "Descargas (Ctrl+J)";
  }

  // ── Buscar en la página ─────────────────────────────────────────────────
  const findbar = $("findbar");
  const findInput = $("find-input");
  let findTimer = null;
  function openFind() {
    findbar.hidden = false;
    quiet("setFindOpen", true);
    const sel = "";
    if (sel) findInput.value = sel;
    findInput.focus();
    findInput.select();
    if (findInput.value) runFind(true, false);
    requestAnimationFrame(reportHeight);
  }
  function closeFind() {
    if (findbar.hidden) return;
    findbar.hidden = true;
    quiet("setFindOpen", false);
    quiet("stopFind", "activate");
    $("find-count").textContent = "";
    findInput.classList.remove("nomatch");
    requestAnimationFrame(reportHeight);
    quiet("focusPage");
  }
  function runFind(forward, next) { quiet("find", findInput.value, forward, next); }
  findInput.addEventListener("input", () => { clearTimeout(findTimer); findTimer = setTimeout(() => runFind(true, false), 90); });
  findInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); runFind(!e.shiftKey, true); }
    if (e.key === "Escape") { e.preventDefault(); closeFind(); }
  });
  $("find-prev").addEventListener("click", () => runFind(false, true));
  $("find-next").addEventListener("click", () => runFind(true, true));
  $("find-close").addEventListener("click", closeFind);
  api.on("open-find", openFind);
  api.on("find-next", ({ forward }) => { if (findbar.hidden) openFind(); else runFind(forward !== false, true); });
  api.on("find-reset", () => { if (!findbar.hidden && findInput.value) runFind(true, false); });
  api.on("find-result", r => {
    if (findbar.hidden || (state?.active && r.tabId !== state.active.id)) return;
    $("find-count").textContent = findInput.value ? (r.matches ? `${r.active} de ${r.matches}` : "0 de 0") : "";
    findInput.classList.toggle("nomatch", !!findInput.value && r.matches === 0);
  });

  // ── Otros eventos ───────────────────────────────────────────────────────
  api.on("open-app-menu", () => quiet("openOverlay", "appmenu", rectOf($("menu"))));
  api.on("open-tab-search", () => quiet("openOverlay", "tabsearch", rectOf($("menu"))));
  api.on("toast", ({ message, error }) => showNotice(message, error));

  let noticeTimer = null;
  function showNotice(message, isError = false) {
    if (!message) return;
    $("notice-text").textContent = message;
    $("notice").classList.toggle("error", !!isError);
    $("notice").hidden = false;
    requestAnimationFrame(reportHeight);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(hideNotice, isError ? 7000 : 3500);
  }
  function hideNotice() { $("notice").hidden = true; requestAnimationFrame(reportHeight); }
  $("notice-close").addEventListener("click", hideNotice);

  // ── Migración de favoritos e historial de la versión anterior ──────────
  try {
    const legacyBookmarks = JSON.parse(localStorage.getItem("qbit-browser-bookmarks") || "[]");
    const legacyHistory = JSON.parse(localStorage.getItem("qbit-browser-history") || "[]");
    if (!IS_PRIVATE && (legacyBookmarks.length || legacyHistory.length)) {
      api.call("migrateLegacy", { bookmarks: legacyBookmarks, history: legacyHistory }).then(r => {
        if (r?.ok) {
          for (const k of ["qbit-browser-bookmarks", "qbit-browser-history", "qbit-browser-history-enabled", "qbit-pinned-tabs", "qbit-bookmarks-bar-hidden"]) localStorage.removeItem(k);
          if (r.bookmarks || r.history) showNotice(`Se importaron ${r.bookmarks} favoritos y ${r.history} páginas del historial de la versión anterior.`);
        }
      }).catch(() => {});
    }
  } catch {}

  window.addEventListener("contextmenu", e => {
    if (e.target === address || e.target === findInput) return; // menú de edición nativo
    if (!e.target.closest(".tab,.bm,.action-btn,#back,#forward,#bookmarks-bar")) e.preventDefault();
  });
  document.addEventListener("dragover", e => { if (dragId === null && !e.target.closest("#omnibox")) e.preventDefault(); });
  document.addEventListener("drop", e => {
    if (dragId !== null || e.target.closest("#omnibox")) return;
    const text = e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain");
    if (text) { e.preventDefault(); call("navigate", text.split("\n")[0], "newtab").catch(() => {}); }
  });
})();
