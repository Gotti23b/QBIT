const DESKTOP_CONNECTOR_URL = "ws://127.0.0.1:17614/qbit-extension";
const QBIT_WEB_URLS = ["https://gotti23b.github.io/QBIT/*", "https://qbit.uno/*", "https://www.qbit.uno/*"];
const QBIT_WEB_ORIGINS = ["https://gotti23b.github.io", "https://qbit.uno", "https://www.qbit.uno"];
const PROVIDERS = {
  chatgpt: ["https://chatgpt.com/*", "https://chat.openai.com/*"],
  arena: ["https://arena.ai/*"],
  gemini: ["https://gemini.google.com/*"],
  claude: ["https://claude.ai/*"],
  deepseek: ["https://chat.deepseek.com/*"],
  qwen: ["https://chat.qwen.ai/*"],
  meta: ["https://www.meta.ai/*", "https://meta.ai/*"]
};
let socket = null;
let retryDelay = 1000;
let manuallyDisconnected = false;
const waiting = new Map();
const activeProviders = new Map();
const providerHosts = {
  chatgpt: ["chatgpt.com", "chat.openai.com"],
  arena: ["arena.ai"],
  gemini: ["gemini.google.com"],
  claude: ["claude.ai"],
  deepseek: ["chat.deepseek.com"],
  qwen: ["chat.qwen.ai"],
  meta: ["meta.ai", "www.meta.ai"]
};

function providerMatchesUrl(provider, url) {
  try {
    const host = new URL(url).hostname;
    return (providerHosts[provider] || []).some(domain => host === domain || host.endsWith("." + domain));
  } catch { return false; }
}
function getActiveProviders() {
  return [...activeProviders.values()].map(item => ({ provider: item.provider, tabId: item.tabId, title: item.title || "", url: item.url }));
}
async function broadcastProvidersStatus() {
  const tabs = await chrome.tabs.query({ url: QBIT_WEB_URLS });
  const providers = getActiveProviders();
  for (const tab of tabs) if (Number.isInteger(tab.id)) {
    chrome.tabs.sendMessage(tab.id, { type: "QBIT_PROVIDERS_STATUS_CHANGED", providers }).catch(() => {});
  }
}
function removeProviderTab(tabId) {
  if (activeProviders.delete(tabId)) broadcastProvidersStatus();
}

async function broadcastDesktopStatus() {
  const tabs = await chrome.tabs.query({ url: QBIT_WEB_URLS });
  for (const tab of tabs) if (tab.id) chrome.tabs.sendMessage(tab.id, { type: "QBIT_DESKTOP_STATUS_CHANGED", connected: !!socket && socket.readyState === WebSocket.OPEN }).catch(() => {});
}

function connectDesktop() {
  if (manuallyDisconnected) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  try { socket = new WebSocket(DESKTOP_CONNECTOR_URL); }
  catch (error) { console.warn("[QBIT Extension] No se pudo abrir QBIT Desktop:", error); scheduleReconnect(); return; }
  socket.onopen = () => {
    retryDelay = 1000;
    socket.send(JSON.stringify({ type: "hello", role: "qbit-extension", extension: chrome.runtime.id, version: chrome.runtime.getManifest().version }));
    console.info("[QBIT Extension] Conectada a QBIT Desktop.");
    broadcastDesktopStatus();
  };
  socket.onmessage = event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if ((message.type === "result" || message.type === "web_artifact_result") && waiting.has(message.id)) {
      const pending = waiting.get(message.id);
      waiting.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve(message);
      return;
    }
    if (message.type === "reload_extension") {
      const target = String(message.version || "");
      chrome.storage.local.get({ reloadedFor: "" }, ({ reloadedFor }) => {
        // Solo una vez por versión: si Chrome tiene cargada otra carpeta, no entramos en un bucle.
        if (reloadedFor === target) { console.warn("[QBIT] QBIT trae la extensión " + target + " pero Chrome carga otra carpeta. Cargá la carpeta browser-extension de QBIT."); return; }
        chrome.storage.local.set({ reloadedFor: target }, () => { console.log("[QBIT] Recargando la extensión para usar la versión " + target); chrome.runtime.reload(); });
      });
      return;
    }
    if (message.type === "dispatch_ai") {
      console.log("[QBIT] Pedido recibido de QBIT:", message.id);
      chrome.storage.local.get({ provider: "auto" }, settings => {
        const selected = settings.provider && settings.provider !== "auto" ? String(settings.provider).toLowerCase() : (message.provider || "auto");
        runAI(message.message, selected)
          .then(result => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ type: "ai_result", id: message.id, ok: true, answer: result.answer, provider: result.provider })))
          .catch(error => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ type: "ai_result", id: message.id, ok: false, error: error?.message || String(error) })));
      });
    }
  };
  socket.onclose = () => { socket = null; rejectWaiting("QBIT Desktop se desconectó."); broadcastDesktopStatus(); scheduleReconnect(); };
  socket.onerror = () => { try { socket?.close(); } catch {} };
}

