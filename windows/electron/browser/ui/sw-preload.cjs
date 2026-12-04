"use strict";
// Preload de los service workers de las extensiones (Manifest V3).
// Electron no dispara chrome.runtime.onInstalled: QBIT Browser lo emula para que las
// extensiones que se configuran en ese evento (menús contextuales, valores iniciales,
// etc.) funcionen igual que en Chrome.
const { contextBridge, ipcRenderer } = require("electron");

try {
  contextBridge.executeInMainWorld({
    func: () => {
      try {
        const event = globalThis.chrome && globalThis.chrome.runtime && globalThis.chrome.runtime.onInstalled;
        if (!event || globalThis.__qbitOnInstalled) return;
        const listeners = [];
        const add = event.addListener.bind(event);
        const remove = typeof event.removeListener === "function" ? event.removeListener.bind(event) : null;
        event.addListener = fn => { if (typeof fn === "function" && !listeners.includes(fn)) listeners.push(fn); return add(fn); };
        if (remove) event.removeListener = fn => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); return remove(fn); };
        Object.defineProperty(globalThis, "__qbitOnInstalled", {
          value: details => { for (const fn of listeners.slice()) { try { fn(details); } catch (error) { console.error(error); } } return listeners.length; },
          configurable: false, enumerable: false, writable: false
        });
      } catch (error) { console.warn("[QBIT Browser] onInstalled:", error); }
    }
  });
} catch {}

ipcRenderer.on("qbit-browser:sw-installed", (_event, details) => {
  try {
    contextBridge.executeInMainWorld({ func: d => { if (typeof globalThis.__qbitOnInstalled === "function") globalThis.__qbitOnInstalled(d); }, args: [details] });
  } catch {}
});
