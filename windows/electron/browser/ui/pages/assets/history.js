"use strict";
(() => {
  const { call, esc } = Q;
  Q.sidebar("history");
  const list = document.getElementById("list");
  const search = document.getElementById("search");
  const selected = new Set();
  let items = [];
  let limit = 150;
  let timer = null;

  async function load() {
    const r = await call("historyQuery", { text: search.value, limit });
    items = r.items;
    document.getElementById("enabled").checked = r.enabled;
    render();
  }
  function render() {
    list.replaceChildren();
    if (!items.length) {
      list.innerHTML = `<div class="card empty"><span class="ico">${Q.icon("history", 48)}</span>${search.value ? "No se encontraron resultados." : "Las páginas que visites aparecerán aquí."}</div>`;
      document.getElementById("more").hidden = true;
      return;
    }
    let card = null, day = "";
    for (const v of items) {
      const label = Q.dayLabel(v.time);
      if (label !== day) { day = label; card = Q.el("section", "card day", `<h2>${esc(label)}</h2>`); list.append(card); }
      const row = Q.el("div", "item");
      const check = document.createElement("input"); check.type = "checkbox"; check.checked = selected.has(v.id);
      check.onchange = () => { if (check.checked) selected.add(v.id); else selected.delete(v.id); updateSel(); };
      const time = Q.el("span", "time", esc(Q.time(v.time)));
      const link = Q.el("a", "link");
      link.href = v.url;
      link.title = v.url;
      link.append(Q.favicon(v.favicon));
      link.insertAdjacentHTML("beforeend", `<span class="t">${esc(v.title || v.url)}</span><span class="h">${esc(Q.host(v.url))}</span>`);
      link.addEventListener("click", e => { if (e.ctrlKey || e.button === 1) { e.preventDefault(); call("navigate", v.url, "background"); } });
      link.addEventListener("auxclick", e => { if (e.button === 1) { e.preventDefault(); call("navigate", v.url, "background"); } });
      const del = Q.el("button", "icon-btn", Q.icon("close", 16));
      del.title = "Quitar del historial";
      del.onclick = () => Q.run(call("historyRemove", [v.id]));
      row.append(check, time, link, del);
      card.append(row);
    }
    document.getElementById("more").hidden = items.length < limit;
  }
  function updateSel() {
    document.getElementById("delete-selected").disabled = !selected.size;
    document.getElementById("selected-count").textContent = selected.size ? selected.size + " seleccionado" + (selected.size === 1 ? "" : "s") : "";
  }
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => { limit = 150; load(); }, 150); });
  document.getElementById("more").onclick = () => { limit += 300; load(); };
  document.getElementById("delete-selected").onclick = async () => {
    if (!await Q.confirmDialog({ title: "Eliminar del historial", message: `¿Eliminar ${selected.size} elemento${selected.size === 1 ? "" : "s"} del historial?`, ok: "Eliminar", danger: true })) return;
    await Q.run(call("historyRemove", [...selected]));
    selected.clear(); updateSel();
  };
  document.getElementById("enabled").onchange = e => Q.run(call("updateSettings", { historyEnabled: e.target.checked }), e.target.checked ? "El historial se guardará" : "El historial dejó de guardarse");
  document.getElementById("clear").onclick = () => call("openInternal", "settings", "#borrar-datos");
  Q.on("history-changed", () => { clearTimeout(timer); timer = setTimeout(load, 120); });
  load();
  search.focus();
})();