function scheduleReconnect() {
  const delay = retryDelay;
  retryDelay = Math.min(Math.round(retryDelay * 1.7), 10000);
  setTimeout(connectDesktop, delay);
}

function rejectWaiting(error) {
  for (const [id, pending] of waiting) {
    clearTimeout(pending.timer);
    pending.reject(new Error(error));
    waiting.delete(id);
  }
}

async function sendPromptToTab(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (error) {
    const reason = String(error?.message || error);
    if (!/receiving end does not exist|could not establish connection|no receiver/i.test(reason)) throw error;

    // La pestaña puede estar abierta desde antes de instalar/recargar la extensión.
    // Inyectamos el receptor bajo demanda y volvemos a intentar el envío.
    await chrome.scripting.executeScript({ target: { tabId }, files: ["ai-provider.js"] });
    await new Promise(resolve => setTimeout(resolve, 250));
    return await chrome.tabs.sendMessage(tabId, payload);
  }
}

async function runAI(message, requestedProvider) {
  const providerKey = String(requestedProvider || "auto").toLowerCase();
  const urlPatterns = providerKey === "auto" ? Object.values(PROVIDERS).flat() : PROVIDERS[providerKey];
  if (!urlPatterns) throw new Error("No reconozco ese proveedor de IA.");

  const tabs = await chrome.tabs.query({ url: urlPatterns });
  if (!tabs.length) throw new Error("Abrí una pestaña de ChatGPT, Arena.ai, Gemini, Claude, DeepSeek, Qwen o Meta AI.");

  const tab = tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  if (!Number.isInteger(tab.id)) throw new Error("No pude identificar la pestaña de IA.");

  // No activamos la pestaña ni enfocamos Chrome. Evitamos que Chrome la descarte
  // automáticamente mientras QBIT está esperando la respuesta.
  const initialTab = await chrome.tabs.get(tab.id);
  if (initialTab.discarded) {
    throw new Error("Chrome descargó la pestaña de IA de la memoria. Abrila una vez y volvé a intentar; QBIT no la va a traer al frente.");
  }
  if (initialTab.frozen) {
    throw new Error("Chrome congeló la pestaña de IA. Una pestaña congelada no puede ejecutar eventos ni scripts; activala manualmente una vez y volvé a probar.");
  }

  const restoreAutoDiscardable = initialTab.autoDiscardable !== false;
  if (restoreAutoDiscardable) {
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
  }

  try {
    for (let i = 0; i < 40; i++) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current) throw new Error("La pestaña de IA se cerró durante la consulta.");
      if (current.discarded) throw new Error("Chrome descargó la pestaña de IA durante la consulta. Abrila una vez y volvé a intentar.");
      if (current.frozen) throw new Error("Chrome congeló la pestaña de IA durante la consulta. Activala manualmente una vez y volvé a intentar.");
      if (current.status === "complete") break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    const result = await sendPromptToTab(tab.id, {
      type: "QBIT_AI_PROMPT",
      message: String(message || "").slice(0, 12000)
    });

    console.log("[QBIT] Resultado de la pestaña de IA en segundo plano:", result);
    if (!result?.ok) throw new Error(result?.error || "La IA no devolvió una respuesta.");
    return result;
  } finally {
    // Devolvemos la preferencia de Chrome al valor que tenía antes de la consulta.
    if (restoreAutoDiscardable) {
      chrome.tabs.update(tab.id, { autoDiscardable: true }).catch(() => {});
    }
  }
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "PROVIDER_DETECTED") {
    const provider = String(message.provider || "").toLowerCase();
    const tabId = sender?.tab?.id;
    const url = sender?.url || sender?.tab?.url || "";
    if (!Number.isInteger(tabId) || !providerHosts[provider] || !providerMatchesUrl(provider, url)) {
      sendResponse({ ok: false, error: "Proveedor u origen no válido." });
      return false;
    }
    activeProviders.set(tabId, { provider, tabId, url, title: sender.tab.title || "", lastSeen: Date.now() });
    broadcastProvidersStatus();
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "QBIT_PROVIDERS_STATUS") {
    if (!QBIT_WEB_ORIGINS.includes(sender?.origin) || !Number.isInteger(sender?.tab?.id)) {
      sendResponse({ providers: [] });
      return false;
    }
    sendResponse({ providers: getActiveProviders() });
    return false;
  }
  if (message?.type === "QBIT_CONNECTOR_CONTROL") {
    if (message.action === "connect") { manuallyDisconnected = false; connectDesktop(); sendResponse({ ok: true }); }
    else if (message.action === "disconnect") {
      manuallyDisconnected = true;
      if (socket) { const old = socket; socket = null; old.close(); }
      rejectWaiting("Desconectado desde QBIT Extension.");
      broadcastDesktopStatus();
      sendResponse({ ok: true });
    } else if (message.action === "status") sendResponse({ connected: !!socket && socket.readyState === WebSocket.OPEN });
    return false;
  }
  if (message?.type === "QBIT_DESKTOP_CONTROL_STATUS") {
    if(!QBIT_WEB_ORIGINS.includes(sender?.origin)||!sender?.tab?.id){sendResponse({enabled:false,connected:!!socket&&socket.readyState===WebSocket.OPEN});return false;}
    chrome.storage.local.get({qbitDesktopControlEnabled:false},s=>sendResponse({enabled:!!s.qbitDesktopControlEnabled,connected:!!socket&&socket.readyState===WebSocket.OPEN}));return true;
  }
  if (message?.type === "QBIT_DESKTOP_CONTROL_SET") {
    if(!QBIT_WEB_ORIGINS.includes(sender?.origin)||!sender?.tab?.id){sendResponse({ok:false,error:"Origen de QBIT no autorizado."});return false;}
    chrome.storage.local.set({qbitDesktopControlEnabled:!!message.enabled},()=>sendResponse({ok:true,enabled:!!message.enabled,connected:!!socket&&socket.readyState===WebSocket.OPEN}));return true;
  }
  if (message?.type === "QBIT_WEB_AI_PROMPT") {
    if(!QBIT_WEB_ORIGINS.includes(sender?.origin)||!sender?.tab?.id){sendResponse({ok:false,error:"Origen de QBIT no autorizado."});return false;}
    chrome.storage.local.get({qbitDesktopControlEnabled:false,provider:"auto"},settings=>{
      const userMessage=String(message.message||"").slice(0,12000);
      const guide=settings.qbitDesktopControlEnabled ? "[Instrucciones de QBIT]\nSos QBIT, un asistente conectado a QBIT Desktop para Windows. Respondé en español.\nSi el usuario pide una acción en su PC, agregá al final un único bloque de código qbit con JSON, por ejemplo:\n\`\`\`qbit\n{\"artifact\":\"volume\",\"args\":{\"action\":\"up\"}}\n\`\`\`\nArtifacts disponibles: open_anything {\"query\":\"nombre\"}; system_info {}; volume {\"action\":\"up|down|mute\"} o {\"action\":\"set\",\"level\":0-100}; web_search {\"query\":\"texto\"}; time_date {}; automation {}; open_settings {\"page\":\"system|display|sound|network|wifi|bluetooth|apps|personalization|updates|storage|notifications|privacy\"}; lock_pc {}; battery_info {}; network_info {}; display_info {}; brightness_info {}; brightness_set {\"level\":0-100}; brightness_up {}; brightness_down {}; media_control {\"action\":\"play_pause|next|previous|stop\"}; create_folder {\"base\":\"documentos|descargas|escritorio\",\"path\":\"Carpeta nueva\"}; create_file {\"base\":\"documentos|descargas|escritorio\",\"path\":\"nota.txt\",\"content\":\"texto\"}; search_files {\"query\":\"nombre\"}; clipboard_write {\"text\":\"texto\"}; empty_recycle_bin {}; get_processes {}; cpu_usage {}; ram_usage {}; disk_usage {}; toggle_night_light {}; toggle_wifi {\"action\":\"on|off\"}; minimize_all {}; restore_all {}; focus_app {\"query\":\"aplicación\"}; close_window {\"query\":\"aplicación\"}; open_file_location {\"query\":\"archivo\"}; get_file_info {\"query\":\"archivo\"}; zip_files {\"query\":\"archivo\"}; unzip_file {\"query\":\"archivo ZIP\"}; read_text_file {\"query\":\"archivo de texto\"}; show_notification {\"title\":\"Título\",\"message\":\"Texto\"}; set_timer {\"seconds\":60,\"label\":\"Temporizador\"}; cancel_timer {\"id\":\"default\"}; open_calculator {}; open_notepad {}; open_task_manager {}; volume_info {}; volume_set {\"level\":0-100}; audio_mute {}. manage_files: acciones organize, sort_desktop, classify_downloads, duplicates, rename_batch, cleanup, largest, storage, create_structure, smart_move, recover, compare, forgotten, backup, organize_photos, suspicious y batch; argumentos base, folder, query, prefix, suffix, days, folders, fileA, fileB, destinationBase, destinationFolder y operation=copy|move para batch.\nUsá el bloque solo cuando el usuario haya pedido una acción concreta. Nunca inventes que una acción se ejecutó.\n\nMensaje del usuario:\n" : "";
      const selected=settings.provider&&settings.provider!=="auto"?String(settings.provider).toLowerCase():"auto";
      runAI(guide+userMessage,selected).then(sendResponse,error=>sendResponse({ok:false,error:error?.message||String(error)}));
    });return true;
  }
  if (message?.type === "QBIT_DESKTOP_ARTIFACT") {
    if(!QBIT_WEB_ORIGINS.includes(sender?.origin)||!sender?.tab?.id){sendResponse({ok:false,error:"Origen de QBIT no autorizado."});return false;}
    chrome.storage.local.get({qbitDesktopControlEnabled:false},s=>{
      if(!s.qbitDesktopControlEnabled){sendResponse({ok:false,error:"Activá Control PC en QBIT Web para ejecutar Artifacts."});return;}
      if(!socket||socket.readyState!==WebSocket.OPEN){sendResponse({ok:false,error:"QBIT Desktop no está conectado. Abrí QBIT Desktop y verificá la extensión."});return;}
      const id=crypto.randomUUID();const timer=setTimeout(()=>{waiting.delete(id);sendResponse({ok:false,error:"QBIT Desktop tardó demasiado en responder."});},125000);
      waiting.set(id,{resolve:r=>sendResponse({ok:!!r.ok,result:String(r.result||""),error:r.error||""}),reject:e=>sendResponse({ok:false,error:e?.message||String(e)}),timer});
      try{socket.send(JSON.stringify({type:"web_artifact_request",id,call:message.call}));}catch(error){clearTimeout(timer);waiting.delete(id);sendResponse({ok:false,error:error?.message||String(error)});}
    });return true;
  }
});

connectDesktop();
chrome.runtime.onStartup.addListener(connectDesktop);
setInterval(() => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" })); else connectDesktop(); }, 20000);


chrome.tabs.onRemoved.addListener(tabId => removeProviderTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Una navegación invalida el proveedor anterior; el content script nuevo volverá a registrarse.
  if (changeInfo.url || changeInfo.status === "loading") removeProviderTab(tabId);
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  removeProviderTab(removedTabId);
  chrome.tabs.get(addedTabId).then(tab => {
    const provider = Object.keys(providerHosts).find(key => providerMatchesUrl(key, tab.url || ""));
    if (provider) activeProviders.set(addedTabId, { provider, tabId: addedTabId, url: tab.url || "", title: tab.title || "", lastSeen: Date.now() });
    broadcastProvidersStatus();
  }).catch(() => {});
});
