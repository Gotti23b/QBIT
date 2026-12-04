"use strict";
// Pruebas de punta a punta de QBIT Browser.
// Se ejecuta con Electron (ver run.cjs). Abre el navegador real, usa su interfaz
// (barra de direcciones, botones, menús, páginas internas) y verifica los resultados.
// Los cuadros de diálogo nativos se responden automáticamente.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { app, protocol, session, dialog, BrowserWindow, webContents: allWC } = require("electron");

const ROOT = path.resolve(__dirname, "..", "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "qbit-browser-test-"));
app.setPath("userData", path.join(TMP, "userData"));
app.setPath("downloads", path.join(TMP, "Descargas"));
fs.mkdirSync(path.join(TMP, "Descargas"), { recursive: true });
protocol.registerSchemesAsPrivileged([{ scheme: "qbit", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

// ── Diálogos automáticos ─────────────────────────────────────────────────────
const dialogLog = [];
const answers = { messageBox: [], sync: [], save: [], open: [] };
dialog.showMessageBox = async (...args) => {
  const opts = args.find(a => a && typeof a === "object" && "buttons" in a) || args[args.length - 1];
  dialogLog.push({ type: "messageBox", message: opts.message, buttons: opts.buttons });
  const response = answers.messageBox.length ? answers.messageBox.shift() : 0;
  return { response, checkboxChecked: opts.checkboxChecked ?? false };
};
dialog.showMessageBoxSync = (...args) => {
  const opts = args.find(a => a && typeof a === "object" && "buttons" in a) || args[args.length - 1];
  dialogLog.push({ type: "sync", message: opts.message });
  return answers.sync.length ? answers.sync.shift() : 0;
};
dialog.showSaveDialog = async (...args) => {
  const opts = args[args.length - 1];
  const p = answers.save.length ? answers.save.shift() : path.join(TMP, "guardado-" + Date.now() + "-" + path.basename(opts.defaultPath || "archivo"));
  dialogLog.push({ type: "save", path: p });
  return { canceled: !p, filePath: p };
};
dialog.showOpenDialog = async () => {
  const p = answers.open.length ? answers.open.shift() : null;
  dialogLog.push({ type: "open", path: p });
  return { canceled: !p, filePaths: p ? [].concat(p) : [] };
};

// ── Servidor web de prueba ───────────────────────────────────────────────────
const BIG = Buffer.alloc(6 * 1024 * 1024, 0);
for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31 + 7) & 255;
const BIG_HASH = crypto.createHash("sha256").update(BIG).digest("hex");
let flakyCut = true; // mientras sea true, la descarga "inestable" se corta (también los reintentos automáticos)
const reports = [];
let crxBuffer = null;

const page = (title, body = "", head = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  const send = (code, type, body, headers = {}) => { res.writeHead(code, { "content-type": type, ...headers }); res.end(body); };
  if (p.startsWith("/page/")) {
    const n = p.split("/")[2];
    return send(200, "text/html; charset=utf-8", page("Página " + n, `<h1 id="h">Página ${n}</h1><p>Texto para buscar: manzana banana manzana.</p><a id="next" href="/page/${Number(n) + 1}">siguiente</a> <a id="blank" href="/page/${Number(n) + 10}" target="_blank">nueva</a> <input id="field" value="hola"> <a id="mail" href="mailto:prueba@example.com">correo</a>`, '<link rel="icon" href="/favicon.png">'));
  }
  if (p === "/favicon.png") return send(200, "image/png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  if (p === "/popup") return send(200, "text/html", page("Abre popup", `<button id="b" onclick="window.w=window.open('/popup-child','pop','width=420,height=380')">abrir</button>`));
  if (p === "/popup-child") return send(200, "text/html", page("Popup hijo", `<script>document.title='Popup hijo opener='+(window.opener?'si':'no')</script>`));
  if (p === "/timer") return send(200, "text/html", page("Timer", `<script>window.ticks=0;setInterval(()=>{window.ticks++},100);window.rafs=0;</script>`));
  if (p === "/unload") return send(200, "text/html", page("Con cambios", `<input id="i"><script>addEventListener('beforeunload',e=>{e.preventDefault();e.returnValue='';})</script>`));
  if (p === "/perm") return send(200, "text/html", page("Permiso", `<script>window.ask=()=>Notification.requestPermission()</script>`));
  if (p === "/goto-internal") return send(200, "text/html", page("Intento interno", `<script>setTimeout(()=>{location.href='qbit://settings/'},50)</script>`));
  if (p === "/auth") {
    const auth = req.headers.authorization || "";
    if (auth === "Basic " + Buffer.from("ana:secreto").toString("base64")) return send(200, "text/html", page("Autenticado", "auth ok"));
    return send(401, "text/html", page("No autorizado", "no"), { "www-authenticate": 'Basic realm="Zona de prueba"' });
  }
  if (p === "/small.txt") return send(200, "text/plain", "hola mundo\n".repeat(100), { "content-disposition": "attachment; filename=\"pequeno.txt\"; filename*=UTF-8''peque%C3%B1o.txt" });
  if (p === "/doc.pdf") return send(200, "application/pdf", fs.readFileSync(path.join(__dirname, "fixture.pdf")));
  if (p === "/big.bin" || p === "/flaky.bin") {
    const flaky = p === "/flaky.bin";
    const range = /bytes=(\d+)-/.exec(req.headers.range || "");
    const start = range ? Number(range[1]) : 0;
    const headers = { "content-type": "application/octet-stream", "accept-ranges": "bytes", etag: '"qbit-test-etag"', "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT", "content-disposition": `attachment; filename="${flaky ? "inestable" : "grande"}.bin"` };
    if (range) { res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${BIG.length - 1}/${BIG.length}`, "content-length": BIG.length - start }); }
    else res.writeHead(200, { ...headers, "content-length": BIG.length });
    let pos = start;
    const cut = flaky && flakyCut ? (range ? start : 1024 * 1024) : Infinity;
    const pump = () => {
      if (res.destroyed) return;
      if (pos >= cut) { res.socket.destroy(); return; }
      if (pos >= BIG.length) { res.end(); return; }
      const chunk = BIG.subarray(pos, Math.min(BIG.length, pos + 64 * 1024));
      pos += chunk.length;
      res.write(chunk);
      setTimeout(pump, 12);
    };
    pump();
    return;
  }
  if (p === "/report") { reports.push(JSON.parse(url.searchParams.get("d") || "null")); return send(200, "text/plain", "ok"); }
  if (p === "/crx") return send(200, "application/x-chrome-extension", crxBuffer);
  return send(404, "text/plain", "no");
});

// Servidor HTTPS con certificado autofirmado (para la página de error de certificado).
let httpsServer = null;
try {
  const keyFile = path.join(TMP, "k.pem"), certFile = path.join(TMP, "c.pem");
  require("node:child_process").execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "2", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  httpsServer = require("node:https").createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(page("Sitio con certificado propio", "contenido")); });
} catch { httpsServer = null; }

// ── Utilidades ───────────────────────────────────────────────────────────────
const wait = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, label, timeout = 10000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await wait(60);
  }
  throw new Error("Tiempo agotado esperando: " + label + (last instanceof Error ? " (" + last.message + ")" : ""));
}
const evalIn = (wc, js) => wc.executeJavaScript(js, true);
function key(wc, keyCode, mods = []) {
  wc.sendInputEvent({ type: "keyDown", keyCode, modifiers: mods });
  if (keyCode.length === 1 && !mods.includes("control") && !mods.includes("alt")) wc.sendInputEvent({ type: "char", keyCode, modifiers: mods });
  wc.sendInputEvent({ type: "keyUp", keyCode, modifiers: mods });
}
async function loaded(tab, urlPart) {
  await waitFor(() => !tab.webContents.isLoading() && (!urlPart || tab.webContents.getURL().includes(urlPart)), "carga de " + (urlPart || "página"));
  await wait(80);
}
async function typeInAddress(win, text, { enter = true, mods = {} } = {}) {
  await evalIn(win.webContents, `(()=>{const a=document.getElementById("address");a.focus();a.value=${JSON.stringify(text)};a.dispatchEvent(new InputEvent("input",{inputType:"insertText",data:"x"}));})()`);
  if (enter) {
    await wait(120);
    await evalIn(win.webContents, `document.getElementById("address").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",altKey:${!!mods.alt},shiftKey:${!!mods.shift},ctrlKey:${!!mods.ctrl},bubbles:true}))`);
  }
}
let lastMenu = null;
function clickMenuItem(label) {
  if (!lastMenu) throw new Error("No se abrió ningún menú");
  const find = items => { for (const i of items) { if (i.label === label) return i; if (i.submenu) { const r = find(i.submenu.items); if (r) return r; } } return null; };
  const item = find(lastMenu.menu.items);
  if (!item) throw new Error("No está la opción '" + label + "' en el menú (" + lastMenu.menu.items.map(i => i.label).filter(Boolean).join(" | ") + ")");
  if (!item.enabled) throw new Error("La opción '" + label + "' está deshabilitada");
  item.click(undefined, undefined, {});
  return item;
}
const menuLabels = () => lastMenu ? lastMenu.menu.items.map(i => i.label).filter(Boolean) : [];
async function overlayShown(win, kind) {
  await waitFor(() => win.overlayState?.kind === kind && win.overlay && !win.overlay.webContents.isLoading(), "menú " + kind);
  await waitFor(() => evalIn(win.overlay.webContents, `document.body.classList.contains(${JSON.stringify(kind)}) && document.getElementById("root").children.length>0`), "render del menú " + kind);
}
function screenshot(name) {
  return new Promise(resolve => {
    const out = path.join(process.env.QBIT_TEST_SHOTS || TMP, name + ".png");
    require("node:child_process").execFile("import", ["-window", "root", out], () => resolve(out));
  });
}

// CRX3 firmado (para probar la instalación desde Chrome Web Store sin conexión a Google).
function varint(n) { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return Buffer.from(out); }
function field(num, buf) { return Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]); }
function buildCrx(dir) {
  const AdmZip = require(require.resolve("adm-zip", { paths: [require.resolve("electron-chrome-web-store")] }));
  const zip = new AdmZip();
  for (const f of fs.readdirSync(dir)) zip.addLocalFile(path.join(dir, f));
  const zipBuf = zip.toBuffer();
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pub = publicKey.export({ type: "spki", format: "der" });
  const crxId = crypto.createHash("sha256").update(pub).digest().subarray(0, 16);
  const signedData = field(1, crxId);
  const toSign = Buffer.concat([Buffer.from("CRX3 SignedData\x00", "binary"), Buffer.from(Uint32Array.of(signedData.length).buffer), signedData, zipBuf]);
  const signature = crypto.sign("sha256", toSign, privateKey);
  const header = Buffer.concat([field(2, Buffer.concat([field(1, pub), field(2, signature)])), field(10000, signedData)]);
  const lens = Buffer.alloc(8); lens.writeUInt32LE(3, 0); lens.writeUInt32LE(header.length, 4);
  const id = [...crxId.toString("hex")].map(c => String.fromCharCode(97 + parseInt(c, 16))).join("");
  return { buffer: Buffer.concat([Buffer.from("Cr24"), lens, header, zipBuf]), id };
}

// ── Pruebas ──────────────────────────────────────────────────────────────────
const results = [];
const ONLY = process.env.QBIT_TEST_ONLY ? new RegExp(process.env.QBIT_TEST_ONLY, "i") : null;
async function test(name, fn) {
  if (ONLY && results.length && !ONLY.test(name)) return;
  const start = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - start }); console.log("  ✔", name); }
  catch (error) { results.push({ name, ok: false, ms: Date.now() - start, error: error?.stack || String(error) }); console.log("  ✘", name, "\n     ", error?.message || error); }
}

