"use strict";
(async () => {
  const { call, esc } = Q;
  Q.sidebar("about");
  const a = await call("about");
  document.getElementById("version").textContent = "Versión " + a.version + " (QBIT Desktop) · " + a.platform;
  document.getElementById("engine").textContent = "Chromium " + a.chrome + " · Electron " + a.electron + " · V8 " + a.v8;
  document.getElementById("ua").textContent = a.userAgent;
  document.getElementById("data").textContent = a.dataDir;
  const keys = [
    ["Nueva pestaña", "Ctrl+T"], ["Nueva ventana", "Ctrl+N"], ["Nueva ventana privada", "Ctrl+Mayús+N"], ["Cerrar pestaña", "Ctrl+W"], ["Volver a abrir la pestaña cerrada", "Ctrl+Mayús+T"],
    ["Pestaña siguiente / anterior", "Ctrl+Tab / Ctrl+Mayús+Tab"], ["Ir a la pestaña 1 a 8", "Ctrl+1 … Ctrl+8"], ["Ir a la última pestaña", "Ctrl+9"], ["Mover la pestaña", "Ctrl+Mayús+RePág / AvPág"], ["Buscar pestañas", "Ctrl+Mayús+A"],
    ["Ir a la barra de direcciones", "Ctrl+L · Alt+D · F6"], ["Buscar con el motor predeterminado", "Ctrl+K · Ctrl+E"], ["Abrir en una pestaña nueva (barra)", "Alt+Intro"], ["Agregar www. y .com", "Ctrl+Intro"],
    ["Atrás / Adelante", "Alt+← / Alt+→"], ["Volver a cargar", "F5 · Ctrl+R"], ["Volver a cargar sin caché", "Ctrl+F5 · Mayús+F5"], ["Página principal", "Alt+Inicio"],
    ["Buscar en la página", "Ctrl+F"], ["Siguiente / anterior coincidencia", "F3 · Ctrl+G / Mayús+F3"], ["Agregar a favoritos", "Ctrl+D"], ["Favoritos de todas las pestañas", "Ctrl+Mayús+D"], ["Mostrar u ocultar la barra de favoritos", "Ctrl+Mayús+B"], ["Administrador de favoritos", "Ctrl+Mayús+O"],
    ["Historial", "Ctrl+H"], ["Descargas", "Ctrl+J"], ["Borrar datos de navegación", "Ctrl+Mayús+Supr"], ["Imprimir", "Ctrl+P"], ["Guardar página", "Ctrl+S"], ["Abrir archivo", "Ctrl+O"], ["Ver código fuente", "Ctrl+U"],
    ["Acercar / Alejar / Restablecer zoom", "Ctrl++ / Ctrl+- / Ctrl+0"], ["Pantalla completa", "F11"], ["Herramientas para desarrolladores", "F12 · Ctrl+Mayús+I"], ["Menú principal", "Alt+F · Alt+E"], ["Cerrar ventana", "Ctrl+Mayús+W · Alt+F4"], ["Ayuda", "F1"]
  ];
  document.getElementById("keys").innerHTML = keys.map(([l, k]) => `<div class="key"><span>${esc(l)}</span><span>${k.split(" ").map(p => /^[·/…]$/.test(p) ? esc(p) : `<kbd>${esc(p)}</kbd>`).join(" ")}</span></div>`).join("");

  async function tm() {
    const rows = await call("processes");
    document.getElementById("tm").innerHTML = rows.map(r => `<tr><td title="${esc(r.url)}">${r.private ? "🕶 " : ""}${esc(r.title)}</td><td class="num">${Q.bytes((r.memory || 0) * 1024)}</td><td class="num">${(r.cpu || 0).toFixed(1)} %</td><td class="num">${r.pid}</td><td><button class="btn" data-id="${r.tabId}">Finalizar</button></td></tr>`).join("") || `<tr><td colspan="5" class="muted">No hay pestañas abiertas.</td></tr>`;
    document.querySelectorAll("#tm button").forEach(b => b.onclick = () => Q.run(call("endProcess", Number(b.dataset.id)), "Proceso finalizado").then(tm));
  }
  tm();
  setInterval(tm, 2500);
  const hash = location.hash.slice(1);
  if (hash) { const t = document.getElementById(hash); if (t) { t.scrollIntoView({ block: "start" }); t.classList.add("flash"); } }
})();
