"use strict";
(() => {
  const { call, esc } = Q;
  Q.sidebar("extensions");
  const grid = document.getElementById("grid");
  const search = document.getElementById("search");
  const focusId = new URLSearchParams(location.search).get("id");
  let items = [];
  const SOURCE = { integrated: "Integrada en QBIT", webstore: "Chrome Web Store", unpacked: "Descomprimida", legacy: "Versión anterior de QBIT" };

  try { if (localStorage.getItem("qbit-ext-dev") === "1") { document.body.classList.add("dev"); document.getElementById("dev").checked = true; document.getElementById("dev-buttons").hidden = false; } } catch {}
  document.getElementById("dev").onchange = e => {
    document.body.classList.toggle("dev", e.target.checked);
    document.getElementById("dev-buttons").hidden = !e.target.checked;
    try { localStorage.setItem("qbit-ext-dev", e.target.checked ? "1" : "0"); } catch {}
  };

  async function load() {
    const r = await call("extensionsList");
    items = r.items;
    render();
  }

  function render() {
    const q = search.value.toLowerCase().trim();
    const list = items.filter(x => !q || (x.name + " " + x.description).toLowerCase().includes(q));
    grid.replaceChildren();
    if (!list.length) { grid.innerHTML = `<div class="card empty" style="grid-column:1/-1"><span class="ico">${Q.icon("puzzle", 48)}</span>${q ? "No se encontraron extensiones." : "Todavía no instalaste extensiones."}</div>`; return; }
    for (const x of list) {
      const card = Q.el("article", "ext-card" + (x.id === focusId ? " focus" : ""));
      card.innerHTML = `<div class="head"><div class="logo">${x.icon ? `<img src="${esc(x.icon)}" alt="">` : esc(x.name.charAt(0))}</div><div style="min-width:0"><div class="name">${esc(x.name)} <span class="version">${esc(x.version)}</span>${x.integrated ? '<span class="chip">Integrada</span>' : ""}</div><div class="descr">${esc(x.description || "")}</div></div></div>
        ${x.permissions.length ? `<details><summary>Permisos (${x.permissions.length})</summary><ul>${x.permissions.map(p => `<li>${esc(p)}</li>`).join("")}</ul></details>` : ""}
        <div class="id dev-only">ID: ${esc(x.id)} · ${esc(SOURCE[x.source] || x.source)} · Manifest V${esc(x.manifestVersion)}<br>${esc(x.path || "")}</div>
        <div class="foot"></div>`;
      const foot = card.querySelector(".foot");
      const btn = (label, fn, cls = "btn") => { const b = Q.el("button", cls, label); b.onclick = fn; foot.append(b); return b; };
      if (!x.integrated) btn("Quitar", () => Q.run(call("extensionRemove", x.id)).then(r => { if (r) { items = r; render(); } }));
      if (x.hasOptions) btn("Opciones", () => Q.run(call("extensionOptions", x.id))).disabled = !x.enabled;
      if (x.hasSidePanel) btn("Panel lateral", () => Q.run(call("extensionSidePanel", x.id))).disabled = !x.enabled;
      if (x.homepage) btn(Q.icon("external", 15), () => call("navigate", x.homepage, "newtab"), "icon-btn").title = "Ver en la tienda o sitio web";
      if (x.source === "unpacked" || x.source === "legacy") { const r = btn(Q.icon("retry", 15), () => Q.run(call("extensionReload", x.id), "Extensión recargada").then(l => { items = l; render(); }), "icon-btn dev-only"); r.title = "Volver a cargar"; }
      foot.append(Q.el("span", "grow"));
      const pin = Q.el("label", "inline", `<span class="muted" style="font-size:12px">Fijar</span>`);
      const pinSwitch = Q.el("span", "switch", `<input type="checkbox" ${x.pinned ? "checked" : ""} ${x.enabled ? "" : "disabled"}><span></span>`);
      pinSwitch.querySelector("input").onchange = e => Q.run(call("extensionPin", x.id, e.target.checked)).then(l => { items = l; });
      pin.append(pinSwitch);
      pin.title = "Mostrar el ícono en la barra de herramientas";
      foot.append(pin);
      const enable = Q.el("span", "switch", `<input type="checkbox" ${x.enabled ? "checked" : ""} ${x.integrated ? "disabled" : ""}><span></span>`);
      enable.title = x.integrated ? "QBIT Extension está siempre activa" : x.enabled ? "Deshabilitar" : "Habilitar";
      enable.querySelector("input").onchange = e => Q.run(call("extensionSetEnabled", x.id, e.target.checked)).then(l => { items = l; render(); }).catch(() => render());
      foot.append(enable);
      grid.append(card);
      if (x.id === focusId) setTimeout(() => card.scrollIntoView({ block: "center" }), 50);
    }
  }

  document.getElementById("store").onclick = () => call("openWebStore");
  document.getElementById("install-url").onclick = async () => {
    const url = document.getElementById("store-url").value.trim();
    if (!url) return;
    const b = document.getElementById("install-url");
    b.disabled = true; b.textContent = "Instalando…";
    try {
      const r = await Q.run(call("extensionInstallUrl", url));
      if (r?.ok) { Q.toast(r.already ? r.name + " ya estaba instalada" : "Se instaló " + r.name); document.getElementById("store-url").value = ""; }
    } catch {}
    finally { b.disabled = false; b.textContent = "Instalar"; }
  };
  document.getElementById("load-unpacked").onclick = async () => { const r = await Q.run(call("extensionLoadUnpacked")); if (r?.ok) Q.toast("Se cargó " + r.name); };
  document.getElementById("update").onclick = async () => { await Q.run(call("extensionsCheckUpdates"), "Las extensiones están actualizadas"); };
  search.addEventListener("input", render);
  Q.on("extensions-changed", load);
  load();
})();
