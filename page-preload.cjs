"use strict";
// Preload de las pestañas. Solo expone APIs según el tipo de página:
//  • qbit://         → páginas internas (configuración, historial, descargas...)
//  • chrome-error:// → botones de la página de error
//  • proveedores IA  → puente de consultas de QBIT
const { contextBridge, ipcRenderer } = require("electron");

const protocol = String(location.protocol || "");
const host = String(location.hostname || "").toLowerCase();

if (protocol === "qbit:") {
  const listeners = new Map();
  ipcRenderer.on("qbit-browser:page-event", (_event, name, payload) => {
    for (const cb of listeners.get(name) || []) { try { cb(payload); } catch (error) { console.error(error); } }
  });
  contextBridge.exposeInMainWorld("qbitInternal", Object.freeze({
    call: (method, ...args) => ipcRenderer.invoke("qbit-browser:page", String(method), args),
    on: (name, cb) => {
      if (typeof cb !== "function") return;
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(cb);
    }
  }));
} else if (protocol === "chrome-error:") {
  contextBridge.exposeInMainWorld("qbitErrorPage", Object.freeze({
    retry: () => ipcRenderer.invoke("qbit-browser:error-page", "retry"),
    goBack: () => ipcRenderer.invoke("qbit-browser:error-page", "goBack"),
    proceed: () => ipcRenderer.invoke("qbit-browser:error-page", "proceed")
  }));
} else {
  const AI_HOSTS = ["chatgpt.com", "chat.openai.com", "gemini.google.com", "claude.ai", "chat.deepseek.com", "chat.qwen.ai", "arena.ai", "meta.ai"];
  if (protocol === "https:" && AI_HOSTS.some(d => host === d || host.endsWith("." + d))) {
    let handler = null;
    contextBridge.exposeInMainWorld("qbitBrowserAI", Object.freeze({
      onPrompt: cb => { if (typeof cb === "function") handler = cb; },
      respond: payload => ipcRenderer.send("qbit:browser-ai-result", payload),
      log: (...args) => console.info("[QBIT Browser AI]", ...args)
    }));
    ipcRenderer.on("qbit:browser-ai-prompt", (_event, payload) => {
      if (typeof handler !== "function" || !payload || typeof payload.id !== "string") {
        ipcRenderer.send("qbit:browser-ai-result", { id: payload?.id, ok: false, error: "El asistente de esta página todavía no está listo." });
        return;
      }
      Promise.resolve().then(() => handler(payload.message, payload.id)).catch(error => ipcRenderer.send("qbit:browser-ai-result", { id: payload.id, ok: false, error: error?.message || String(error) }));
    });
  }
}
