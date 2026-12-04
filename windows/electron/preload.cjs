const { contextBridge, ipcRenderer } = require("electron");
// Los errores de main llegan como "Error invoking remote method 'canal': Error: …": se deja solo el mensaje.
const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args).catch(error => {
  throw new Error(String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/, ""));
});
const petListeners = new Map();
contextBridge.exposeInMainWorld("qbitPC", Object.freeze({
  isDesktop: true,
  showWindow: () => invoke("qbit:show-window"),
  startConnector: () => invoke("qbit:connector-start"),
  stopConnector: () => invoke("qbit:connector-stop"),
  getConnectorStatus: () => invoke("qbit:connector-status"),
  onConnectorState: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:connector-state", (_event, state) => callback(state)); },
  openExtensionFolder: () => invoke("qbit:connector-open-folder"),
  openChromeExtensions: () => invoke("qbit:connector-open-chrome"),
  openQbitBrowser: url => invoke("qbit:browser-open", url),
  openEmbeddedBrowser: url => invoke("qbit:browser-open-embedded", url),
  browserTarget: () => invoke("qbit:browser-target"),
  browserAction: args => invoke("qbit:browser-action", args || {}),
  askBrowserAI: message => invoke("qbit:connector-ask", String(message).slice(0,12000)),
  onWebArtifactRequest: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:web-artifact-request", (_event, payload) => callback(payload)); },
  completeWebArtifact: (id, result) => invoke("qbit:web-artifact-result", String(id), String(result ?? "")),
  openUrl: url => invoke("qbit:open-url", url),
  getStatus: () => invoke("qbit:status"),
  openApp: name => invoke("qbit:open-app", name),
  openFolder: name => invoke("qbit:open-folder", name),
  openAnything: query => invoke("qbit:open-anything", String(query).slice(0, 180)),
  volume: (action, level) => invoke("qbit:volume", action, level),
  runAutomation: name => invoke("qbit:automation", name),
  openSettings: page => invoke("qbit:open-settings", page),
  lockPC: () => invoke("qbit:lock-pc"),
  getBatteryInfo: () => invoke("qbit:battery-info"),
  getNetworkInfo: () => invoke("qbit:network-info"),
  mediaControl: action => invoke("qbit:media-control", action),
  createFolder: (base, relativePath) => invoke("qbit:create-folder", base, relativePath),
  createFile: (base, relativePath, content) => invoke("qbit:create-file", base, relativePath, content),
  searchFiles: query => invoke("qbit:search-files", query),
  manageFiles: (action, args) => invoke("qbit:manage-files", String(action || ""), args && typeof args === "object" ? args : {}),
  getDisplayInfo: () => invoke("qbit:display-info"),
  getBrightnessInfo: () => invoke("qbit:brightness-info"),
  setBrightness: level => invoke("qbit:brightness-set", level),
  adjustBrightness: delta => invoke("qbit:brightness-adjust", delta),
  emptyRecycleBin: () => invoke("qbit:empty-recycle-bin"),
  getProcesses: () => invoke("qbit:get-processes"),
  getCpuUsage: () => invoke("qbit:cpu-usage"),
  getRamUsage: () => invoke("qbit:ram-usage"),
  getDiskUsage: () => invoke("qbit:disk-usage"),
  openNightLightSettings: () => invoke("qbit:night-light-settings"),
  toggleWifi: action => invoke("qbit:toggle-wifi", action),
  minimizeAll: () => invoke("qbit:minimize-all"),
  restoreAll: () => invoke("qbit:restore-all"),
  focusApp: query => invoke("qbit:focus-app", query),
  closeWindow: query => invoke("qbit:close-window", query),
  openFileLocation: query => invoke("qbit:open-file-location", query),
  getFileInfo: query => invoke("qbit:file-info", query),
  zipFile: query => invoke("qbit:zip-file", query),
  unzipFile: query => invoke("qbit:unzip-file", query),
  readTextFile: query => invoke("qbit:read-text-file", query),
  workspaceOpenFolder: () => invoke("qbit:workspace-open-folder"),
  workspaceList: relativePath => invoke("qbit:workspace-list", String(relativePath || "")),
  workspaceRead: relativePath => invoke("qbit:workspace-read", String(relativePath || "")),
  workspaceWrite: (relativePath, content, binary=false) => invoke("qbit:workspace-write", String(relativePath || ""), String(content ?? ""), Boolean(binary)),
  workspaceCreateFile: (relativePath, content="") => invoke("qbit:workspace-create-file", String(relativePath || ""), String(content ?? "")),
  workspaceCreateFolder: relativePath => invoke("qbit:workspace-create-folder", String(relativePath || "")),
  workspaceRename: (relativePath, newName) => invoke("qbit:workspace-rename", String(relativePath || ""), String(newName || "")),
  workspaceDelete: relativePath => invoke("qbit:workspace-delete", String(relativePath || "")),
  workspaceRun: relativePath => invoke("qbit:workspace-run", String(relativePath || "")),
  workspaceRunStop: () => invoke("qbit:workspace-run-stop"),
  workspaceRunInput: text => invoke("qbit:workspace-run-input", String(text ?? "")),
  onWorkspaceRunOutput: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:workspace-run-output", (_event, data) => callback(data)); },
  onWorkspaceRunExit: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:workspace-run-exit", (_event, data) => callback(data)); },
  showNotification: (title, message) => invoke("qbit:show-notification", title, message),
  setTimer: (seconds, label) => invoke("qbit:set-timer", seconds, label),
  cancelTimer: id => invoke("qbit:cancel-timer", id),
  getSystemSpeechVoices: () => invoke("qbit:tts-voices"),
  speakSystemVoice: (text, voiceId) => invoke("qbit:tts-speak", String(text).slice(0, 3500), String(voiceId)),
  stopSystemVoice: () => invoke("qbit:tts-stop"),
  getAudioDevices: () => invoke("qbit:audio-devices"),
  writeClipboard: text => invoke("qbit:clipboard-write", text),
  movePetCursor: (x, y, mode) => invoke("qbit:pet-cursor-move", Number(x), Number(y), String(mode || "pointer")),
  actPetCursor: (action, args) => invoke("qbit:pet-cursor-action", String(action), args || {}),
  checkForUpdates: () => invoke("qbit:update-check"),
  getAppVersion: () => invoke("qbit:app-version"),
  authStorageGet: key => invoke("qbit:auth-storage-get", String(key)),
  authStorageSet: (key, value) => invoke("qbit:auth-storage-set", String(key), String(value)),
  spotifyConnect: () => invoke("qbit:spotify-connect"),
  spotifyDisconnect: () => invoke("qbit:spotify-disconnect"),
  spotifyStatus: () => invoke("qbit:spotify-status"),
  spotifySearch: (query, type="track", limit=10) => invoke("qbit:spotify-search", String(query || ""), String(type || "track"), Number(limit) || 10),
  spotifyPlaylists: (limit=20) => invoke("qbit:spotify-playlists", Number(limit) || 20),
  spotifyCreatePlaylist: (name, description="", isPublic=false) => invoke("qbit:spotify-create-playlist", String(name || ""), String(description || ""), Boolean(isPublic)),
  spotifyAddTracks: (playlistId, uris) => invoke("qbit:spotify-add-tracks", String(playlistId || ""), Array.isArray(uris) ? uris : []),
  spotifyCurrentPlayback: () => invoke("qbit:spotify-current"),
  spotifyDevices: () => invoke("qbit:spotify-devices"),
  spotifyPlayback: (action, deviceId) => invoke("qbit:spotify-playback", String(action || ""), deviceId ? String(deviceId) : undefined),
  authStorageRemove: key => invoke("qbit:auth-storage-remove", String(key)),
  onUpdateState: callback => {
    if (typeof callback !== "function") return;
    ipcRenderer.on("qbit:update-state", (_event, state) => callback(state));
    invoke("qbit:update-state-get").then(callback).catch(error => console.warn("[QBIT updater] No se pudo recuperar el estado:", error?.message || error));
  },
  onPetMessage: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:pet-message", (_event, message) => callback(message)); },
  sendPetReply: message => ipcRenderer.send("qbit:pet-reply", String(message).slice(0, 2000)),
  getPetSettings: () => invoke("qbit:pet-settings-get"),
  setPetSettings: settings => invoke("qbit:pet-settings-set", settings),
  resetPetPosition: () => invoke("qbit:pet-position-reset")
}));
contextBridge.exposeInMainWorld("qbitCursor", Object.freeze({
  onState: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:pet-cursor-state", (_event, state) => callback(state)); }
}));
contextBridge.exposeInMainWorld("qbitPet", Object.freeze({
  getSystemSpeechVoices: () => invoke("qbit:tts-voices"),
  speakSystemVoice: (text, voiceId) => invoke("qbit:tts-speak", String(text).slice(0, 3500), String(voiceId)),
  stopSystemVoice: () => invoke("qbit:tts-stop"),
  resizePet: expanded => invoke("qbit:pet-resize", Boolean(expanded)),
  getPosition: () => invoke("qbit:pet-position"),
  moveTo: (x, y) => invoke("qbit:pet-move", Number(x), Number(y)),
  showMainWindow: () => invoke("qbit:pet-show-main"),
  sendMessage: message => invoke("qbit:pet-send-message", String(message).slice(0, 12000)),
  observeScreen: () => invoke("qbit:pet-observe-screen"),
  onPetReply: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:pet-reply", (_event, message) => callback(message)); },
  hidePet: () => invoke("qbit:pet-hide"),

  getSettings: () => invoke("qbit:pet-settings-get"),
  onPetSettings: callback => {
    if (typeof callback !== "function") return;
    const listener = (_event, settings) => callback(settings);
    ipcRenderer.on("qbit:pet-settings", listener);
    petListeners.set(callback, ["qbit:pet-settings", listener]);
  },

  removeListener: callback => {
    const item = petListeners.get(callback);
    if (item) {
      ipcRenderer.removeListener(item[0], item[1]);
      petListeners.delete(callback);
    }
  }
}));
