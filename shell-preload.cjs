"use strict";
// Puente seguro entre la interfaz de la ventana (barra de pestañas y herramientas) y QBIT Browser.
const { contextBridge, ipcRenderer } = require("electron");

const listeners = new Map();
ipcRenderer.on("qbit-browser:shell-event", (_event, name, payload) => {
  for (const cb of listeners.get(name) || []) {
    try { cb(payload); } catch (error) { console.error(error); }
  }
});

contextBridge.exposeInMainWorld("qbitShell", Object.freeze({
  call: (method, ...args) => ipcRenderer.invoke("qbit-browser:shell", String(method), args),
  on: (name, cb) => {
    if (typeof cb !== "function") return;
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(cb);
  }
}));

// Botones de extensiones (chrome.action): estado, clic y actualizaciones.
const actionListeners = new Set();
ipcRenderer.on("browserAction.update", () => { for (const cb of actionListeners) { try { cb(); } catch {} } });
contextBridge.exposeInMainWorld("qbitActions", Object.freeze({
  getState: partition => ipcRenderer.invoke("crx-msg-remote", String(partition), "browserAction.getState"),
  activate: (partition, details) => ipcRenderer.invoke("crx-msg-remote", String(partition), "browserAction.activate", details),
  addObserver: partition => ipcRenderer.invoke("crx-msg-remote", String(partition), "browserAction.addObserver"),
  onUpdate: cb => { if (typeof cb === "function") actionListeners.add(cb); }
}));