app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  if (httpsServer) await new Promise(r => httpsServer.listen(0, "127.0.0.1", r));
  const BASE = "http://127.0.0.1:" + server.address().port;
  // Web Store simulada: las descargas de clients2.google.com se sirven desde el servidor local.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const u = String(input?.url || input);
    if (u.startsWith("https://clients2.google.com/service/update2/crx")) return realFetch(BASE + "/crx", init);
    if (u.startsWith("https://update.googleapis.com/")) return Promise.resolve(new Response(JSON.stringify({ response: { app: [] } }), { status: 200, headers: { "content-type": "application/json" } }));
    return realFetch(input, init);
  };

  const { createQbitBrowser } = require(path.join(ROOT, "windows/electron/browser/index.cjs"));
  const b = createQbitBrowser({ getAppRoot: () => ROOT, testHooks: { onMenu: (kind, menu, ctx) => { lastMenu = { kind, menu, ctx }; } } });
  protocol.handle("qbit", r => b.serveInternal(r));
  console.log("QBIT Browser — pruebas de punta a punta");
  let win, tab;

  // 1. Arranque ───────────────────────────────────────────────────────────────
  await test("Arranca, abre una ventana con Nueva pestaña e interfaz completa", async () => {
    await b.init();
    win = await b.open();
    await win.shellReady;
    tab = win.activeTab;
    await loaded(tab, "qbit://newtab");
    const ui = await evalIn(win.webContents, `({tabs:document.querySelectorAll(".tab").length, menu:!!document.getElementById("menu"), address:!!document.getElementById("address")})`);
    if (ui.tabs !== 1 || !ui.menu || !ui.address) throw new Error(JSON.stringify(ui));
    const nt = await evalIn(tab.webContents, `({t:document.title, links:document.querySelectorAll("#links a").length})`);
    if (nt.t !== "Nueva pestaña" || nt.links < 8) throw new Error(JSON.stringify(nt));
  });

  await test("QBIT Extension viene integrada, cargada y con su service worker activo", async () => {
    const list = b.extensions.list();
    const q = list.find(e => e.integrated);
    if (!q || !q.enabled || q.name !== "QBIT Extension") throw new Error(JSON.stringify(list));
    await waitFor(() => Object.values(b.session.serviceWorkers.getAllRunning()).some(w => String(w.scope).includes(q.id)), "service worker de QBIT Extension");
    if (!q.pinned) throw new Error("No está fijada en la barra");
    await waitFor(() => evalIn(win.webContents, `!!document.querySelector('.action-btn[data-id="${q.id}"]')`), "botón de QBIT Extension en la barra");
    let threw = false;
    try { await b.extensions.remove(q.id, null, { confirm: false }); } catch { threw = true; }
    if (!threw) throw new Error("Se pudo desinstalar la extensión integrada");
  });

  await test("Si su service worker se detiene, QBIT Extension se vuelve a iniciar sola", async () => {
    const id = b.integratedExtensionId();
    const ext = b.extensions.sessionExtensions.getExtension(id);
    const running = () => Object.values(b.session.serviceWorkers.getAllRunning()).some(w => String(w.scope) === ext.url);
    await waitFor(running, "worker inicial");
    await b.session.clearStorageData({ storages: ["serviceworkers"] }).catch(() => {});
    await wait(300);
    b.extensions.ensureKeepAliveWorkers();
    await waitFor(running, "worker reiniciado", 15000);
  });

  // 2. Navegación ─────────────────────────────────────────────────────────────
  await test("Barra de direcciones: escribir una dirección y Enter carga la página", async () => {
    await typeInAddress(win, BASE + "/page/1");
    await loaded(tab, "/page/1");
    await waitFor(() => tab.title === "Página 1", "título");
    const st = win.state();
    if (st.active.url !== BASE + "/page/1" || st.active.security.level !== "neutral") throw new Error(JSON.stringify(st.active));
  });

  await test("Barra de direcciones: un texto se busca con el motor configurado", async () => {
    const r = b.suggest(win, "gatos con sombrero");
    if (r.items[0].type !== "search" || !r.items[0].url.startsWith("https://www.google.com/search?q=gatos")) throw new Error(JSON.stringify(r.items[0]));
    const { normalizeInput } = require(path.join(ROOT, "windows/electron/browser/url.cjs"));
    const cases = { "ejemplo.com": "https://ejemplo.com/", "localhost:3000": "http://localhost:3000/", "192.168.0.1": "http://192.168.0.1/", "chrome://settings": "qbit://settings/", "hola mundo": "https://www.google.com/search?q=hola%20mundo", "C:\\docs\\a b.pdf": "file:///C:/docs/a%20b.pdf" };
    for (const [input, expected] of Object.entries(cases)) { const got = normalizeInput(input, "google").url; if (got !== expected) throw new Error(input + " → " + got); }
  });

  await test("Atrás, adelante y volver a cargar desde los botones", async () => {
    await evalIn(tab.webContents, `document.getElementById("next").click()`);
    await loaded(tab, "/page/2");
    await evalIn(win.webContents, `document.getElementById("back").click()`);
    await loaded(tab, "/page/1");
    await waitFor(() => evalIn(win.webContents, `!document.getElementById("forward").disabled`), "botón adelante habilitado");
    await evalIn(win.webContents, `document.getElementById("forward").click()`);
    await loaded(tab, "/page/2");
    await evalIn(tab.webContents, `window.marca=1`);
    await evalIn(win.webContents, `document.getElementById("reload").click()`);
    await waitFor(() => evalIn(tab.webContents, `window.marca===undefined`), "recarga");
  });

  await test("Historial del botón Atrás (clic derecho) muestra las páginas anteriores", async () => {
    await b.shellMethods.historyMenu.call(b, win, -1, { x: 10, y: 10 });
    if (!menuLabels().includes("Página 1")) throw new Error(menuLabels().join(" | "));
    clickMenuItem("Página 1");
    await loaded(tab, "/page/1");
  });

  await test("Página de error cuando un sitio no responde (y Volver a cargar)", async () => {
    await typeInAddress(win, "http://127.0.0.1:9/");
    await waitFor(() => tab.error, "error de red");
    await waitFor(() => evalIn(tab.webContents, `document.body && document.body.innerText.includes("No se puede acceder")`), "contenido de la página de error");
    const hasRetry = await evalIn(tab.webContents, `!!document.getElementById("retry") && typeof window.qbitErrorPage`);
    if (hasRetry !== "object") throw new Error("Sin botón o puente de error: " + hasRetry);
    if (win.state().active.url !== "http://127.0.0.1:9/") throw new Error("La barra no muestra la dirección que falló");
    await typeInAddress(win, BASE + "/page/1");
    await loaded(tab, "/page/1");
    if (tab.error) throw new Error("El error no se limpió");
  });

  // 3. Pestañas ───────────────────────────────────────────────────────────────
  await test("Ctrl+T abre pestaña, Ctrl+W la cierra y Ctrl+Mayús+T la reabre con su historial", async () => {
    key(tab.webContents, "t", ["control"]);
    await waitFor(() => win.tabs.length === 2, "segunda pestaña");
    const t2 = win.activeTab;
    await loaded(t2, "qbit://newtab");
    await t2.loadURL(BASE + "/page/5"); await loaded(t2, "/page/5");
    await t2.loadURL(BASE + "/page/6"); await loaded(t2, "/page/6");
    key(t2.webContents, "w", ["control"]);
    await waitFor(() => win.tabs.length === 1, "cierre con Ctrl+W");
    key(win.activeTab.webContents, "t", ["control", "shift"]);
    await waitFor(() => win.tabs.length === 2 && win.activeTab.url.includes("/page/6"), "reapertura");
    const t3 = win.activeTab;
    await loaded(t3, "/page/6");
    if (!t3.webContents.navigationHistory.canGoBack()) throw new Error("No se restauró el historial de la pestaña");
  });

  await test("Ctrl+Tab, Ctrl+1 y Ctrl+9 cambian de pestaña", async () => {
    const [a, c] = win.tabs;
    win.activate(a);
    key(a.webContents, "Tab", ["control"]);
    await waitFor(() => win.activeTab === c, "Ctrl+Tab");
    key(c.webContents, "1", ["control"]);
    await waitFor(() => win.activeTab === a, "Ctrl+1");
    key(a.webContents, "9", ["control"]);
    await waitFor(() => win.activeTab === c, "Ctrl+9");
  });

  await test("Menú de pestaña: duplicar, fijar, silenciar, mover y cerrar otras", async () => {
    const t = win.activeTab;
    await b.shellMethods.tabMenu.call(b, win, t.id, { x: 50, y: 20 });
    const labels = menuLabels();
    for (const l of ["Nueva pestaña a la derecha", "Volver a cargar", "Duplicar", "Fijar", "Silenciar sitio", "Mover pestaña a una ventana nueva", "Cerrar", "Cerrar otras pestañas", "Volver a abrir la pestaña cerrada"]) if (!labels.includes(l)) throw new Error("Falta " + l + ": " + labels.join(" | "));
    clickMenuItem("Duplicar");
    await waitFor(() => win.tabs.length === 3 && win.activeTab !== t && win.activeTab.url === t.url, "duplicado");
    await b.shellMethods.tabMenu.call(b, win, t.id, {});
    clickMenuItem("Fijar");
    if (!t.pinned || win.tabs[0] !== t) throw new Error("No se fijó al principio");
    await b.shellMethods.tabMenu.call(b, win, t.id, {});
    clickMenuItem("Silenciar sitio");
    if (!t.webContents.isAudioMuted()) throw new Error("No se silenció");
    await waitFor(() => evalIn(win.webContents, `document.querySelector('.tab[data-id="${t.id}"]').classList.contains("pinned")`), "pestaña fijada en la interfaz");
    await b.shellMethods.tabMenu.call(b, win, t.id, {});
    clickMenuItem("No fijar");
    t.webContents.setAudioMuted(false);
    await b.shellMethods.tabMenu.call(b, win, t.id, {});
    clickMenuItem("Cerrar otras pestañas");
    await waitFor(() => win.tabs.length === 1, "cerrar otras");
  });

  await test("Arrastrar para reordenar pestañas", async () => {
    const t1 = win.tabs[0];
    const t2 = win.createTab({ url: BASE + "/page/7" });
    const t3 = win.createTab({ url: BASE + "/page/8" });
    await loaded(t3, "/page/8");
    await b.shellMethods.moveTab.call(b, win, t3.id, 0);
    if (win.tabs[0] !== t3) throw new Error("No se movió");
    await b.shellMethods.moveTab.call(b, win, t3.id, 2);
    if (win.tabs[2] !== t3 || win.tabs[0] !== t1 || win.tabs[1] !== t2) throw new Error("Orden incorrecto");
    b.closeTab(t2, { force: true }); b.closeTab(t3, { force: true });
    win.activate(t1);
    tab = t1;
  });

  await test("Enlaces con target=_blank abren una pestaña al lado (conservando el opener)", async () => {
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
    await evalIn(tab.webContents, `document.getElementById("blank").click()`);
    await waitFor(() => win.tabs.length === 2, "pestaña nueva");
    const t = win.tabs[1];
    await loaded(t, "/page/11");
    if (t.openerTabId !== tab.id) throw new Error("No quedó a la derecha de la que la abrió");
    b.closeTab(t, { force: true });
  });

  await test("window.open con tamaño abre una ventana emergente que mantiene window.opener", async () => {
    await tab.loadURL(BASE + "/popup"); await loaded(tab, "/popup");
    const before = b.windows.length;
    await tab.webContents.executeJavaScript(`document.getElementById("b").click()`, true);
    await waitFor(() => b.windows.length === before + 1, "ventana emergente");
    const popup = b.windows[b.windows.length - 1];
    if (!popup.popup) throw new Error("No se marcó como emergente");
    await waitFor(() => popup.activeTab && popup.activeTab.title === "Popup hijo opener=si", "window.opener en el popup");
    b.closeWindow(popup, { force: true });
    await waitFor(() => !b.windows.includes(popup), "cierre del popup");
  });

  await test("Mover una pestaña a una ventana nueva", async () => {
    const t = win.createTab({ url: BASE + "/page/20" });
    await loaded(t, "/page/20");
    const w2 = b.moveTabToNewWindow(t);
    await w2.shellReady;
    const why = { sameWindow: t.window === w2, stillInOld: win.tabs.includes(t), active: w2.activeTab === t, url: t.webContents.getURL() };
    if (!why.sameWindow || why.stillInOld || !why.active || why.url !== BASE + "/page/20") throw new Error("No se movió correctamente: " + JSON.stringify(why));
    b.closeWindow(w2, { force: true });
    await waitFor(() => !b.windows.includes(w2), "cierre");
    win.activate(tab);
  });

  // 4. Búsqueda y zoom ─────────────────────────────────────────────────────────
  await test("Buscar en la página (Ctrl+F) cuenta coincidencias", async () => {
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
    key(tab.webContents, "f", ["control"]);
    await waitFor(() => evalIn(win.webContents, `!document.getElementById("findbar").hidden && document.activeElement.id==="find-input"`), "barra de búsqueda");
    await evalIn(win.webContents, `(()=>{const i=document.getElementById("find-input");i.value="manzana";i.dispatchEvent(new Event("input"));})()`);
    await waitFor(() => evalIn(win.webContents, `document.getElementById("find-count").textContent.includes("de 2")`), "contador 1 de 2", 5000).catch(async e => { throw new Error(e.message + " · contador=" + await evalIn(win.webContents, `document.getElementById("find-count").textContent`) + " · resultado=" + JSON.stringify(tab.findResult) + " · findOpen=" + win.findOpen); });
    await evalIn(win.webContents, `document.getElementById("find-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
    await waitFor(() => evalIn(win.webContents, `document.getElementById("findbar").hidden`), "cierre de la barra");
  });

  await test("Zoom con Ctrl++, Ctrl+- y Ctrl+0 (con indicador en la barra)", async () => {
    key(tab.webContents, "=", ["control"]);
    await waitFor(() => Math.abs(tab.webContents.getZoomFactor() - 1.1) < 0.01, "zoom 110 %");
    await waitFor(() => evalIn(win.webContents, `!document.getElementById("zoom-badge").hidden && document.getElementById("zoom-badge").textContent.includes("110")`), "indicador de zoom");
    key(tab.webContents, "-", ["control"]); key(tab.webContents, "-", ["control"]);
    await waitFor(() => Math.abs(tab.webContents.getZoomFactor() - 0.9) < 0.01, "zoom 90 %");
    key(tab.webContents, "0", ["control"]);
    await waitFor(() => Math.abs(tab.webContents.getZoomFactor() - 1) < 0.01, "zoom 100 %");
  });

  // 5. Menús contextuales ─────────────────────────────────────────────────────
  await test("Clic derecho en un enlace: abrir en pestaña nueva, ventana nueva, copiar dirección", async () => {
    b.menus.pageContextMenu(tab, { x: 5, y: 5, linkURL: BASE + "/page/3", linkText: "tres", mediaType: "none", selectionText: "", isEditable: false, editFlags: {} });
    const labels = menuLabels();
    for (const l of ["Abrir el enlace en una pestaña nueva", "Abrir el enlace en una ventana nueva", "Abrir el enlace en una ventana privada", "Guardar enlace como…", "Copiar dirección del enlace", "Inspeccionar"]) if (!labels.includes(l)) throw new Error("Falta " + l);
    clickMenuItem("Copiar dirección del enlace");
    await wait(150);
    if (await require("electron").clipboard.readText() !== BASE + "/page/3") throw new Error("No se copió");
    clickMenuItem("Abrir el enlace en una pestaña nueva");
    await waitFor(() => win.tabs.some(t => t.url === BASE + "/page/3"), "pestaña del enlace");
    b.closeTab(win.tabs.find(t => t.url === BASE + "/page/3"), { force: true });
  });

  await test("Clic derecho en texto, imagen, campo editable y página", async () => {
    b.menus.pageContextMenu(tab, { x: 5, y: 5, selectionText: "manzana", mediaType: "none", isEditable: false, editFlags: { canCopy: true } });
    if (!menuLabels().some(l => l.startsWith('Buscar "manzana" en Google'))) throw new Error(menuLabels().join(" | "));
    b.menus.pageContextMenu(tab, { x: 5, y: 5, srcURL: BASE + "/favicon.png", mediaType: "image", selectionText: "", isEditable: false, editFlags: {} });
    for (const l of ["Abrir imagen en una pestaña nueva", "Guardar imagen como…", "Copiar imagen", "Copiar dirección de la imagen"]) if (!menuLabels().includes(l)) throw new Error("Falta " + l);
    b.menus.pageContextMenu(tab, { x: 5, y: 5, isEditable: true, selectionText: "", mediaType: "none", editFlags: { canPaste: true, canSelectAll: true } });
    for (const l of ["Deshacer", "Cortar", "Copiar", "Pegar", "Pegar como texto sin formato", "Seleccionar todo", "Corrector ortográfico"]) if (!menuLabels().includes(l)) throw new Error("Falta " + l);
    b.menus.pageContextMenu(tab, { x: 5, y: 5, isEditable: false, selectionText: "", mediaType: "none", editFlags: {} });
    for (const l of ["Atrás", "Adelante", "Volver a cargar", "Guardar como…", "Imprimir…", "Crear código QR para esta página", "Traducir al español", "Ver código fuente de la página"]) if (!menuLabels().includes(l)) throw new Error("Falta " + l);
    clickMenuItem("Ver código fuente de la página");
    await waitFor(() => win.activeTab.url.startsWith("view-source:"), "código fuente");
    b.closeTab(win.activeTab, { force: true });
    win.activate(tab);
  });

  // 6. Favoritos ──────────────────────────────────────────────────────────────
  await test("Ctrl+D agrega a favoritos, abre la burbuja y aparece en la barra", async () => {
    key(tab.webContents, "d", ["control"]);
    await overlayShown(win, "bookmark");
    const node = b.bookmarks.findByUrl(BASE + "/page/1");
    if (!node) throw new Error("No se agregó");
    await evalIn(win.overlay.webContents, `(()=>{const i=document.querySelector(".form input");i.value="Mi página";[...document.querySelectorAll(".btn")].find(x=>x.textContent==="Listo").click();})()`);
    await waitFor(() => !win.overlayState && b.bookmarks.findByUrl(BASE + "/page/1").title === "Mi página", "guardado del nombre");
    await waitFor(() => evalIn(win.webContents, `[...document.querySelectorAll("#bookmarks-items .bm")].some(x=>x.textContent.includes("Mi página"))`), "favorito en la barra");
    if (!win.state().active.bookmarked) throw new Error("La estrella no se marcó");
  });

  await test("Clic en la barra de favoritos navega; menú del favorito y carpetas", async () => {
    await tab.loadURL(BASE + "/page/2"); await loaded(tab, "/page/2");
    await evalIn(win.webContents, `[...document.querySelectorAll("#bookmarks-items .bm")].find(x=>x.textContent.includes("Mi página")).click()`);
    await loaded(tab, "/page/1");
    const node = b.bookmarks.findByUrl(BASE + "/page/1");
    b.menus.bookmarkContextMenu(win, node.id, {});
    for (const l of ["Abrir en una pestaña nueva", "Abrir en una ventana nueva", "Editar…", "Eliminar", "Agregar carpeta…", "Mostrar barra de favoritos", "Administrador de favoritos"]) if (!menuLabels().includes(l)) throw new Error("Falta " + l);
    const folder = b.bookmarks.addFolder({ parentId: "bar", title: "Trabajo" });
    b.bookmarks.add({ parentId: folder.id, title: "Dos", url: BASE + "/page/2" });
    await waitFor(() => evalIn(win.webContents, `[...document.querySelectorAll("#bookmarks-items .bm")].some(x=>x.textContent.includes("Trabajo"))`), "carpeta en la barra");
    b.menus.bookmarkFolderMenu(win, folder.id, {});
    if (!menuLabels().includes("Dos")) throw new Error("La carpeta no lista su contenido");
    clickMenuItem("Dos");
    await loaded(tab, "/page/2");
  });

  await test("Administrador de favoritos (qbit://bookmarks): listar, editar, exportar e importar", async () => {
    b.openInternal(win, "bookmarks");
    const page = win.activeTab;
    await loaded(page, "qbit://bookmarks");
    await waitFor(() => evalIn(page.webContents, `document.querySelectorAll(".brow").length>=2`), "lista de favoritos");
    const node = b.bookmarks.findByUrl(BASE + "/page/1");
    await evalIn(page.webContents, `window.qbitInternal.call("bookmarkUpdate", ${JSON.stringify(node.id)}, {title:"Renombrado"})`);
    if (b.bookmarks.find(node.id).node.title !== "Renombrado") throw new Error("No se editó");
    const exportPath = path.join(TMP, "favoritos.html");
    answers.save.push(exportPath);
    await evalIn(page.webContents, `document.getElementById("export").click()`);
    await waitFor(() => fs.existsSync(exportPath), "archivo exportado");
    const html = fs.readFileSync(exportPath, "utf8");
    if (!html.includes("Renombrado") || !html.includes("Trabajo")) throw new Error("Exportación incompleta");
    answers.open.push(exportPath);
    await evalIn(page.webContents, `document.getElementById("import").click()`);
    await waitFor(() => b.bookmarks.roots.other.children.some(n => n.title.startsWith("Importados")), "importación");
    const imported = b.bookmarks.roots.other.children.find(n => n.title.startsWith("Importados"));
    const urls = JSON.stringify(imported);
    if (!urls.includes(BASE + "/page/1") || !urls.includes(BASE + "/page/2")) throw new Error("Importación incompleta");
    b.closeTab(page, { force: true });
    win.activate(tab);
  });

  // 7. Historial ──────────────────────────────────────────────────────────────
  await test("Historial (qbit://history): lista, busca y elimina", async () => {
    key(tab.webContents, "h", ["control"]);
    await waitFor(() => win.activeTab.url.startsWith("qbit://history"), "Ctrl+H");
    const page = win.activeTab;
    await loaded(page);
    await waitFor(() => evalIn(page.webContents, `document.querySelectorAll(".item").length>=3`), "entradas");
    await evalIn(page.webContents, `(()=>{const s=document.getElementById("search");s.value="Página 2";s.dispatchEvent(new Event("input"));})()`);
    await waitFor(() => evalIn(page.webContents, `[...document.querySelectorAll(".item .t")].every(x=>x.textContent.includes("Página 2")) && document.querySelectorAll(".item").length>0`), "filtro");
    const count = b.history.visits.filter(v => v.url === BASE + "/page/2").length;
    await evalIn(page.webContents, `document.querySelector(".item .icon-btn").click()`);
    await waitFor(() => b.history.visits.filter(v => v.url === BASE + "/page/2").length === count - 1, "eliminación");
    b.closeTab(page, { force: true });
    win.activate(tab);
  });

  await test("Sugerencias de la barra: historial, favoritos, pestañas y autocompletado", async () => {
    const r = b.suggest(win, "127.0.0.1:" + server.address().port + "/page/1".slice(0, 3));
    if (!r.items.some(i => i.type === "history" || i.type === "bookmark")) throw new Error(JSON.stringify(r));
    await evalIn(win.webContents, `(()=>{const a=document.getElementById("address");a.focus();a.value="Renom";a.dispatchEvent(new InputEvent("input",{inputType:"insertText",data:"m"}));})()`);
    await overlayShown(win, "omnibox");
    const rows = await evalIn(win.overlay.webContents, `document.querySelectorAll(".sg").length`);
    if (rows < 2) throw new Error("Pocas sugerencias: " + rows);
    await evalIn(win.overlay.webContents, `[...document.querySelectorAll(".sg")].find(r=>r.textContent.includes("Renombrado")).dispatchEvent(new MouseEvent("mousedown",{bubbles:true}))`);
    await loaded(tab, "/page/1");
    await waitFor(() => !win.overlayState, "cierre de sugerencias");
  });

  // 8. Descargas ──────────────────────────────────────────────────────────────
  await test("Descargar un archivo: se completa, aparece el botón y la burbuja", async () => {
    tab.webContents.downloadURL(BASE + "/small.txt");
    await waitFor(() => b.downloads.entries.some(e => e.filename === "pequeño.txt" && e.state === "completed"), "descarga completa");
    const e = b.downloads.entries.find(e => e.filename === "pequeño.txt");
    if (!fs.existsSync(e.path) || fs.statSync(e.path).size !== 1100) throw new Error("Archivo incorrecto: " + e.path);
    if (path.dirname(e.path) !== path.join(TMP, "Descargas")) throw new Error("Carpeta incorrecta");
    await waitFor(() => evalIn(win.webContents, `!document.getElementById("downloads").hidden`), "botón de descargas");
    await overlayShown(win, "downloads");
    const shown = await evalIn(win.overlay.webContents, `document.querySelector(".dl-name").textContent`);
    if (shown !== "pequeño.txt") throw new Error(shown);
    win.closeOverlay();
  });

  await test("Descarga grande: pausar, reanudar y verificar el contenido", async () => {
    tab.webContents.downloadURL(BASE + "/big.bin");
    const entry = await waitFor(() => b.downloads.entries.find(e => e.filename === "grande.bin" && e.receivedBytes > 300000), "progreso");
    await b.overlayMethods.downloadAction.call(b, win, entry.id, "pause");
    await waitFor(() => entry.state === "paused", "pausa");
    const at = entry.receivedBytes;
    await wait(600);
    if (entry.receivedBytes - at > 70000) throw new Error("Siguió descargando en pausa");
    await b.overlayMethods.downloadAction.call(b, win, entry.id, "resume");
    await waitFor(() => entry.state === "completed", "finalización", 30000);
    const hash = crypto.createHash("sha256").update(fs.readFileSync(entry.path)).digest("hex");
    if (hash !== BIG_HASH) throw new Error("El archivo descargado está dañado");
  });

  await test("Descarga cortada por la red: queda interrumpida y se reanuda donde quedó", async () => {
    tab.webContents.downloadURL(BASE + "/flaky.bin");
    const entry = await waitFor(() => b.downloads.entries.find(e => e.filename === "inestable.bin" && e.state === "interrupted"), "interrupción", 20000);
    if (!b.downloads.view(entry).resumable) throw new Error("No quedó reanudable");
    const before = entry.receivedBytes;
    if (before < 1000000) throw new Error("No había descargado la primera parte: " + before);
    flakyCut = false;
    await b.overlayMethods.downloadAction.call(b, win, entry.id, "resume");
    await waitFor(() => entry.state === "completed", "finalización", 30000);
    const hash = crypto.createHash("sha256").update(fs.readFileSync(entry.path)).digest("hex");
    if (hash !== BIG_HASH) throw new Error("El archivo reanudado está dañado (" + before + " bytes previos)");
  });

  await test("Cancelar, reintentar y quitar de la lista; página qbit://downloads", async () => {
    tab.webContents.downloadURL(BASE + "/big.bin");
    const entry = await waitFor(() => b.downloads.entries.find(e => e.filename.startsWith("grande (") && e.state === "progressing" && e.receivedBytes > 0), "nueva descarga");
    b.downloads.cancel(entry.id);
    await waitFor(() => entry.state === "cancelled", "cancelación");
    b.downloads.retry(entry.id);
    const again = await waitFor(() => b.downloads.entries.find(e => e.id !== entry.id && e.url.endsWith("/big.bin") && e.state === "completed" && e.startTime > entry.startTime), "reintento completo", 30000);
    key(tab.webContents, "j", ["control"]);
    await waitFor(() => win.activeTab.url.startsWith("qbit://downloads"), "Ctrl+J");
    const page = win.activeTab;
    await loaded(page);
    await waitFor(() => evalIn(page.webContents, `document.querySelectorAll(".dl").length>=4`), "lista de descargas");
    const n = b.downloads.entries.length;
    await evalIn(page.webContents, `window.qbitInternal.call("downloadAction", ${JSON.stringify(again.id)}, "remove")`);
    await waitFor(() => b.downloads.entries.length === n - 1, "quitar de la lista");
    await waitFor(() => evalIn(page.webContents, `document.querySelectorAll(".dl").length===${n - 1}`), "lista actualizada");
    b.closeTab(page, { force: true });
    win.activate(tab);
  });

  await test("La lista de descargas se conserva en disco (persistencia)", async () => {
    b.downloads.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), "QBIT Browser", "downloads.json"), "utf8"));
    if (!saved.items.some(e => e.filename === "pequeño.txt")) throw new Error("No se guardó");
  });

  // 9. Menú principal ─────────────────────────────────────────────────────────
  await test("Menú principal (⋮): se abre con el diseño de siempre, mosaicos y submenús", async () => {
    await evalIn(win.webContents, `document.getElementById("menu").click()`);
    await overlayShown(win, "appmenu");
    const info = await evalIn(win.overlay.webContents, `({tiles:[...document.querySelectorAll(".tile")].map(t=>t.textContent.trim()), items:[...document.querySelectorAll(".panel .mi .label")].map(l=>l.textContent)})`);
    for (const t of ["Nueva pestaña", "Nueva ventana", "Ventana privada", "Reabrir"]) if (!info.tiles.includes(t)) throw new Error("Falta el mosaico " + t);
    for (const l of ["Historial", "Descargas", "Favoritos", "Extensiones", "Imprimir…", "Buscar en la página…", "Guardar página como…", "Traducir al español", "Crear código QR", "Más herramientas", "Configuración", "Ayuda", "Cerrar QBIT Browser"]) if (!info.items.includes(l)) throw new Error("Falta " + l + ": " + info.items.join(" | "));
    await evalIn(win.overlay.webContents, `[...document.querySelectorAll(".mi")].find(m=>m.textContent.includes("Más herramientas")).click()`);
    await waitFor(() => evalIn(win.overlay.webContents, `!!document.querySelector(".panel.sub") && [...document.querySelectorAll(".panel.sub .label")].map(x=>x.textContent).includes("Guardar como PDF…")`), "submenú Más herramientas");
    await evalIn(win.overlay.webContents, `[...document.querySelectorAll(".mi")].find(m=>m.textContent.trim().startsWith("Historial")).click()`);
    await waitFor(() => evalIn(win.overlay.webContents, `[...document.querySelectorAll(".panel.sub .label")].some(x=>x.textContent.includes("Página"))`), "submenú Historial con páginas recientes");
    await screenshot("menu-principal");
    await evalIn(win.overlay.webContents, `document.getElementById("backdrop").dispatchEvent(new MouseEvent("mousedown",{bubbles:true}))`);
    await waitFor(() => !win.overlayState, "cierre al hacer clic afuera");
  });

  await test("Menú principal: cada opción funciona", async () => {
    const run = (action, arg) => b.overlayMethods.menuAction.call(b, win, action, arg);
    const count = win.tabs.length;
    await run("newTab"); if (win.tabs.length !== count + 1) throw new Error("newTab");
    b.closeTab(win.activeTab, { force: true }); win.activate(tab);
    const nw = b.windows.length;
    await run("newWindow"); await waitFor(() => b.windows.length === nw + 1, "nueva ventana");
    const w2 = b.windows[b.windows.length - 1]; if (w2.private) throw new Error("La ventana nueva no debía ser privada");
    b.closeWindow(w2, { force: true }); await waitFor(() => !b.windows.includes(w2), "cerrar");
    await run("newPrivateWindow"); await waitFor(() => b.windows.some(w => w.private), "ventana privada");
    const pw = b.windows.find(w => w.private); await pw.shellReady;
    if (pw.partition === win.partition || !(await evalIn(pw.webContents, `document.body.classList.contains("private")`))) throw new Error("La ventana privada no está aislada");
    b.closeWindow(pw, { force: true }); await waitFor(() => !b.windows.includes(pw), "cerrar privada");
    win.activate(tab); b.showWindow(win);
    for (const [action, page] of [["history", "history"], ["downloads", "downloads"], ["bookmarks", "bookmarks"], ["settings", "settings"], ["extensions", "extensions"], ["about", "about"]]) {
      await run(action);
      await waitFor(() => win.activeTab.url.startsWith("qbit://" + page), action);
      await loaded(win.activeTab);
      b.closeTab(win.activeTab, { force: true }); win.activate(tab);
    }
    await run("zoomIn"); if (Math.abs(tab.webContents.getZoomFactor() - 1.1) > 0.01) throw new Error("zoomIn");
    await overlayShown(win, "appmenu"); // el menú sigue abierto para seguir ajustando el zoom
    await run("zoomReset"); if (Math.abs(tab.webContents.getZoomFactor() - 1) > 0.01) throw new Error("zoomReset");
    await run("find"); await waitFor(() => evalIn(win.webContents, `!document.getElementById("findbar").hidden`), "buscar");
    await evalIn(win.webContents, `document.getElementById("find-close").click()`);
    await run("qr"); await overlayShown(win, "qr");
    const qr = await evalIn(win.overlay.webContents, `document.querySelector(".qr img").src.startsWith("data:image/png")`);
    if (!qr) throw new Error("Sin imagen QR");
    const qrPath = path.join(TMP, "qr.png"); answers.save.push(qrPath);
    await b.overlayMethods.qrSave.call(b, win, await evalIn(win.overlay.webContents, `document.querySelector(".qr img").src`));
    if (!fs.existsSync(qrPath) || fs.statSync(qrPath).size < 200) throw new Error("No se guardó el QR");
    const pdf = path.join(TMP, "pagina.pdf"); answers.save.push(pdf);
    await run("savePdf"); if (!fs.existsSync(pdf) || fs.readFileSync(pdf).subarray(0, 4).toString() !== "%PDF") throw new Error("PDF");
    const html = path.join(TMP, "pagina.html"); answers.save.push(html);
    await run("savePage"); if (!fs.existsSync(html) || !fs.readFileSync(html, "utf8").includes("Página 1")) throw new Error("Guardar página");
    await run("viewSource"); await waitFor(() => win.activeTab.url === "view-source:" + BASE + "/page/1", "código fuente");
    b.closeTab(win.activeTab, { force: true }); win.activate(tab);
    await run("devtools"); await waitFor(() => tab.webContents.isDevToolsOpened(), "herramientas de desarrollo");
    tab.webContents.closeDevTools();
    await run("translate"); if (!tab.webContents.getURL().startsWith("https://translate.google.com/translate?sl=auto&tl=es&u=") && !(tab.pendingUrl || "").startsWith("https://translate.google.com/")) throw new Error("traducir: " + tab.webContents.getURL());
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
    await run("clearData"); await waitFor(() => win.activeTab.url === "qbit://settings/#borrar-datos", "borrar datos");
    await loaded(win.activeTab);
    await waitFor(() => evalIn(win.activeTab.webContents, `document.getElementById("clear-dialog").open`), "diálogo de borrar datos abierto");
    b.closeTab(win.activeTab, { force: true }); win.activate(tab);
    await run("taskManager"); await waitFor(() => win.activeTab.url.startsWith("qbit://about/#procesos"), "administrador de tareas");
    await loaded(win.activeTab);
    await waitFor(() => evalIn(win.activeTab.webContents, `document.querySelectorAll("#tm tr").length>=2`), "procesos listados");
    b.closeTab(win.activeTab, { force: true }); win.activate(tab);
    await run("copy"); await run("paste"); await run("cut");
    await run("bookmarkAllTabs"); if (!b.bookmarks.roots.other.children.some(n => n.title.startsWith("Pestañas"))) throw new Error("Favoritos de todas las pestañas");
    const wasShown = b.settings.showBookmarksBar; await run("toggleBookmarksBar"); if (b.settings.showBookmarksBar === wasShown) throw new Error("Barra de favoritos"); await run("toggleBookmarksBar");
    const filePath = path.join(TMP, "local.html"); fs.writeFileSync(filePath, "<title>Archivo local</title>hola"); answers.open.push(filePath);
    await run("openFile"); await waitFor(() => win.activeTab.title === "Archivo local", "abrir archivo");
    b.closeTab(win.activeTab, { force: true }); win.activate(tab);
  });

  // 10. Configuración ─────────────────────────────────────────────────────────
  await test("Configuración: cambiar motor de búsqueda desde la página y que se aplique", async () => {
    b.openInternal(win, "settings");
    const page = win.activeTab; await loaded(page, "qbit://settings");
    await waitFor(() => evalIn(page.webContents, `document.getElementById("searchEngine").options.length>3`), "opciones");
    await evalIn(page.webContents, `(()=>{const s=document.getElementById("searchEngine");s.value="duckduckgo";s.dispatchEvent(new Event("change"));})()`);
    await waitFor(() => b.settings.searchEngine === "duckduckgo", "guardado");
    if (!b.suggest(win, "hola mundo").items[0].url.startsWith("https://duckduckgo.com/?q=")) throw new Error("No se aplicó");
    await waitFor(() => evalIn(win.webContents, `document.getElementById("address").placeholder.includes("DuckDuckGo")`), "barra actualizada");
    await evalIn(page.webContents, `(()=>{const s=document.getElementById("showHomeButton");s.checked=false;s.dispatchEvent(new Event("change"));})()`);
    await waitFor(() => evalIn(win.webContents, `document.getElementById("home").hidden`), "botón inicio oculto");
    await evalIn(page.webContents, `(()=>{const s=document.getElementById("showHomeButton");s.checked=true;s.dispatchEvent(new Event("change"));})()`);
    await evalIn(page.webContents, `(()=>{const s=document.getElementById("searchEngine");s.value="google";s.dispatchEvent(new Event("change"));})()`);
    await waitFor(() => b.settings.searchEngine === "google", "volver a Google");
    const dir = path.join(TMP, "OtraCarpeta"); fs.mkdirSync(dir); answers.open.push(dir);
    await evalIn(page.webContents, `document.getElementById("change-dir").click()`);
    await waitFor(() => b.settings.downloadDir === dir, "carpeta de descargas");
    tab.webContents.downloadURL(BASE + "/small.txt");
    await waitFor(() => b.downloads.entries.some(e => e.path.startsWith(dir) && e.state === "completed"), "descarga en la carpeta nueva");
    b.updateSettings({ downloadDir: "" });
    b.closeTab(page, { force: true }); win.activate(tab);
  });

  await test("Borrar datos de navegación (historial, cookies y caché)", async () => {
    await evalIn(tab.webContents, `document.cookie="galleta=1; max-age=999"`);
    await b.clearBrowsingData({ range: "all", history: true, cookies: true, cache: true });
    if (b.history.visits.length) throw new Error("Quedó historial");
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
    if (await evalIn(tab.webContents, `document.cookie.includes("galleta")`)) throw new Error("Quedaron cookies");
    await waitFor(() => Object.values(b.session.serviceWorkers.getAllRunning()).some(w => String(w.scope).includes(b.integratedExtensionId())), "QBIT Extension sigue activa", 15000);
  });

  await test("Al iniciar: 'Continuar donde lo dejaste' restaura las pestañas", async () => {
    b.updateSettings({ startup: "continue" });
    win.createTab({ url: BASE + "/page/30", active: false });
    await wait(300);
    b.saveSession(true);
    const saved = b.sessionFile.data.windows[0].tabs.map(t => t.url);
    if (!saved.includes(BASE + "/page/30")) throw new Error(JSON.stringify(saved));
    b.startupDone = false;
    const w = b.createWindow({ restore: true });
    await w.shellReady;
    if (!w.tabs.some(t => t.url === BASE + "/page/30" || t.pendingUrl === BASE + "/page/30")) throw new Error("No se restauró");
    b.closeWindow(w, { force: true }); await waitFor(() => !b.windows.includes(w), "cierre");
    b.closeTab(win.tabs.find(t => t.url === BASE + "/page/30"), { force: true });
    b.updateSettings({ startup: "newtab" });
    win.activate(tab);
  });

  // 11. Permisos y seguridad ──────────────────────────────────────────────────
  await test("Permisos: se pregunta, se recuerda y se puede cambiar desde la información del sitio", async () => {
    await tab.loadURL(BASE + "/perm"); await loaded(tab, "/perm");
    const asked = dialogLog.length;
    answers.messageBox.push(0);
    const r1 = await tab.webContents.executeJavaScript(`window.ask()`, true);
    if (r1 !== "granted" || !dialogLog.slice(asked).some(d => String(d.message).includes("mostrar notificaciones"))) throw new Error("No preguntó o no concedió: " + r1);
    const asked2 = dialogLog.length;
    const r2 = await tab.webContents.executeJavaScript(`window.ask()`, true);
    if (r2 !== "granted" || dialogLog.length !== asked2) throw new Error("Volvió a preguntar");
    await evalIn(win.webContents, `document.getElementById("site-info").click()`);
    await overlayShown(win, "siteinfo");
    await evalIn(win.overlay.webContents, `(()=>{const s=[...document.querySelectorAll(".perm")].find(p=>p.textContent.includes("Notificaciones")).querySelector("select");s.value="block";s.dispatchEvent(new Event("change"));})()`);
    await waitFor(() => b.permissions.get(BASE, "notifications") === "block", "bloqueo desde el panel");
    win.closeOverlay();
  });

  await test("Un sitio web no puede abrir páginas internas (qbit://)", async () => {
    await tab.loadURL(BASE + "/goto-internal"); await loaded(tab, "/goto-internal");
    await wait(600);
    if (!tab.webContents.getURL().startsWith(BASE)) throw new Error("Navegó a " + tab.webContents.getURL());
    const exposed = await evalIn(tab.webContents, `typeof window.qbitInternal + typeof window.qbitBrowserAI`);
    if (exposed !== "undefinedundefined") throw new Error("Un sitio web ve APIs internas: " + exposed);
  });

  await test("Enlaces mailto: piden confirmación antes de abrir una aplicación externa", async () => {
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
    const n = dialogLog.length;
    answers.messageBox.push(1);
    await evalIn(tab.webContents, `document.getElementById("mail").click()`);
    await waitFor(() => dialogLog.slice(n).some(d => String(d.message).includes("quiere abrir una aplicación")), "confirmación");
    if (!tab.webContents.getURL().endsWith("/page/1")) throw new Error("Navegó");
  });

  await test("Sitios con usuario y contraseña (HTTP): ventana de inicio de sesión", async () => {
    void tab.loadURL(BASE + "/auth");
    await overlayShown(win, "auth");
    await evalIn(win.overlay.webContents, `(()=>{const i=document.querySelectorAll(".form input");i[0].value="ana";i[1].value="secreto";[...document.querySelectorAll(".btn")].find(b=>b.textContent==="Iniciar sesión").click();})()`);
    await waitFor(() => tab.title === "Autenticado", "acceso concedido");
  });

  await test("Página con cambios sin guardar: pregunta antes de cerrar la pestaña", async () => {
    const t = win.createTab({ url: BASE + "/unload" });
    await loaded(t, "/unload");
    t.webContents.focus();
    t.webContents.sendInputEvent({ type: "mouseDown", x: 20, y: 20, button: "left", clickCount: 1 });
    t.webContents.sendInputEvent({ type: "mouseUp", x: 20, y: 20, button: "left", clickCount: 1 });
    await wait(200);
    answers.sync.push(1); // Cancelar
    b.closeTab(t);
    await waitFor(() => dialogLog.some(d => d.type === "sync" && String(d.message).includes("salir del sitio")), "pregunta", 5000);
    await wait(300);
    if (t.destroyed || !win.tabs.includes(t)) throw new Error("Se cerró aunque se canceló");
    answers.sync.push(0); // Salir
    b.closeTab(t);
    await waitFor(() => !win.tabs.includes(t), "cierre confirmado");
    win.activate(tab);
  });

  await test("Si una pestaña falla, muestra el aviso y se recupera al volver a cargar", async () => {
    tab.webContents.forcefullyCrashRenderer();
    await waitFor(() => tab.crashed, "falla detectada");
    await waitFor(() => evalIn(win.webContents, `!document.getElementById("sadtab").hidden`), "aviso visible");
    await evalIn(win.webContents, `document.getElementById("sad-reload").click()`);
    await waitFor(() => !tab.crashed && tab.title === "Autenticado" || tab.title.startsWith("Página") || tab.title === "No autorizado", "recuperada", 10000);
    await loaded(tab);
    await waitFor(() => evalIn(win.webContents, `document.getElementById("sadtab").hidden`), "aviso oculto");
  });

  // 12. Extensiones ───────────────────────────────────────────────────────────
  const extDir = path.join(TMP, "ext-prueba");
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "Extensión de prueba", version: "1.0.0", description: "Prueba de APIs",
    permissions: ["tabs", "contextMenus", "storage"], host_permissions: ["http://127.0.0.1/*"],
    background: { service_worker: "bg.js" }, action: { default_title: "Prueba", default_popup: "popup.html" },
    content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["cs.js"], run_at: "document_end" }],
    options_page: "options.html"
  }));
  fs.writeFileSync(path.join(extDir, "bg.js"), `
    chrome.runtime.onInstalled.addListener(()=>{chrome.contextMenus.create({id:"qbit-test",title:"Opción de la extensión",contexts:["page","link"]});});
    chrome.runtime.onMessage.addListener((m,s,r)=>{ if(m==="tabs"){ chrome.tabs.query({}).then(t=>r({count:t.length,urls:t.map(x=>x.url),active:t.filter(x=>x.active).length})); return true;} if(m==="create"){ chrome.tabs.create({url:"${BASE}/page/77"}).then(t=>r({id:t.id})); return true;} });
    chrome.action.setBadgeText({text:"7"});
  `);
  fs.writeFileSync(path.join(extDir, "cs.js"), `document.documentElement.dataset.qbitExt="ok";`);
  fs.writeFileSync(path.join(extDir, "popup.html"), `<!doctype html><title>Popup de prueba</title><body style="width:200px;height:100px">Hola desde el popup<script src="popup.js"></script></body>`);
  fs.writeFileSync(path.join(extDir, "popup.js"), `chrome.runtime.sendMessage("tabs").then(r=>{document.title="tabs:"+r.count});`);
  fs.writeFileSync(path.join(extDir, "options.html"), `<!doctype html><title>Opciones de prueba</title>Opciones`);
  let extId = null;

  await test("Cargar una extensión descomprimida: content scripts y chrome.tabs funcionan", async () => {
    answers.open.push(extDir);
    b.openInternal(win, "extensions");
    const page = win.activeTab; await loaded(page, "qbit://extensions");
    const r = await evalIn(page.webContents, `window.qbitInternal.call("extensionLoadUnpacked")`);
    if (!r.ok) throw new Error(JSON.stringify(r));
    extId = r.id;
    await waitFor(() => evalIn(page.webContents, `[...document.querySelectorAll(".ext-card .name")].some(n=>n.textContent.includes("Extensión de prueba"))`), "tarjeta en qbit://extensions");
    b.closeTab(page, { force: true }); win.activate(tab);
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
    await waitFor(() => evalIn(tab.webContents, `document.documentElement.dataset.qbitExt==="ok"`), "content script");
    await waitFor(() => Object.values(b.session.serviceWorkers.getAllRunning()).some(w => String(w.scope).includes(extId)), "service worker de la extensión");
  });

  await test("Botón de la extensión en la barra: insignia y popup", async () => {
    await waitFor(() => evalIn(win.webContents, `!!document.querySelector('.action-btn[data-id="${extId}"]')`), "botón fijado");
    await waitFor(() => evalIn(win.webContents, `(document.querySelector('.action-btn[data-id="${extId}"] .badge')||{}).textContent==="7"`), "insignia");
    const before = BrowserWindow.getAllWindows().length;
    await evalIn(win.webContents, `document.querySelector('.action-btn[data-id="${extId}"]').click()`);
    const popup = await waitFor(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith("chrome-extension://" + extId + "/popup.html")), "popup abierto");
    await waitFor(() => popup.webContents.getTitle().startsWith("tabs:"), "popup usa chrome.runtime/chrome.tabs", 8000);
    const count = Number(popup.webContents.getTitle().split(":")[1]);
    if (count !== b.allTabs().filter(t => !t.private).length) throw new Error("chrome.tabs.query devolvió " + count);
    await screenshot("popup-extension");
    popup.close();
    void before;
  });

  await test("chrome.tabs.create y menú contextual de la extensión", async () => {
    const pageWC = allWC.getAllWebContents().find(w => w.getURL().startsWith("chrome-extension://" + extId)) ;
    void pageWC;
    // Se abre la página de opciones (página de la extensión en una pestaña) y desde ahí se usa la API.
    b.openExtensionOptions(win, extId);
    await waitFor(() => win.activeTab.url.startsWith("chrome-extension://" + extId + "/options.html"), "opciones en una pestaña");
    const opt = win.activeTab; await loaded(opt);
    const r = await evalIn(opt.webContents, `chrome.runtime.sendMessage("create")`);
    await waitFor(() => win.tabs.some(t => t.url === BASE + "/page/77" && t.id === r.id), "pestaña creada por la extensión");
    b.closeTab(win.tabs.find(t => t.url === BASE + "/page/77"), { force: true });
    b.closeTab(opt, { force: true });
    win.activate(tab);
    b.menus.pageContextMenu(tab, { x: 5, y: 5, isEditable: false, selectionText: "", mediaType: "none", editFlags: {}, pageURL: tab.url, frameURL: tab.url });
    const flat = lastMenu.menu.items.flatMap(i => [i.label, ...(i.submenu ? i.submenu.items.map(s => s.label) : [])]);
    if (!flat.includes("Opción de la extensión")) throw new Error("No aparece la opción de la extensión: " + flat.join(" | "));
  });

  await test("Deshabilitar, habilitar, desfijar y quitar una extensión", async () => {
    await b.extensions.setEnabled(extId, false);
    if (b.extensions.isLoaded(extId)) throw new Error("Sigue cargada");
    await waitFor(() => evalIn(win.webContents, `!document.querySelector('.action-btn[data-id="${extId}"]')`), "botón quitado");
    await b.extensions.setEnabled(extId, true);
    if (!b.extensions.isLoaded(extId)) throw new Error("No se habilitó");
    b.extensions.pin(extId, false);
    await waitFor(() => evalIn(win.webContents, `!document.querySelector('.action-btn[data-id="${extId}"]')`), "desfijada");
    await evalIn(win.webContents, `document.getElementById("puzzle").click()`);
    await overlayShown(win, "extensions");
    const names = await evalIn(win.overlay.webContents, `[...document.querySelectorAll(".ext-name")].map(n=>n.textContent)`);
    if (!names.includes("Extensión de prueba") || !names.includes("QBIT Extension")) throw new Error(JSON.stringify(names));
    win.closeOverlay();
    await b.extensions.remove(extId, null, { confirm: false });
    if (b.extensions.list().some(e => e.id === extId)) throw new Error("Sigue en la lista");
    if (!fs.existsSync(extDir)) throw new Error("Borró la carpeta del usuario");
  });

  await test("Instalar desde Chrome Web Store (paquete CRX3 real) y desinstalar", async () => {
    const dir = path.join(TMP, "ext-store");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Extensión de la tienda", version: "2.1.0", action: { default_title: "Tienda" }, background: { service_worker: "sw.js" } }));
    fs.writeFileSync(path.join(dir, "sw.js"), "self.addEventListener('install',()=>{});");
    const crx = buildCrx(dir);
    crxBuffer = crx.buffer;
    const r = await b.extensions.installFromStore("https://chromewebstore.google.com/detail/extension-de-la-tienda/" + crx.id, win.win);
    if (!r.ok || r.id !== crx.id) throw new Error(JSON.stringify(r));
    const info = b.extensions.info(crx.id);
    if (!info.enabled || info.source !== "webstore" || !info.pinned) throw new Error(JSON.stringify(info));
    if (!fs.existsSync(path.join(app.getPath("userData"), "QBIT Browser", "Extensions", crx.id))) throw new Error("No se guardó en disco");
    // Se vuelve a cargar al reiniciar (simulado): se descarga de la sesión y se vuelve a leer del disco.
    b.extensions.sessionExtensions.removeExtension(crx.id);
    await b.extensions.loadWebStoreExtensions();
    if (!b.extensions.isLoaded(crx.id)) throw new Error("No se recargó desde el disco");
    await b.extensions.remove(crx.id, null, { confirm: false });
    if (fs.existsSync(path.join(app.getPath("userData"), "QBIT Browser", "Extensions", crx.id))) throw new Error("No se borró del disco");
    const cancelled = (answers.messageBox.push(1), await b.extensions.installFromStore(crx.id, win.win));
    if (!cancelled.cancelled) throw new Error("No respetó la cancelación");
  });

  await test("Confirmación al agregar desde el botón 'Agregar a Chrome' de la tienda", async () => {
    answers.messageBox.push(0);
    const allow = await b.extensions.confirmInstall({ id: "a".repeat(32), localizedName: "Ejemplo", manifest: { permissions: ["tabs", "<all_urls>"] }, icon: null });
    answers.messageBox.push(1);
    const deny = await b.extensions.confirmInstall({ id: "b".repeat(32), localizedName: "Ejemplo", manifest: {}, icon: null });
    const last = dialogLog.filter(d => String(d.message).includes("Agregar")).slice(-2);
    if (allow.action !== "allow" || deny.action !== "deny" || !last.length) throw new Error(JSON.stringify({ allow, deny }));
  });

  // 13. Segundo plano ─────────────────────────────────────────────────────────
  await test("Segundo plano: las pestañas siguen funcionando con la ventana minimizada o sin foco", async () => {
    const t = win.createTab({ url: BASE + "/timer", active: false });
    await loaded(t, "/timer");
    await tab.loadURL(BASE + "/timer"); await loaded(tab, "/timer");
    const other = new BrowserWindow({ width: 400, height: 300, show: true });
    other.focus();
    win.win.minimize();
    await wait(400);
    const a0 = await evalIn(tab.webContents, "window.ticks"), b0 = await evalIn(t.webContents, "window.ticks");
    await wait(3000);
    const a1 = await evalIn(tab.webContents, "window.ticks"), b1 = await evalIn(t.webContents, "window.ticks");
    other.destroy();
    win.win.restore(); win.win.focus();
    const visible = await evalIn(tab.webContents, "document.visibilityState");
    if (a1 - a0 < 22 || b1 - b0 < 22) throw new Error(`Se pausó: activa ${a1 - a0} ticks, fondo ${b1 - b0} ticks en 3 s (esperado ~30)`);
    if (tab.webContents.getBackgroundThrottling() || win.win.webContents.getBackgroundThrottling()) throw new Error("backgroundThrottling activo");
    b.closeTab(t, { force: true });
    void visible;
  });

  // 14. Ventanas ──────────────────────────────────────────────────────────────
  await test("Cerrar la última ventana la oculta (las pestañas siguen vivas) y se vuelve a mostrar", async () => {
    const urlBefore = tab.webContents.getURL();
    win.win.close();
    await wait(400);
    if (win.win.isDestroyed() || win.win.isVisible()) throw new Error("No se ocultó: " + JSON.stringify({ destroyed: win.win.isDestroyed(), windows: b.windows.map(w => ({ id: w.id, private: w.private, popup: w.popup, closing: w.closing, alive: w.isAlive(), visible: w.isAlive() && w.win.isVisible() })) }));
    if (tab.webContents.isDestroyed()) throw new Error("Se cerraron las pestañas");
    const again = await b.open();
    if (again !== win || !win.win.isVisible() || tab.webContents.getURL() !== urlBefore) throw new Error("No se reabrió la misma ventana");
  });

  await test("Ventana privada: no guarda historial y borra sus datos al cerrarse", async () => {
    const pw = b.createWindow({ private: true, urls: [BASE + "/page/90"] });
    await pw.shellReady;
    await loaded(pw.activeTab, "/page/90");
    await evalIn(pw.activeTab.webContents, `document.cookie="secreta=1; max-age=999"`);
    if (b.history.visits.some(v => v.url.endsWith("/page/90"))) throw new Error("Guardó historial");
    const partition = pw.partition;
    b.closeWindow(pw, { force: true });
    await waitFor(() => !b.windows.includes(pw), "cierre");
    await wait(500);
    const cookies = await session.fromPartition(partition).cookies.get({});
    if (cookies.length) throw new Error("Quedaron cookies privadas");
  });

  await test("Atajos: Ctrl+L enfoca la barra, Ctrl+Mayús+N abre privada, F11 pantalla completa", async () => {
    key(tab.webContents, "l", ["control"]);
    await waitFor(() => evalIn(win.webContents, `document.activeElement && document.activeElement.id==="address"`), "foco en la barra");
    const n = b.windows.length;
    key(win.webContents, "n", ["control", "shift"]);
    await waitFor(() => b.windows.length === n + 1 && b.windows[b.windows.length - 1].private, "ventana privada");
    const pw = b.windows[b.windows.length - 1];
    b.closeWindow(pw, { force: true }); await waitFor(() => !b.windows.includes(pw), "cierre");
    b.showWindow(win);
    tab.webContents.focus();
    key(tab.webContents, "F11");
    await waitFor(() => win.win.isFullScreen(), "pantalla completa", 5000);
    key(tab.webContents, "F11");
    await waitFor(() => !win.win.isFullScreen(), "salir de pantalla completa", 5000);
  });

  await test("Migración de favoritos e historial de la versión anterior", async () => {
    b.settingsFile.data.migratedLegacy = false;
    const r = b.migrateLegacy({ bookmarks: [{ url: "https://viejo.example/", title: "Viejo", folder: "Escuela" }], history: [{ url: "https://viejo.example/a", title: "A", visitedAt: Date.now() - 1000 }] });
    if (!r.ok || r.bookmarks !== 1 || r.history !== 1) throw new Error(JSON.stringify(r));
    if (!b.bookmarks.roots.bar.children.some(n => n.type === "folder" && n.title === "Escuela")) throw new Error("Sin carpeta");
    const again = b.migrateLegacy({ bookmarks: [{ url: "https://otro.example/", title: "Otro" }] });
    if (!again.skipped) throw new Error("Se migró dos veces");
  });


  // 15. Más funciones ─────────────────────────────────────────────────────────
  await test("Visor de PDF integrado (no descarga el archivo)", async () => {
    const before = b.downloads.entries.length;
    await tab.loadURL(BASE + "/doc.pdf");
    await wait(1500);
    if (b.downloads.entries.length !== before) throw new Error("Se descargó en lugar de mostrarse");
    if (!tab.webContents.getURL().endsWith("/doc.pdf")) throw new Error(tab.webContents.getURL());
  });

  await test("Buscar pestañas (Ctrl+Mayús+A) y cambiar a una", async () => {
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
    const other = win.createTab({ url: BASE + "/page/44", active: false });
    await loaded(other, "/page/44");
    key(tab.webContents, "a", ["control", "shift"]);
    await overlayShown(win, "tabsearch");
    await evalIn(win.overlay.webContents, `(()=>{const i=document.querySelector(".ts-input");i.value="Página 44";i.dispatchEvent(new Event("input"));i.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));})()`);
    await waitFor(() => win.activeTab === other, "cambio de pestaña");
    b.closeTab(other, { force: true });
    win.activate(tab);
  });

  await test("Panel lateral de una extensión (side_panel)", async () => {
    const dir = path.join(TMP, "ext-panel");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Panel de prueba", version: "1.0", permissions: ["sidePanel"], side_panel: { default_path: "panel.html" } }));
    fs.writeFileSync(path.join(dir, "panel.html"), "<!doctype html><title>Panel lateral</title>Hola panel");
    answers.open.push(dir);
    const r = await b.extensions.loadUnpacked(win.win);
    b.openExtensionSidePanel(win, r.id);
    await waitFor(() => win.sidePanel && win.sidePanel.view.webContents.getTitle() === "Panel lateral", "panel abierto");
    const tb = tab.view.getBounds(), pb = win.sidePanel.view.getBounds();
    if (pb.width < 300 || tb.x + tb.width > pb.x) throw new Error("El panel tapa la página: " + JSON.stringify({ tb, pb }));
    await waitFor(() => evalIn(win.webContents, `!document.getElementById("sidepanel").hidden`), "botón para cerrar el panel");
    await evalIn(win.webContents, `document.getElementById("sidepanel").click()`);
    await waitFor(() => !win.sidePanel, "panel cerrado");
    await b.extensions.remove(r.id, null, { confirm: false });
  });

  await test("Certificado inválido: aviso de privacidad y opción de continuar", async () => {
    if (!httpsServer) throw new Error("No se pudo crear el certificado de prueba (falta openssl)");
    const url = "https://127.0.0.1:" + httpsServer.address().port + "/";
    await typeInAddress(win, url);
    await waitFor(() => tab.error && tab.error.certificate, "error de certificado");
    await waitFor(() => evalIn(tab.webContents, `document.body && document.body.innerText.includes("Tu conexión no es privada")`), "aviso");
    await waitFor(() => evalIn(win.webContents, `document.getElementById("site-info").classList.contains("danger")`), "indicador rojo en la barra");
    const bridge = await evalIn(tab.webContents, `typeof window.qbitErrorPage + "|" + location.href + "|" + !!document.getElementById("proceed")`);
    if (!bridge.startsWith("object")) throw new Error("Sin puente en la página de error: " + bridge);
    await evalIn(tab.webContents, `document.querySelector("details").open=true; document.getElementById("proceed").click()`);
    await waitFor(() => tab.title === "Sitio con certificado propio", "acceso tras confirmar");
    if (win.state().active.security.level !== "danger") throw new Error("No marca el sitio como no seguro");
    await tab.loadURL(BASE + "/page/1"); await loaded(tab, "/page/1");
  });

  await test("Pantalla completa de un video (HTML5): oculta la interfaz y vuelve al salir", async () => {
    await tab.webContents.executeJavaScript(`document.documentElement.requestFullscreen()`, true);
    await waitFor(() => win.htmlFullScreen && win.win.isFullScreen(), "pantalla completa");
    await waitFor(() => tab.view.getBounds().y === 0, "la página ocupa toda la ventana");
    await tab.webContents.executeJavaScript(`document.exitFullscreen()`, true);
    await waitFor(() => !win.htmlFullScreen && !win.win.isFullScreen(), "salida de pantalla completa");
    await waitFor(() => tab.view.getBounds().y > 40, "vuelve la interfaz");
  });

  await test("Borrar los datos de un sitio desde la información del sitio", async () => {
    await evalIn(tab.webContents, `document.cookie="sitio=1; max-age=999"; localStorage.setItem("x","1")`);
    await evalIn(win.webContents, `document.getElementById("site-info").click()`);
    await overlayShown(win, "siteinfo");
    await evalIn(win.overlay.webContents, `[...document.querySelectorAll(".mi")].find(m=>m.textContent.includes("Borrar cookies")).click()`);
    await waitFor(() => !win.overlayState, "cierre del panel");
    await loaded(tab, "/page/1");
    const left = await evalIn(tab.webContents, `document.cookie + "|" + localStorage.getItem("x")`);
    if (left !== "|null") throw new Error("Quedaron datos: " + left);
  });

  await screenshot("final");
  b.flushAll();
  const failed = results.filter(r => !r.ok);
  console.log("RESULTS:" + JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length, results }));
  server.close();
  httpsServer?.close();
  app.exit(failed.length ? 1 : 0);
}).catch(error => { console.error("ERROR FATAL", error); app.exit(2); });
