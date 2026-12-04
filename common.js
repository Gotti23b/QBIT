"use strict";
// Utilidades compartidas por las páginas internas de QBIT Browser.
(() => {
  const api = window.qbitInternal;
  const I = window.QIcons;
  const Q = {
    call: (m, ...a) => api.call(m, ...a),
    on: (e, cb) => api.on(e, cb),
    icon: (n, s) => I.icon(n, s),
    esc: s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    el(tag, cls, html) { const n = document.createElement(tag); if (cls) n.className = cls; if (html !== undefined) n.innerHTML = html; return n; },
    toast(message, isError = false) {
      const t = Q.el("div", "toast" + (isError ? " err" : ""));
      t.textContent = message;
      document.body.append(t);
      setTimeout(() => t.remove(), isError ? 6000 : 3000);
    },
    async run(promise, okMessage) {
      try { const r = await promise; if (okMessage) Q.toast(okMessage); return r; }
      catch (error) { Q.toast(String(error?.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""), true); throw error; }
    },
    bytes(n) { if (!n || n < 0) return "0 B"; const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + " " + u[i]; },
    favicon(url, fallback = "globe") {
      const span = Q.el("span", "fav");
      if (url) { const img = new Image(); img.src = url; img.alt = ""; img.onerror = () => { span.innerHTML = I.icon(fallback, 16); }; span.append(img); }
      else span.innerHTML = I.icon(fallback, 16);
      return span;
    },
    host(url) { try { return new URL(url).host; } catch { return url; } },
    dayLabel(time) {
      const d = new Date(time), today = new Date();
      const start = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
      const diff = Math.round((start(today) - start(d)) / 86400000);
      const label = new Intl.DateTimeFormat("es-AR", { weekday: "long", day: "numeric", month: "long", year: d.getFullYear() !== today.getFullYear() ? "numeric" : undefined }).format(d);
      return diff === 0 ? "Hoy · " + label : diff === 1 ? "Ayer · " + label : label.charAt(0).toUpperCase() + label.slice(1);
    },
    time(t) { return new Intl.DateTimeFormat("es-AR", { hour: "2-digit", minute: "2-digit" }).format(new Date(t)); },
    sidebar(active) {
      const items = [["history", "history", "Historial"], ["downloads", "download", "Descargas"], ["bookmarks", "bookmarks", "Favoritos"], ["extensions", "puzzle", "Extensiones"], ["settings", "settings", "Configuración"], ["about", "info", "Acerca de QBIT Browser"]];
      const side = document.querySelector(".side");
      if (!side) return;
      side.innerHTML = `<div class="brand"><div class="mark">Q</div>QBIT BROWSER</div><nav class="nav">${items.map(([p, ic, label]) => `<a href="qbit://${p}/" class="${p === active ? "active" : ""}"><span class="ico">${I.icon(ic, 18)}</span>${label}</a>`).join("")}</nav>`;
    },
    confirmDialog({ title, message, ok = "Aceptar", danger = false }) {
      return new Promise(resolve => {
        const d = Q.el("dialog", "", `<h3>${Q.esc(title)}</h3><div class="body"><div class="muted">${Q.esc(message)}</div></div><div class="actions"><button class="btn" value="no">Cancelar</button><button class="btn ${danger ? "danger" : "primary"}" value="yes">${Q.esc(ok)}</button></div>`);
        document.body.append(d);
        d.querySelectorAll("button").forEach(b => b.onclick = () => { d.close(); d.remove(); resolve(b.value === "yes"); });
        d.addEventListener("cancel", () => { d.remove(); resolve(false); });
        d.showModal();
      });
    },
    formDialog({ title, fields, ok = "Guardar" }) {
      return new Promise(resolve => {
        const d = Q.el("dialog", "", `<h3>${Q.esc(title)}</h3><form class="body" method="dialog"></form><div class="actions"><button class="btn" data-v="no">Cancelar</button><button class="btn primary" data-v="yes">${Q.esc(ok)}</button></div>`);
        const form = d.querySelector("form");
        const inputs = {};
        for (const f of fields) {
          const label = Q.el("label", "", Q.esc(f.label));
          let input;
          if (f.options) { input = document.createElement("select"); for (const o of f.options) { const opt = document.createElement("option"); opt.value = o.value; opt.textContent = o.label; opt.selected = o.value === f.value; input.append(opt); } }
          else { input = document.createElement("input"); input.type = f.type || "text"; input.value = f.value || ""; if (f.placeholder) input.placeholder = f.placeholder; }
          inputs[f.name] = input;
          label.append(input);
          form.append(label);
        }
        document.body.append(d);
        const finish = yes => { const values = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])); d.close(); d.remove(); resolve(yes ? values : null); };
        d.querySelectorAll(".actions button").forEach(b => b.onclick = () => finish(b.dataset.v === "yes"));
        form.addEventListener("submit", e => { e.preventDefault(); finish(true); });
        form.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); finish(true); } });
        d.addEventListener("cancel", () => { d.remove(); resolve(null); });
        d.showModal();
        const first = form.querySelector("input,select");
        if (first) { first.focus(); first.select?.(); }
      });
    }
  };
  window.Q = Q;
  document.addEventListener("DOMContentLoaded", () => I.hydrate());
})();
