const { contextBridge, ipcRenderer } = require("electron");
const petListeners = new Map();
contextBridge.exposeInMainWorld("qbitPC", Object.freeze({
  isDesktop: true,
  showWindow: () => ipcRenderer.invoke("qbit:show-window"),
  startConnector: () => ipcRenderer.invoke("qbit:connector-start"),
  stopConnector: () => ipcRenderer.invoke("qbit:connector-stop"),
  getConnectorStatus: () => ipcRenderer.invoke("qbit:connector-status"),
  onConnectorState: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:connector-state", (_event, state) => callback(state)); },
  openExtensionFolder: () => ipcRenderer.invoke("qbit:connector-open-folder"),
  openChromeExtensions: () => ipcRenderer.invoke("qbit:connector-open-chrome"),
  openQbitBrowser: url => ipcRenderer.invoke("qbit:browser-open", url),
  browserAction: args => ipcRenderer.invoke("qbit:browser-action", args || {}),
  askBrowserAI: message => ipcRenderer.invoke("qbit:connector-ask", String(message).slice(0,12000)),
  onWebArtifactRequest: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:web-artifact-request", (_event, payload) => callback(payload)); },
  completeWebArtifact: (id, result) => ipcRenderer.invoke("qbit:web-artifact-result", String(id), String(result ?? "")),
  openUrl: url => ipcRenderer.invoke("qbit:open-url", url),
  getStatus: () => ipcRenderer.invoke("qbit:status"),
  openApp: name => ipcRenderer.invoke("qbit:open-app", name),
  openFolder: name => ipcRenderer.invoke("qbit:open-folder", name),
  openAnything: query => ipcRenderer.invoke("qbit:open-anything", String(query).slice(0, 180)),
  volume: (action, level) => ipcRenderer.invoke("qbit:volume", action, level),
  runAutomation: name => ipcRenderer.invoke("qbit:automation", name),
  openSettings: page => ipcRenderer.invoke("qbit:open-settings", page),
  lockPC: () => ipcRenderer.invoke("qbit:lock-pc"),
  getBatteryInfo: () => ipcRenderer.invoke("qbit:battery-info"),
  getNetworkInfo: () => ipcRenderer.invoke("qbit:network-info"),
  mediaControl: action => ipcRenderer.invoke("qbit:media-control", action),
  createFolder: (base, relativePath) => ipcRenderer.invoke("qbit:create-folder", base, relativePath),
  createFile: (base, relativePath, content) => ipcRenderer.invoke("qbit:create-file", base, relativePath, content),
  searchFiles: query => ipcRenderer.invoke("qbit:search-files", query),
  manageFiles: (action, args) => ipcRenderer.invoke("qbit:manage-files", String(action || ""), args && typeof args === "object" ? args : {}),
  getDisplayInfo: () => ipcRenderer.invoke("qbit:display-info"),
  getBrightnessInfo: () => ipcRenderer.invoke("qbit:brightness-info"),
  setBrightness: level => ipcRenderer.invoke("qbit:brightness-set", level),
  adjustBrightness: delta => ipcRenderer.invoke("qbit:brightness-adjust", delta),
  emptyRecycleBin: () => ipcRenderer.invoke("qbit:empty-recycle-bin"),
  getProcesses: () => ipcRenderer.invoke("qbit:get-processes"),
  getCpuUsage: () => ipcRenderer.invoke("qbit:cpu-usage"),
  getRamUsage: () => ipcRenderer.invoke("qbit:ram-usage"),
  getDiskUsage: () => ipcRenderer.invoke("qbit:disk-usage"),
  openNightLightSettings: () => ipcRenderer.invoke("qbit:night-light-settings"),
  toggleWifi: action => ipcRenderer.invoke("qbit:toggle-wifi", action),
  minimizeAll: () => ipcRenderer.invoke("qbit:minimize-all"),
  restoreAll: () => ipcRenderer.invoke("qbit:restore-all"),
  focusApp: query => ipcRenderer.invoke("qbit:focus-app", query),
  closeWindow: query => ipcRenderer.invoke("qbit:close-window", query),
  openFileLocation: query => ipcRenderer.invoke("qbit:open-file-location", query),
  getFileInfo: query => ipcRenderer.invoke("qbit:file-info", query),
  zipFile: query => ipcRenderer.invoke("qbit:zip-file", query),
  unzipFile: query => ipcRenderer.invoke("qbit:unzip-file", query),
  readTextFile: query => ipcRenderer.invoke("qbit:read-text-file", query),
  workspaceOpenFolder: () => ipcRenderer.invoke("qbit:workspace-open-folder"),
  workspaceList: relativePath => ipcRenderer.invoke("qbit:workspace-list", String(relativePath || "")),
  workspaceRead: relativePath => ipcRenderer.invoke("qbit:workspace-read", String(relativePath || "")),
  workspaceWrite: (relativePath, content, binary=false) => ipcRenderer.invoke("qbit:workspace-write", String(relativePath || ""), String(content ?? ""), Boolean(binary)),
  workspaceCreateFile: (relativePath, content="") => ipcRenderer.invoke("qbit:workspace-create-file", String(relativePath || ""), String(content ?? "")),
  workspaceCreateFolder: relativePath => ipcRenderer.invoke("qbit:workspace-create-folder", String(relativePath || "")),
  showNotification: (title, message) => ipcRenderer.invoke("qbit:show-notification", title, message),
  setTimer: (seconds, label) => ipcRenderer.invoke("qbit:set-timer", seconds, label),
  cancelTimer: id => ipcRenderer.invoke("qbit:cancel-timer", id),
  getSystemSpeechVoices: () => ipcRenderer.invoke("qbit:tts-voices"),
  speakSystemVoice: (text, voiceId) => ipcRenderer.invoke("qbit:tts-speak", String(text).slice(0, 3500), String(voiceId)),
  stopSystemVoice: () => ipcRenderer.invoke("qbit:tts-stop"),
  getAudioDevices: () => ipcRenderer.invoke("qbit:audio-devices"),
  writeClipboard: text => ipcRenderer.invoke("qbit:clipboard-write", text),
  movePetCursor: (x, y, mode) => ipcRenderer.invoke("qbit:pet-cursor-move", Number(x), Number(y), String(mode || "pointer")),
  actPetCursor: (action, args) => ipcRenderer.invoke("qbit:pet-cursor-action", String(action), args || {}),
  checkForUpdates: () => ipcRenderer.invoke("qbit:update-check"),
  getAppVersion: () => ipcRenderer.invoke("qbit:app-version"),
  authStorageGet: key => ipcRenderer.invoke("qbit:auth-storage-get", String(key)),
  authStorageSet: (key, value) => ipcRenderer.invoke("qbit:auth-storage-set", String(key), String(value)),
  spotifyConnect: () => ipcRenderer.invoke("qbit:spotify-connect"),
  spotifyDisconnect: () => ipcRenderer.invoke("qbit:spotify-disconnect"),
  spotifyStatus: () => ipcRenderer.invoke("qbit:spotify-status"),
  spotifySearch: (query, type="track", limit=10) => ipcRenderer.invoke("qbit:spotify-search", String(query || ""), String(type || "track"), Number(limit) || 10),
  spotifyPlaylists: (limit=20) => ipcRenderer.invoke("qbit:spotify-playlists", Number(limit) || 20),
  spotifyCreatePlaylist: (name, description="", isPublic=false) => ipcRenderer.invoke("qbit:spotify-create-playlist", String(name || ""), String(description || ""), Boolean(isPublic)),
  spotifyAddTracks: (playlistId, uris) => ipcRenderer.invoke("qbit:spotify-add-tracks", String(playlistId || ""), Array.isArray(uris) ? uris : []),
  spotifyCurrentPlayback: () => ipcRenderer.invoke("qbit:spotify-current"),
  spotifyDevices: () => ipcRenderer.invoke("qbit:spotify-devices"),
  spotifyPlayback: (action, deviceId) => ipcRenderer.invoke("qbit:spotify-playback", String(action || ""), deviceId ? String(deviceId) : undefined),
  authStorageRemove: key => ipcRenderer.invoke("qbit:auth-storage-remove", String(key)),
  onUpdateState: callback => {
    if (typeof callback !== "function") return;
    ipcRenderer.on("qbit:update-state", (_event, state) => callback(state));
    ipcRenderer.invoke("qbit:update-state-get").then(callback).catch(error => console.warn("[QBIT updater] No se pudo recuperar el estado:", error?.message || error));
  },
  onPetMessage: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:pet-message", (_event, message) => callback(message)); },
  sendPetReply: message => ipcRenderer.send("qbit:pet-reply", String(message).slice(0, 2000)),
  getPetSettings: () => ipcRenderer.invoke("qbit:pet-settings-get"),
  setPetSettings: settings => ipcRenderer.invoke("qbit:pet-settings-set", settings),
  resetPetPosition: () => ipcRenderer.invoke("qbit:pet-position-reset")
}));
contextBridge.exposeInMainWorld("qbitCursor", Object.freeze({
  onState: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:pet-cursor-state", (_event, state) => callback(state)); }
}));
contextBridge.exposeInMainWorld("qbitPet", Object.freeze({
  getSystemSpeechVoices: () => ipcRenderer.invoke("qbit:tts-voices"),
  speakSystemVoice: (text, voiceId) => ipcRenderer.invoke("qbit:tts-speak", String(text).slice(0, 3500), String(voiceId)),
  stopSystemVoice: () => ipcRenderer.invoke("qbit:tts-stop"),
  resizePet: expanded => ipcRenderer.invoke("qbit:pet-resize", Boolean(expanded)),
  getPosition: () => ipcRenderer.invoke("qbit:pet-position"),
  moveTo: (x, y) => ipcRenderer.invoke("qbit:pet-move", Number(x), Number(y)),
  showMainWindow: () => ipcRenderer.invoke("qbit:pet-show-main"),
  sendMessage: message => ipcRenderer.invoke("qbit:pet-send-message", String(message).slice(0, 12000)),
  observeScreen: () => ipcRenderer.invoke("qbit:pet-observe-screen"),
  onPetReply: callback => { if (typeof callback === "function") ipcRenderer.on("qbit:pet-reply", (_event, message) => callback(message)); },
  hidePet: () => ipcRenderer.invoke("qbit:pet-hide"),
  onPetToggle: callback => {
    if (typeof callback !== "function") return;
    const listener = () => callback();
    ipcRenderer.on("qbit:pet-toggle", listener);
    petListeners.set(callback, ["qbit:pet-toggle", listener]);
  },
  getSettings: () => ipcRenderer.invoke("qbit:pet-settings-get"),
  onPetSettings: callback => {
    if (typeof callback !== "function") return;
    const listener = (_event, settings) => callback(settings);
    ipcRenderer.on("qbit:pet-settings", listener);
    petListeners.set(callback, ["qbit:pet-settings", listener]);
  },
  onPetState: callback => {
    if (typeof callback !== "function") return;
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("qbit:pet-state", listener);
    petListeners.set(callback, ["qbit:pet-state", listener]);
  },
  removeListener: callback => {
    const item = petListeners.get(callback);
    if (item) {
      ipcRenderer.removeListener(item[0], item[1]);
      petListeners.delete(callback);
    }
  }
}));

