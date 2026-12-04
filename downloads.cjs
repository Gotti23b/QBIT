"use strict";
// Administrador de descargas de QBIT Browser: guarda la lista en disco, permite
// pausar, reanudar (incluso después de cerrar QBIT), cancelar, reintentar,
// abrir, mostrar en la carpeta y quitar de la lista.

const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { app, shell, dialog, Notification } = require("electron");
const { JsonFile, newId } = require("./store.cjs");
const { safeFileName } = require("./url.cjs");

const MAX_ENTRIES = 500;

class Downloads extends EventEmitter {
  constructor(browser, file) {
    super();
    this.browser = browser;
    this.file = new JsonFile(file, { items: [] }, { normalize: v => ({ items: Array.isArray(v?.items) ? v.items.filter(x => x && x.id && x.url) : [] }) });
    this.items = new Map(); // id -> Electron.DownloadItem (solo en esta sesión)
    this.privateEntries = []; // las descargas de ventanas privadas no se guardan en disco
    this.attached = new WeakSet();
    this.publishTimer = null;
    // Lo que quedó descargando al cerrar QBIT se marca como interrumpido (se puede reanudar).
    for (const entry of this.entries) {
      if (entry.state === "progressing" || entry.state === "paused") {
        entry.state = "interrupted";
        entry.interruptReason = "Se cerró QBIT antes de terminar";
        entry.resumable = !!(entry.path && entry.receivedBytes > 0 && (entry.etag || entry.lastModified));
      }
    }
    this.file.save();
  }

  get entries() { return this.file.data.items; }

  attach(ses, { isPrivate = false } = {}) {
    if (this.attached.has(ses)) return;
    this.attached.add(ses);
    ses.on("will-download", (_event, item, webContents) => this.onWillDownload(item, webContents, isPrivate));
  }

  defaultDirectory() {
    const configured = this.browser.settings.downloadDir;
    if (configured && fs.existsSync(configured)) return configured;
    return app.getPath("downloads");
  }

