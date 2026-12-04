"use strict";
// Puente para la capa de menús emergentes (menú principal, descargas, favoritos, etc.).
const { contextBridge, ipcRenderer } = require("electron");

const listeners = new Map();
ipcRenderer.on("qbit-browser:overlay-event", (_event, name, payload) => {
  for (const cb of listeners.get(name) || []) {
    try { cb(payload); } catch (error) { console.error(error); }
  }
});

contextBridge.exposeInMainWorld("qbitOverlay", Object.freeze({
  call: (method, ...args) => ipcRenderer.invoke("qbit-browser:overlay", String(method), args),
  on: (name, cb) => {
    if (typeof cb !== "function") return;
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(cb);
  },
  activateExtension: (partition, details) => ipcRenderer.invoke("crx-msg-remote", String(partition), "browserAction.activate", details)
}));