contextBridge.exposeInMainWorld("qbitBrowser", Object.freeze({
  navigate: url => ipcRenderer.invoke("qbit:browser-navigate", String(url || "")),
  back: () => ipcRenderer.invoke("qbit:browser-back"),
  forward: () => ipcRenderer.invoke("qbit:browser-forward"),
  reload: () => ipcRenderer.invoke("qbit:browser-reload"),
  stop: () => ipcRenderer.invoke("qbit:browser-stop"),
  find: (text, forward=true, findNext=false) => ipcRenderer.invoke("qbit:browser-find", {text:String(text||""),forward,findNext}),
  clearFind: () => ipcRenderer.invoke("qbit:browser-find-clear"),
  newTab: url => ipcRenderer.invoke("qbit:browser-action", {action:"new_tab",url}),
  reopenTab: () => ipcRenderer.invoke("qbit:browser-reopen-tab"),
  selectTab: id => ipcRenderer.invoke("qbit:browser-select-tab", String(id)),
  closeTab: id => ipcRenderer.invoke("qbit:browser-close-tab", String(id)),
  setBounds: bounds => ipcRenderer.send("qbit:browser-bounds", bounds || {}),
  onState: callback => { if(typeof callback==="function") ipcRenderer.on("qbit:browser-state", (_e,state)=>callback(state)); }
}));