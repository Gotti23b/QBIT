"use strict";
(() => {
  const { call, esc } = Q;
  Q.sidebar("downloads");
  const list = document.getElementById("list");
  const search = document.getElementById("search");
  let timer = null;

  function status(x) {
    if (x.state === "completed") return x.exists === false ? "Se eliminó el archivo" : Q.bytes(x.totalBytes || x.receivedBytes) + " · Completada " + new Intl.DateTimeFormat("es-AR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(x.endTime || x.startTime));
    if (x.state === "cancelled") return "Cancelada";
    if (x.state === "interrupted") return (x.interruptReason || "Error de descarga") + (x.resumable ? " · se puede reanudar" : "");
    const parts = [Q.bytes(x.receivedBytes) + (x.totalBytes ? " de " + Q.bytes(x.totalBytes) : "")];
    if (x.state === "paused") parts.push("En pausa");
    else if (x.speed) { parts.push(Q.bytes(x.speed) + "/s"); if (x.totalBytes) { const s = Math.round((x.totalBytes - x.receivedBytes) / x.speed); parts.push(s > 90 ? "quedan " + Math.round(s / 60) + " min" : "quedan " + s + " s"); } }
    return parts.join(" · ");
  }

  async function load() {
    const items = await call("downloadsList", search.value);
    list.replaceChildren();
    if (!items.length) { list.innerHTML = `<div class="empty"><span class="ico">${Q.icon("download", 48)}</span>${search.value ? "No se encontraron descargas." : "Los archivos que descargues aparecerán aquí."}</div>`; return; }
    for (const x of items) {
      const row = Q.el("div", "dl");
      const active = x.state === "progressing" || x.state === "paused";
      const pct = x.totalBytes ? Math.round(x.receivedBytes / x.totalBytes * 100) : -1;
      const canOpen = x.state === "completed" && x.exists !== false;
      row.innerHTML = `<div class="big-ico">${Q.icon(x.state === "completed" ? "file" : x.state === "interrupted" || x.state === "cancelled" ? "warning" : "download", 22)}</div>
        <div style="min-width:0">${canOpen ? `<a class="name" href="#" title="${esc(x.path)}">${esc(x.filename)}</a>` : `<span class="name ${x.exists === false ? "gone" : ""}">${esc(x.filename)}</span>`}
        <div class="src" title="${esc(x.url)}">${esc(x.url)}</div>
        ${active ? `<div class="bar ${pct < 0 ? "ind" : ""}"><i style="width:${Math.max(0, pct)}%"></i></div>` : ""}
        <div class="status ${x.state === "interrupted" ? "err" : ""}">${esc(status(x))}</div>
        ${canOpen ? `<button class="linkish" data-a="show">Mostrar en la carpeta</button>` : ""}</div>
        <div class="acts"></div>`;
      const acts = row.querySelector(".acts");
      const btn = (label, action, cls = "btn") => { const b = Q.el("button", cls, esc(label)); b.onclick = () => Q.run(call("downloadAction", x.id, action)); acts.append(b); };
      if (x.state === "progressing") { btn("Pausar", "pause"); btn("Cancelar", "cancel"); }
      else if (x.state === "paused") { btn("Reanudar", "resume", "btn primary"); btn("Cancelar", "cancel"); }
      else if (x.state === "interrupted") { btn(x.resumable ? "Reanudar" : "Reintentar", x.resumable ? "resume" : "retry", "btn primary"); }
      else if (x.state === "cancelled") btn("Reintentar", "retry");
      const copy = Q.el("button", "icon-btn", Q.icon("link", 16)); copy.title = "Copiar el vínculo de descarga"; copy.onclick = () => Q.run(call("downloadAction", x.id, "copyLink"), "Vínculo copiado");
      acts.append(copy);
      if (x.state === "completed" && x.exists !== false) { const del = Q.el("button", "icon-btn", Q.icon("trash", 16)); del.title = "Eliminar el archivo de tu equipo"; del.onclick = () => Q.run(call("downloadAction", x.id, "delete")); acts.append(del); }
      const remove = Q.el("button", "icon-btn", Q.icon("close", 16)); remove.title = "Quitar de la lista"; remove.onclick = () => Q.run(call("downloadAction", x.id, "remove")); acts.append(remove);
      row.querySelector("a.name")?.addEventListener("click", e => { e.preventDefault(); Q.run(call("downloadAction", x.id, "open")); });
      row.querySelector("[data-a=show]")?.addEventListener("click", () => Q.run(call("downloadAction", x.id, "show")));
      list.append(row);
    }
  }
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 120); });
  document.getElementById("folder").onclick = () => Q.run(call("openDownloadsFolder"));
  document.getElementById("clear").onclick = async () => {
    if (!await Q.confirmDialog({ title: "Borrar la lista de descargas", message: "Se quitan de la lista las descargas terminadas, canceladas o con error. Los archivos no se eliminan de tu equipo.", ok: "Borrar lista" })) return;
    Q.run(call("downloadsClear"));
  };
  Q.on("downloads-changed", () => { clearTimeout(timer); timer = setTimeout(load, 80); });
  load();
})();
