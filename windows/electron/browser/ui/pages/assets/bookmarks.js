"use strict";
(() => {
  const { call, esc } = Q;
  Q.sidebar("bookmarks");
  const tree = document.getElementById("tree");
  const list = document.getElementById("list");
  const search = document.getElementById("search");
  let data = null;
  let current = "bar";
  let dragId = null;

  const find = (id, node = null, parent = null) => {
    const nodes = node ? [node] : [data.roots.bar, data.roots.other];
    for (const n of nodes) {
      if (n.id === id) return { node: n, parent };
      if (n.type === "folder") for (const c of n.children) { const r = find(id, c, n); if (r) return r; }
    }
    return null;
  };
  const folders = () => {
    const out = [];
    const walk = (n, depth) => { if (n.type !== "folder") return; out.push({ value: n.id, label: "  ".repeat(depth) + n.title }); n.children.forEach(c => walk(c, depth + 1)); };
    walk(data.roots.bar, 0); walk(data.roots.other, 0);
    return out;
  };

  async function load() {
    data = await call("bookmarksTree");
    if (!find(current)) current = "bar";
    renderTree();
    renderList();
  }

  function renderTree() {
    tree.replaceChildren();
    const walk = (n, depth) => {
      if (n.type !== "folder") return;
      const row = Q.el("div", "tnode" + (n.id === current && !search.value ? " sel" : ""), `<span class="ico">${Q.icon(n.id === current ? "folderOpen" : "folder", 17)}</span><span>${esc(n.title)}</span>`);
      row.style.paddingLeft = 12 + depth * 16 + "px";
      row.onclick = () => { current = n.id; search.value = ""; renderTree(); renderList(); };
      row.addEventListener("dragover", e => { if (dragId && dragId !== n.id) { e.preventDefault(); row.classList.add("drop"); } });
      row.addEventListener("dragleave", () => row.classList.remove("drop"));
      row.addEventListener("drop", e => { e.preventDefault(); row.classList.remove("drop"); if (dragId) Q.run(call("bookmarkMove", dragId, n.id, null)); });
      tree.append(row);
      n.children.forEach(c => walk(c, depth + 1));
    };
    walk(data.roots.bar, 0);
    walk(data.roots.other, 0);
  }

  function renderList() {
    list.replaceChildren();
    const q = search.value.trim().toLowerCase();
    let nodes;
    if (q) {
      nodes = [];
      const walk = (n, path) => { for (const c of n.children) { if (c.type === "url" && (c.title + " " + c.url).toLowerCase().includes(q)) nodes.push({ ...c, path }); if (c.type === "folder") walk(c, path ? path + " / " + c.title : c.title); } };
      walk(data.roots.bar, "Barra de favoritos"); walk(data.roots.other, "Otros favoritos");
    } else nodes = find(current)?.node.children || [];
    if (!nodes.length) { list.innerHTML = `<div class="empty"><span class="ico">${Q.icon("star", 48)}</span>${q ? "No se encontraron favoritos." : "Esta carpeta está vacía."}</div>`; return; }
    nodes.forEach((n, index) => {
      const row = Q.el("div", "brow");
      row.draggable = !q;
      const main = Q.el("a", "main");
      if (n.type === "folder") { main.innerHTML = `<span class="fav">${Q.icon("folder", 18)}</span><span class="txt"><span class="t">${esc(n.title)}</span><span class="u">${n.children.length} elemento${n.children.length === 1 ? "" : "s"}</span></span>`; main.onclick = () => { current = n.id; renderTree(); renderList(); }; }
      else {
        main.href = n.url;
        main.append(Q.favicon(data.favicons[n.url]));
        main.insertAdjacentHTML("beforeend", `<span class="txt"><span class="t">${esc(n.title)}</span><span class="u">${esc(n.url)}</span>${n.path ? `<span class="path">${esc(n.path)}</span>` : ""}</span>`);
        main.addEventListener("click", e => { if (e.ctrlKey) { e.preventDefault(); call("navigate", n.url, "background"); } });
        main.addEventListener("auxclick", e => { if (e.button === 1) { e.preventDefault(); call("navigate", n.url, "background"); } });
      }
      const more = Q.el("button", "icon-btn", Q.icon("menu", 16));
      more.title = "Más acciones";
      more.onclick = e => { e.stopPropagation(); menu(n, more); };
      row.append(main, more);
      row.addEventListener("contextmenu", e => { e.preventDefault(); menu(n, { getBoundingClientRect: () => ({ left: e.clientX, bottom: e.clientY, right: e.clientX }) }); });
      row.addEventListener("dragstart", () => { dragId = n.id; });
      row.addEventListener("dragend", () => { dragId = null; list.querySelectorAll(".drop-before,.drop-after").forEach(x => x.classList.remove("drop-before", "drop-after")); });
      row.addEventListener("dragover", e => { if (!dragId || dragId === n.id) return; e.preventDefault(); const r = row.getBoundingClientRect(); row.classList.toggle("drop-before", e.clientY < r.top + r.height / 2); row.classList.toggle("drop-after", e.clientY >= r.top + r.height / 2); });
      row.addEventListener("dragleave", () => row.classList.remove("drop-before", "drop-after"));
      row.addEventListener("drop", e => { e.preventDefault(); const after = row.classList.contains("drop-after"); row.classList.remove("drop-before", "drop-after"); if (dragId) Q.run(call("bookmarkMove", dragId, current, index + (after ? 1 : 0))); });
      list.append(row);
    });
  }

  let pop = null;
  function closeMenu() { pop?.remove(); pop = null; }
  document.addEventListener("click", closeMenu);
  function menu(n, anchor) {
    closeMenu();
    pop = Q.el("div", "menu-pop");
    const add = (label, fn) => { const b = Q.el("button", "", esc(label)); b.onclick = e => { e.stopPropagation(); closeMenu(); fn(); }; pop.append(b); };
    if (n.type === "url") {
      add("Abrir en una pestaña nueva", () => call("navigate", n.url, "newtab"));
      add("Abrir en segundo plano", () => call("navigate", n.url, "background"));
    } else add("Abrir todos", () => Q.run(call("bookmarkOpenAll", n.id)));
    pop.append(Q.el("hr"));
    add(n.type === "url" ? "Editar…" : "Cambiar nombre…", () => edit(n));
    add("Mover a…", async () => {
      const r = await Q.formDialog({ title: "Mover a otra carpeta", fields: [{ name: "parent", label: "Carpeta", options: folders().filter(f => f.value !== n.id), value: current }], ok: "Mover" });
      if (r) Q.run(call("bookmarkMove", n.id, r.parent, null));
    });
    add("Eliminar", async () => {
      if (n.type === "folder" && n.children.length && !await Q.confirmDialog({ title: "Eliminar carpeta", message: `¿Eliminar "${n.title}" y los ${n.children.length} elementos que contiene?`, ok: "Eliminar", danger: true })) return;
      Q.run(call("bookmarkRemove", n.id), "Se eliminó");
    });
    document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.min(innerWidth - 240, r.right - 220) + "px";
    pop.style.top = Math.min(innerHeight - pop.offsetHeight - 8, r.bottom + 4) + "px";
  }

  async function edit(n) {
    const fields = [{ name: "title", label: "Nombre", value: n.title }];
    if (n.type === "url") fields.push({ name: "url", label: "Dirección (URL)", value: n.url });
    const r = await Q.formDialog({ title: n.type === "url" ? "Editar favorito" : "Cambiar el nombre de la carpeta", fields });
    if (r) Q.run(call("bookmarkUpdate", n.id, r));
  }

  document.getElementById("add").onclick = async () => {
    const r = await Q.formDialog({ title: "Agregar favorito", fields: [{ name: "title", label: "Nombre" }, { name: "url", label: "Dirección (URL)", placeholder: "https://…" }, { name: "parent", label: "Carpeta", options: folders(), value: current }], ok: "Agregar" });
    if (r && r.url.trim()) Q.run(call("bookmarkAdd", { parentId: r.parent, title: r.title || r.url, url: r.url }));
  };
  document.getElementById("add-folder").onclick = async () => {
    const r = await Q.formDialog({ title: "Carpeta nueva", fields: [{ name: "title", label: "Nombre", value: "Carpeta nueva" }, { name: "parent", label: "Dentro de", options: folders(), value: current }], ok: "Crear" });
    if (r) Q.run(call("bookmarkAddFolder", { parentId: r.parent, title: r.title }));
  };
  document.getElementById("import").onclick = async () => { const r = await Q.run(call("bookmarksImportHtml")); if (r?.ok) Q.toast(`Se importaron ${r.count} favoritos en "Otros favoritos"`); };
  document.getElementById("export").onclick = async () => { const r = await Q.run(call("bookmarksExport")); if (r?.ok) Q.toast("Favoritos exportados"); };
  call("importSources").then(sources => {
    const holder = document.getElementById("import-browsers");
    for (const s of sources) {
      const b = Q.el("button", "btn", `${Q.icon("folderOpen", 16)}Importar de ${esc(s.name)}`);
      b.onclick = async () => { const r = await Q.run(call("bookmarksImportBrowser", s.id)); if (r?.ok) Q.toast(`Se importaron ${r.count} favoritos de ${s.name}`); };
      holder.append(b);
    }
  }).catch(() => {});
  search.addEventListener("input", () => { renderTree(); renderList(); });
  Q.on("bookmarks-changed", load);
  load();
})();