  uniquePath(dir, filename) {
    const name = safeFileName(filename);
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length) || "descarga";
    const taken = target => fs.existsSync(target) || fs.existsSync(target + ".crdownload") || this.entries.some(e => e.path === target && (e.state === "progressing" || e.state === "paused"));
    let candidate = path.join(dir, name);
    for (let i = 1; taken(candidate) && i < 1000; i++) candidate = path.join(dir, `${base} (${i})${ext}`);
    return candidate;
  }

  onWillDownload(item, webContents, isPrivate) {
    const resumeId = this.pendingResume;
    this.pendingResume = null;
    let entry = resumeId ? this.find(resumeId) : null;
    if (!entry) {
      entry = {
        id: newId(),
        url: item.getURL(),
        urlChain: item.getURLChain(),
        filename: safeFileName(item.getFilename()),
        mimeType: item.getMimeType(),
        path: "",
        state: "progressing",
        receivedBytes: 0,
        totalBytes: item.getTotalBytes(),
        startTime: Date.now(),
        endTime: null,
        private: !!isPrivate,
        speed: 0
      };
      if (isPrivate) this.privateEntries.unshift(entry);
      else {
        this.entries.unshift(entry);
        if (this.entries.length > MAX_ENTRIES) this.entries.length = MAX_ENTRIES;
      }
      // Carpeta y nombre: se pregunta o se guarda directamente en la carpeta configurada.
      const dir = this.defaultDirectory();
      const forced = this.forcePath;
      const ask = this.askNext;
      this.forcePath = null;
      this.askNext = false;
      if (forced) {
        item.setSavePath(forced);
        entry.path = forced;
        entry.filename = path.basename(forced);
      } else if (ask || this.browser.settings.askDownloadLocation) {
        item.setSaveDialogOptions({ title: "Guardar como", defaultPath: path.join(dir, entry.filename), buttonLabel: "Guardar" });
      } else {
        const target = this.uniquePath(dir, entry.filename);
        item.setSavePath(target);
        entry.path = target;
        entry.filename = path.basename(target);
      }
    } else {
      entry.state = "progressing";
      entry.interruptReason = null;
      entry.endTime = null;
    }
    this.items.set(entry.id, item);
    let lastBytes = item.getReceivedBytes();
    let lastTime = Date.now();

    item.on("updated", (_event, state) => {
      const savePath = item.getSavePath();
      if (savePath) { entry.path = savePath; entry.filename = path.basename(savePath); }
      entry.receivedBytes = item.getReceivedBytes();
      entry.totalBytes = item.getTotalBytes();
      entry.etag = item.getETag();
      entry.lastModified = item.getLastModifiedTime();
      entry.urlChain = item.getURLChain();
      entry.state = state === "interrupted" ? "interrupted" : item.isPaused() ? "paused" : "progressing";
      const now = Date.now();
      if (now - lastTime >= 700) {
        entry.speed = Math.max(0, Math.round((entry.receivedBytes - lastBytes) / ((now - lastTime) / 1000)));
        lastBytes = entry.receivedBytes;
        lastTime = now;
      }
      if (state === "interrupted") entry.resumable = item.canResume();
      this.changed(entry, false);
    });
    item.once("done", (_event, state) => {
      this.items.delete(entry.id);
      const savePath = item.getSavePath();
      if (savePath) { entry.path = savePath; entry.filename = path.basename(savePath); }
      entry.receivedBytes = item.getReceivedBytes();
      entry.totalBytes = item.getTotalBytes() || entry.receivedBytes;
      entry.endTime = Date.now();
      entry.speed = 0;
      entry.etag = item.getETag();
      entry.lastModified = item.getLastModifiedTime();
      if (state === "completed") entry.state = "completed";
      else if (state === "cancelled") {
        // Si el usuario canceló el cuadro "Guardar como", la descarga no se lista.
        if (!entry.path && !savePath) { this.removeEntry(entry.id, true); return; }
        entry.state = "cancelled";
      } else {
        entry.state = "interrupted";
        entry.interruptReason = "Se interrumpió la descarga";
        entry.resumable = !!(entry.path && entry.receivedBytes > 0 && (entry.etag || entry.lastModified));
      }
      this.changed(entry, true);
      if (state === "completed") this.notifyCompleted(entry);
    });
    this.changed(entry, true);
    this.emit("started", entry, webContents);
  }

  notifyCompleted(entry) {
    const anyFocused = this.browser.windows.some(w => w.isAlive() && w.win.isFocused());
    if (anyFocused || !Notification.isSupported()) return;
    try {
      const n = new Notification({ title: "Descarga completa", body: entry.filename, silent: true });
      n.on("click", () => { void this.open(entry.id).catch(() => {}); });
      n.show();
    } catch {}
  }

  changed(entry, persist) {
    if (persist && !entry.private) this.file.save();
    else if (!entry.private) this.file.save();
    clearTimeout(this.publishTimer);
    this.publishTimer = setTimeout(() => this.emit("changed"), 60);
  }

  find(id) {
    return this.entries.find(e => e.id === id) || this.privateEntries.find(e => e.id === id) || null;
  }

  list({ includePrivate = false, text = "" } = {}) {
    const q = String(text || "").toLowerCase().trim();
    const all = includePrivate ? [...this.privateEntries, ...this.entries] : this.entries;
    return all
      .filter(e => !q || e.filename.toLowerCase().includes(q) || e.url.toLowerCase().includes(q))
      .map(e => this.view(e));
  }

  view(e) {
    const exists = e.state === "completed" && e.path ? fs.existsSync(e.path) : null;
    return {
      id: e.id, url: e.url, filename: e.filename, path: e.path, state: e.state, mimeType: e.mimeType,
      receivedBytes: e.receivedBytes, totalBytes: e.totalBytes, startTime: e.startTime, endTime: e.endTime,
      speed: e.speed || 0, resumable: !!e.resumable || this.items.has(e.id) && this.items.get(e.id).canResume(),
      interruptReason: e.interruptReason || null, private: !!e.private, exists, live: this.items.has(e.id)
    };
  }

  summary(includePrivate) {
    const all = includePrivate ? [...this.privateEntries, ...this.entries] : this.entries;
    const active = all.filter(e => e.state === "progressing" || e.state === "paused");
    const received = active.reduce((s, e) => s + (e.receivedBytes || 0), 0);
    const total = active.reduce((s, e) => s + (e.totalBytes || 0), 0);
    const recent = all.filter(e => Date.now() - (e.endTime || e.startTime || 0) < 24 * 3600 * 1000 || e.state === "progressing" || e.state === "paused");
    return {
      count: all.length,
      active: active.length,
      progress: total > 0 ? received / total : active.length ? -1 : 1,
      paused: active.length > 0 && active.every(e => e.state === "paused"),
      show: recent.length > 0 || active.length > 0,
      items: all.slice(0, 6).map(e => this.view(e))
    };
  }

  item(id) {
    const item = this.items.get(id);
    if (!item) throw new Error("La descarga ya no está activa.");
    return item;
  }

  pause(id) { this.item(id).pause(); }

  async resume(id) {
    const live = this.items.get(id);
    if (live) {
      if (live.canResume()) live.resume();
      else throw new Error("Esta descarga no se puede reanudar.");
      return;
    }
    const entry = this.find(id);
    if (!entry) throw new Error("No se encontró la descarga.");
    if (entry.state === "completed") return;
    // Reanudación de una descarga interrumpida en una sesión anterior.
    if (entry.resumable && entry.path) {
      const partial = [entry.path + ".crdownload", entry.path].find(p => fs.existsSync(p)) || null;
      const ses = this.browser.sessionFor(entry.private);
      if (partial) {
        const size = fs.statSync(partial).size;
        this.pendingResume = entry.id;
        ses.createInterruptedDownload({
          path: partial,
          urlChain: entry.urlChain?.length ? entry.urlChain : [entry.url],
          mimeType: entry.mimeType || "",
          offset: size,
          length: entry.totalBytes || 0,
          lastModified: entry.lastModified || "",
          eTag: entry.etag || "",
          startTime: (entry.startTime || Date.now()) / 1000
        });
        // will-download se emite de inmediato; se reanuda en el próximo ciclo.
        setTimeout(() => {
          const item = this.items.get(entry.id);
          if (item && item.canResume()) item.resume();
          else if (!item) this.retry(entry.id);
        }, 50);
        return;
      }
    }
    this.retry(id);
  }

  cancel(id) {
    const item = this.items.get(id);
    if (item) item.cancel();
    else {
      const entry = this.find(id);
      if (entry && entry.state !== "completed") { entry.state = "cancelled"; this.changed(entry, true); }
    }
  }

  retry(id) {
    const entry = this.find(id);
    if (!entry) throw new Error("No se encontró la descarga.");
    const ses = this.browser.sessionFor(entry.private);
    // Se quita la entrada vieja: la nueva descarga aparece arriba de la lista.
    this.removeEntry(id, true);
    ses.downloadURL(entry.url);
  }

  async open(id) {
    const entry = this.find(id);
    if (!entry || entry.state !== "completed" || !entry.path) throw new Error("La descarga todavía no terminó.");
    if (!fs.existsSync(entry.path)) throw new Error("El archivo se movió o se eliminó.");
    const error = await shell.openPath(entry.path);
    if (error) throw new Error(error);
  }

  show(id) {
    const entry = this.find(id);
    if (!entry || !entry.path) throw new Error("No se encontró el archivo.");
    if (fs.existsSync(entry.path)) shell.showItemInFolder(entry.path);
    else if (fs.existsSync(path.dirname(entry.path))) void shell.openPath(path.dirname(entry.path));
    else throw new Error("La carpeta ya no existe.");
  }

  removeEntry(id, silent = false) {
    const item = this.items.get(id);
    if (item && item.getState() === "progressing") item.cancel();
    this.items.delete(id);
    const before = this.entries.length + this.privateEntries.length;
    this.file.data.items = this.entries.filter(e => e.id !== id);
    this.privateEntries = this.privateEntries.filter(e => e.id !== id);
    if (before !== this.entries.length + this.privateEntries.length) {
      this.file.save();
      if (!silent) this.emit("changed");
      else { clearTimeout(this.publishTimer); this.publishTimer = setTimeout(() => this.emit("changed"), 60); }
    }
  }

  async deleteFile(id, parentWindow) {
    const entry = this.find(id);
    if (!entry || !entry.path) throw new Error("No se encontró el archivo.");
    const options = { type: "warning", title: "Eliminar archivo", message: "¿Eliminar " + entry.filename + " de tu equipo?", detail: "El archivo se enviará a la papelera de reciclaje.", buttons: ["Eliminar", "Cancelar"], defaultId: 1, cancelId: 1, noLink: true };
    const answer = parentWindow ? await dialog.showMessageBox(parentWindow, options) : await dialog.showMessageBox(options);
    if (answer.response !== 0) return false;
    if (fs.existsSync(entry.path)) await shell.trashItem(entry.path);
    this.removeEntry(id);
    return true;
  }

  clearFinished() {
    this.file.data.items = this.entries.filter(e => e.state === "progressing" || e.state === "paused");
    this.privateEntries = this.privateEntries.filter(e => e.state === "progressing" || e.state === "paused");
    this.file.save();
    this.emit("changed");
  }

  clearPrivate() {
    for (const e of this.privateEntries) { const item = this.items.get(e.id); if (item && item.getState() === "progressing") item.cancel(); }
    this.privateEntries = [];
    this.emit("changed");
  }

  hasActive() {
    return [...this.items.values()].some(item => item.getState() === "progressing");
  }

  flush() { this.file.flush(); }
}

module.exports = { Downloads };
