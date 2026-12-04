"use strict";
(async () => {
  const { call, esc, icon } = Q;
  let data = await call("newTabData");
  if (data.private) {
    document.body.classList.add("private");
    document.getElementById("eyebrow").textContent = "NAVEGACIÓN PRIVADA";
    document.getElementById("headline").textContent = "Navegás en privado";
    const note = Q.el("p", "private-note", "QBIT Browser no guarda el historial, las cookies ni los datos de los sitios de esta ventana cuando la cerrás. Las descargas y los favoritos que agregues sí se conservan. Las extensiones no funcionan en ventanas privadas.");
    document.querySelector(".hero h1").after(note);
  }
  const input = document.getElementById("q");
  input.placeholder = "Buscar en " + data.engine + " o escribir una dirección web";
  document.getElementById("search-form").addEventListener("submit", e => {
    e.preventDefault();
    const v = input.value.trim();
    if (v) Q.run(call("navigate", v));
  });
  setTimeout(() => input.focus(), 50);
  const clock = () => { document.getElementById("clock").textContent = new Intl.DateTimeFormat("es-AR", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date()); };
  clock(); setInterval(clock, 30000);

  let editing = false;
  const links = document.getElementById("links");
  function render() {
    links.replaceChildren();
    data.shortcuts.forEach((s, i) => {
      const a = Q.el("a");
      a.href = s.url;
      const fav = data.favicons?.[s.url];
      a.innerHTML = `<div class="ico-box">${fav ? `<img src="${esc(fav)}" alt="">` : esc((s.title || "?").charAt(0).toUpperCase())}</div><div class="txt"><b>${esc(s.title)}</b><small>${esc(Q.host(s.url))}</small></div><button class="del" title="Quitar">${icon("close", 12)}</button>`;
      const img = a.querySelector("img"); if (img) img.onerror = () => { img.parentElement.textContent = (s.title || "?").charAt(0).toUpperCase(); };
      a.querySelector(".del").addEventListener("click", async e => {
        e.preventDefault(); e.stopPropagation();
        data.shortcuts = await Q.run(call("saveShortcuts", data.shortcuts.filter((_, j) => j !== i)));
        render();
      });
      links.append(a);
    });
    if (data.shortcuts.length < 24) {
      const add = Q.el("a", "add", `${icon("plus", 18)}<b>Agregar acceso</b>`);
      add.href = "#";
      add.addEventListener("click", async e => {
        e.preventDefault();
        const r = await Q.formDialog({ title: "Agregar acceso directo", fields: [{ name: "title", label: "Nombre" }, { name: "url", label: "Dirección (URL)", placeholder: "https://…" }], ok: "Agregar" });
        if (!r || !r.url.trim()) return;
        data.shortcuts = await Q.run(call("saveShortcuts", [...data.shortcuts, { title: r.title || Q.host(r.url), url: r.url }]));
        render();
      });
      links.append(add);
    }
  }
  render();
  document.getElementById("edit-shortcuts").addEventListener("click", () => {
    editing = !editing;
    document.body.classList.toggle("editing", editing);
    document.getElementById("edit-shortcuts").textContent = editing ? "Listo" : "Personalizar";
  });
  Q.on("settings-changed", async () => { data = await call("newTabData"); render(); });
})();
