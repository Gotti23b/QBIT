"use strict";
// Ejecuta las pruebas de punta a punta de QBIT Browser.
// En Linux usa una pantalla virtual (xvfb-run); en Windows se ejecuta directo.
//   npm run test:browser
const { spawn } = require("node:child_process");
const path = require("node:path");
const electron = require("electron");
const harness = path.join(__dirname, process.argv.includes("--signin") ? "google-signin.cjs" : "harness.cjs");
// Importante: se ejecuta CON el sandbox de Chromium (como en Windows). Sin sandbox, Electron no
// inyecta las APIs chrome.* en los service workers de las extensiones MV3.
// En Linux no hay que ejecutarlo como root (usá un usuario normal).
if (process.platform === "linux" && process.getuid && process.getuid() === 0) {
  console.error("Ejecutá las pruebas con un usuario que no sea root: el sandbox de Chromium no funciona como root.");
  process.exit(2);
}
const args = process.platform === "linux"
  ? ["-a", "-s", "-screen 0 1400x1000x24", electron, "--disable-setuid-sandbox", harness]
  : [harness];
const cmd = process.platform === "linux" ? "xvfb-run" : electron;
const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ELECTRON_ENABLE_LOGGING: "" } });
let out = "";
const noise = /dbus|DBus|bus\.cc|viz_main|NODE_OPTION|command_buffer|gpu_|GpuControl|Fontconfig|object_proxy|extensions_browser_client|OTR:|Level:|Source:|Message: WebSocket|  ID:|Type:|Context:|Stack Trace|Line:|Column:|URL:|Function:|^\s*[{}]\s*$|ERR_CONNECTION_REFUSED/;
child.stdout.on("data", d => { out += d; for (const line of String(d).split("\n")) if (line && !line.startsWith("RESULTS:") && !noise.test(line)) console.log(line); });
child.stderr.on("data", d => { for (const line of String(d).split("\n")) if (line.trim() && !noise.test(line)) console.error(line); });
child.on("exit", code => {
  const m = out.match(/RESULTS:(.*)/);
  if (m) {
    const r = JSON.parse(m[1]);
    console.log(`\n${r.passed}/${r.total} pruebas correctas${r.failed ? ` · ${r.failed} con errores` : ""}`);
    require("node:fs").writeFileSync(path.join(__dirname, "last-results.json"), JSON.stringify(r, null, 2));
  }
  process.exit(code ?? 1);
});
