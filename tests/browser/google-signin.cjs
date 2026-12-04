"use strict";
// Prueba del agente de usuario en el inicio de sesión de Google.
// accounts.google.com se redirige a un servidor local (no hace falta conexión a Google).
// Uso: npm run test:signin (Linux, usuario no root; sin proxy para 127.0.0.1)
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http"), https = require("node:https");
const { execFileSync } = require("node:child_process");
const { app, protocol } = require("electron");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "qbit-signin-"));
app.setPath("userData", path.join(TMP, "data"));
protocol.registerSchemesAsPrivileged([{ scheme: "qbit", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(TMP, "k.pem"), "-out", path.join(TMP, "c.pem"), "-days", "2", "-subj", "/CN=accounts.google.com"], { stdio: "ignore" });
const seen = [];
const record = (req, who) => seen.push({ who, url: req.url, ua: req.headers["user-agent"] || "" });
const google = https.createServer({ key: fs.readFileSync(path.join(TMP, "k.pem")), cert: fs.readFileSync(path.join(TMP, "c.pem")) }, (req, res) => {
  record(req, "google");
  if (req.url.startsWith("/volver")) { res.writeHead(302, { location: "http://127.0.0.1:" + plain.address().port + "/sitio" }); res.end(); return; }
  if (req.url.startsWith("/xhr")) { res.end("ok"); return; }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<title>Google</title><script>window.jsUA=navigator.userAgent;fetch('/xhr').then(()=>{document.title='Google listo'})</script>`);
});
const plain = http.createServer((req, res) => {
  record(req, "sitio");
  if (req.url.startsWith("/ir-a-google")) { res.writeHead(302, { location: "https://accounts.google.com/redirigido" }); res.end(); return; }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<title>Sitio</title><a id="l" href="https://accounts.google.com/enlace">entrar</a><button id="p" onclick="window.open('https://accounts.google.com/popup','g','width=450,height=600')">popup</button><script>window.jsUA=navigator.userAgent</script>`);
});
// Los modificadores de Chromium tienen que ir antes de que la app esté lista: puertos fijos.
const GOOGLE_PORT = 47443, SITE_PORT = 47080;
app.commandLine.appendSwitch("host-resolver-rules", "MAP accounts.google.com 127.0.0.1:" + GOOGLE_PORT);
app.commandLine.appendSwitch("ignore-certificate-errors");
app.commandLine.appendSwitch("no-proxy-server");
const wait = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, label, t = 8000) { const s = Date.now(); while (Date.now() - s < t) { try { const v = await fn(); if (v) return v; } catch {} await wait(80); } throw new Error("Tiempo agotado: " + label); }
const results = [];
const check = (name, cond, detail = "") => { results.push(cond); console.log((cond ? "  ✔ " : "  ✘ ") + name + (detail ? " · " + detail : "")); };
app.on("window-all-closed", () => {});
(async () => {
  await new Promise(r => google.listen(GOOGLE_PORT, "127.0.0.1", r));
  await new Promise(r => plain.listen(SITE_PORT, "127.0.0.1", r));
  await app.whenReady();
  const { createQbitBrowser } = require(path.join(__dirname, "..", "..", "windows", "electron", "browser", "index.cjs"));
  const b = createQbitBrowser({ getAppRoot: () => path.join(__dirname, "..", "..") });
  protocol.handle("qbit", r => b.serveInternal(r));
  await b.init();
  const win = await b.open(); await win.shellReady;
  const tab = win.activeTab;
  const SITE = "http://127.0.0.1:" + plain.address().port;
  const last = who => seen.filter(s => s.who === who).at(-1);
  const hasElectron = ua => /Electron\//.test(ua);
  console.log("QBIT Browser — agente de usuario en el inicio de sesión de Google");
  try {
    await tab.loadURL("https://accounts.google.com/escrita");
    await waitFor(() => tab.webContents.getTitle() === "Google listo", "carga de Google");
    const nav = seen.find(s => s.url === "/escrita"), xhr = seen.find(s => s.url === "/xhr");
    check("Dirección escrita: Google recibe el agente con Electron", hasElectron(nav.ua), nav.ua);
    check("…y también en las solicitudes de la página (fetch/XHR)", !!xhr && hasElectron(xhr.ua));
    check("…y en navigator.userAgent (JavaScript)", hasElectron(await tab.webContents.executeJavaScript("window.jsUA")));
    await tab.loadURL(SITE + "/sitio"); await waitFor(() => tab.webContents.getTitle() === "Sitio", "sitio");
    check("Otro sitio: agente sin Electron (encabezado y JavaScript)", !hasElectron(last("sitio").ua) && !hasElectron(await tab.webContents.executeJavaScript("window.jsUA")));
    await tab.webContents.executeJavaScript(`document.getElementById("l").click()`, true);
    await waitFor(() => tab.webContents.getTitle() === "Google listo", "enlace");
    check("Enlace a Google: agente con Electron", hasElectron(seen.find(s => s.url === "/enlace").ua));
    await tab.loadURL(SITE + "/ir-a-google"); await waitFor(() => seen.some(s => s.url === "/redirigido") && tab.webContents.getURL().endsWith("/redirigido") && tab.webContents.getTitle() === "Google listo", "redirección " + tab.webContents.getURL());
    const red = seen.find(s => s.url === "/redirigido");
    check("Redirección hacia Google: agente con Electron", red && hasElectron(red.ua), red && red.ua);
    check("…y la página original no lo recibió", !hasElectron(seen.find(s => s.url === "/ir-a-google").ua));
    await tab.loadURL("https://accounts.google.com/volver"); await waitFor(() => tab.webContents.getURL().endsWith("/sitio") && tab.webContents.getTitle() === "Sitio", "vuelta al sitio");
    const back = seen.filter(s => s.url === "/sitio").at(-1);
        await tab.loadURL(SITE + "/sitio"); await waitFor(() => seen.filter(s => s.url === "/sitio").length > 0 && tab.webContents.getTitle() === "Sitio", "sitio");
    await tab.webContents.executeJavaScript("location.reload()"); await wait(800);
    check("…y las navegaciones siguientes también", !hasElectron(seen.filter(s => s.url === "/sitio").at(-1).ua));
    const n = b.windows.length;
    await tab.webContents.executeJavaScript(`document.getElementById("p").click()`, true);
    await waitFor(() => b.windows.length === n + 1, "ventana emergente");
    const pop = b.windows.at(-1);
    await waitFor(() => pop.activeTab && pop.activeTab.webContents.getTitle() === "Google listo", "popup cargado");
    check("Ventana emergente de Google (Acceder con Google): agente con Electron", hasElectron(seen.find(s => s.url === "/popup").ua));
    let popUA = ""; try { popUA = await waitFor(async () => { const v = await pop.activeTab.webContents.executeJavaScript("window.jsUA"); return hasElectron(v) && v; }, "UA popup", 5000); } catch { popUA = await pop.activeTab.webContents.executeJavaScript("window.jsUA"); }
    check("…también en navigator.userAgent de la ventana emergente", hasElectron(popUA), popUA);
    check("La ventana emergente conserva window.opener", await pop.activeTab.webContents.executeJavaScript("!!window.opener"));
  } catch (e) { results.push(false); console.log("  ✘ " + e.message); }
  const ok = results.every(Boolean);
  console.log(`\n${results.filter(Boolean).length}/${results.length} pruebas correctas`);
  app.exit(ok ? 0 : 1);
})();
