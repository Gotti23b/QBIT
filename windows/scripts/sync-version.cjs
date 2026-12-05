"use strict";
// Mantiene la versión de package.json en app.js (QBIT Web/Android) y en los enlaces de descarga del README.
// Uso: node windows/scripts/sync-version.cjs          → actualiza los archivos
//      node windows/scripts/sync-version.cjs --check  → falla si alguno quedó desactualizado (lo usa npm run check)
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..", "..");
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const check = process.argv.includes("--check");
const targets = [
  ["app.js", [[/const QBIT_VERSION = "[^"]+";/, `const QBIT_VERSION = "${version}";`]]],
  ["about.html", [[/<span data-qbit-version>[\d.]+<\/span>/, `<span data-qbit-version>${version}</span>`]]],
  ["README.md", [
    [/badge\/version-[\d.]+-/g, `badge/version-${version}-`],
    [/alt="Version [\d.]+"/g, `alt="Version ${version}"`],
    [/download\/v[\d.]+\/QBIT-Setup-[\d.]+\.exe/g, `download/v${version}/QBIT-Setup-${version}.exe`],
    [/download\/android-v[\d.]+\/QBIT-Android-v[\d.]+\.apk/g, `download/android-v${version}/QBIT-Android-v${version}.apk`],
    [/Latest release · Version [\d.]+/g, `Latest release · Version ${version}`]
  ]]
];
let stale = [];
for (const [file, rules] of targets) {
  const full = path.join(root, file);
  const before = fs.readFileSync(full, "utf8");
  let after = before;
  for (const [pattern, replacement] of rules) after = after.replace(pattern, replacement);
  if (after === before) continue;
  if (check) stale.push(file); else { fs.writeFileSync(full, after); console.log("Actualizado " + file + " a " + version); }
}
if (check && stale.length) {
  console.error("La versión " + version + " de package.json no coincide en: " + stale.join(", ") + ". Ejecutá: npm run version:sync");
  process.exit(1);
}
