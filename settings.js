"use strict";
(() => {
  const { call, esc } = Q;
  Q.sidebar("settings");
  const $ = id => document.getElementById(id);
  let s = null;

  const save = (patch, message) => Q.run(call("updateSettings", patch), message).then(r => { s = r; fill(); }).catch(() => fill());
  const LANGS = [["es", "Español"], ["en", "Inglés"], ["pt", "Portugués"], ["it", "Italiano"], ["fr", "Francés"], ["de", "Alemán"]];
  const ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

  function fill() {
    const eng = $("searchEngine");
    eng.replaceChildren(...s.engines.map(e => Object.assign(document.createElement("option"), { value: e.id, textContent: e.name, selected: e.id === s.searchEngine })));
    $("searchSuggestions").checked = s.searchSuggestions;
    document.querySelectorAll("input[name=startup]").forEach(r => { r.checked = r.value === s.startup; });
    renderStartupUrls();
    $("showHomeButton").checked = s.showHomeButton;
    $("home-choice").style.display = s.showHomeButton ? "" : "none";
    document.querySelectorAll("input[name=homePage]").forEach(r => { r.checked = r.value === s.homePage; });
    $("homeUrl").value = s.homeUrl || "";
    $("home-desc").textContent = s.homePage === "custom" && s.homeUrl ? s.homeUrl : "Nueva pestaña";
    $("showBookmarksBar").checked = s.showBookmarksBar;
    $("defaultZoom").replaceChildren(...ZOOMS.map(z => Object.assign(document.createElement("option"), { value: z, textContent: Math.round(z * 100) + " %", selected: Math.abs(z - s.defaultZoom) < 0.001 })));
    $("downloadDir").textContent = s.effectiveDownloadDir;
    $("askDownloadLocation").checked = s.askDownloadLocation;
    $("openDownloadsBubble").checked = s.openDownloadsBubble;
    $("historyEnabled").checked = s.historyEnabled;
    $("spellcheck").checked = s.spellcheck;
    $("translateTarget").replaceChildren(...LANGS.map(([v, l]) => Object.assign(document.createElement("option"), { value: v, textContent: l, selected: v === s.translateTarget })));
  }

  function renderStartupUrls() {
    const box = $("startup-urls");
    box.replaceChildren();
    if (s.startup !== "urls") return;
    for (const [i, u] of s.startupUrls.entries()) {
      const row = Q.el("div", "url-row", `<span title="${esc(u)}">${esc(u)}</span>`);
      const del = Q.el("button", "icon-btn", Q.icon("close", 15)); del.title = "Quitar";
      del.onclick = () => save({ startupUrls: s.startupUrls.filter((_, j) => j !== i) });
      row.append(del);
      box.append(row);
    }
    const add = Q.el("button", "btn", Q.icon("plus", 15) + "Agregar una página nueva");
    add.onclick = async () => {
      const r = await Q.formDialog({ title: "Agregar una página", fields: [{ name: "url", label: "Dirección del sitio", placeholder: "https://…" }], ok: "Agregar" });
      if (r?.url.trim()) save({ startupUrls: [...s.startupUrls, r.url.trim()] });
    };
    box.append(add);
  }

  async function loadSites() {
    const list = await call("siteSettings");
    const box = $("site-list");
    box.replaceChildren();
    if (!list.length) { box.innerHTML = '<div class="row"><div class="grow muted">Todavía no hay permisos guardados.</div></div>'; return; }
    for (const site of list) {
      const el = Q.el("div", "site");
      const head = Q.el("div", "site-head", `<span class="ico">${Q.icon("globe", 16)}</span><span class="grow">${esc(site.origin)}</span>`);
      const reset = Q.el("button", "btn", "Restablecer");
      reset.onclick = () => Q.run(call("clearSitePermissions", site.origin), "Permisos restablecidos").then(loadSites);
      head.append(reset);
      el.append(head);
      for (const p of site.permissions) {
        const row = Q.el("div", "perm-row", `<span>${esc(p.label)}</span>`);
        const sel = document.createElement("select");
        for (const [v, l] of [["ask", "Preguntar"], ["allow", "Permitir"], ["block", "Bloquear"]]) sel.append(Object.assign(document.createElement("option"), { value: v, textContent: l, selected: v === p.value }));
        sel.onchange = () => Q.run(call("setSitePermission", site.origin, p.key, sel.value)).then(loadSites);
        row.append(sel);
        el.append(row);
      }
      box.append(el);
    }
  }

  // Eventos
  $("searchEngine").onchange = e => save({ searchEngine: e.target.value });
  $("searchSuggestions").onchange = e => save({ searchSuggestions: e.target.checked });
  document.querySelectorAll("input[name=startup]").forEach(r => r.onchange = () => save({ startup: r.value }));
  $("showHomeButton").onchange = e => save({ showHomeButton: e.target.checked });
  document.querySelectorAll("input[name=homePage]").forEach(r => r.onchange = () => { if (r.value === "custom" && !$("homeUrl").value.trim()) { $("homeUrl").focus(); return; } save({ homePage: r.value, homeUrl: $("homeUrl").value.trim() }); });
  $("homeUrl").onchange = e => save({ homePage: e.target.value.trim() ? "custom" : "newtab", homeUrl: e.target.value.trim() });
  $("showBookmarksBar").onchange = e => save({ showBookmarksBar: e.target.checked });
  $("defaultZoom").onchange = e => save({ defaultZoom: Number(e.target.value) });
  $("change-dir").onclick = () => Q.run(call("chooseDownloadDir")).then(r => { s = r; fill(); });
  $("askDownloadLocation").onchange = e => save({ askDownloadLocation: e.target.checked });
  $("openDownloadsBubble").onchange = e => save({ openDownloadsBubble: e.target.checked });
  $("historyEnabled").onchange = e => save({ historyEnabled: e.target.checked });
  $("spellcheck").onchange = e => save({ spellcheck: e.target.checked });
  $("translateTarget").onchange = e => save({ translateTarget: e.target.value });
  $("classroom").onclick = () => Q.run(call("classroomConnect"), "Google Classroom quedó autorizado");
  $("reset").onclick = async () => {
    if (!await Q.confirmDialog({ title: "Restablecer configuración", message: "Se restauran el motor de búsqueda, la página de inicio, la apariencia, las descargas y los accesos rápidos a sus valores originales.", ok: "Restablecer" })) return;
    s = await Q.run(call("resetSettings"), "Configuración restablecida");
    fill();
  };
  const dialog = $("clear-dialog");
  $("open-clear").onclick = () => dialog.showModal();
  $("clear-cancel").onclick = () => dialog.close();
  $("clear-ok").onclick = async () => {
    const opts = { range: $("clear-range").value, history: $("c-history").checked, downloads: $("c-downloads").checked, cookies: $("c-cookies").checked, cache: $("c-cache").checked, permissions: $("c-permissions").checked };
    dialog.close();
    await Q.run(call("clearBrowsingData", opts), "Se borraron los datos de navegación");
    loadSites();
  };
  $("search").addEventListener("input", e => {
    const q = e.target.value.toLowerCase().trim();
    document.querySelectorAll("section.card").forEach(c => { c.classList.toggle("hidden", !!q && !(c.dataset.k + " " + c.textContent).toLowerCase().includes(q)); });
  });
  Q.on("settings-changed", r => { if (r) { s = r; fill(); } });

  function applyHash() {
    const id = decodeURIComponent(location.hash.slice(1));
    if (!id) return;
    const target = document.getElementById(id);
    if (target) { target.scrollIntoView({ block: "center" }); target.classList.add("flash"); setTimeout(() => target.classList.remove("flash"), 1500); }
    if (id === "borrar-datos" && !dialog.open) dialog.showModal();
  }
  window.addEventListener("hashchange", applyHash);

  (async () => {
    s = await call("getSettings");
    fill();
    await loadSites();
    applyHash();
  })();
})();
