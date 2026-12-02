const { app, BrowserWindow, WebContentsView, ipcMain, shell, Tray, Menu, nativeImage, screen, dialog, clipboard, Notification, desktopCapturer, session, safeStorage, protocol, webContents } = require("electron");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const http = require("node:http");
const crypto = require("node:crypto");
const { parseWebStoreExtensionId, downloadWebStoreExtension } = require("./chrome-webstore.cjs");
const { createFileOperations } = require("./file-operations.cjs");
const { createSpotifyIntegration } = require("./spotify.cjs");
const WebSocket = require("ws");
let autoUpdater = null;
try { ({ autoUpdater } = require("electron-updater")); } catch { autoUpdater = null; }

// Declarar el esquema antes de app.whenReady() permite que Chromium lo trate como seguro.
protocol.registerSchemesAsPrivileged([{ scheme: "qbit", privileges: { standard: true, secure: true } }]);

let mainWindow;
let qbitBrowserWindow=null,qbitBrowserView=null,qbitBrowserReady=false,qbitBrowserAiSource=null;
let qbitBrowserPrivatePartition=null,qbitBrowserDownloadSeq=0;
const qbitBrowserDownloadSessions=new Set();
const qbitBrowserDownloads=[];
const qbitBrowserAiPending=new Map();
const qbitBrowserConfiguredSessions=new Set();
const qbitBrowserPermissionsByPartition=new Map();
const qbitBrowserActiveCaptures=new Set();
let qbitBrowserDisplayPickerBusy=false;
let petWindow;
let petCursorWindow = null;
let petCursorHideTimer = null;
let tray;
let isQuitting = false;
const backgroundLaunch = process.argv.includes("--qbit-background");
let connectorServer=null,connectorSocket=null,webBridgeSocket=null;
const connectorPending=new Map();
const webArtifactPending=new Map();
let petExpanded = false;
let petOcrWorkerPromise = null;
const DEFAULT_PET_SETTINGS = Object.freeze({ visible: true, size: "normal", animations: true });
let petSettings = { ...DEFAULT_PET_SETTINGS };
function petSettingsPath() { return path.join(app.getPath("userData"), "pet-settings.json"); }
function loadPetSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(petSettingsPath(), "utf8"));
    petSettings = { visible: s.visible !== false, size: ["small", "normal", "large"].includes(s.size) ? s.size : "normal", animations: s.animations !== false };
  } catch { petSettings = { ...DEFAULT_PET_SETTINGS }; }
}
function savePetSettings() {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  fs.writeFileSync(petSettingsPath(), JSON.stringify(petSettings, null, 2), "utf8");
}
function petScale() { return petSettings.size === "small" ? 0.8 : petSettings.size === "large" ? 1.2 : 1; }
function sendPetSettings() {
  if (petWindow && !petWindow.isDestroyed() && !petWindow.webContents.isLoading()) petWindow.webContents.send("qbit:pet-settings", { ...petSettings });
}


function connectorConnected(){return !!connectorSocket&&connectorSocket.readyState===WebSocket.OPEN;}
function webBridgeConnected(){return !!webBridgeSocket&&webBridgeSocket.readyState===WebSocket.OPEN;}
function notifyConnectorState(){
  if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send("qbit:connector-state",{running:!!connectorServer,connected:connectorConnected(),webBridgeConnected:webBridgeConnected()});
}
function bundledExtensionVersion(){
  const dir=app.isPackaged?path.join(process.resourcesPath,"browser-extension"):path.join(getAppRoot(),"browser-extension");
  try{return JSON.parse(fs.readFileSync(path.join(dir,"manifest.json"),"utf8")).version||null;}catch{return null;}
}
function bundledWebExtensionVersion(){
  const dir=app.isPackaged?path.join(process.resourcesPath,"extension"):path.join(getAppRoot(),"extension");
  try{return JSON.parse(fs.readFileSync(path.join(dir,"manifest.json"),"utf8")).version||null;}catch{return null;}
}
function startConnectorServer(){
  if(connectorServer)return Promise.resolve({ok:true,message:"El conector ya está iniciado."});
  return new Promise((resolve,reject)=>{
    const server=new WebSocket.Server({host:"127.0.0.1",port:17614,path:"/qbit-console",maxPayload:65536});
    connectorServer=server;
    server.once("listening",()=>{notifyConnectorState();resolve({ok:true,message:"Puente local iniciado. Las dos extensiones pueden conectarse en paralelo."});});
    server.once("error",err=>{
      connectorServer=null;
      reject(new Error(err.code==="EADDRINUSE"?"El puerto 17614 ya está ocupado. Cerrá la consola independiente de QBIT o la otra instancia de QBIT.":err.message));
    });
    server.on("connection",(socket,request)=>{
      if(!/^chrome-extension:\/\/[a-p]{32}$/.test(String(request.headers.origin||""))){socket.close(1008,"Origen no permitido");return;}
      socket.qbitRole=null;
      socket.on("message",raw=>{
        let msg;
        try{msg=JSON.parse(String(raw));}catch{return;}
        if(msg.type==="hello"){
          const role=msg.role==="desktop-ai"?"desktop-ai":msg.role==="web-bridge"?"web-bridge":!msg.role?"web-bridge":null;
          if(!role){socket.close(1008,"Rol de extensión no reconocido");return;}
          const current=role==="desktop-ai"?connectorSocket:webBridgeSocket;
          if(current&&current!==socket&&current.readyState===WebSocket.OPEN)current.close(1000,"Se conectó una versión más reciente de QBIT Extension");
          socket.qbitRole=role;
          if(role==="desktop-ai")connectorSocket=socket;else webBridgeSocket=socket;
          socket.send(JSON.stringify({type:"hello_ack",role}));
          const bundled=role==="desktop-ai"?bundledExtensionVersion():bundledWebExtensionVersion();
          if(bundled&&msg.version&&isNewerVersion(bundled,String(msg.version)))socket.send(JSON.stringify({type:"reload_extension",version:bundled}));
          notifyConnectorState();
          return;
        }
        if(msg.type==="ai_result"&&socket.qbitRole==="desktop-ai"&&typeof msg.id==="string"){
          const pending=connectorPending.get(msg.id);
          if(!pending)return;
          clearTimeout(pending.timer);
          connectorPending.delete(msg.id);
          msg.ok&&typeof msg.answer==="string"?pending.resolve({answer:msg.answer,provider:String(msg.provider||"IA del navegador")}):pending.reject(new Error(String(msg.error||"La IA no pudo responder.")));
          return;
        }
        if(msg.type==="web_artifact_request"&&socket.qbitRole==="web-bridge"&&typeof msg.id==="string"&&msg.call&&typeof msg.call==="object"){
          if(!mainWindow||mainWindow.isDestroyed()||mainWindow.webContents.isLoading()){
            socket.send(JSON.stringify({type:"web_artifact_result",id:msg.id,ok:false,error:"QBIT Desktop todavía no está listo."}));
            return;
          }
          const id=msg.id;
          const timer=setTimeout(()=>{
            const pending=webArtifactPending.get(id);
            if(!pending)return;
            webArtifactPending.delete(id);
            try{if(pending.socket.readyState===WebSocket.OPEN)pending.socket.send(JSON.stringify({type:"web_artifact_result",id,ok:false,error:"QBIT no recibió la confirmación de la acción."}));}catch{}
          },120000);
          webArtifactPending.set(id,{socket,timer});
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send("qbit:web-artifact-request",{id,call:msg.call});
        }
      });
      socket.on("close",()=>{
        if(connectorSocket===socket){
          connectorSocket=null;
          for(const [id,p] of connectorPending){clearTimeout(p.timer);p.reject(new Error("La extensión de IA se desconectó."));connectorPending.delete(id);}
        }
        if(webBridgeSocket===socket)webBridgeSocket=null;
        for(const [id,p] of webArtifactPending){
          if(p.socket===socket){clearTimeout(p.timer);webArtifactPending.delete(id);}
        }
        notifyConnectorState();
      });
      socket.on("error",()=>{});
    });
  });
}
function stopConnectorServer(){
  for(const [id,p] of connectorPending){clearTimeout(p.timer);p.reject(new Error("El conector se desconectó."));connectorPending.delete(id);}
  for(const [id,p] of webArtifactPending){clearTimeout(p.timer);webArtifactPending.delete(id);}
  for(const socket of [connectorSocket,webBridgeSocket]){
    if(socket){try{socket.close(1000,"Desconectado desde QBIT");}catch{}}
  }
  connectorSocket=null;
  webBridgeSocket=null;
  if(connectorServer){try{connectorServer.close();}catch{}connectorServer=null;}
  notifyConnectorState();
  return {ok:true};
}
// ── Actualizaciones ─────────────────────────────────────────────────────────
// QBIT baja la versión nueva en segundo plano y pregunta: reiniciar ahora o seguir
// en esta versión. Nunca se instala sola: si elegís seguir, te vuelve a preguntar
// la próxima vez que abras QBIT.
function isNewerVersion(a, b) {
  const pa = String(a).split(".").map(n => parseInt(n, 10) || 0), pb = String(b).split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false; }
  return false;
}
let updateState = { status: "idle", version: null, message: "" };
let updatePromptOpen = false;
function writeUpdaterLog(error, context = "Actualizador") {
  const detail = error instanceof Error ? (error.stack || error.message) : String(error ?? "Error desconocido");
  try {
    const dir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "updater.log"), "[" + new Date().toISOString() + "] " + context + ": " + detail + "\n\n", "utf8");
  } catch (logError) { console.warn("[QBIT updater] No se pudo guardar el registro:", logError?.message || logError); }
}
function reportUpdateError(error, context = "actualización") {
  writeUpdaterLog(error, context);
  const message = error?.message || String(error || "Error desconocido");
  const code = error?.code ? " (" + error.code + ")" : "";
  sendUpdateState({ status: "error", message: "Error al actualizar QBIT: " + message + code, detail: context });
}
function sendUpdateState(patch) {
  updateState = { ...updateState, ...patch, current: app.getVersion() };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("qbit:update-state", updateState);
}
async function askToRestart(info) {
  if (updatePromptOpen) return;
  updatePromptOpen = true;
  try {
    const { response } = await dialog.showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
      type: "info",
      title: "Actualización de QBIT",
      message: "Hay una versión nueva de QBIT: " + info.version,
      detail: "Ya está descargada. Podés reiniciar ahora para actualizar o seguir usando esta versión (" + app.getVersion() + ") y actualizar más tarde.",
      buttons: ["Reiniciar y actualizar", "Seguir en la versión " + app.getVersion()],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (response === 0) {
      isQuitting = true;
      stopConnectorServer();
      setImmediate(() => autoUpdater.quitAndInstall(false, true));
    }
  } finally { updatePromptOpen = false; }
}
function setupAutoUpdater() {
  if (!autoUpdater || !app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on("checking-for-update", () => sendUpdateState({ status: "checking", message: "Buscando actualizaciones…" }));
  autoUpdater.on("update-available", info => sendUpdateState({ status: "downloading", version: info.version, message: "Descargando la versión " + info.version + "…" }));
  autoUpdater.on("update-not-available", () => sendUpdateState({ status: "latest", version: null, message: "Tenés la última versión (" + app.getVersion() + ")." }));
  autoUpdater.on("download-progress", p => sendUpdateState({ status: "downloading", message: "Descargando actualización… " + Math.round(p.percent || 0) + "%" }));
  autoUpdater.on("update-downloaded", info => { sendUpdateState({ status: "ready", version: info.version, message: "La versión " + info.version + " está lista. Reiniciá cuando quieras." }); askToRestart(info); });
  autoUpdater.on("error", err => reportUpdateError(err, "Evento del actualizador"));
  setTimeout(() => {
    Promise.resolve().then(() => autoUpdater.checkForUpdates()).catch(err => reportUpdateError(err, "Búsqueda automática"));
  }, 5000);
}
ipcMain.handle("qbit:update-state-get", e => {
  if (!mainWindow || e.sender !== mainWindow.webContents) throw new Error("No autorizado.");
  return { ...updateState, current: app.getVersion() };
});
ipcMain.handle("qbit:update-check", async e => {
  if (!mainWindow || e.sender !== mainWindow.webContents) throw new Error("No autorizado.");
  if (!autoUpdater || !app.isPackaged) return { status: "dev", current: app.getVersion(), message: "Estás usando QBIT en modo desarrollo (" + app.getVersion() + "). Las actualizaciones funcionan en la versión instalada." };
  if (updateState.status === "ready") { askToRestart({ version: updateState.version }); return { ...updateState, current: app.getVersion() }; }
  sendUpdateState({ status: "checking", message: "Buscando actualizaciones…" });
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    reportUpdateError(error, "Búsqueda manual");
  }
  return { ...updateState, current: app.getVersion() };
});
// La sesión de Supabase se guarda fuera de la carpeta de instalación para sobrevivir a las actualizaciones NSIS.
const QBIT_AUTH_STORE_PATH = () => path.join(app.getPath("userData"), "qbit-auth-session.dat");
function readQbitAuthStore() {
  try {
    const encrypted = fs.readFileSync(QBIT_AUTH_STORE_PATH());
    if (!safeStorage.isEncryptionAvailable()) throw new Error("El cifrado seguro de Windows no está disponible.");
    return JSON.parse(safeStorage.decryptString(encrypted));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    console.warn("[QBIT Auth] No se pudo leer la sesión persistente:", error.message);
    return {};
  }
}
function writeQbitAuthStore(store) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows no tiene disponible el almacenamiento cifrado.");
  const dir = app.getPath("userData");
  fs.mkdirSync(dir, { recursive: true });
  const temp = QBIT_AUTH_STORE_PATH() + ".tmp";
  fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify(store)));
  fs.renameSync(temp, QBIT_AUTH_STORE_PATH());
}
function isMainAuthStorageSender(sender) {
  return !!mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents;
}
ipcMain.handle("qbit:auth-storage-get", (event, key) => {
  if (!isMainAuthStorageSender(event.sender) || typeof key !== "string" || key.length > 180) throw new Error("No autorizado.");
  const store = readQbitAuthStore();
  return typeof store[key] === "string" ? store[key] : null;
});
ipcMain.handle("qbit:auth-storage-set", (event, key, value) => {
  if (!isMainAuthStorageSender(event.sender) || typeof key !== "string" || key.length > 180 || typeof value !== "string" || value.length > 100000) throw new Error("No autorizado.");
  const store = readQbitAuthStore();
  store[key] = value;
  writeQbitAuthStore(store);
  return true;
});
ipcMain.handle("qbit:auth-storage-remove", (event, key) => {
  if (!isMainAuthStorageSender(event.sender) || typeof key !== "string" || key.length > 180) throw new Error("No autorizado.");
  const store = readQbitAuthStore();
  delete store[key];
  writeQbitAuthStore(store);
  return true;
});
ipcMain.handle("qbit:app-version", () => app.getVersion());
const spotify = createSpotifyIntegration({ app, shell, safeStorage });

ipcMain.handle("qbit:spotify-connect", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.connect();
});
ipcMain.handle("qbit:spotify-disconnect", e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.disconnect();
});
ipcMain.handle("qbit:spotify-status", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.status();
});
ipcMain.handle("qbit:spotify-search", async (e, query, type, limit) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.search(query, type, limit);
});
ipcMain.handle("qbit:spotify-playlists", async (e, limit) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.playlists(limit);
});
ipcMain.handle("qbit:spotify-create-playlist", async (e, name, description, isPublic) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.createPlaylist(name, description, isPublic);
});
ipcMain.handle("qbit:spotify-add-tracks", async (e, playlistId, uris) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.addTracks(playlistId, uris);
});
ipcMain.handle("qbit:spotify-current", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.currentPlayback();
});
ipcMain.handle("qbit:spotify-devices", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.devices();
});
ipcMain.handle("qbit:spotify-playback", async (e, action, deviceId) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.playback(action, deviceId);
});


function getAppRoot() {
  const candidates = [path.join(__dirname, ".."), path.join(__dirname, "..", "..")];
  return candidates.find(candidate => fs.existsSync(path.join(candidate, "index.html"))) || candidates[0];
}

const QBIT_BROWSER_HOME="qbit://home/",QBIT_BROWSER_TOOLBAR_HEIGHT=138,QBIT_BROWSER_PARTITION="persist:qbit-browser";
let qbitBrowserChromeHeight=QBIT_BROWSER_TOOLBAR_HEIGHT;
const QBIT_CLASSROOM_SCOPES=["openid","email","profile","https://www.googleapis.com/auth/classroom.courses.readonly","https://www.googleapis.com/auth/classroom.coursework.me.readonly","https://www.googleapis.com/auth/classroom.student-submissions.me.readonly"];
function qbitGoogleClientId(){try{return String(JSON.parse(fs.readFileSync(path.join(app.getPath("userData"),"google-oauth.json"),"utf8")).clientId||"").trim();}catch{return String(process.env.QBIT_GOOGLE_OAUTH_CLIENT_ID||"").trim();}}
async function qbitClassroomConnect(){
 const clientId=qbitGoogleClientId();if(!clientId.endsWith(".apps.googleusercontent.com"))throw new Error("Falta configurar el Client ID OAuth de tipo Aplicación de escritorio. QBIT busca google-oauth.json en su carpeta de datos, con {\"clientId\":\"TU_CLIENT_ID.apps.googleusercontent.com\"}. No guarda tu contraseña.");
 const verifier=crypto.randomBytes(48).toString("base64url"),challenge=crypto.createHash("sha256").update(verifier).digest("base64url"),state=crypto.randomBytes(24).toString("hex"),server=http.createServer();
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 const redirectUri=`http://127.0.0.1:${server.address().port}/oauth2callback`,auth=new URL("https://accounts.google.com/o/oauth2/v2/auth");
 for(const [key,value] of Object.entries({client_id:clientId,redirect_uri:redirectUri,response_type:"code",scope:QBIT_CLASSROOM_SCOPES.join(" "),state,code_challenge:challenge,code_challenge_method:"S256",access_type:"offline",prompt:"consent"}))auth.searchParams.set(key,value);
 const resultPromise=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{server.close();reject(new Error("Se agotó el tiempo de autorización de Google."));},180000);server.on("request",async(req,res)=>{const u=new URL(req.url||"/",redirectUri);if(u.pathname!=="/oauth2callback"){res.writeHead(404);res.end();return;}if(u.searchParams.get("state")!==state){res.writeHead(400);res.end("Solicitud no válida.");clearTimeout(timer);server.close();reject(new Error("La respuesta OAuth no coincide."));return;}if(u.searchParams.get("error")){const err=u.searchParams.get("error");res.writeHead(400);res.end("Autorización no completada. Volvé a QBIT.");clearTimeout(timer);server.close();reject(new Error("Google no autorizó el acceso: "+err));return;}try{const response=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({code:u.searchParams.get("code")||"",client_id:clientId,redirect_uri:redirectUri,grant_type:"authorization_code",code_verifier:verifier})});const tokens=await response.json();if(!response.ok||!tokens.access_token)throw new Error(tokens.error_description||tokens.error||"Google no devolvió un token.");if(!safeStorage.isEncryptionAvailable())throw new Error("El almacenamiento cifrado de Windows no está disponible.");fs.writeFileSync(path.join(app.getPath("userData"),"classroom-session.dat"),safeStorage.encryptString(JSON.stringify({accessToken:tokens.access_token,refreshToken:tokens.refresh_token||null,expiresAt:Date.now()+(Number(tokens.expires_in)||3600)*1000,scope:tokens.scope||""})));res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end("<meta charset=utf-8><h2>Google Classroom autorizado</h2><p>Ya podés volver a QBIT.</p>");clearTimeout(timer);server.close();resolve({ok:true,scopes:tokens.scope||""});}catch(err){res.writeHead(500);res.end("No se pudo completar la conexión. Volvé a QBIT.");clearTimeout(timer);server.close();reject(err);}});});
 try{await shell.openExternal(auth.toString());}catch(error){server.close();throw error;}return resultPromise;
}
const QBIT_BROWSER_PROVIDERS=new Map([["chatgpt.com","ChatGPT"],["chat.openai.com","ChatGPT"],["gemini.google.com","Gemini"],["claude.ai","Claude"],["chat.deepseek.com","DeepSeek"],["chat.qwen.ai","Qwen"],["arena.ai","Arena"],["meta.ai","Meta AI"],["www.meta.ai","Meta AI"]]);
let qbitBrowserTabs=[],qbitBrowserActiveTabId=null,qbitBrowserNextTabId=1,qbitBrowserRecentlyClosed=[],qbitBrowserPanelView=null,qbitBrowserSidePanelView=null,qbitBrowserSidePanelExtensionId=null;
function qbitBrowserProvider(url){try{const h=new URL(url).hostname.toLowerCase();for(const[d,n]of QBIT_BROWSER_PROVIDERS)if(h===d||h.endsWith("."+d))return n;}catch{}return null;}
function qbitBrowserInitAI(tab){
 if(!tab?.view?.webContents||tab.view.webContents.isDestroyed())return Promise.resolve(false);
 const w=tab.view.webContents,provider=qbitBrowserProvider(w.getURL());
 if(!provider){tab.aiReady=false;return Promise.resolve(false);}
 if(tab.aiReady)return Promise.resolve(true);
 if(tab.aiInitPromise)return tab.aiInitPromise;
 tab.aiInitPromise=(async()=>{
  try{
   if(!qbitBrowserAiSource){
    const extensionDir=app.isPackaged?path.join(process.resourcesPath,"browser-extension"):path.join(getAppRoot(),"browser-extension");
    qbitBrowserAiSource=fs.readFileSync(path.join(extensionDir,"ai-provider.js"),"utf8");
   }
   const expectedUrl=w.getURL();
   if(qbitBrowserProvider(expectedUrl)!==provider)return false;
   await w.executeJavaScript(qbitBrowserAiSource);
   for(let attempt=0;attempt<40;attempt++){
    if(w.isDestroyed()||w.getURL()!==expectedUrl)return false;
    const ready=await w.executeJavaScript("window.__QBIT_AI_PROVIDER_READY__===true").catch(()=>false);
    if(ready){tab.aiReady=true;return true;}
    await new Promise(resolve=>setTimeout(resolve,250));
   }
   console.warn("[QBIT Browser] La integración de IA no confirmó su inicialización para "+provider+".");
   return false;
  }catch(error){
   console.warn("[QBIT Browser] No se pudo inicializar la IA integrada:",error?.message||error);
   return false;
  }finally{tab.aiInitPromise=null;}
 })();
 return tab.aiInitPromise;
}
function qbitBrowserIsCanonicalHomeUrl(raw){
 try{
  const value=String(raw||"").trim();
  if(value!=="qbit://home"&&value!=="qbit://home/")return false;
  const url=new URL(value);
  return url.protocol==="qbit:"&&url.hostname==="home"&&(url.pathname===""||url.pathname==="/")&&!url.search&&!url.hash&&!url.port&&!url.username&&!url.password;
 }catch{return false;}
}
function qbitBrowserIsAllowedNavigationUrl(raw,isMainFrame=true){
 try{
  const url=new URL(String(raw||""));
  if(url.protocol==="qbit:")return !!isMainFrame&&qbitBrowserIsCanonicalHomeUrl(url.href);
  if(url.protocol==="http:"||url.protocol==="https:")return true;
  if(!isMainFrame&&url.protocol==="about:"&&url.href==="about:blank")return true;
  if(!isMainFrame&&url.protocol==="blob:"&&(url.origin.startsWith("http://")||url.origin.startsWith("https://")))return true;
  return false;
 }catch{return false;}
}
function qbitBrowserUrl(raw){
 let v=String(raw||"").trim();
 if(!v)throw new Error("Escribí una dirección o una búsqueda.");
 const quick={"doc.new":"https://docs.new","sheet.new":"https://sheets.new","slide.new":"https://slides.new","meet.new":"https://meet.new"};
 if(quick[v.toLowerCase()])return quick[v.toLowerCase()];
 if(qbitBrowserIsCanonicalHomeUrl(v))return QBIT_BROWSER_HOME;
 if(/^qbit:/i.test(v))throw new Error("La dirección interna de QBIT Browser no es válida.");
 if(/^(https?:\/\/|localhost(?::\d+)?(?:\/|$)|127\.0\.0\.1(?::\d+)?(?:\/|$)|\[[0-9a-f:]+\](?::\d+)?(?:\/|$))/i.test(v)){
  if(!/^[a-z][a-z0-9+.-]*:\/\//i.test(v))v="http://"+v;
 }else if(/^[\w-]+(?:\.[\w-]+)+(?:\:\d+)?(?:[/?#][^\s]*)?$/i.test(v)&&!/[\s]/.test(v)){
  v="https://"+v;
 }else{
  return "https://www.google.com/search?q="+encodeURIComponent(v);
 }
 let url;
 try{url=new URL(v);}catch{return "https://www.google.com/search?q="+encodeURIComponent(v);}
 if(!qbitBrowserIsAllowedNavigationUrl(url.href,true))throw new Error("QBIT Browser solo permite direcciones HTTP y HTTPS, además de su página de inicio interna.");
 return url.href;
}
function qbitBrowserLoad(view,target){
 const destination=qbitBrowserIsCanonicalHomeUrl(target)?QBIT_BROWSER_HOME:String(target||"");
 if(!qbitBrowserIsAllowedNavigationUrl(destination,true))return Promise.reject(new Error("QBIT Browser bloqueó una navegación con un protocolo no permitido."));
 return view.webContents.loadURL(destination);
}
function qbitBrowserGetOrigin(raw){
 try{
  const url=new URL(String(raw||""));
  if(url.protocol!=="http:"&&url.protocol!=="https:")return null;
  return url.origin;
 }catch{return null;}
}
function qbitBrowserGetGrantedSet(partition,origin){
 if(!partition||!origin)return new Set();
 let byOrigin=qbitBrowserPermissionsByPartition.get(partition);
 if(!byOrigin){byOrigin=new Map();qbitBrowserPermissionsByPartition.set(partition,byOrigin);}
 let granted=byOrigin.get(origin);
 if(!granted){granted=new Set();byOrigin.set(origin,granted);}
 return granted;
}
function qbitBrowserPermissionKeys(permission,details={}){
 if(permission==="media"){
  const types=Array.isArray(details.mediaTypes)?details.mediaTypes:[details.mediaType].filter(Boolean);
  return [...new Set(types.map(type=>type==="video"?"camera":type==="audio"?"microphone":null).filter(Boolean))];
 }
 const map={geolocation:"geolocation",notifications:"notifications","clipboard-read":"clipboard-read",midi:"midi",midiSysex:"midiSysex",pointerLock:"pointerLock",fullscreen:"fullscreen"};
 return map[permission]?[map[permission]]:[];
}
function qbitBrowserDescribePermission(key){
 const labels={camera:"la cámara",microphone:"el micrófono",geolocation:"tu ubicación",notifications:"las notificaciones","clipboard-read":"leer el portapapeles",midi:"dispositivos MIDI",midiSysex:"acceso MIDI avanzado",pointerLock:"bloquear el puntero",fullscreen:"usar pantalla completa"};
 return labels[key]||null;
}
function qbitBrowserIsLiveTabWebContents(webContents){
 return !!webContents&&!webContents.isDestroyed()&&qbitBrowserTabs.some(tab=>tab?.view?.webContents===webContents);
}
function qbitBrowserPermissionDialog(origin,key){
 const label=qbitBrowserDescribePermission(key);
 if(!label)return Promise.resolve(false);
 const parent=qbitBrowserWindow&&!qbitBrowserWindow.isDestroyed()&&qbitBrowserWindow.isVisible()?qbitBrowserWindow:undefined;
 const options={type:"question",title:"Permiso de sitio — QBIT Browser",message:"¿Querés permitir que este sitio use "+label+"?",detail:"Sitio: "+origin+"\nPodés bloquear el permiso. QBIT no lo concede automáticamente.",buttons:["Permitir","Bloquear"],defaultId:1,cancelId:1,noLink:true};
 return (parent?dialog.showMessageBox(parent,options):dialog.showMessageBox(options)).then(result=>result.response===0).catch(()=>false);
}
async function qbitBrowserRequestSitePermissions(partition,origin,keys){
 const granted=qbitBrowserGetGrantedSet(partition,origin);
 for(const key of keys){
  if(granted.has(key))continue;
  if(granted.has("denied:"+key))return false;
  const allowed=await qbitBrowserPermissionDialog(origin,key);
  granted.add((allowed?"":"denied:")+key);
  if(!allowed)return false;
 }
 return true;
}

function qbitBrowserPublishDownloads(){
 const items=qbitBrowserDownloads.map(({item,...entry})=>({...entry}));
 if(qbitBrowserWindow&&!qbitBrowserWindow.isDestroyed()&&!qbitBrowserWindow.webContents.isDestroyed()){
  try{qbitBrowserWindow.webContents.send("qbit:browser-downloads-state",items);}catch{}
 }
}
function qbitBrowserAttachDownloads(partition){
 if(!partition||qbitBrowserDownloadSessions.has(partition))return;
 const downloadSession=session.fromPartition(partition);
 downloadSession.on("will-download",(_event,item,sourceWebContents)=>{
  const entry={
   id:"download-"+(++qbitBrowserDownloadSeq),
   filename:String(item.getFilename?.()||"Descarga"),
   url:String(item.getURL?.()||""),
   mimeType:String(item.getMimeType?.()||""),
   path:String(item.getSavePath?.()||""),
   state:"progressing",
   receivedBytes:Number(item.getReceivedBytes?.()||0),
   totalBytes:Number(item.getTotalBytes?.()||0),
   startedAt:Date.now(),
   sourceWebContentsId:sourceWebContents?.id||null
  };
  qbitBrowserDownloads.push(entry);
  const update=()=>{
   entry.filename=String(item.getFilename?.()||entry.filename);
   entry.path=String(item.getSavePath?.()||entry.path||"");
   entry.receivedBytes=Number(item.getReceivedBytes?.()||0);
   entry.totalBytes=Number(item.getTotalBytes?.()||0);
   qbitBrowserPublishDownloads();
  };
  item.on("updated",update);
  item.once("done",(_event,state)=>{
   entry.state=String(state||"interrupted");
   entry.path=String(item.getSavePath?.()||entry.path||"");
   entry.receivedBytes=Number(item.getReceivedBytes?.()||entry.receivedBytes||0);
   entry.totalBytes=Number(item.getTotalBytes?.()||entry.totalBytes||0);
   entry.finishedAt=Date.now();
   qbitBrowserPublishDownloads();
  });
  qbitBrowserPublishDownloads();
 });
 qbitBrowserDownloadSessions.add(partition);
}
function qbitBrowserSetupDownloads(){
 qbitBrowserAttachDownloads(QBIT_BROWSER_PARTITION);
}
function qbitBrowserClosePanel(){
 if(!qbitBrowserPanelView)return;
 try{qbitBrowserWindow?.contentView?.removeChildView(qbitBrowserPanelView);}catch{}
 try{if(!qbitBrowserPanelView.webContents.isDestroyed())qbitBrowserPanelView.webContents.close();}catch{}
 qbitBrowserPanelView=null;
}
function qbitBrowserBounds(){
 if(!qbitBrowserWindow||qbitBrowserWindow.isDestroyed())return;
 const bounds=qbitBrowserWindow.getContentBounds();
 const top=Math.max(QBIT_BROWSER_TOOLBAR_HEIGHT,Math.min(420,Number(qbitBrowserChromeHeight)||QBIT_BROWSER_TOOLBAR_HEIGHT));
 const sideWidth=qbitBrowserSidePanelView&&!qbitBrowserSidePanelView.webContents.isDestroyed()?Math.min(420,Math.max(300,Math.floor(bounds.width*.34))):0;
 for(const tab of qbitBrowserTabs){
  if(!tab?.view||tab.view.webContents.isDestroyed())continue;
  const active=tab.id===qbitBrowserActiveTabId;
  tab.view.setBounds(active?{x:0,y:top,width:Math.max(1,bounds.width-sideWidth),height:Math.max(1,bounds.height-top)}:{x:-10000,y:-10000,width:1,height:1});
 }
 if(qbitBrowserSidePanelView&&!qbitBrowserSidePanelView.webContents.isDestroyed())qbitBrowserSidePanelView.setBounds({x:Math.max(0,bounds.width-sideWidth),y:top,width:sideWidth,height:Math.max(1,bounds.height-top)});
 if(qbitBrowserPanelView&&!qbitBrowserPanelView.webContents.isDestroyed())qbitBrowserPanelView.setBounds({x:Math.max(0,bounds.width-430),y:top,width:Math.min(430,Math.max(280,bounds.width)),height:Math.max(1,bounds.height-top)});
}
function qbitBrowserState(){
 const tab=qbitBrowserTabs.find(item=>item.id===qbitBrowserActiveTabId)||null;
 qbitBrowserView=tab?.view||null;
 qbitBrowserReady=!!tab&&!tab.view.webContents.isLoading()&&!tab.view.webContents.isDestroyed();
 qbitBrowserBounds();
 if(!qbitBrowserWindow||qbitBrowserWindow.isDestroyed()||qbitBrowserWindow.webContents.isDestroyed())return null;
 const w=tab?.view?.webContents;
 const url=w&&!w.isDestroyed()?w.getURL():QBIT_BROWSER_HOME;
 let host="";
 try{host=new URL(url).host;}catch{}
 const state={
  id:tab?.id||null,title:w&&!w.isDestroyed()?w.getTitle():"Nueva pestaña",
  url,host,loading:!!w&&!w.isDestroyed()&&w.isLoading(),
  canGoBack:!!w&&!w.isDestroyed()&&w.canGoBack(),
  canGoForward:!!w&&!w.isDestroyed()&&w.canGoForward(),
  secure:/^https:/i.test(url),privateMode:!!tab?.privateMode,
  provider:w&&!w.isDestroyed()?qbitBrowserProvider(url):null,
  aiReady:!!tab?.aiReady,
  tabs:qbitBrowserTabs.map(item=>{
   const page=item.view.webContents,tabUrl=page.isDestroyed()?"":page.getURL();
   return{id:item.id,title:page.isDestroyed()?"Pestaña cerrada":page.getTitle()||"Nueva pestaña",url:tabUrl,active:item.id===qbitBrowserActiveTabId,loading:!page.isDestroyed()&&page.isLoading(),favicon:item.favicon,privateMode:!!item.privateMode,muted:!page.isDestroyed()&&page.isAudioMuted()};
  })
 };
 try{qbitBrowserWindow.webContents.send("qbit:browser-state",state);}catch{}
 return state;
}
function qbitBrowserActivate(id){
 const tab=qbitBrowserTabs.find(item=>item.id===String(id||""));
 if(!tab||tab.view.webContents.isDestroyed())return false;
 qbitBrowserActiveTabId=tab.id;
 qbitBrowserView=tab.view;
 qbitBrowserState();
 try{tab.view.webContents.focus();}catch{}
 return true;
}
function qbitBrowserTab(view){
 return qbitBrowserTabs.find(tab=>tab?.view===view||tab?.view?.webContents===view)||null;
}

function qbitBrowserSetupSession(partition){
 const browserSession=session.fromPartition(partition);
 if(qbitBrowserConfiguredSessions.has(partition))return browserSession;
 browserSession.protocol.handle("qbit",request=>{
  if(!qbitBrowserIsCanonicalHomeUrl(request.url))return new Response("Not found",{status:404,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}});
  return new Response(qbitBrowserHomeHtml(),{status:200,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
 });
 qbitBrowserConfiguredSessions.add(partition);
 browserSession.setPermissionCheckHandler((webContents,permission,requestingOrigin,details={})=>{
  if(webContents&&!qbitBrowserIsLiveTabWebContents(webContents))return false;
  const origin=qbitBrowserGetOrigin(details.securityOrigin||requestingOrigin||details.requestingUrl||webContents?.getURL?.());
  if(!origin||details?.isMainFrame===false)return false;
  const keys=qbitBrowserPermissionKeys(permission,details);
  if(!keys.length)return false;
  const granted=qbitBrowserGetGrantedSet(partition,origin);
  return keys.every(key=>granted.has(key)&&!granted.has("denied:"+key));
 });
 browserSession.setPermissionRequestHandler((webContents,permission,callback,details={})=>{
  let completed=false;
  const finish=allowed=>{if(completed)return;completed=true;try{callback(!!allowed);}catch(error){console.warn("[QBIT Browser] No se pudo responder un permiso:",error?.message||error);}};
  if(!qbitBrowserIsLiveTabWebContents(webContents)||details?.isMainFrame===false){finish(false);return;}
  if(permission==="display-capture"){
   const origin=qbitBrowserGetOrigin(details.securityOrigin||details.requestingUrl||webContents.getURL());
   finish(!!origin&&details.isMainFrame!==false);
   return;
  }
  const origin=qbitBrowserGetOrigin(details.securityOrigin||details.requestingUrl||webContents.getURL());
  const keys=qbitBrowserPermissionKeys(permission,details);
  if(!origin||!keys.length){finish(false);return;}
  qbitBrowserRequestSitePermissions(partition,origin,keys).then(finish).catch(error=>{console.warn("[QBIT Browser] Error al solicitar permiso:",error?.message||error);finish(false);});
 });
 browserSession.setDisplayMediaRequestHandler(async(request,callback)=>{
  let completed=false,ownerId=null,ownsPicker=false,registeredCapture=false;
  const finish=streams=>{
   if(completed)return;
   completed=true;
   if(registeredCapture&&ownerId!==null)qbitBrowserActiveCaptures.delete(ownerId);
   if(ownsPicker)qbitBrowserDisplayPickerBusy=false;
   try{callback(streams||null);}catch(error){console.warn("[QBIT Browser] No se pudo completar la captura:",error?.message||error);}
  };
  try{
   const frame=request?.frame,ownerWebContents=frame?webContents.fromFrame(frame):null,tab=qbitBrowserTabForWebContents(ownerWebContents);
   const requestFrameUrl=frame?.url||"";
   const origin=qbitBrowserGetOrigin(request?.securityOrigin||frame?.origin||frame?.url);
   if(!request?.videoRequested||!request?.userGesture||!frame||frame.isDestroyed()||frame.detached||!ownerWebContents||ownerWebContents.isDestroyed()||!tab||!origin||frame!==frame.top||qbitBrowserGetOrigin(frame.origin||frame.url)!==origin){finish(null);return;}
   ownerId=ownerWebContents.id;
   if(qbitBrowserDisplayPickerBusy||qbitBrowserActiveCaptures.has(ownerId)){ownerId=null;finish(null);return;}
   qbitBrowserDisplayPickerBusy=true;ownsPicker=true;registeredCapture=true;qbitBrowserActiveCaptures.add(ownerId);
   const sources=await desktopCapturer.getSources({types:["screen","window"],thumbnailSize:{width:0,height:0},fetchWindowIcons:true});
   if(completed||ownerWebContents.isDestroyed()||frame.isDestroyed()||frame.detached||frame.url!==requestFrameUrl||!sources.length){finish(null);return;}
   const pageSize=6;let page=0,selected=null;
   while(!selected){
    const start=page*pageSize,visible=sources.slice(start,start+pageSize);
    if(!visible.length){finish(null);return;}
    const buttons=visible.map((source,index)=>(start+index+1)+". "+String(source.name||((source.id||"").startsWith("screen:")?"Pantalla":"Ventana")).slice(0,90));
    const previousIndex=page>0?buttons.length:-1;if(page>0)buttons.push("Anterior");
    const nextIndex=start+pageSize<sources.length?buttons.length:-1;if(nextIndex>=0)buttons.push("Siguiente");
    const cancelIndex=buttons.length;buttons.push("Cancelar");
    const parent=qbitBrowserWindow&&!qbitBrowserWindow.isDestroyed()&&qbitBrowserWindow.isVisible()?qbitBrowserWindow:undefined;
    const options={type:"question",title:"Compartir pantalla — QBIT Browser",message:"Elegí qué pantalla o ventana querés compartir",detail:"Página "+(page+1)+" de "+Math.ceil(sources.length/pageSize)+". Solo se compartirá la fuente que selecciones.",buttons,defaultId:0,cancelId:cancelIndex,noLink:true};
    const result=await (parent?dialog.showMessageBox(parent,options):dialog.showMessageBox(options));
    if(completed||ownerWebContents.isDestroyed()||frame.isDestroyed()||frame.detached||frame.url!==requestFrameUrl){finish(null);return;}
    if(result.response<visible.length){selected=visible[result.response];break;}
    if(result.response===previousIndex){page=Math.max(0,page-1);continue;}
    if(result.response===nextIndex){page++;continue;}
    finish(null);return;
   }
   if(!selected){finish(null);return;}
   let includeAudio=false;
   if(request.audioRequested){
    const canLoopback=process.platform==="win32";
    const buttons=canLoopback?["Compartir sin audio","Incluir audio del sistema","Cancelar captura"]:["Compartir sin audio","Cancelar captura"];
    const parent=qbitBrowserWindow&&!qbitBrowserWindow.isDestroyed()&&qbitBrowserWindow.isVisible()?qbitBrowserWindow:undefined;
    const options={type:"question",title:"Audio del sistema — QBIT Browser",message:"El sitio también solicitó audio.",detail:canLoopback?"El audio del sistema puede incluir sonidos de otras aplicaciones, no solamente del sitio. Elegí expresamente si querés compartirlo.":"En esta plataforma QBIT no ofrece captura de audio del sistema.",buttons,defaultId:0,cancelId:buttons.length-1,noLink:true};
    const result=await (parent?dialog.showMessageBox(parent,options):dialog.showMessageBox(options));
    if(completed||ownerWebContents.isDestroyed()||frame.isDestroyed()||frame.detached||frame.url!==requestFrameUrl){finish(null);return;}
    if(result.response===buttons.length-1){finish(null);return;}
    includeAudio=canLoopback&&result.response===1;
   }
   if(ownerWebContents.isDestroyed()||frame.isDestroyed()||frame.detached||frame.url!==requestFrameUrl||!qbitBrowserTabs.some(item=>item.id===tab.id&&item.view.webContents===ownerWebContents)){finish(null);return;}
   finish(includeAudio?{video:selected,audio:"loopback"}:{video:selected});
  }catch(error){console.warn("[QBIT Browser] No se pudo seleccionar una fuente de captura:",error?.message||error);finish(null);}
 });
 return browserSession;
}
function qbitBrowserTabForWebContents(webContents){
 return qbitBrowserTabs.find(tab=>tab?.view?.webContents===webContents)||null;
}
function qbitBrowserHomeHtml(){
 return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nueva pestaña — QBIT</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(ellipse at 50% 12%,#153d4d 0,#0b1c2b 42%,#07111f 82%);color:#e8f4fa;font:15px Segoe UI,Arial,sans-serif}.page{width:min(1000px,92vw);margin:0 auto;padding:8vh 0 60px}.top{display:flex;align-items:center;justify-content:space-between;color:#9db9c6;font-size:12px;letter-spacing:.08em}.brand{display:flex;align-items:center;gap:10px;font-weight:800;color:#a6f2f5}.mark{display:grid;place-items:center;width:34px;height:34px;border-radius:11px;background:linear-gradient(135deg,#15566a,#123242);font-size:20px;color:#82eaf1;box-shadow:0 8px 30px #36c4d322}.hero{text-align:center;margin:9vh auto 0}.eyebrow{color:#7cdde6;font-weight:700;letter-spacing:.22em;font-size:11px}.q{font-size:clamp(72px,12vw,112px);font-weight:900;line-height:1;color:#80e8ef;text-shadow:0 0 55px #38b9ce55;margin:14px 0}.hero h1{font-size:clamp(22px,4vw,32px);margin:0 0 10px;font-weight:650}.sub{color:#9bb5c2;margin:0 0 30px}.search{display:flex;gap:10px;padding:9px;border:1px solid #345466;background:#091827;border-radius:17px;box-shadow:0 20px 65px #0005;max-width:760px;margin:auto}.search:focus-within{border-color:#5bd5e2;box-shadow:0 0 0 3px #49c6d31b,0 20px 65px #0005}.search input{flex:1;min-width:0;background:transparent;border:0;outline:0;color:#effcff;font:16px Segoe UI;padding:0 14px}.search button{border:0;border-radius:12px;background:linear-gradient(135deg,#168b9a,#176b81);color:white;padding:13px 24px;font-weight:750;cursor:pointer}.section{max-width:850px;margin:52px auto 0}.section-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}.section-head strong{font-size:13px;letter-spacing:.04em}.section-head span{font-size:11px;color:#7794a3}.links{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px}.links a{min-height:76px;display:flex;align-items:center;gap:12px;color:#d8edf4;text-decoration:none;background:#102638;border:1px solid #294758;padding:14px;border-radius:15px;transition:.16s}.links a:hover{transform:translateY(-2px);border-color:#5bd5e2;background:#15374a}.ico{width:37px;height:37px;flex:0 0 37px;border-radius:12px;display:grid;place-items:center;background:#1b3a4a;color:#8ce9ef;font-weight:800;font-size:16px}.links b{display:block;font-size:13px}.links small{display:block;color:#87a5b4;font-size:11px;margin-top:3px}.foot{text-align:center;color:#688797;font-size:11px;margin-top:58px}@media(max-width:600px){.page{padding-top:28px}.hero{margin-top:9vh}.section{margin-top:38px}.links{grid-template-columns:repeat(2,minmax(0,1fr))}.links a{min-width:0;padding:11px}.search button{padding:12px 15px}}
</style></head><body><main class="page"><header class="top"><div class="brand"><div class="mark">Q</div> QBIT BROWSER</div><span id="clock"></span></header><section class="hero"><div class="eyebrow">TU ESPACIO EN INTERNET</div><div class="q">Q</div><h1>¿Qué vamos a explorar?</h1><p class="sub">Buscá en la web o escribí una dirección para empezar</p><form class="search" id="f"><input id="q" autofocus placeholder="Buscar en Google o escribir una URL…" autocomplete="off"><button>Buscar <span>→</span></button></form></section><section class="section"><div class="section-head"><strong>ACCESOS RÁPIDOS</strong><span>Tus sitios favoritos</span></div><nav class="links">
<a href="https://www.google.com/"><div class="ico">G</div><div><b>Google</b><small>Buscador</small></div></a>
<a href="https://www.youtube.com/"><div class="ico">▶</div><div><b>YouTube</b><small>Videos</small></div></a>
<a href="https://chatgpt.com/"><div class="ico">AI</div><div><b>ChatGPT</b><small>Asistente IA</small></div></a>

<a href="https://github.com/"><div class="ico">⌘</div><div><b>GitHub</b><small>Desarrollo</small></div></a>
<a href="https://wikipedia.org/"><div class="ico">W</div><div><b>Wikipedia</b><small>Conocimiento</small></div></a>
<a href="https://drive.google.com/"><div class="ico">▣</div><div><b>Drive</b><small>Archivos</small></div></a>
<a href="https://mail.google.com/"><div class="ico">✉</div><div><b>Gmail</b><small>Correo</small></div></a>
<a href="https://calendar.google.com/"><div class="ico">▦</div><div><b>Calendar</b><small>Agenda</small></div></a>
<a href="https://meet.google.com/"><div class="ico">◉</div><div><b>Meet</b><small>Videollamadas</small></div></a>
<a href="https://maps.google.com/"><div class="ico">⌖</div><div><b>Maps</b><small>Mapas</small></div></a>
<a href="https://keep.google.com/"><div class="ico">▤</div><div><b>Keep</b><small>Notas</small></div></a>
<a href="https://tasks.google.com/"><div class="ico">✓</div><div><b>Tasks</b><small>Tareas</small></div></a>
<a href="https://docs.google.com/document/u/0/"><div class="ico">D</div><div><b>Docs</b><small>Documentos</small></div></a>
<a href="https://sheets.google.com/"><div class="ico">▦</div><div><b>Sheets</b><small>Hojas de cálculo</small></div></a>
<a href="https://slides.google.com/"><div class="ico">▧</div><div><b>Slides</b><small>Presentaciones</small></div></a>
<a href="https://claude.ai/"><div class="ico">C</div><div><b>Claude</b><small>Asistente IA</small></div></a>
</nav></section><footer class="foot">QBIT · Navegá a tu manera</footer></main><script>
const form=document.getElementById("f"),input=document.getElementById("q");form.addEventListener("submit",e=>{e.preventDefault();const q=input.value.trim();if(!q)return;const hasScheme=q.startsWith("http://")||q.startsWith("https://"),isAddress=hasScheme||q.startsWith("localhost")||q.startsWith("127.0.0.1")||(!q.includes(" ")&&q.includes("."));const url=isAddress?(hasScheme?q:"https://"+q):"https://www.google.com/search?q="+encodeURIComponent(q);location.href=url;});function tick(){document.getElementById("clock").textContent=new Intl.DateTimeFormat("es-AR",{weekday:"long",day:"numeric",month:"long",hour:"2-digit",minute:"2-digit"}).format(new Date());}tick();setInterval(tick,30000);
</script></body></html>`;
}

const QBIT_BROWSER_EXTENSION_STORE=()=>path.join(app.getPath("userData"),"browser-extensions.json");
function qbitBrowserReadExtensionStore(){
 try{const value=JSON.parse(fs.readFileSync(QBIT_BROWSER_EXTENSION_STORE(),"utf8"));return Array.isArray(value.paths)?[...new Set(value.paths.filter(x=>typeof x==="string"&&path.isAbsolute(x)))]:[];}catch{return[];}
}
function qbitBrowserWriteExtensionStore(paths){
 const file=QBIT_BROWSER_EXTENSION_STORE(),temp=file+".tmp";
 fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(temp,JSON.stringify({paths:[...new Set(paths)]},null,2),"utf8");
 fs.renameSync(temp,file);
}
function qbitBrowserGetExtensions(){
 const browserSession=session.fromPartition(QBIT_BROWSER_PARTITION);
 return browserSession.extensions.getAllExtensions().map(ext=>({id:ext.id,name:ext.name||ext.manifest?.name||"Extensión",version:ext.version||ext.manifest?.version||"",path:ext.path||"",sidePanelPath:String(ext.manifest?.side_panel?.default_path||""),source:String(ext.path||"").startsWith(path.join(app.getPath("userData"),"extensions")+path.sep)?"webstore":"local"}));
}
let qbitBrowserExtensionLoadPromise=null;
async function qbitBrowserLoadSavedExtensions(){
 if(qbitBrowserExtensionLoadPromise)return qbitBrowserExtensionLoadPromise;
 qbitBrowserExtensionLoadPromise=(async()=>{
  const browserSession=session.fromPartition(QBIT_BROWSER_PARTITION),paths=qbitBrowserReadExtensionStore(),loaded=[];
  for(const folder of paths){
   try{
    if(!fs.existsSync(path.join(folder,"manifest.json")))throw new Error("No se encontró manifest.json");
    const already=browserSession.extensions.getAllExtensions().some(ext=>path.resolve(ext.path||"")===path.resolve(folder));
    if(already)continue;
    const extension=await browserSession.loadExtension(folder,{allowFileAccess:false});
    loaded.push(extension.name||extension.id);
   }catch(error){console.warn("[QBIT Browser] No se pudo cargar la extensión guardada:",folder,error?.message||error);}
  }
  return loaded;
 })().finally(()=>{qbitBrowserExtensionLoadPromise=null;});
 return qbitBrowserExtensionLoadPromise;
}
async function qbitBrowserInstallExtension(){
 if(!qbitBrowserWindow||qbitBrowserWindow.isDestroyed())throw new Error("QBIT Browser no está abierto.");
 const pick=await dialog.showOpenDialog(qbitBrowserWindow,{title:"Seleccionar carpeta de extensión",properties:["openDirectory"],buttonLabel:"Seleccionar extensión"});
 if(pick.canceled||!pick.filePaths?.[0])return{ok:false,cancelled:true};
 const folder=path.resolve(pick.filePaths[0]),manifestPath=path.join(folder,"manifest.json");
 if(!fs.existsSync(manifestPath))throw new Error("La carpeta seleccionada no contiene manifest.json. Elegí la carpeta raíz de la extensión.");
 let manifest;
 try{manifest=JSON.parse(fs.readFileSync(manifestPath,"utf8"));}catch{throw new Error("El manifest.json no es un JSON válido.");}
 if(!manifest||typeof manifest!=="object"||!manifest.name||!manifest.version||![2,3].includes(Number(manifest.manifest_version)))throw new Error("El manifest no tiene los campos básicos de una extensión Chromium válida.");
 const browserSession=session.fromPartition(QBIT_BROWSER_PARTITION);
 const existing=browserSession.extensions.getAllExtensions().find(ext=>path.resolve(ext.path||"")===folder);
 if(existing)return{ok:true,alreadyInstalled:true,name:existing.name,id:existing.id};
 const answer=await dialog.showMessageBox(qbitBrowserWindow,{type:"warning",title:"Instalar extensión",message:"¿Querés cargar esta extensión en QBIT Browser?",detail:(manifest.name+" · versión "+manifest.version+"\n\nLas extensiones pueden leer y modificar páginas según los permisos declarados en su manifest. Instalá solamente extensiones de confianza.\n\n"+folder),buttons:["Instalar extensión","Cancelar"],defaultId:1,cancelId:1,noLink:true});
 if(answer.response!==0)return{ok:false,cancelled:true};
 const extension=await browserSession.loadExtension(folder,{allowFileAccess:false});
 const paths=qbitBrowserReadExtensionStore();if(!paths.includes(folder)){paths.push(folder);qbitBrowserWriteExtensionStore(paths);}
 return{ok:true,name:extension.name||manifest.name,id:extension.id,version:extension.version||manifest.version};
}
async function qbitBrowserInstallExtensionFromUrl(raw){
 if(!qbitBrowserWindow||qbitBrowserWindow.isDestroyed())throw new Error("QBIT Browser no está abierto.");
 const id=parseWebStoreExtensionId(raw),browserSession=session.fromPartition(QBIT_BROWSER_PARTITION);
 const installed=browserSession.extensions.getExtension(id);
 if(installed)return{ok:true,alreadyInstalled:true,name:installed.name||id,id};
 const finalDir=path.join(app.getPath("userData"),"extensions",id);
 const {temporary,manifest}=await downloadWebStoreExtension(id,finalDir,process.versions.chrome);
 if(!manifest||typeof manifest!=="object"||!manifest.name||!manifest.version||![2,3].includes(Number(manifest.manifest_version))){
  await fs.promises.rm(temporary,{recursive:true,force:true}).catch(()=>{});
  throw new Error("El manifest descargado no es una extensión Chromium válida.");
 }
 const permissions=[...(Array.isArray(manifest.permissions)?manifest.permissions:[]),...(Array.isArray(manifest.host_permissions)?manifest.host_permissions:[]),...(Array.isArray(manifest.optional_permissions)?manifest.optional_permissions:[])];
 const detail=[manifest.name+" · versión "+manifest.version,"ID solicitado: "+id,"Permisos: "+(permissions.length?permissions.join(", "):"No declara permisos explícitos"),"Orígenes: "+(Array.isArray(manifest.host_permissions)?manifest.host_permissions.join(", "):"No declara host_permissions"),"","La extensión podrá ejecutar código según los permisos que aceptes. Instalá únicamente extensiones de confianza."].join("\n");
 const answer=await dialog.showMessageBox(qbitBrowserWindow,{type:"warning",title:"Instalar desde Chrome Web Store",message:"¿Querés instalar "+manifest.name+" en QBIT Browser?",detail,buttons:["Instalar extensión","Cancelar"],defaultId:1,cancelId:1,noLink:true});
 if(answer.response!==0){await fs.promises.rm(temporary,{recursive:true,force:true});return{ok:false,cancelled:true};}
 await fs.promises.mkdir(path.dirname(finalDir),{recursive:true});
 if(fs.existsSync(finalDir))await fs.promises.rm(finalDir,{recursive:true,force:true});
 await fs.promises.rename(temporary,finalDir);
 let extension;
 try{extension=await browserSession.loadExtension(finalDir,{allowFileAccess:false});}
 catch(error){await fs.promises.rm(finalDir,{recursive:true,force:true});throw error;}
 if(extension.id!==id){browserSession.removeExtension(extension.id);await fs.promises.rm(finalDir,{recursive:true,force:true});throw new Error("Electron generó un ID distinto al publicado por Google. Se canceló la instalación para evitar cargar una extensión con identidad incorrecta.");}
 const paths=qbitBrowserReadExtensionStore();if(!paths.includes(finalDir)){paths.push(finalDir);qbitBrowserWriteExtensionStore(paths);}
 return{ok:true,name:extension.name||manifest.name,id:extension.id,version:extension.version||manifest.version};
}
function qbitBrowserCloseSidePanel(){
 if(!qbitBrowserSidePanelView)return;
 try{qbitBrowserWindow?.contentView?.removeChildView(qbitBrowserSidePanelView);}catch{}
 try{if(!qbitBrowserSidePanelView.webContents.isDestroyed())qbitBrowserSidePanelView.webContents.close();}catch{}
 qbitBrowserSidePanelView=null;qbitBrowserSidePanelExtensionId=null;qbitBrowserBounds();
 try{if(qbitBrowserWindow&&!qbitBrowserWindow.isDestroyed())qbitBrowserWindow.webContents.send("qbit:browser-sidepanel-state",{open:false});}catch{}
}
async function qbitBrowserOpenSidePanel(id){
 const browserSession=session.fromPartition(QBIT_BROWSER_PARTITION),extension=browserSession.extensions.getExtension(String(id||""));
 if(!extension)throw new Error("La extensión ya no está instalada.");
 const relative=String(extension.manifest?.side_panel?.default_path||"");
 if(!relative||path.isAbsolute(relative)||relative.split(/[\\/]/).some(part=>part===".."||part==="."))throw new Error("Esta extensión no declara un side_panel.default_path válido.");
 if(qbitBrowserSidePanelExtensionId===extension.id){qbitBrowserCloseSidePanel();return{ok:true,closed:true};}
 qbitBrowserCloseSidePanel();
 const view=new WebContentsView({webPreferences:{partition:QBIT_BROWSER_PARTITION,contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 qbitBrowserSidePanelView=view;qbitBrowserSidePanelExtensionId=extension.id;
 qbitBrowserWindow.contentView.addChildView(view);qbitBrowserBounds();
 try{qbitBrowserWindow.webContents.send("qbit:browser-sidepanel-state",{open:true,id:extension.id,name:extension.name||extension.id});}catch{}
 view.webContents.setWindowOpenHandler(({url})=>{try{const parsed=new URL(url);if(parsed.protocol==="https:"||parsed.protocol==="http:")qbitBrowserCreateTab(url,true);}catch{}return{action:"deny"};});
 view.webContents.on("render-process-gone",(_event,details)=>console.warn("[QBIT Browser] Side Panel finalizó:",details));
 await view.webContents.loadURL("chrome-extension://"+extension.id+"/"+relative.split(/[\\/]/).map(encodeURIComponent).join("/"));
 return{ok:true,id:extension.id,name:extension.name||extension.id};
}
async function qbitBrowserRemoveExtension(id){
 const browserSession=session.fromPartition(QBIT_BROWSER_PARTITION),extension=browserSession.extensions.getExtension(String(id||""));
 if(!extension)throw new Error("La extensión ya no está instalada.");
 if(qbitBrowserSidePanelExtensionId===extension.id)qbitBrowserCloseSidePanel();
 browserSession.removeExtension(extension.id);
 const paths=qbitBrowserReadExtensionStore().filter(folder=>path.resolve(folder)!==path.resolve(extension.path||""));
 qbitBrowserWriteExtensionStore(paths);
 return{ok:true,name:extension.name||extension.id};
}
function qbitBrowserShowExtensionsMenu(){
 if(!qbitBrowserWindow||qbitBrowserWindow.isDestroyed())return;
 const extensions=qbitBrowserGetExtensions();
 const items=[
  {label:"Cargar extensión desde carpeta…",click:()=>qbitBrowserInstallExtension().then(result=>{if(result.ok)dialog.showMessageBox(qbitBrowserWindow,{type:"info",title:"Extensión cargada",message:result.name+" se agregó a QBIT Browser."});}).catch(error=>dialog.showMessageBox(qbitBrowserWindow,{type:"error",title:"No se pudo cargar la extensión",message:error.message||String(error)}))},
  {label:"Actualizar lista",click:()=>qbitBrowserShowExtensionsMenu()},
  {type:"separator"},
  {label:extensions.length?"Extensiones instaladas":"No hay extensiones instaladas",enabled:false},
  ...extensions.map(ext=>({label:ext.name+"  ·  "+ext.version,submenu:[...(ext.sidePanelPath?[{label:qbitBrowserSidePanelExtensionId===ext.id?"Cerrar panel lateral":"Abrir panel lateral",click:()=>qbitBrowserOpenSidePanel(ext.id).catch(error=>dialog.showErrorBox("No se pudo abrir el panel lateral",error.message||String(error)))}]:[{label:"Esta extensión no declara Side Panel",enabled:false}]),{type:"separator"},{label:"Desinstalar de QBIT Browser",click:()=>dialog.showMessageBox(qbitBrowserWindow,{type:"warning",title:"Desinstalar extensión",message:"¿Desinstalar "+ext.name+"?",buttons:["Desinstalar","Cancelar"],defaultId:1,cancelId:1,noLink:true}).then(result=>{if(result.response===0)return qbitBrowserRemoveExtension(ext.id);}).catch(error=>dialog.showErrorBox("No se pudo desinstalar",error.message||String(error)))}]}))
 ];
 Menu.buildFromTemplate(items).popup({window:qbitBrowserWindow});
}

function qbitBrowserCreateTab(raw=QBIT_BROWSER_HOME,activate=true,privateMode=false){
 qbitBrowserClosePanel();
 const target=qbitBrowserUrl(raw),id="tab-"+qbitBrowserNextTabId++;
 const partition=privateMode?(qbitBrowserPrivatePartition||(qbitBrowserPrivatePartition="qbit-private-"+crypto.randomUUID())):QBIT_BROWSER_PARTITION;
 if(privateMode)qbitBrowserAttachDownloads(partition);
 qbitBrowserSetupSession(partition);
 const view=new WebContentsView({webPreferences:{partition,preload:path.join(__dirname,"browser-page-preload.cjs"),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 qbitBrowserWindow.contentView.addChildView(view);
 view.webContents.on("focus",()=>{if(qbitBrowserPanelView)qbitBrowserClosePanel();});
 const tab={id,view,aiReady:false,aiInitPromise:null,favicon:null,privateMode:!!privateMode};qbitBrowserTabs.push(tab);
 view.webContents.setWindowOpenHandler(({url})=>{try{qbitBrowserCreateTab(url,true,tab.privateMode);}catch(e){console.warn("[QBIT Browser]",e.message);}return{action:"deny"};});
 view.webContents.on("context-menu",(_event,params)=>{const w=view.webContents,items=[];if(params.linkURL)items.push({label:"Abrir enlace en una pestaña nueva",click:()=>qbitBrowserCreateTab(params.linkURL,true,tab.privateMode)},{label:"Copiar dirección del enlace",click:()=>clipboard.writeText(params.linkURL)});if(params.srcURL&&params.mediaType==="image")items.push({label:"Abrir imagen en una pestaña nueva",click:()=>qbitBrowserCreateTab(params.srcURL,true,tab.privateMode)},{label:"Guardar imagen como…",click:()=>w.downloadURL(params.srcURL)},{label:"Buscar imagen con Google",click:()=>qbitBrowserCreateTab("https://lens.google.com/uploadbyurl?url="+encodeURIComponent(params.srcURL),true,tab.privateMode)});if(params.selectionText)items.push({label:"Buscar selección en Google",click:()=>qbitBrowserCreateTab("https://www.google.com/search?q="+encodeURIComponent(params.selectionText),true,tab.privateMode)},{label:"Copiar selección",click:()=>clipboard.writeText(params.selectionText)});if(params.mediaType==="video")items.push({label:"Imagen en imagen",click:()=>w.executeJavaScript("(()=>{const v=document.querySelector('video');return v&&document.pictureInPictureEnabled?v.requestPictureInPicture():false})()").catch(()=>{})});if(items.length)items.push({type:"separator"});items.push({label:"Atrás",enabled:w.canGoBack(),click:()=>w.goBack()},{label:"Adelante",enabled:w.canGoForward(),click:()=>w.goForward()},{label:"Recargar",click:()=>w.reload()},{type:"separator"},{label:"Cortar",enabled:params.isEditable,click:()=>w.cut()},{label:"Copiar",enabled:!!params.selectionText,click:()=>w.copy()},{label:"Pegar",enabled:params.isEditable,click:()=>w.paste()},{label:"Seleccionar todo",click:()=>w.selectAll()},{type:"separator"},{label:"Imprimir…",click:()=>w.print()},{label:"Inspeccionar",click:()=>w.inspectElement(params.x,params.y)});Menu.buildFromTemplate(items).popup({window:qbitBrowserWindow});});
 view.webContents.on("will-navigate",(eventOrDetails,legacyUrl)=>{const details=eventOrDetails?.url?eventOrDetails:null;const target=details?.url||legacyUrl;const navEvent=details?.preventDefault?details:eventOrDetails;if(!qbitBrowserIsAllowedNavigationUrl(target,details?.isMainFrame??true))navEvent.preventDefault();});
 view.webContents.on("will-redirect",(eventOrDetails,legacyUrl,legacyIsInPlace,legacyIsMainFrame)=>{const details=eventOrDetails?.url?eventOrDetails:null;const target=details?.url||legacyUrl;const mainFrame=details?.isMainFrame??(legacyIsMainFrame!==false);const navEvent=details?.preventDefault?details:eventOrDetails;if(!qbitBrowserIsAllowedNavigationUrl(target,mainFrame))navEvent.preventDefault();});
 view.webContents.on("will-frame-navigate",(eventOrDetails,legacyDetails)=>{const details=eventOrDetails?.url?eventOrDetails:legacyDetails;const navEvent=eventOrDetails?.preventDefault?eventOrDetails:legacyDetails?.preventDefault?legacyDetails:null;if(navEvent&&!qbitBrowserIsAllowedNavigationUrl(details?.url,details?.isMainFrame!==false))navEvent.preventDefault();});
 const update=()=>qbitBrowserState();
 view.webContents.on("did-start-loading",()=>{tab.aiReady=false;if(qbitBrowserActiveTabId===id){qbitBrowserReady=false;update();}});
 for(const ev of ["did-stop-loading","did-navigate","page-title-updated"])view.webContents.on(ev,update);
  view.webContents.on("did-navigate-in-page",()=>{update();void qbitBrowserInitAI(tab);});
 view.webContents.on("found-in-page",(_event,result)=>{if(qbitBrowserActiveTabId===id&&qbitBrowserWindow&&!qbitBrowserWindow.isDestroyed())qbitBrowserWindow.webContents.send("qbit:browser-find-result",{activeMatchOrdinal:result.activeMatchOrdinal,matches:result.matches,finalUpdate:result.finalUpdate});});
  view.webContents.on("page-favicon-updated",(_e,favicons)=>{tab.favicon=Array.isArray(favicons)?favicons[0]||null:null;update();});
 view.webContents.on("did-finish-load",()=>{void qbitBrowserInitAI(tab);update();});
 view.webContents.on("render-process-gone",(_e,d)=>{if(qbitBrowserActiveTabId===id)qbitBrowserReady=false;console.error("[QBIT Browser] Proceso de página finalizado:",d);update();});
 if(activate)qbitBrowserActivate(id);else qbitBrowserBounds();
 qbitBrowserLoad(view,target).catch(e=>console.error("[QBIT Browser]",e));
 return tab;
}
function qbitBrowserCloseTab(id){
 const index=qbitBrowserTabs.findIndex(t=>t.id===id);if(index<0)return;
 const [tab]=qbitBrowserTabs.splice(index,1);const closedUrl=tab.view.webContents.getURL();if(!tab.privateMode){qbitBrowserRecentlyClosed.unshift(closedUrl&&!qbitBrowserIsCanonicalHomeUrl(closedUrl)?closedUrl:QBIT_BROWSER_HOME);qbitBrowserRecentlyClosed=qbitBrowserRecentlyClosed.slice(0,10);}qbitBrowserActiveCaptures.delete(tab.view.webContents.id);qbitBrowserWindow.contentView.removeChildView(tab.view);tab.view.webContents.close();
 if(tab.privateMode&&!qbitBrowserTabs.some(t=>t.privateMode)&&qbitBrowserPrivatePartition){const partition=qbitBrowserPrivatePartition;qbitBrowserPrivatePartition=null;const privateSession=session.fromPartition(partition);privateSession.setPermissionRequestHandler(null);privateSession.setPermissionCheckHandler(null);privateSession.setDisplayMediaRequestHandler(null);qbitBrowserConfiguredSessions.delete(partition);qbitBrowserPermissionsByPartition.delete(partition);qbitBrowserDownloadSessions.delete(partition);privateSession.clearStorageData().then(()=>privateSession.clearCache()).catch(error=>console.warn("[QBIT Browser] No se pudo limpiar la sesión privada:",error?.message||error));}
 if(!qbitBrowserTabs.length){qbitBrowserCreateTab(QBIT_BROWSER_HOME,true);return;}
 if(qbitBrowserActiveTabId===id)qbitBrowserActivate(qbitBrowserTabs[Math.max(0,index-1)].id);
 qbitBrowserState();
}
function createQbitBrowser(raw=QBIT_BROWSER_HOME){
 if(qbitBrowserWindow&&!qbitBrowserWindow.isDestroyed()){
  if(raw&&!qbitBrowserIsCanonicalHomeUrl(raw))qbitBrowserCreateTab(raw,true);
  qbitBrowserWindow.show();qbitBrowserWindow.focus();return qbitBrowserWindow;
 }
 qbitBrowserReady=false;qbitBrowserChromeHeight=QBIT_BROWSER_TOOLBAR_HEIGHT;qbitBrowserTabs=[];qbitBrowserActiveTabId=null;qbitBrowserView=null;qbitBrowserPrivatePartition="qbit-private-"+crypto.randomUUID();qbitBrowserSetupDownloads();
 qbitBrowserWindow=new BrowserWindow({width:1280,height:860,minWidth:760,minHeight:520,title:"QBIT Browser",backgroundColor:"#07111f",autoHideMenuBar:true,show:false,webPreferences:{preload:path.join(__dirname,"browser-shell-preload.cjs"),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 qbitBrowserWindow.on("resize",qbitBrowserBounds);
 qbitBrowserWindow.webContents.on("focus",()=>{if(qbitBrowserPanelView)qbitBrowserClosePanel();});
 qbitBrowserWindow.on("close",e=>{if(!isQuitting){e.preventDefault();qbitBrowserWindow.hide();}});
 qbitBrowserWindow.on("closed",()=>{qbitBrowserAiPending.forEach(p=>{clearTimeout(p.timer);p.reject(new Error("QBIT Browser se cerró."));});qbitBrowserAiPending.clear();for(const t of qbitBrowserTabs){try{t.view.webContents.close();}catch{}}qbitBrowserClosePanel();qbitBrowserCloseSidePanel();qbitBrowserTabs=[];qbitBrowserView=null;qbitBrowserWindow=null;qbitBrowserActiveTabId=null;qbitBrowserReady=false;qbitBrowserChromeHeight=QBIT_BROWSER_TOOLBAR_HEIGHT;qbitBrowserPrivatePartition=null;});
 qbitBrowserWindow.loadFile(path.join(__dirname,"browser-window.html"));
 qbitBrowserWindow.once("ready-to-show",async()=>{try{await qbitBrowserLoadSavedExtensions();}catch(error){console.warn("[QBIT Browser] Error cargando extensiones:",error?.message||error);}qbitBrowserCreateTab(raw||QBIT_BROWSER_HOME,true);qbitBrowserBounds();qbitBrowserWindow?.show();});
 return qbitBrowserWindow;
}
async function askBrowserAI(message){
 if(typeof message!=="string"||!message.trim()||message.length>12000)throw new Error("Mensaje no válido.");
 // La IA de QBIT Browser no depende de la pestaña visible: puede atender desde
 // cualquier pestaña de proveedor ya abierta, incluso si otra pestaña está seleccionada.
 const candidates=qbitBrowserTabs
  .filter(tab=>tab?.view?.webContents&&!tab.view.webContents.isDestroyed()&&qbitBrowserProvider(tab.view.webContents.getURL()))
  .sort((a,b)=>Number(b.id===qbitBrowserActiveTabId)-Number(a.id===qbitBrowserActiveTabId));
 for(const tab of candidates){
  const w=tab.view.webContents;
  if(w.isLoading())continue;
  if(!tab.aiReady)await qbitBrowserInitAI(tab);
  if(!tab.aiReady||w.isDestroyed()||w.isLoading())continue;
  const provider=qbitBrowserProvider(w.getURL());
  if(!provider)continue;
  const id=require("node:crypto").randomUUID();
  return await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{qbitBrowserAiPending.delete(id);reject(new Error("La IA sigue procesando la consulta. El mensaje no se perdió; esperá un poco más y revisá la pestaña del proveedor."));},900000);
   qbitBrowserAiPending.set(id,{resolve,reject,timer,provider});
   try{w.send("qbit:browser-ai-prompt",{id,message:message.slice(0,12000)});}
   catch(error){clearTimeout(timer);qbitBrowserAiPending.delete(id);reject(error);}
  });
 }
 if(connectorSocket&&connectorSocket.readyState===WebSocket.OPEN){
  const id=require("node:crypto").randomUUID();
  return await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{connectorPending.delete(id);reject(new Error("La IA todavía no terminó de responder. El mensaje se envió; revisá la conversación en la pestaña del proveedor y volvé a intentar si hace falta."));},900000);connectorPending.set(id,{resolve,reject,timer});try{connectorSocket.send(JSON.stringify({type:"dispatch_ai",id,provider:"auto",message:message.slice(0,12000)}));}catch(error){clearTimeout(timer);connectorPending.delete(id);reject(new Error("Se perdió la conexión con la extensión de IA: "+(error?.message||error)));}});
 }
 throw new Error("No hay una pestaña de IA lista en QBIT Browser ni una extensión conectada. Abrí ChatGPT, Gemini, Claude, DeepSeek o Qwen y esperá a que termine de cargar.");
}

async function qbitBrowserAiControl(task){
 const instruction=String(task||"").trim();
 if(!instruction||instruction.length>4000)throw new Error("Escribí una instrucción de hasta 4000 caracteres.");
 if(!qbitBrowserWindow||qbitBrowserWindow.isDestroyed())createQbitBrowser(QBIT_BROWSER_HOME);
 const history=[];
 for(let step=0;step<8;step++){
  const page=await executeQbitBrowserAction({action:"read_page"}).catch(error=>({ok:false,message:error.message}));
  const prompt=[
   "Sos el agente de control de QBIT Browser. Tu trabajo es ejecutar la instrucción del usuario en la pestaña activa del navegador.",
   "Respondé en español. Analizá el contenido actual de la página y elegí el siguiente paso.",
   "Para ejecutar una acción, devolvé EXACTAMENTE un bloque de código qbit con JSON válido y sin texto adicional. Ejemplos:",
   "```qbit",
   '{"action":"navigate","url":"https://example.com"}',
   "```",
   "```qbit",
   '{"action":"click","text":"Iniciar sesión"}',
   "```",
   "Acciones disponibles: read_page, navigate(url), back, forward, reload, new_tab(url opcional), list_tabs, select_tab(id), close_tab(id opcional), click(text o selector), type(text, selector opcional), scroll(direction up/down, amount 100-2000), press(key ENTER/ESCAPE/TAB/ARROWDOWN/ARROWUP/ARROWLEFT/ARROWRIGHT/HOME/END/SPACE).",
   "Podés devolver una sola acción por turno. Después recibís el resultado y la página actualizada. Máximo 8 acciones.",
   "No inventes que una acción se completó: esperá el resultado. Si falta información o necesitás autorización del usuario para algo sensible, preguntá en texto normal sin bloque qbit.",
   "No envíes formularios de compra, pagos, eliminación de cuentas ni mensajes/publicaciones a terceros sin pedir confirmación explícita.",
   "Cuando termines, respondé en texto normal, breve y claro, sin bloque qbit.",
   "",
   "INSTRUCCIÓN DEL USUARIO:",
   instruction,
   "",
   "PASOS YA REALIZADOS:",
   history.length?history.join("\n"):"Ninguno.",
   "",
   "PESTAÑA ACTUAL:",
   page.message||"No se pudo leer el contenido de la página."
  ].join("\n");
  const response=await askBrowserAI(prompt);
  const answer=String(response?.answer||"").trim();
  const match=answer.match(/```qbit\s*([\s\S]*?)```/i);
  if(!match)return{ok:true,provider:response?.provider||"IA",message:answer||"La IA terminó sin devolver texto.",steps:step};
  let command;
  try{command=JSON.parse(match[1].trim());}catch{throw new Error("La IA devolvió una acción qbit con JSON inválido.");}
  if(!command||typeof command!=="object"||Array.isArray(command)||typeof command.action!=="string")throw new Error("La IA devolvió una acción sin formato válido.");
  const result=await executeQbitBrowserAction(command);
  history.push("Acción "+(step+1)+": "+command.action+" → "+(result?.message||"completada"));
 }
 return{ok:true,provider:"IA",message:"Llegué al límite de 8 acciones. Revisá la pestaña actual para continuar.",steps:8};
}
async function executeQbitBrowserAction(p={}){
 const action=String(p.action||"").toLowerCase();
 if(!qbitBrowserWindow||qbitBrowserWindow.isDestroyed())createQbitBrowser(QBIT_BROWSER_HOME);
 const active=()=>qbitBrowserTabs.find(t=>t.id===qbitBrowserActiveTabId);
 if(action==="new_tab"){qbitBrowserCreateTab(p.url||QBIT_BROWSER_HOME,true);return{ok:true,message:"Nueva pestaña abierta."};}
 if(action==="navigate"){
  const url=qbitBrowserUrl(p.url||p.text||"");
  if(!active())qbitBrowserCreateTab(url,true);else await qbitBrowserLoad(active().view,url);
  return{ok:true,message:"Navegando a "+url};
 }
 if(action==="select_tab"){if(!qbitBrowserActivate(String(p.id||"")))throw new Error("No existe esa pestaña.");return{ok:true,message:"Pestaña seleccionada."};}
 if(action==="close_tab"){const tab=active();if(!tab)throw new Error("No hay una pestaña activa.");qbitBrowserCloseTab(String(p.id||tab.id));return{ok:true,message:"Pestaña cerrada."};}
 const tab=active();if(!tab||tab.view.webContents.isDestroyed())throw new Error("Primero abrí QBIT Browser.");
 const w=tab.view.webContents;
 const waitForLoad=async()=>{if(!w.isLoading())return;await new Promise(resolve=>{const timer=setTimeout(resolve,20000);w.once("did-stop-loading",()=>{clearTimeout(timer);resolve();});});};
 if(["read_page","click","type","scroll","press"].includes(action))await waitForLoad();
 if(action==="back"){if(w.canGoBack())w.goBack();return{ok:true,message:"Volviendo a la página anterior."};}
 if(action==="forward"){if(w.canGoForward())w.goForward();return{ok:true,message:"Avanzando a la página siguiente."};}
 if(action==="reload"){w.reload();return{ok:true,message:"Página recargada."};}
 if(action==="read_page"){
  const page=await w.executeJavaScript("(()=>({title:document.title,url:location.href,text:(document.body?.innerText||'').slice(0,11000),links:[...document.querySelectorAll('a[href]')].slice(0,35).map(a=>({text:(a.innerText||a.getAttribute('aria-label')||'').trim().slice(0,100),url:a.href})).filter(x=>x.text||x.url),buttons:[...document.querySelectorAll('button,[role=button],input[type=submit]')].slice(0,35).map(b=>(b.innerText||b.getAttribute('aria-label')||b.value||'').trim().slice(0,80)).filter(Boolean)}))()",true);
  return{ok:true,message:["Página: "+page.title,"URL: "+page.url,"","Contenido:",page.text,"","Enlaces: "+JSON.stringify(page.links),"","Botones: "+JSON.stringify(page.buttons)].join(String.fromCharCode(10))};
 }
 if(action==="click"){
  const target=String(p.text||p.target||"").trim().toLocaleLowerCase("es");
  const selector=typeof p.selector==="string"?p.selector.slice(0,240):"";
  const script="(()=>{let el=null;try{if("+JSON.stringify(selector)+")el=document.querySelector("+JSON.stringify(selector)+")}catch{};if(!el&&"+JSON.stringify(target)+"){const n="+JSON.stringify(target)+";const all=[...document.querySelectorAll('a,button,[role=button],input[type=submit],summary')];el=all.find(x=>(x.innerText||x.getAttribute('aria-label')||x.value||'').trim().toLocaleLowerCase('es')===n)||all.find(x=>(x.innerText||x.getAttribute('aria-label')||x.value||'').trim().toLocaleLowerCase('es').includes(n))};if(!el)return{ok:false,error:'No encontré ese control en la página.'};el.scrollIntoView({block:'center',inline:'center'});el.click();return{ok:true,label:(el.innerText||el.getAttribute('aria-label')||el.value||'control').trim().slice(0,120)}})()";
  return await w.executeJavaScript(script,true).then(r=>r?.ok?{ok:true,message:"Clic realizado en: "+(r.label||target)}:{ok:false,message:r?.error||"No se pudo hacer clic."});
 }
 if(action==="type"){
  const text=String(p.text||"").slice(0,5000),selector=typeof p.selector==="string"?p.selector.slice(0,240):"";
  if(!text)throw new Error("No hay texto para escribir.");
  const script="(()=>{let el=null;try{if("+JSON.stringify(selector)+")el=document.querySelector("+JSON.stringify(selector)+")}catch{};if(!el){const a=document.activeElement;if(a&&((a.tagName==='TEXTAREA')||(a.tagName==='INPUT'&&['text','search','email','url','tel'].includes((a.type||'text').toLowerCase()))||a.isContentEditable))el=a;}if(!el)el=[...document.querySelectorAll('textarea,input:not([type]),input[type=text],input[type=search],input[type=email],[contenteditable=true],[role=textbox]')].find(x=>x.getClientRects().length&&!x.disabled);if(!el)return{ok:false,error:'No encontré un campo de texto visible.'};if(el.tagName==='INPUT'&&['password','file','hidden'].includes((el.type||'').toLowerCase()))return{ok:false,error:'No escribo en campos de contraseña ni en controles de archivos.'};if(el.disabled)return{ok:false,error:'El campo está deshabilitado.'};if(el.tagName==='INPUT'||el.tagName==='TEXTAREA'){const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const setter=Object.getOwnPropertyDescriptor(proto,'value')?.set;if(setter)setter.call(el,"+JSON.stringify(text)+");else el.value="+JSON.stringify(text)+";}else{el.focus();el.textContent="+JSON.stringify(text)+";}el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:"+JSON.stringify(text)+"}));el.dispatchEvent(new Event('change',{bubbles:true}));el.focus();return{ok:true,message:'Texto escrito en el campo.'}})()";
  return await w.executeJavaScript(script,true).then(r=>r?.ok?{ok:true,message:"Texto escrito en el campo."}:{ok:false,message:r?.error||"No se pudo escribir."});
 }
 if(action==="scroll"){
  const direction=String(p.direction||"down").toLowerCase()==="up"?-1:1;
  const amount=Math.max(100,Math.min(2000,Math.round(Number(p.amount)||650)))*direction;
  await w.executeJavaScript("window.scrollBy({top:"+amount+",behavior:'smooth'})",true);
  return{ok:true,message:"Página desplazada."};
 }
 if(action==="press"){
  const allowed={ENTER:"ENTER",ESCAPE:"ESC",TAB:"TAB",ARROWDOWN:"DOWN",ARROWUP:"UP",ARROWLEFT:"LEFT",ARROWRIGHT:"RIGHT",HOME:"HOME",END:"END",SPACE:"SPACE"};
  const key=allowed[String(p.key||"").toUpperCase()];if(!key)throw new Error("Tecla no permitida.");
  w.focus();w.sendInputEvent({type:"keyDown",keyCode:key});w.sendInputEvent({type:"keyUp",keyCode:key});
  return{ok:true,message:"Tecla "+key+" enviada."};
 }
 if(action==="list_tabs"){const tabs=qbitBrowserTabs.map(t=>({id:t.id,title:t.view.webContents.getTitle(),url:t.view.webContents.getURL(),active:t.id===qbitBrowserActiveTabId}));return{ok:true,message:"Pestañas abiertas: "+JSON.stringify(tabs)};}
 throw new Error("Acción del navegador no reconocida.");
}
ipcMain.handle("qbit:browser-ai-control",async(e,task)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");return qbitBrowserAiControl(task);});
ipcMain.handle("qbit:browser-action",async(e,p={})=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return executeQbitBrowserAction(p);});
ipcMain.handle("qbit:browser-extensions-menu",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");qbitBrowserShowExtensionsMenu();return{ok:true};});
ipcMain.handle("qbit:browser-extension-install-url",async(e,url)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");return qbitBrowserInstallExtensionFromUrl(url);});
ipcMain.handle("qbit:browser-sidepanel-close",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");qbitBrowserCloseSidePanel();return{ok:true};});
ipcMain.handle("qbit:browser-open",(e,url)=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");createQbitBrowser(url||QBIT_BROWSER_HOME);return{ok:true};});
ipcMain.handle("qbit:browser-chrome-height",(e,height)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");const next=Number(height);if(!Number.isFinite(next)||next<QBIT_BROWSER_TOOLBAR_HEIGHT||next>420)throw new Error("Altura de navegador no válida.");qbitBrowserChromeHeight=Math.round(next);qbitBrowserBounds();return{ok:true,height:qbitBrowserChromeHeight};});
ipcMain.handle("qbit:browser-panel-open",(e,p={})=>{
 if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");
 const type=["history","downloads","bookmarks","menu"].includes(p.type)?p.type:"menu";
 qbitBrowserShowPanel(type,p.data&&typeof p.data==="object"?p.data:{});
 return{ok:true};
});
ipcMain.handle("qbit:browser-panel-action",async(e,action)=>{
 if(!qbitBrowserPanelView||e.sender!==qbitBrowserPanelView.webContents)throw new Error("No autorizado.");
 const a=typeof action==="string"?{kind:action}:action||{},kind=String(a.kind||"");
 if(kind==="close"){qbitBrowserClosePanel();return{ok:true};}
 if(kind==="open-url"){const tab=qbitBrowserTab(qbitBrowserView);if(tab)await qbitBrowserLoad(tab.view,qbitBrowserUrl(String(a.url||"")));qbitBrowserClosePanel();return{ok:true};}
 if(kind==="download-open"||kind==="download-show"){const d=qbitBrowserDownloads.find(x=>x.id===String(a.id||""));if(!d||!d.path)throw new Error("No se encontró el archivo.");if(kind==="download-open"){if(d.state!=="completed")throw new Error("La descarga todavía no está lista.");const err=await shell.openPath(d.path);if(err)throw new Error(err);}else shell.showItemInFolder(d.path);return{ok:true};}
 if(kind==="download-clear"){for(let i=qbitBrowserDownloads.length-1;i>=0;i--)if(["completed","cancelled","interrupted"].includes(qbitBrowserDownloads[i].state))qbitBrowserDownloads.splice(i,1);qbitBrowserPublishDownloads();qbitBrowserShowPanel("downloads");return{ok:true};}
 if(["history","clear-history","history-toggle","bookmarks","bookmarks-manage"].includes(kind)){qbitBrowserWindow.webContents.send("qbit:browser-panel-command",kind);if(kind!=="history")qbitBrowserClosePanel();return{ok:true};}
 qbitBrowserClosePanel();
 if(kind==="new"){qbitBrowserCreateTab(QBIT_BROWSER_HOME,true);return{ok:true};}
 if(kind==="private"){qbitBrowserCreateTab(QBIT_BROWSER_HOME,true,true);return{ok:true};}
 if(kind==="reopen"){const url=qbitBrowserRecentlyClosed.shift();if(url)qbitBrowserCreateTab(url,true);return{ok:true};}
 if(kind==="downloads"){qbitBrowserShowPanel("downloads");return{ok:true};}
 if(["save","print","zoom-in","zoom-out","zoom-reset","fullscreen","translate","qr","devtools","clear-site-data"].includes(kind)){qbitBrowserWindow.webContents.send("qbit:browser-panel-command",kind);return{ok:true};}
 throw new Error("Acción desconocida.");
});
ipcMain.handle("qbit:browser-navigate",(e,url)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents||!qbitBrowserView)throw new Error("No autorizado.");const target=qbitBrowserUrl(url);return qbitBrowserLoad(qbitBrowserView,target).then(()=>({ok:true}));});
ipcMain.handle("qbit:browser-back",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents||!qbitBrowserView)throw new Error("No autorizado.");if(qbitBrowserView.webContents.canGoBack())qbitBrowserView.webContents.goBack();return qbitBrowserState();});
ipcMain.handle("qbit:browser-forward",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents||!qbitBrowserView)throw new Error("No autorizado.");if(qbitBrowserView.webContents.canGoForward())qbitBrowserView.webContents.goForward();return qbitBrowserState();});
ipcMain.handle("qbit:browser-reload",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents||!qbitBrowserView)throw new Error("No autorizado.");qbitBrowserView.webContents.reload();return{ok:true};});
ipcMain.handle("qbit:browser-stop",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents||!qbitBrowserView)throw new Error("No autorizado.");qbitBrowserView.webContents.stop();return{ok:true};});
ipcMain.handle("qbit:browser-find",(e,p)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents||!qbitBrowserView)throw new Error("No autorizado.");const text=String(p?.text||"").slice(0,300);if(!text){qbitBrowserView.webContents.stopFindInPage("clearSelection");return{ok:true};}const requestId=qbitBrowserView.webContents.findInPage(text,{forward:p?.forward!==false,findNext:!!p?.findNext});return{ok:true,requestId};});
ipcMain.handle("qbit:browser-find-clear",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents||!qbitBrowserView)throw new Error("No autorizado.");qbitBrowserView.webContents.stopFindInPage("clearSelection");return{ok:true};});
ipcMain.handle("qbit:browser-new-tab",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");qbitBrowserCreateTab(QBIT_BROWSER_HOME,true);return qbitBrowserState();});
ipcMain.handle("qbit:browser-reopen-tab",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");const url=qbitBrowserRecentlyClosed.shift();if(url)qbitBrowserCreateTab(url,true);return qbitBrowserState();});
ipcMain.handle("qbit:browser-select-tab",(e,id)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");if(!qbitBrowserActivate(String(id)))throw new Error("La pestaña ya no existe.");return qbitBrowserState();});
ipcMain.handle("qbit:browser-close-tab",(e,id)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");qbitBrowserCloseTab(String(id));return qbitBrowserState();});
ipcMain.handle("qbit:browser-private-tab",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");qbitBrowserCreateTab(QBIT_BROWSER_HOME,true,true);return qbitBrowserState();});
ipcMain.handle("qbit:browser-command",async(e,action)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");const tab=qbitBrowserTab(qbitBrowserView),w=tab?.view.webContents;if(!w||w.isDestroyed())throw new Error("No hay una pestaña activa.");switch(String(action||"")){case"print":w.print({silent:false,printBackground:true});return{ok:true};case"hard-reload":w.reloadIgnoringCache();return{ok:true};case"zoom-in":w.setZoomFactor(Math.min(3,(w.getZoomFactor()||1)+.1));break;case"zoom-out":w.setZoomFactor(Math.max(.5,(w.getZoomFactor()||1)-.1));break;case"zoom-reset":w.setZoomFactor(1);break;case"save-page":{const suggested=(w.getTitle()||"pagina").replace(/[\\/:*?\"<>|]/g,"_").slice(0,80)+".html";const pick=await dialog.showSaveDialog(qbitBrowserWindow,{title:"Guardar página",defaultPath:path.join(app.getPath("downloads"),suggested),filters:[{name:"Página web completa",extensions:["html"]}]});if(pick.canceled||!pick.filePath)return{ok:false,canceled:true};await w.savePage(pick.filePath,"HTMLComplete");return{ok:true,path:pick.filePath};}case"clear-cache":await w.session.clearCache();return{ok:true};case"clear-site-data":{const answer=await dialog.showMessageBox(qbitBrowserWindow,{type:"warning",title:"Borrar datos de sitios",message:"¿Querés borrar cookies y datos de los sitios?",detail:"Esto puede cerrar tus sesiones en páginas web. Los favoritos y el historial de QBIT no se borran.",buttons:["Borrar datos","Cancelar"],defaultId:1,cancelId:1});if(answer.response!==0)return{ok:false,canceled:true};await w.session.clearStorageData({storages:["cookies","localstorage","indexdb","serviceworkers","cachestorage"]});await w.session.clearCache();const permissionPartition=tab?.privateMode?qbitBrowserPrivatePartition:QBIT_BROWSER_PARTITION;if(permissionPartition)qbitBrowserPermissionsByPartition.delete(permissionPartition);return{ok:true};}case"fullscreen":qbitBrowserWindow.setFullScreen(!qbitBrowserWindow.isFullScreen());return{ok:true};case"devtools":w.openDevTools({mode:"detach"});return{ok:true};case"qr":{const u=w.getURL();if(!/^https?:/i.test(u))throw new Error("No hay una página web para crear el QR.");qbitBrowserCreateTab("https://api.qrserver.com/v1/create-qr-code/?size=320x320&data="+encodeURIComponent(u),true,tab?.privateMode);return{ok:true};}default:throw new Error("Acción del navegador desconocida.");}qbitBrowserState();return{ok:true,zoomFactor:w.getZoomFactor()};});
ipcMain.handle("qbit:browser-tab-action",(e,p={})=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");const t=qbitBrowserTabs.find(x=>x.id===String(p.id||""));if(!t)throw new Error("La pestaña ya no existe.");const w=t.view.webContents;switch(String(p.action||"")){case"mute":w.setAudioMuted(!w.isAudioMuted());qbitBrowserState();return{muted:w.isAudioMuted()};case"close-others":for(const x of [...qbitBrowserTabs])if(x.id!==t.id)qbitBrowserCloseTab(x.id);qbitBrowserActivate(t.id);return{ok:true};case"reload":w.reload();return{ok:true};case"devtools":w.openDevTools({mode:"detach"});return{ok:true};default:throw new Error("Acción desconocida.");}});
ipcMain.handle("qbit:browser-downloads-get",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");return qbitBrowserDownloads.map(({item,...x})=>x).slice().reverse();});
ipcMain.handle("qbit:browser-download-open",async(e,id)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");const d=qbitBrowserDownloads.find(x=>x.id===String(id));if(!d||d.state!=="completed"||!d.path)throw new Error("La descarga todavía no está lista.");const err=await shell.openPath(d.path);if(err)throw new Error(err);return{ok:true};});
ipcMain.handle("qbit:browser-download-show",(e,id)=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");const d=qbitBrowserDownloads.find(x=>x.id===String(id));if(!d||!d.path)throw new Error("No se encontró el archivo descargado.");shell.showItemInFolder(d.path);return{ok:true};});
ipcMain.handle("qbit:browser-download-clear",e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");for(let i=qbitBrowserDownloads.length-1;i>=0;i--)if(["completed","cancelled","interrupted"].includes(qbitBrowserDownloads[i].state))qbitBrowserDownloads.splice(i,1);qbitBrowserPublishDownloads();return{ok:true};});
ipcMain.handle("qbit:classroom-connect",async e=>{if(!qbitBrowserWindow||e.sender!==qbitBrowserWindow.webContents)throw new Error("No autorizado.");return qbitClassroomConnect();});
ipcMain.on("qbit:browser-ai-result",(e,p)=>{const tab=qbitBrowserTabs.find(t=>t.view.webContents===e.sender);if(!tab||!p||typeof p.id!=="string")return;const x=qbitBrowserAiPending.get(p.id);if(!x)return;clearTimeout(x.timer);qbitBrowserAiPending.delete(p.id);if(p.ok&&typeof p.answer==="string")x.resolve({answer:p.answer,provider:String(p.provider||x.provider)});else x.reject(new Error(String(p.error||"La IA no pudo responder.")));});

// Captura de pantalla para Remote Desktop. Nunca se concede automáticamente:
// el usuario debe elegir una pantalla en un diálogo nativo de Windows.
function setupDisplayCapture() {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowed = permission === "display-capture" &&
      !!mainWindow && !mainWindow.isDestroyed() &&
      webContents === mainWindow.webContents;
    callback(allowed);
  });

  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (!mainWindow || mainWindow.isDestroyed() ||
          !request?.videoRequested ||
          !request.frame ||
          request.frame.url !== mainWindow.webContents.getURL()) {
        callback(null);
        return;
      }

      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 0, height: 0 }
      });
      if (!sources.length) {
        callback(null);
        return;
      }

      const choices = sources.slice(0, 8);
      const buttons = choices.map((source, index) =>
        (index + 1) + ". " + (source.name || ("Pantalla " + (index + 1)))
      );
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: "question",
        title: "Compartir pantalla con QBIT",
        message: "Elegí qué pantalla querés compartir",
        detail: "Solo se transmitirá la pantalla que selecciones. Podés detener la conexión desde QBIT.",
        buttons: [...buttons, "Cancelar"],
        defaultId: 0,
        cancelId: choices.length,
        noLink: true
      });

      if (response < 0 || response >= choices.length) {
        callback(null);
        return;
      }
      callback({ video: choices[response] });
    } catch (error) {
      console.warn("[QBIT Remote] No se pudo seleccionar la pantalla:", error?.message || error);
      callback(null);
    }
  });
}

const PET_SMALL = { width: 116, height: 116 };
const PET_LARGE = { width: 380, height: 560 };

function runWindowsCommand(file, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, shell: false });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("La operación tardó demasiado.")); }, timeout);
    child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => { clearTimeout(timer); if (code === 0) resolve(stdout.trim()); else reject(new Error(stderr.trim() || "Windows devolvió un error.")); });
  });
}

const qbitTtsProcesses = new Map();
function isQbitTtsSender(sender) {
  return [mainWindow, petWindow].some(win => win && !win.isDestroyed() && win.webContents === sender);
}
function encodePowerShell(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}
function stopQbitTts(senderId) {
  const child = qbitTtsProcesses.get(senderId);
  if (child && !child.killed) child.kill();
  qbitTtsProcesses.delete(senderId);
}

function createWindow(show = true) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (show) {
      mainWindow.show();
      mainWindow.focus();
    }
    return;
  }
  mainWindow = new BrowserWindow({
    width: 1180, height: 820, minWidth: 760, minHeight: 560,
    backgroundColor: "#07111f", title: "QBIT — Asistente personal",
    show: false,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) shell.openExternal(url).catch(() => {});
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) event.preventDefault();
  });
  mainWindow.on("close", event => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on("closed", () => {
  for(const p of qbitBrowserAiPending.values()){clearTimeout(p.timer);p.reject(new Error("QBIT se cerró."));}
  qbitBrowserAiPending.clear();
  for(const t of qbitBrowserTabs){try{mainWindow?.contentView?.removeChildView(t.view);t.view.webContents.close();}catch{}}
  qbitBrowserTabs=[];qbitBrowserView=null;qbitBrowserWindow=null;qbitBrowserActiveTabId=null;qbitBrowserReady=false;
  mainWindow = null;
});
  mainWindow.loadFile(path.join(getAppRoot(), "index.html"));
  if (show) mainWindow.once("ready-to-show", () => mainWindow?.show());
}

function workAreaForPoint(x, y) {
  return screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) }).workArea;
}

function clampPetPosition(x, y, width, height) {
  const area = workAreaForPoint(x + width / 2, y + height / 2);
  return {
    x: Math.max(area.x, Math.min(Math.round(x), area.x + area.width - width)),
    y: Math.max(area.y, Math.min(Math.round(y), area.y + area.height - height))
  };
}

function resizePet(expanded) {
  if (!petWindow || petWindow.isDestroyed()) return;
  const scale = petScale();
  const base = expanded ? PET_LARGE : PET_SMALL;
  const next = { width: Math.round(base.width * scale), height: Math.round(base.height * scale) };
  const [oldWidth, oldHeight] = petWindow.getSize();
  const [oldX, oldY] = petWindow.getPosition();
  const nextX = oldX + oldWidth - next.width;
  const nextY = oldY + oldHeight - next.height;
  const pos = clampPetPosition(nextX, nextY, next.width, next.height);
  petExpanded = Boolean(expanded);
  petWindow.setBounds({ x: pos.x, y: pos.y, width: next.width, height: next.height }, false);
  petWindow.setAlwaysOnTop(true, "floating");
  if (petExpanded) petWindow.show();
}

function createPetWindow() {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.show();
    petWindow.setAlwaysOnTop(true, "floating");
    return;
  }
  const area = screen.getPrimaryDisplay().workArea;
  const initialScale = petScale();
  petWindow = new BrowserWindow({
    width: Math.round(PET_SMALL.width * initialScale), height: Math.round(PET_SMALL.height * initialScale),
    x: area.x + area.width - PET_SMALL.width - 20,
    y: area.y + area.height - PET_SMALL.height - 24,
    title: "Mascota QBIT",
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  petWindow.setAlwaysOnTop(true, "floating");
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  petWindow.on("close", event => {
    if (!isQuitting) {
      event.preventDefault();
      petWindow.hide();
    }
  });
  petWindow.on("closed", () => { petWindow = null; });
  petWindow.loadFile(path.join(__dirname, "mascot.html"));
  petWindow.webContents.on("did-finish-load", () => sendPetSettings());
  petWindow.once("ready-to-show", () => { if (petSettings.visible) petWindow?.show(); });
}

function createTray() {
  if (tray) return;
  const iconPath = path.join(getAppRoot(), "qbit-icon.ico");
  let icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    icon = nativeImage.createFromDataURL("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABIUlEQVR4nO2WSwqDMBCGx1LortC1YAuewAt4GO/RVe/hYbyAJxCK4AV6gXaVEsNkXobaSv+NYB7fn8kkmexwOj9hRe3WhP8NfIWBPdch7/rFkKmuom1kBFLAuXmy2DH0B1Er0MCxedAISOHtOMy+mPzxWCTILdDApSZCsUkYAwMANEU5++/a/P+cxMfQB2CQmBlOogi04wDX+wMA6HA6E65/3vVsAosMNEX5TiAqzNJV+zLfhCGM2h5K6iT0wxya0IDNBnyY25bb5WiCAyR6jKzwZAaWaJsGNK+oOgmpy8XygooNuAnzrkdXaH2+1VuATe7gU12pawdTRYSBKDCVE6gBrogI+0nhWL9oScbBtYqZNFdEKeAATAQ+oW3ehD9l4AUUK4lPDW2PuAAAAABJRU5ErkJggg==");
  }
  tray = new Tray(icon);
  tray.setToolTip("QBIT");
  const refreshTrayMenu = () => tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Abrir QBIT", click: () => createWindow() },
    { label: "Mostrar mascota", click: () => createPetWindow() },
    { label: "Ocultar mascota", click: () => petWindow?.hide() },
    { type: "separator" },
    {
      label: "Iniciar con Windows (en segundo plano)",
      type: "checkbox",
      checked: !!app.getLoginItemSettings().openAtLogin,
      click: item => {
        const enabled = !!item.checked;
        app.setLoginItemSettings({
          openAtLogin: enabled,
          args: enabled ? ["--qbit-background"] : []
        });
        refreshTrayMenu();
        new Notification({
          title: "QBIT · Segundo plano",
          body: enabled
            ? "QBIT se iniciará con Windows y quedará en la bandeja."
            : "QBIT ya no se iniciará automáticamente con Windows."
        }).show();
      }
    },
    { type: "separator" },
    { label: "Salir de QBIT", click: () => { isQuitting = true; app.quit(); } }
  ]));
  refreshTrayMenu();
  tray.on("double-click", () => createWindow());
}

const allowedApps = {
  "calculadora": { file: "calc.exe", args: [] },
  "bloc de notas": { file: "notepad.exe", args: [] },
  "paint": { file: "mspaint.exe", args: [] },
  "administrador de tareas": { file: "taskmgr.exe", args: [] },
  "explorador": { file: "explorer.exe", args: [] }
};
const knownFolders = {
  "inicio": () => app.getPath("home"),
  "documentos": () => app.getPath("documents"),
  "descargas": () => path.join(app.getPath("home"), "Downloads"),
  "escritorio": () => app.getPath("desktop"),
  "imagenes": () => app.getPath("pictures"),
  "musica": () => app.getPath("music"),
  "videos": () => app.getPath("videos")
};

function normalizeLocalName(value) {
  return String(value || "").toLocaleLowerCase("es")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function localMatchScore(query, candidate) {
  const q = normalizeLocalName(query);
  const c = normalizeLocalName(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1000;
  if (c.startsWith(q)) return 850;
  if (c.includes(q)) return 700;
  const tokens = q.split(" ").filter(Boolean);
  if (tokens.length && tokens.every(token => c.split(" ").some(part => part.startsWith(token)))) return 550;
  return 0;
}

async function collectFiles(root, onFile, state, depth = 0) {
  if (depth > 4 || state.count >= 4000) return;
  let entries;
  try { entries = await fs.promises.readdir(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (state.count >= 4000) return;
    if (entry.name.startsWith("$") || entry.name.startsWith(".")) continue;
    const fullPath = path.join(root, entry.name);
    if (entry.isFile()) {
      state.count++;
      await onFile(fullPath, entry.name);
    } else if (entry.isDirectory() && !["AppData", "Windows", "Program Files", "Program Files (x86)", "ProgramData", "node_modules", ".git", "$Recycle.Bin", "System Volume Information"].includes(entry.name)) {
      await collectFiles(fullPath, onFile, state, depth + 1);
    }
  }
}

async function findLocalMatches(query) {
  const normalized = normalizeLocalName(query);
  if (normalized.length < 2) throw new Error("Decime al menos dos letras del nombre del archivo o la aplicación.");
  const matches = [];
  const seen = new Set();
  const add = (item) => {
    if (seen.has(item.path)) return;
    seen.add(item.path);
    matches.push(item);
  };

  for (const [name, spec] of Object.entries(allowedApps)) {
    const score = localMatchScore(normalized, name);
    if (score) add({ kind: "builtin", name, path: spec.file, score });
  }

  const home = app.getPath("home");
  const roots = [
    ...Object.values(knownFolders).filter((getPath) => getPath !== knownFolders.inicio).map(getPath => getPath()),
    process.env.OneDrive,
    process.env.OneDriveConsumer,
    process.env.OneDriveCommercial
  ].filter(Boolean);
  const uniqueRoots = [...new Set(roots.map(p => path.resolve(p)))];
  const startMenuRoots = [
    path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(process.env.ProgramData || "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs")
  ];

  for (const root of startMenuRoots) {
    await collectFiles(root, async (fullPath, name) => {
      if (path.extname(name).toLowerCase() !== ".lnk") return;
      const label = path.basename(name, path.extname(name));
      if (Object.keys(allowedApps).some(appName => normalizeLocalName(appName) === normalizeLocalName(label))) return;
      const score = localMatchScore(normalized, label);
      if (score) add({ kind: "shortcut", name: label, path: fullPath, score });
    }, { count: 0 });
  }

  const state = { count: 0 };
  const excludedExtensions = new Set([".exe", ".msi", ".msp", ".bat", ".cmd", ".ps1", ".vbs", ".js", ".jse", ".scr", ".com", ".lnk", ".url"]);
  for (const root of uniqueRoots) {
    await collectFiles(root, async (fullPath, name) => {
      if (excludedExtensions.has(path.extname(name).toLowerCase())) return;
      const label = path.basename(name, path.extname(name));
      const score = Math.max(localMatchScore(normalized, label), localMatchScore(normalized, name));
      if (score) add({ kind: "file", name, path: fullPath, score });
    }, state);
    if (state.count >= 4000) break;
  }

  matches.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "es"));
  return matches.slice(0, 20);
}

async function openAnything(query) {
  const matches = await findLocalMatches(query);
  if (!matches.length) {
    throw new Error('No encontré archivos ni aplicaciones que coincidan con "' + String(query).trim() + '". Probá con más letras o con el nombre completo.');
  }
  const bestScore = matches[0].score;
  const best = matches.filter(item => item.score === bestScore);
  if (best.length > 1) {
    const options = best.slice(0, 5).map(item => item.name + (item.kind === "file" ? " · " + path.basename(path.dirname(item.path)) : "")).join(", ");
    throw new Error("Encontré varias coincidencias: " + options + ". Escribí un nombre más específico para elegir una.");
  }
  const item = best[0];
  if (item.kind === "builtin") {
    const spec = allowedApps[item.name];
    const child = spawn(spec.file, spec.args, { detached: true, stdio: "ignore", shell: false, windowsHide: false });
    child.on("error", () => {});
    child.unref();
  } else {
    const error = await shell.openPath(item.path);
    if (error) throw new Error(error);
  }
  return { ok: true, message: (item.kind === "file" ? "Abriendo el archivo " : "Abriendo la aplicación ") + item.name + "." };
}


function createPetCursorWindow() {
  if (petCursorWindow && !petCursorWindow.isDestroyed()) return petCursorWindow;
  const bounds = screen.getPrimaryDisplay().bounds;
  petCursorWindow = new BrowserWindow({
    x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
    frame: false, transparent: true, backgroundColor: "#00000000",
    hasShadow: false, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, alwaysOnTop: true, fullscreenable: false, show: false,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  petCursorWindow.setAlwaysOnTop(true, "screen-saver");
  petCursorWindow.setIgnoreMouseEvents(true, { forward: true });
  petCursorWindow.on("closed", () => { petCursorWindow = null; });
  petCursorWindow.loadFile(path.join(__dirname, "pet-cursor.html"));
  petCursorWindow.once("ready-to-show", () => petCursorWindow?.showInactive());
  return petCursorWindow;
}

function sendPetCursorState(state) {
  const win = createPetCursorWindow();
  const display = screen.getPrimaryDisplay();
  const payload = { ...state, originX: display.bounds.x, originY: display.bounds.y };
  const send = () => { if (petCursorWindow && !petCursorWindow.isDestroyed()) petCursorWindow.webContents.send("qbit:pet-cursor-state", payload); };
  if (win.webContents.isLoading()) win.webContents.once("did-finish-load", send); else send();
  win.showInactive();
  win.setAlwaysOnTop(true, "screen-saver");
}

function schedulePetCursorHide(delay = 6500) {
  if (petCursorHideTimer) clearTimeout(petCursorHideTimer);
  petCursorHideTimer = setTimeout(() => {
    if (petCursorWindow && !petCursorWindow.isDestroyed()) petCursorWindow.webContents.send("qbit:pet-cursor-state", { visible: false });
  }, delay);
}

async function invokePetScreenElement(x, y) {
  const px = Math.round(Number(x)), py = Math.round(Number(y));
  if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error("Coordenadas no válidas.");
  const script = `
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$point = [System.Windows.Point]::new(${px}, ${py})
$element = [System.Windows.Automation.AutomationElement]::FromPoint($point)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$depth = 0
while ($null -ne $element -and $depth -lt 9) {
  foreach ($patternId in @([System.Windows.Automation.InvokePattern]::Pattern,[System.Windows.Automation.SelectionItemPattern]::Pattern,[System.Windows.Automation.TogglePattern]::Pattern)) {
    $pattern = $null
    if ($element.TryGetCurrentPattern($patternId,[ref]$pattern)) {
      if ($pattern -is [System.Windows.Automation.InvokePattern]) { $pattern.Invoke(); "clicked"; exit 0 }
      if ($pattern -is [System.Windows.Automation.SelectionItemPattern]) { $pattern.Select(); "selected"; exit 0 }
      if ($pattern -is [System.Windows.Automation.TogglePattern]) { $pattern.Toggle(); "toggled"; exit 0 }
    }
  }
  $element = $walker.GetParent($element)
  $depth++
}
throw "No encontré un control que se pueda activar en esa posición."
`;
  return runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(script)], 12000);
}

async function dragPetScreenElement(x1, y1, x2, y2) {
  const values = [x1, y1, x2, y2].map(Number);
  if (!values.every(Number.isFinite)) throw new Error("Coordenadas de arrastre no válidas.");
  const [sx, sy, ex, ey] = values.map(Math.round);
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class QbitPetMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
}
"@
[QbitPetMouse]::SetCursorPos(${sx},${sy}) | Out-Null
Start-Sleep -Milliseconds 180
[QbitPetMouse]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
Start-Sleep -Milliseconds 120
[QbitPetMouse]::SetCursorPos(${ex},${ey}) | Out-Null
Start-Sleep -Milliseconds 250
[QbitPetMouse]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
"dragged"
`;
  return runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(script)], 12000);
}

ipcMain.handle("qbit:pet-cursor-move", (event, x, y, mode = "pointer") => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  const px = Number(x), py = Number(y);
  const display = screen.getPrimaryDisplay();
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < display.bounds.x || py < display.bounds.y || px >= display.bounds.x + display.bounds.width || py >= display.bounds.y + display.bounds.height) throw new Error("El punto está fuera de la pantalla principal.");
  sendPetCursorState({ visible: true, x: px, y: py, mode: mode === "hand" ? "hand" : "pointer" });
  schedulePetCursorHide();
  return { ok: true };
});

ipcMain.handle("qbit:pet-cursor-action", async (event, action, args = {}) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  const x = Number(args.x), y = Number(args.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Coordenadas no válidas.");
  sendPetCursorState({ visible: true, x, y, mode: "hand" });
  if (action === "tap") {
    const { response } = await dialog.showMessageBox(petWindow && !petWindow.isDestroyed() ? petWindow : undefined, { type: "question", title: "QBIT quiere tocar algo", message: "La mascota quiere activar un control de la pantalla.", detail: "Posición aproximada: " + x + ", " + y + ". ¿Le das permiso para tocarlo esta vez?", buttons: ["Permitir una vez", "Cancelar"], defaultId: 1, cancelId: 1, noLink: true });
    if (response !== 0) { schedulePetCursorHide(1000); return { ok: false, message: "Cancelaste el toque. No se activó ningún control." }; }
    await new Promise(resolve => setTimeout(resolve, 350));
    const result = await invokePetScreenElement(x, y);
    schedulePetCursorHide(3500);
    return { ok: true, message: "Toqué el elemento de la pantalla. " + result };
  }
  if (action === "drag") {
    const x2 = Number(args.x2), y2 = Number(args.y2);
    const { response } = await dialog.showMessageBox(petWindow && !petWindow.isDestroyed() ? petWindow : undefined, { type: "question", title: "QBIT quiere arrastrar algo", message: "La mascota quiere arrastrar un elemento de la pantalla.", detail: "Desde (" + x + ", " + y + ") hasta (" + x2 + ", " + y2 + "). Durante el arrastre se moverá el puntero real de Windows.", buttons: ["Permitir una vez", "Cancelar"], defaultId: 1, cancelId: 1, noLink: true });
    if (response !== 0) { schedulePetCursorHide(1000); return { ok: false, message: "Cancelaste el arrastre. No se movió nada." }; }
    const display = screen.getPrimaryDisplay().bounds;
    if (![x2, y2].every(Number.isFinite) || x2 < display.x || y2 < display.y || x2 >= display.x + display.width || y2 >= display.y + display.height) throw new Error("El destino del arrastre está fuera de la pantalla principal.");
    await new Promise(resolve => setTimeout(resolve, 250));
    sendPetCursorState({ visible: true, x, y, mode: "hand" });
    await new Promise(resolve => setTimeout(resolve, 120));
    sendPetCursorState({ visible: true, x: x2, y: y2, mode: "hand" });
    const result = await dragPetScreenElement(x, y, x2, y2);
    schedulePetCursorHide(3500);
    return { ok: true, message: "Terminé el arrastre. " + result };
  }
  throw new Error("Acción de cursor no reconocida.");
});

async function getPetOcrWorker() {
  if (!petOcrWorkerPromise) {
    petOcrWorkerPromise = (async () => {
      const { createWorker } = require("tesseract.js");
      return createWorker("spa", 1, {
        cachePath: path.join(app.getPath("userData"), "ocr-cache"),
        logger: () => {}
      });
    })().catch(error => {
      petOcrWorkerPromise = null;
      throw error;
    });
  }
  return petOcrWorkerPromise;
}

ipcMain.handle("qbit:pet-observe-screen", async event => {
  if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) {
    throw new Error("Solicitud no autorizada.");
  }
  const display = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 1600, height: 900 },
    fetchWindowIcons: false
  });
  if (!sources.length) throw new Error("Windows no devolvió ninguna pantalla para observar.");
  const source = sources.find(item => String(item.display_id) === String(display.id)) || sources[0];
  if (!source.thumbnail || source.thumbnail.isEmpty()) throw new Error("No pude capturar la pantalla.");
  const imageSize = source.thumbnail.getSize();
  const worker = await getPetOcrWorker();
  const { data } = await worker.recognize(source.thumbnail.toPNG());
  const items = (data.lines || [])
    .filter(line => String(line.text || "").trim())
    .slice(0, 60)
    .map(line => {
      const box = line.bbox || {};
      const x0 = Number(box.x0) || 0;
      const y0 = Number(box.y0) || 0;
      const x1 = Number(box.x1) || x0;
      const y1 = Number(box.y1) || y0;
      return {
        text: String(line.text || "").trim().slice(0, 300),
        x: Math.round(display.bounds.x + x0 * display.bounds.width / imageSize.width),
        y: Math.round(display.bounds.y + y0 * display.bounds.height / imageSize.height),
        width: Math.max(0, Math.round((x1 - x0) * display.bounds.width / imageSize.width)),
        height: Math.max(0, Math.round((y1 - y0) * display.bounds.height / imageSize.height)),
        confidence: Math.round(Number(line.confidence) || 0)
      };
    });
  return {
    ok: true,
    text: String(data.text || "").trim().slice(0, 9000),
    items,
    screen: { width: display.bounds.width, height: display.bounds.height, scaleFactor: display.scaleFactor },
    capturedAt: new Date().toISOString()
  };
});

ipcMain.handle("qbit:pet-settings-get", event => {
  if ((!mainWindow || event.sender !== mainWindow.webContents) && (!petWindow || event.sender !== petWindow.webContents)) throw new Error("Solicitud no autorizada.");
  return { ...petSettings };
});
ipcMain.handle("qbit:pet-settings-set", (event, settings) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  if (!settings || typeof settings !== "object") throw new Error("Configuración inválida.");
  petSettings = {
    visible: settings.visible === true,
    size: ["small", "normal", "large"].includes(settings.size) ? settings.size : "normal",
    animations: settings.animations === true
  };
  savePetSettings();
  if (petWindow && !petWindow.isDestroyed()) {
    const [x, y] = petWindow.getPosition();
    const base = petExpanded ? PET_LARGE : PET_SMALL;
    const scale = petScale();
    const width = Math.round(base.width * scale);
    const height = Math.round(base.height * scale);
    const pos = clampPetPosition(x, y, width, height);
    petWindow.setBounds({ x: pos.x, y: pos.y, width, height }, false);
    if (petSettings.visible) petWindow.show(); else petWindow.hide();
    sendPetSettings();
  } else if (petSettings.visible) createPetWindow();
  return { ...petSettings };
});
ipcMain.handle("qbit:pet-position-reset", event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  if (!petWindow || petWindow.isDestroyed()) createPetWindow();
  if (petWindow && !petWindow.isDestroyed()) {
    const area = screen.getPrimaryDisplay().workArea;
    const [width, height] = petWindow.getSize();
    const pos = clampPetPosition(area.x + area.width - width - 20, area.y + area.height - height - 24, width, height);
    petWindow.setPosition(pos.x, pos.y, false);
    petWindow.show();
    petSettings.visible = true;
    savePetSettings();
    sendPetSettings();
  }
  return true;
});

ipcMain.handle("qbit:pet-position", event => {
  if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return null;
  const [x, y] = petWindow.getPosition();
  return { x, y };
});
ipcMain.handle("qbit:pet-resize", (event, expanded) => {
  if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return false;
  resizePet(Boolean(expanded));
  return true;
});
ipcMain.handle("qbit:pet-move", (event, x, y) => {
  if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return false;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const [width, height] = petWindow.getSize();
  const pos = clampPetPosition(x, y, width, height);
  petWindow.setPosition(pos.x, pos.y, false);
  return true;
});
ipcMain.handle("qbit:pet-send-message", (event, rawText) => {
  if (!petWindow || event.sender !== petWindow.webContents) return false;
  if (typeof rawText !== "string" || !rawText.trim() || rawText.length > 12000) throw new Error("El mensaje no es válido.");
  const message = rawText.trim();
  // La mascota usa el renderer principal oculto; nunca mostrarlo ni enfocarlo.
  if (!mainWindow || mainWindow.isDestroyed()) createWindow(false);
  const target = mainWindow;
  if (!target || target.isDestroyed()) return false;
  const deliver = () => {
    if (mainWindow === target && !target.isDestroyed()) target.webContents.send("qbit:pet-message", message);
  };
  if (target.webContents.isLoading()) target.webContents.once("did-finish-load", deliver);
  else deliver();
  return true;
});
ipcMain.on("qbit:pet-reply", (event, rawText) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !petWindow || petWindow.isDestroyed()) return;
  if (typeof rawText === "string") petWindow.webContents.send("qbit:pet-reply", rawText.slice(0, 2000));
});
ipcMain.handle("qbit:pet-show-main", event => {
  if (!petWindow || event.sender !== petWindow.webContents) return false;
  createWindow();
  return true;
});
ipcMain.handle("qbit:pet-hide", event => {
  if (!petWindow || event.sender !== petWindow.webContents) return false;
  petWindow.hide();
  return true;
});

ipcMain.handle("qbit:web-artifact-result",(e,id,result)=>{
  if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");
  const key=String(id||"");const pending=webArtifactPending.get(key);if(!pending)return {ok:false};
  clearTimeout(pending.timer);webArtifactPending.delete(key);
  if(pending.socket.readyState===WebSocket.OPEN)pending.socket.send(JSON.stringify({type:"web_artifact_result",id:key,ok:true,result:String(result||"")}));
  return {ok:true};
});
ipcMain.handle("qbit:show-window",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");mainWindow.show();mainWindow.focus();return {ok:true};});
ipcMain.handle("qbit:connector-start",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return startConnectorServer();});
ipcMain.handle("qbit:connector-stop",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return stopConnectorServer();});
ipcMain.handle("qbit:connector-status",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return {running:!!connectorServer,connected:connectorConnected(),webBridgeConnected:webBridgeConnected(),extensionVersion:bundledExtensionVersion(),webExtensionVersion:bundledWebExtensionVersion()};});
ipcMain.handle("qbit:connector-open-folder",async e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");const extensionRoot=app.isPackaged?process.resourcesPath:getAppRoot();const err=await shell.openPath(extensionRoot);if(err)throw new Error(err);return {ok:true,path:extensionRoot};});
ipcMain.handle("qbit:connector-open-chrome",async e=>{
  if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");
  await startConnectorServer();
  const roots=[process.env.PROGRAMFILES,process.env["PROGRAMFILES(X86)"],process.env.LOCALAPPDATA].filter(Boolean);
  const candidates=[
    ...roots.map(root=>({name:"Google Chrome",id:"chrome",file:path.join(root,"Google","Chrome","Application","chrome.exe")})),
    ...roots.map(root=>({name:"Microsoft Edge",id:"edge",file:path.join(root,"Microsoft","Edge","Application","msedge.exe")})),
    ...roots.map(root=>({name:"Brave",id:"brave",file:path.join(root,"BraveSoftware","Brave-Browser","Application","brave.exe")}))
  ];
  const browser=candidates.find(item=>fs.existsSync(item.file));
  if(!browser)throw new Error("No encontré Chrome, Edge ni Brave instalado.");
  const extensionRoot=app.isPackaged?process.resourcesPath:getAppRoot();
  const extensionPaths=[
    path.join(extensionRoot,"browser-extension"),
    path.join(extensionRoot,"extension")
  ];
  for(const extensionPath of extensionPaths){
    if(!fs.existsSync(path.join(extensionPath,"manifest.json")))throw new Error("No encontré una extensión de QBIT: "+extensionPath);
  }
  const extensionArg=extensionPaths.join(",");
  const profilePath=path.join(app.getPath("userData"),"qbit-browser-profile",browser.id);
  fs.mkdirSync(profilePath,{recursive:true});
  const args=[
    `--user-data-dir=${profilePath}`,
    `--disable-extensions-except=${extensionArg}`,
    `--load-extension=${extensionArg}`,
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--no-first-run",
    "--no-default-browser-check",
    "--new-window",
    "https://www.google.com/"
  ];
  const child=spawn(browser.file,args,{detached:true,stdio:"ignore",windowsHide:false});
  child.once("error",err=>console.error("[QBIT] No se pudo iniciar el navegador optimizado:",err));
  child.unref();
  return {ok:true,browser:browser.name,profilePath,message:browser.name+" se inició con perfil independiente, flags de segundo plano y QBIT Extension cargada."};
});
ipcMain.handle("qbit:connector-ask",async(e,msg)=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return askBrowserAI(msg);});

ipcMain.handle("qbit:open-url", async (_event, rawUrl) => {
  if (typeof rawUrl !== "string") throw new Error("Dirección web inválida.");
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error("La dirección web no es válida."); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Solo se pueden abrir direcciones HTTP o HTTPS.");
  await shell.openExternal(parsed.href);
  return { ok: true };
});

ipcMain.handle("qbit:status", async () => {
  const cpus = os.cpus();
  const batteryText = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_Battery | Select-Object -First 1 -ExpandProperty EstimatedChargeRemaining) -join ''"], 5000).catch(() => "");
  const batteryPercent = /^\d{1,3}$/.test(batteryText) ? Number(batteryText) : null;
  return { os: os.type() + " " + os.release(), computer: os.hostname(), cpu: cpus[0]?.model || "No disponible", logicalProcessors: cpus.length, ramTotalGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)), ramFreeGB: Number((os.freemem() / 1024 ** 3).toFixed(1)), uptimeHours: Number((os.uptime() / 3600).toFixed(1)), batteryPercent };
});

ipcMain.handle("qbit:open-app", async (_event, appName) => {
  if (typeof appName !== "string") throw new Error("Nombre de aplicación inválido.");
  const key = appName.toLocaleLowerCase("es").trim();
  const appSpec = allowedApps[key];
  if (!appSpec) throw new Error("Esa aplicación no está en la lista permitida.");
  const child = spawn(appSpec.file, appSpec.args, { detached: true, stdio: "ignore", shell: false, windowsHide: false });
  child.on("error", () => {}); child.unref();
  return { ok: true, message: "Abriendo " + key + "." };
});

ipcMain.handle("qbit:open-anything", async (event, query) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  if (typeof query !== "string" || !query.trim() || query.length > 180) throw new Error("Nombre de archivo o aplicación inválido.");
  return openAnything(query.trim());
});

ipcMain.handle("qbit:open-folder", async (_event, folderName) => {
  if (typeof folderName !== "string") throw new Error("Carpeta inválida.");
  const key = folderName.toLocaleLowerCase("es").trim();
  const getPath = knownFolders[key];
  if (!getPath) throw new Error("Esa carpeta no está en la lista permitida.");
  const error = await shell.openPath(getPath());
  if (error) throw new Error(error);
  return { ok: true, message: "Abriendo " + key + "." };
});

ipcMain.handle("qbit:volume", async (_event, action, level) => {
  if (action === "set") {
    const target = Math.round(Number(level));
    if (!Number.isInteger(target) || target < 0 || target > 100) throw new Error("El volumen tiene que estar entre 0 y 100.");
    // Windows sube/baja de a 2% por tecla: bajamos todo y subimos hasta el nivel pedido.
    const ups = Math.round(target / 2);
    const setScript = "$src = 'using System; using System.Runtime.InteropServices; public static class QbitNativeKeys { [DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk, byte bScan, int dwFlags, int dwExtraInfo); }'; Add-Type -TypeDefinition $src; " +
      "for ($i = 0; $i -lt 50; $i++) { [QbitNativeKeys]::keybd_event(0xAE,0,0,0); [QbitNativeKeys]::keybd_event(0xAE,0,2,0) }; " +
      "for ($i = 0; $i -lt " + ups + "; $i++) { [QbitNativeKeys]::keybd_event(0xAF,0,0,0); [QbitNativeKeys]::keybd_event(0xAF,0,2,0) }";
    await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", setScript], 15000);
    return { ok: true, message: "Volumen al " + (ups * 2) + "%." };
  }
  if (!["up", "down", "mute"].includes(action)) throw new Error("Acción de volumen no permitida.");
  const virtualKey = action === "up" ? 0xAF : action === "down" ? 0xAE : 0xAD;
  const script = "$src = 'using System; using System.Runtime.InteropServices; public static class QbitNativeKeys { [DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk, byte bScan, int dwFlags, int dwExtraInfo); }'; Add-Type -TypeDefinition $src; [QbitNativeKeys]::keybd_event(" + virtualKey + ",0,0,0); [QbitNativeKeys]::keybd_event(" + virtualKey + ",0,2,0)";
  await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]);
  return { ok: true, message: action === "up" ? "Subiendo el volumen." : action === "down" ? "Bajando el volumen." : "Alternando silencio." };
});


const SETTINGS_PAGES = Object.freeze({
  system: "ms-settings:",
  display: "ms-settings:display",
  sound: "ms-settings:sound",
  network: "ms-settings:network",
  wifi: "ms-settings:network-wifi",
  bluetooth: "ms-settings:bluetooth",
  apps: "ms-settings:appsfeatures",
  personalization: "ms-settings:personalization",
  updates: "ms-settings:windowsupdate",
  storage: "ms-settings:storagesense",
  notifications: "ms-settings:notifications",
  privacy: "ms-settings:privacy"
});
ipcMain.handle("qbit:open-settings", async (_event, page) => {
  const uri = SETTINGS_PAGES[String(page || "system").toLowerCase()];
  if (!uri) throw new Error("Esa sección de Configuración no está habilitada.");
  await shell.openExternal(uri);
  return { ok: true, message: "Abriendo Configuración de Windows." };
});
ipcMain.handle("qbit:lock-pc", async () => {
  await runWindowsCommand("rundll32.exe", ["user32.dll,LockWorkStation"], 5000);
  return { ok: true, message: "Bloqueando la PC." };
});
ipcMain.handle("qbit:battery-info", async () => {
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$b=Get-CimInstance Win32_Battery | Select-Object -First 1; if($null -eq $b){'null'}else{$b | Select-Object Name,Status,EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | ConvertTo-Json -Compress}"], 7000);
  if (!raw || raw === "null") return { ok: true, message: "Windows no detecta una batería en este equipo." };
  let b; try { b = JSON.parse(raw); } catch { throw new Error("No pude interpretar los datos de batería de Windows."); }
  return { ok: true, message: "Batería: " + (b.EstimatedChargeRemaining ?? "desconocido") + "%\nEstado: " + (b.Status || "no disponible") + "\nTiempo estimado: " + (b.EstimatedRunTime && b.EstimatedRunTime < 71582788 ? b.EstimatedRunTime + " minutos" : "no disponible") };
});
ipcMain.handle("qbit:network-info", async () => {
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-NetIPConfiguration | Where-Object {$_.NetAdapter.Status -eq 'Up'} | Select-Object InterfaceAlias,@{N='IPv4';E={$_.IPv4Address.IPAddress -join ', '}},@{N='Gateway';E={$_.IPv4DefaultGateway.NextHop -join ', '}} | ConvertTo-Json -Compress"], 9000);
  if (!raw) return { ok: true, message: "Windows no informó conexiones de red activas." };
  let rows; try { rows = JSON.parse(raw); } catch { throw new Error("No pude interpretar la información de red."); }
  if (!Array.isArray(rows)) rows = [rows];
  return { ok: true, message: "Conexiones activas:\n" + rows.map(x => "• " + (x.InterfaceAlias || "Adaptador") + " · IP: " + (x.IPv4 || "sin IPv4") + " · Puerta de enlace: " + (x.Gateway || "no disponible")).join("\n") };
});
ipcMain.handle("qbit:media-control", async (_event, action) => {
  const keys = { play_pause: 0xB3, next: 0xB0, previous: 0xB1, stop: 0xB2 };
  const key = keys[String(action || "")];
  if (!key) throw new Error("Acción multimedia no permitida.");
  const script = "$src='using System; using System.Runtime.InteropServices; public static class QbitMediaKey { [DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk,byte bScan,int dwFlags,int dwExtraInfo); }'; Add-Type -TypeDefinition $src; [QbitMediaKey]::keybd_event(" + key + ",0,0,0); [QbitMediaKey]::keybd_event(" + key + ",0,2,0)";
  await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], 7000);
  const labels = { play_pause: "Reproducir o pausar", next: "Siguiente pista", previous: "Pista anterior", stop: "Detener reproducción" };
  return { ok: true, message: labels[action] + "." };
});

let qbitWorkspaceRoot = null;
function qbitWorkspaceAssertSender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud de Workspace no autorizada.");
  if (!qbitWorkspaceRoot) throw new Error("Primero abrí una carpeta de proyecto.");
}
function qbitWorkspaceResolve(relativePath, allowRoot=false) {
  if (!qbitWorkspaceRoot) throw new Error("No hay un proyecto abierto.");
  const raw=String(relativePath ?? "");
  if (!raw && allowRoot) return qbitWorkspaceRoot;
  if (!raw || raw.length>900 || path.isAbsolute(raw) || /^[a-z]:/i.test(raw)) throw new Error("La ruta del proyecto no es válida.");
  const parts=raw.replace(/\\/g,"/").split("/");
  if (parts.some(part=>!part || part==="." || part===".." || part.includes(":") || part.includes(String.fromCharCode(0)))) throw new Error("La ruta contiene segmentos no permitidos.");
  const target=path.resolve(qbitWorkspaceRoot,...parts);
  const relative=path.relative(qbitWorkspaceRoot,target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("La ruta intenta salir del proyecto.");
  return target;
}
async function qbitWorkspaceCheckExisting(target) {
  const stat=await fs.promises.lstat(target);
  if (stat.isSymbolicLink()) throw new Error("Workspace no permite acceder a enlaces simbólicos.");
  const real=await fs.promises.realpath(target);
  const relative=path.relative(qbitWorkspaceRoot,real);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("La ruta real sale de la carpeta del proyecto.");
  return stat;
}
ipcMain.handle("qbit:workspace-open-folder", async event => {
  if (!mainWindow || event.sender!==mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  const pick=await dialog.showOpenDialog(mainWindow,{title:"Abrir proyecto en QBIT Workspace",properties:["openDirectory"]});
  if(pick.canceled||!pick.filePaths?.[0])return{ok:false,cancelled:true};
  qbitWorkspaceRoot=await fs.promises.realpath(pick.filePaths[0]);
  return{ok:true,name:path.basename(qbitWorkspaceRoot),path:qbitWorkspaceRoot};
});
ipcMain.handle("qbit:workspace-list", async (event, relativePath="") => {
  qbitWorkspaceAssertSender(event);
  const dir=qbitWorkspaceResolve(relativePath,true),stat=await qbitWorkspaceCheckExisting(dir);
  if(!stat.isDirectory())throw new Error("La ubicación seleccionada no es una carpeta.");
  const items=await fs.promises.readdir(dir,{withFileTypes:true});
  const entries=[];
  for(const item of items.slice(0,500)){
    if(item.name.startsWith(".")&&[".git",".qbit"].includes(item.name))continue;
    if(item.isSymbolicLink())continue;
    const full=path.join(dir,item.name),rel=path.relative(qbitWorkspaceRoot,full).split(path.sep).join("/");
    try{
      const info=await fs.promises.lstat(full);
      if(info.isSymbolicLink())continue;
      if(info.isDirectory())entries.push({name:item.name,path:rel,type:"directory",size:0});
      else if(info.isFile())entries.push({name:item.name,path:rel,type:"file",size:info.size,ext:path.extname(item.name).slice(1).toLowerCase()});
    }catch{}
  }
  entries.sort((a,b)=>a.type===b.type?a.name.localeCompare(b.name):a.type==="directory"?-1:1);
  return{ok:true,entries,relativePath:String(relativePath||""),projectName:path.basename(qbitWorkspaceRoot)};
});
ipcMain.handle("qbit:workspace-read", async (event, relativePath) => {
  qbitWorkspaceAssertSender(event);
  const target=qbitWorkspaceResolve(relativePath),stat=await qbitWorkspaceCheckExisting(target);
  if(!stat.isFile())throw new Error("Solo se pueden abrir archivos.");
  if(stat.size>20*1024*1024)throw new Error("El archivo supera el límite de lectura de 20 MB.");
  const buffer=await fs.promises.readFile(target),ext=path.extname(target).slice(1).toLowerCase();
  const textExt=new Set(["txt","md","markdown","csv","tsv","json","jsonc","log","ini","conf","env","html","htm","css","scss","less","js","cjs","mjs","ts","tsx","jsx","py","ps1","bat","cmd","xml","yml","yaml","sql","java","c","cpp","h","hpp","sh","toml","rs","go","php","rb","swift","kt","gradle","properties","gitignore","dockerfile"]);
  let content=null;
  if(textExt.has(ext)){
    try{content=new TextDecoder("utf-8",{fatal:true}).decode(buffer);}catch{content=null;}
  }
  const mime=({pdf:"application/pdf",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",webp:"image/webp",svg:"image/svg+xml",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation"})[ext]||"application/octet-stream";
  return{ok:true,name:path.basename(target),path:String(relativePath),ext,size:stat.size,content,base64:content===null?buffer.toString("base64"):null,mime};
});
ipcMain.handle("qbit:workspace-write", async (event, relativePath, value, binary=false) => {
  qbitWorkspaceAssertSender(event);
  const target=qbitWorkspaceResolve(relativePath),stat=await qbitWorkspaceCheckExisting(target);
  if(!stat.isFile())throw new Error("El destino no es un archivo.");
  if(typeof value!=="string"||value.length>18*1024*1024)throw new Error("El contenido supera el límite permitido.");
  const buffer=binary?Buffer.from(value,"base64"):Buffer.from(value,"utf8");
  if(buffer.length>12*1024*1024)throw new Error("El archivo supera el límite de guardado de 12 MB.");
  const temp=target+".qbit-tmp-"+crypto.randomBytes(5).toString("hex");
  try{await fs.promises.writeFile(temp,buffer,{flag:"wx"});await fs.promises.rename(temp,target);}
  catch(error){await fs.promises.rm(temp,{force:true}).catch(()=>{});throw error;}
  return{ok:true,size:buffer.length};
});
async function qbitWorkspaceCheckParent(target) {
  const relative=path.relative(qbitWorkspaceRoot,path.dirname(target));
  let current=qbitWorkspaceRoot;
  for(const part of relative.split(path.sep).filter(Boolean)){
    current=path.join(current,part);
    const stat=await fs.promises.lstat(current);
    if(stat.isSymbolicLink()||!stat.isDirectory())throw new Error("No se permiten enlaces ni rutas externas dentro del proyecto.");
    const real=await fs.promises.realpath(current);
    const relative=path.relative(qbitWorkspaceRoot,real);
    if(relative.startsWith("..")||path.isAbsolute(relative))throw new Error("La carpeta de destino sale del proyecto.");
  }
}
ipcMain.handle("qbit:workspace-create-file", async (event, relativePath, content="") => {
  qbitWorkspaceAssertSender(event);
  const target=qbitWorkspaceResolve(relativePath);
  if(typeof content!=="string"||content.length>200000)throw new Error("El contenido inicial es demasiado grande.");
  await qbitWorkspaceCheckParent(target);
  try{await fs.promises.writeFile(target,content,{encoding:"utf8",flag:"wx"});}
  catch(error){if(error.code==="EEXIST")throw new Error("Ya existe un archivo con ese nombre.");throw error;}
  return{ok:true};
});
ipcMain.handle("qbit:workspace-create-folder", async (event, relativePath) => {
  qbitWorkspaceAssertSender(event);
  const target=qbitWorkspaceResolve(relativePath);
  await qbitWorkspaceCheckParent(target);
  await fs.promises.mkdir(target,{recursive:false});
  return{ok:true};
});

function resolveKnownUserPath(baseName, relativePath) {
  const baseKey = String(baseName || "").toLowerCase();
  const getBase = knownFolders[baseKey];
  if (!getBase || !["documentos", "descargas", "escritorio"].includes(baseKey)) throw new Error("Elegí una carpeta permitida: documentos, descargas o escritorio.");
  if (typeof relativePath !== "string" || !relativePath.trim() || relativePath.length > 220) throw new Error("La ruta relativa no es válida.");
  if (path.isAbsolute(relativePath) || /^[a-z]:/i.test(relativePath) || relativePath.split(/[\\/]+/).some(part => part === ".." || part === ".")) throw new Error("Solo se permiten rutas dentro de la carpeta elegida.");
  const base = path.resolve(getBase());
  const target = path.resolve(base, relativePath);
  if (!target.startsWith(base + path.sep)) throw new Error("La ruta sale de la carpeta permitida.");
  return target;
}
ipcMain.handle("qbit:create-folder", async (_event, base, relativePath) => {
  const target = resolveKnownUserPath(base, relativePath);
  await fs.promises.mkdir(target, { recursive: true });
  return { ok: true, message: "Carpeta creada: " + path.basename(target) + "." };
});
ipcMain.handle("qbit:create-file", async (_event, base, relativePath, content) => {
  const target = resolveKnownUserPath(base, relativePath);
  if (typeof content !== "string" || content.length > 20000) throw new Error("El contenido debe ser texto de hasta 20.000 caracteres.");
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try { await fs.promises.writeFile(target, content, { encoding: "utf8", flag: "wx" }); }
  catch (error) { if (error.code === "EEXIST") throw new Error("Ya existe un archivo con ese nombre. No lo sobrescribí."); throw error; }
  return { ok: true, message: "Archivo creado: " + path.basename(target) + "." };
});
ipcMain.handle("qbit:search-files", async (_event, query) => {
  if (typeof query !== "string" || !query.trim() || query.length > 100) throw new Error("Escribí un nombre para buscar.");
  const matches = await findLocalMatches(query.trim());
  return { ok: true, matches: matches.filter(x => x.kind === "file").slice(0, 12).map(x => ({ name: x.name, folder: path.basename(path.dirname(x.path)) })) };
});
ipcMain.handle("qbit:display-info", async () => {
  const primary = screen.getPrimaryDisplay().id;
  const displays = screen.getAllDisplays().map((d, i) => ({ index: i + 1, width: d.size.width, height: d.size.height, scale: d.scaleFactor, primary: d.id === primary }));
  return { ok: true, message: "Pantallas detectadas:\n" + displays.map(d => "• Pantalla " + d.index + (d.primary ? " (principal)" : "") + ": " + d.width + " × " + d.height + " · escala " + d.scale + "×").join("\n") };
});
async function readPowerPlanBrightness() {
  const script = "$q=powercfg /query SCHEME_CURRENT SUB_VIDEO VIDEONORMALLEVEL 2>$null; $m=[regex]::Matches(($q -join \"\n\"),'0x([0-9a-fA-F]{8})'); if($m.Count -gt 0){[Convert]::ToInt32($m[$m.Count-1].Groups[1].Value,16)}else{'unsupported'}";
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 8000).catch(() => "");
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}
async function setPowerPlanBrightness(target) {
  const script = "$ErrorActionPreference='SilentlyContinue'; powercfg /setacvalueindex SCHEME_CURRENT SUB_VIDEO VIDEONORMALLEVEL " + target + "; $ac=$LASTEXITCODE; powercfg /setdcvalueindex SCHEME_CURRENT SUB_VIDEO VIDEONORMALLEVEL " + target + "; powercfg /setactive SCHEME_CURRENT; if($ac -eq 0){'ok'}else{'unsupported'}";
  return (await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 10000)).trim();
}
async function applyBrightness(target) {
  const script = "$m=Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction SilentlyContinue | Select-Object -First 1; if($null -eq $m){'unsupported';exit}; $r=Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{Timeout=1;Brightness=" + target + "} -ErrorAction SilentlyContinue; if($null -eq $r){'unsupported'}elseif($r.ReturnValue -eq 0){'ok'}else{'failed:'+$r.ReturnValue}";
  const wmi = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 10000).catch(() => "unsupported");
  if (wmi.trim() === "ok") return "wmi";
  const fallback = await setPowerPlanBrightness(target).catch(() => "unsupported");
  if (fallback === "ok") return "powerplan";
  return wmi.trim().startsWith("failed:") ? wmi.trim() : "unsupported";
}
ipcMain.handle("qbit:brightness-info", async () => {
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$m=Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction SilentlyContinue | Select-Object -First 1; if($null -eq $m){'unsupported'}else{[string]$m.CurrentBrightness}"], 8000).catch(() => "");
  if (/^\d{1,3}$/.test(raw.trim())) return { ok: true, supported: true, level: Number(raw.trim()), message: "El brillo actual está al " + Number(raw.trim()) + "%." };
  const fallback = await readPowerPlanBrightness();
  if (fallback !== null) return { ok: true, supported: true, level: fallback, source: "powerplan", message: "El nivel configurado en el plan de energía es " + fallback + "%. Puede no coincidir con el brillo físico actual." };
  return { ok: false, supported: false, message: "Windows no ofrece un control de brillo compatible mediante WMI ni mediante el plan de energía. Puede ser una limitación del controlador o de la pantalla." };
});
ipcMain.handle("qbit:brightness-set", async (_event, level) => {
  const target = Number(level);
  if (!Number.isInteger(target) || target < 0 || target > 100) throw new Error("El brillo tiene que ser un número entero entre 0 y 100.");
  const method = await applyBrightness(target);
  if (method === "unsupported") return { ok: false, supported: false, message: "Windows no pudo modificar el brillo mediante WMI ni el plan de energía. Revisá el controlador de pantalla." };
  if (method.startsWith("failed:")) throw new Error("Windows no pudo aplicar el brillo. Código: " + method);
  return { ok: true, message: "Brillo establecido al " + target + "%." + (method === "powerplan" ? " Se aplicó mediante el plan de energía." : "") };
});
ipcMain.handle("qbit:brightness-adjust", async (_event, delta) => {
  const step = Number(delta);
  if (![10, -10].includes(step)) throw new Error("Ajuste de brillo no permitido.");
  let raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$m=Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction SilentlyContinue | Select-Object -First 1; if($null -eq $m){'unsupported'}else{[string]$m.CurrentBrightness}"], 8000).catch(() => "");
  let current = /^\d{1,3}$/.test(raw.trim()) ? Number(raw.trim()) : await readPowerPlanBrightness();
  if (current === null) return { ok: false, supported: false, message: "No pude leer un nivel de brillo para ajustarlo. El controlador puede no ofrecer ese control." };
  const target = Math.max(0, Math.min(100, current + step));
  const method = await applyBrightness(target);
  if (method === "unsupported") return { ok: false, supported: false, message: "Windows no pudo modificar el brillo mediante WMI ni el plan de energía." };
  if (method.startsWith("failed:")) throw new Error("Windows no pudo modificar el brillo. Código: " + method);
  return { ok: true, message: "Brillo ajustado al " + target + "%." + (method === "powerplan" ? " Se aplicó mediante el plan de energía." : "") };
});

const qbitManageFiles = createFileOperations({ fs, path, app, dialog, shell, spawn });
ipcMain.handle("qbit:manage-files", async (event, action, args = {}) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud de administración de archivos no autorizada.");
  if (typeof action !== "string" || action.length > 40) throw new Error("La operación de archivos no es válida.");
  return qbitManageFiles(action, args && typeof args === "object" ? args : {});
});

const qbitTimers=new Map();
function qbitPowerShellQuote(v){return "'"+String(v).replace(/'/g,"''")+"'";}
async function findArtifactFile(query){if(typeof query!=="string"||!query.trim()||query.length>100)throw new Error("Indicá el nombre del archivo.");const a=(await findLocalMatches(query.trim())).filter(x=>x.kind==="file");if(!a.length)throw new Error("No encontré ese archivo en tus carpetas habituales.");if(a.length>1&&a[0].score===a[1].score)throw new Error("Encontré varios archivos parecidos. Indicá un nombre más exacto.");return a[0];}
ipcMain.handle("qbit:empty-recycle-bin",async()=>{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Clear-RecycleBin -Force -ErrorAction Stop"],20000);return{ok:true,message:"La Papelera de reciclaje quedó vacía."};});
ipcMain.handle("qbit:get-processes",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 ProcessName,Id,@{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}} | ConvertTo-Json -Compress"],10000);let a=JSON.parse(raw||"[]");if(!Array.isArray(a))a=[a];return{ok:true,message:"Procesos activos (hasta 15):\n"+a.map(x=>"• "+x.ProcessName+" · PID "+x.Id+" · RAM "+x.RAM_MB+" MB").join("\n")};});
ipcMain.handle("qbit:cpu-usage",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average"],8000);const n=Number(raw);if(!Number.isFinite(n))throw new Error("No pude medir el uso del procesador.");return{ok:true,message:"Uso del procesador (muestra de Windows): "+n.toFixed(0)+"%."};});
ipcMain.handle("qbit:ram-usage",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","$o=Get-CimInstance Win32_OperatingSystem;$t=[math]::Round($o.TotalVisibleMemorySize/1MB,2);$f=[math]::Round($o.FreePhysicalMemory/1MB,2);@{total=$t;free=$f;used=[math]::Round($t-$f,2);percent=[math]::Round((($t-$f)/$t)*100,1)}|ConvertTo-Json -Compress"],8000);const x=JSON.parse(raw);return{ok:true,message:"RAM: "+x.used+" GB usados de "+x.total+" GB ("+x.percent+"%). Libres: "+x.free+" GB."};});
ipcMain.handle("qbit:disk-usage",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,@{N='TotalGB';E={[math]::Round($_.Size/1GB,1)}},@{N='FreeGB';E={[math]::Round($_.FreeSpace/1GB,1)}} | ConvertTo-Json -Compress"],9000);let a=JSON.parse(raw||"[]");if(!Array.isArray(a))a=[a];return{ok:true,message:"Espacio en discos:\n"+a.map(x=>"• "+x.DeviceID+" · "+(x.TotalGB-x.FreeGB).toFixed(1)+" GB usados de "+x.TotalGB+" GB · "+x.FreeGB+" GB libres").join("\n")};});
ipcMain.handle("qbit:night-light-settings",async()=>{await shell.openExternal("ms-settings:nightlight");return{ok:true,message:"Abrí la configuración de Luz nocturna. Activala o desactivala desde ese panel; Windows no ofrece un interruptor universal compatible para automatizarlo desde QBIT."};});
ipcMain.handle("qbit:toggle-wifi",async(_e,action)=>{
  const value=String(action??"").trim().toLocaleLowerCase("es");
  const onValues=new Set(["on","activar","activá","activa","encender","encendé","prender","prendé","habilitar","habilitá","enable","enabled","true","1","sí","si"]);
  const offValues=new Set(["off","desactivar","desactivá","desactiva","apagar","apagá","disable","disabled","false","0","no"]);
  if(!onValues.has(value)&&!offValues.has(value))throw new Error("Indicá la acción: 'on' para activar o 'off' para desactivar el Wi-Fi.");
  const on=onValues.has(value);
  const script="$ErrorActionPreference='Stop';$a=Get-NetAdapter -Physical | Where-Object {$_.Name -match 'Wi-?Fi|WLAN|Wireless' -or $_.InterfaceDescription -match 'Wi-?Fi|WLAN|Wireless'} | Select-Object -First 1;if($null -eq $a){'missing';exit};if("+String(on).toLowerCase()+"){Enable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop}else{Disable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop};'ok'";
  let r;
  try{r=(await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],15000)).trim();}
  catch(e){throw new Error("Windows no pudo cambiar el Wi-Fi. Verificá que QBIT tenga permisos de administrador. "+e.message);}
  if(r==="missing")throw new Error("No encontré un adaptador Wi-Fi físico. Revisá el nombre del adaptador en Administrador de dispositivos.");
  if(r!=="ok")throw new Error("Windows no confirmó el cambio del Wi-Fi.");
  return{ok:true,message:on?"Wi-Fi activado.":"Wi-Fi desactivado."};
});
ipcMain.handle("qbit:minimize-all",async()=>{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","(New-Object -ComObject Shell.Application).MinimizeAll()"],7000);return{ok:true,message:"Minimicé todas las ventanas."};});
ipcMain.handle("qbit:restore-all",async()=>{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","(New-Object -ComObject Shell.Application).UndoMinimizeAll()"],7000);return{ok:true,message:"Restauré las ventanas minimizadas."};});
function validateProcessQuery(q){if(typeof q!=="string"||!q.trim()||q.length>80||!/^[\p{L}\p{N} ._-]+$/u.test(q.trim()))throw new Error("Indicá un nombre de aplicación válido.");return q.trim();}
ipcMain.handle("qbit:focus-app",async(_e,q)=>{const n=validateProcessQuery(q),s="$p=Get-Process | Where-Object {$_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "+qbitPowerShellQuote("*"+n+"*")+")} | Select-Object -First 1;if($null -eq $p){'missing';exit};$w=New-Object -ComObject WScript.Shell;if($w.AppActivate([int]$p.Id)){'ok'}else{'failed'}";const r=(await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command",s],8000)).trim();if(r==="missing")throw new Error("No encontré una ventana abierta que coincida con "+n+".");if(r!=="ok")throw new Error("Windows no pudo activar esa ventana.");return{ok:true,message:"Puse "+n+" en primer plano."};});
ipcMain.handle("qbit:close-window",async(_e,q)=>{const n=validateProcessQuery(q),s="$p=Get-Process | Where-Object {$_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "+qbitPowerShellQuote("*"+n+"*")+")} | Select-Object -First 1;if($null -eq $p){'missing';exit};if($p.CloseMainWindow()){'sent'}else{'failed'}";const r=(await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command",s],8000)).trim();if(r==="missing")throw new Error("No encontré una ventana abierta que coincida con "+n+".");if(r!=="sent")throw new Error("La aplicación no aceptó la solicitud de cierre.");return{ok:true,message:"Envié la solicitud de cierre a "+n+". Si tiene cambios sin guardar, la aplicación puede pedirte confirmación."};});
ipcMain.handle("qbit:open-file-location",async(_e,q)=>{const x=await findArtifactFile(q);shell.showItemInFolder(x.path);return{ok:true,message:"Mostrando "+x.name+" en su carpeta."};});
ipcMain.handle("qbit:file-info",async(_e,q)=>{const x=await findArtifactFile(q),s=await fs.promises.stat(x.path);return{ok:true,message:"Archivo: "+x.name+"\nUbicación: "+path.dirname(x.path)+"\nTamaño: "+(s.size/1024).toFixed(1)+" KB\nModificado: "+s.mtime.toLocaleString("es-AR")};});
ipcMain.handle("qbit:zip-file",async(_e,q)=>{const x=await findArtifactFile(q),dest=x.path+".zip";if(fs.existsSync(dest))throw new Error("Ya existe "+path.basename(dest)+". No lo sobrescribí.");await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Compress-Archive -LiteralPath "+qbitPowerShellQuote(x.path)+" -DestinationPath "+qbitPowerShellQuote(dest)+" -ErrorAction Stop"],20000);return{ok:true,message:"Creé el archivo ZIP: "+dest};});
ipcMain.handle("qbit:unzip-file",async(_e,q)=>{const x=await findArtifactFile(q);if(path.extname(x.path).toLowerCase()!==".zip")throw new Error("El archivo elegido no tiene extensión .zip.");const dest=path.join(path.dirname(x.path),path.basename(x.path,path.extname(x.path)));if(fs.existsSync(dest))throw new Error("Ya existe la carpeta de destino. No mezclé ni sobrescribí archivos.");await fs.promises.mkdir(dest,{recursive:false});try{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Expand-Archive -LiteralPath "+qbitPowerShellQuote(x.path)+" -DestinationPath "+qbitPowerShellQuote(dest)+" -ErrorAction Stop"],30000);}catch(e){await fs.promises.rm(dest,{recursive:true,force:true}).catch(()=>{});throw e;}return{ok:true,message:"Extraje el ZIP en "+dest};});
ipcMain.handle("qbit:read-text-file",async(_e,q)=>{const x=await findArtifactFile(q),ext=path.extname(x.path).toLowerCase();if(![".txt",".md",".csv",".json",".log",".ini"].includes(ext))throw new Error("Por seguridad solo puedo leer TXT, MD, CSV, JSON, LOG e INI.");const st=await fs.promises.stat(x.path);if(st.size>30000)throw new Error("El archivo supera los 30 KB permitidos.");const content=await fs.promises.readFile(x.path,"utf8");return{ok:true,message:"Contenido de "+x.name+":\n"+content};});
ipcMain.handle("qbit:show-notification",async(_e,title,message)=>{const t=String(title||"QBIT").slice(0,80),b=String(message||"").slice(0,240);if(!b.trim())throw new Error("La notificación necesita un mensaje.");new Notification({title:t,body:b}).show();return{ok:true,message:"Notificación mostrada."};});
ipcMain.handle("qbit:set-timer",async(_e,seconds,label)=>{const d=Number(seconds);if(!Number.isInteger(d)||d<1||d>86400)throw new Error("El temporizador debe durar entre 1 y 86400 segundos.");const id="default",title=String(label||"Temporizador").slice(0,80),prev=qbitTimers.get(id);if(prev)clearTimeout(prev);const timer=setTimeout(()=>{qbitTimers.delete(id);new Notification({title:"QBIT · "+title,body:"¡Terminó el temporizador!"}).show();},d*1000);qbitTimers.set(id,timer);return{ok:true,message:"Temporizador iniciado: "+title+" ("+d+" segundos)."};});
ipcMain.handle("qbit:cancel-timer",async(_e,id)=>{const key=String(id||"default"),timer=qbitTimers.get(key);if(!timer)return{ok:true,message:"No había un temporizador activo con ese ID."};clearTimeout(timer);qbitTimers.delete(key);return{ok:true,message:"Temporizador cancelado."};});
ipcMain.handle("qbit:tts-voices", async event => {
  if (!isQbitTtsSender(event.sender)) throw new Error("No autorizado.");
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech -ErrorAction Stop; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; try { $items=@($s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { [pscustomobject]@{ name=$_.VoiceInfo.Name; culture=$_.VoiceInfo.Culture.Name; id=$_.VoiceInfo.Id } }); ConvertTo-Json -InputObject $items -Compress -Depth 4 } finally { $s.Dispose() }";
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], 15000);
  let voices = JSON.parse(raw || "[]");
  if (!Array.isArray(voices)) voices = [voices];
  return voices.filter(v => v && typeof v.name === "string" && typeof v.id === "string");
});
ipcMain.handle("qbit:tts-speak", async (event, text, voiceId) => {
  if (!isQbitTtsSender(event.sender)) throw new Error("No autorizado.");
  const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 3500);
  const id = String(voiceId || "").slice(0, 500);
  if (!clean || !id) throw new Error("Falta el texto o la voz.");
  stopQbitTts(event.sender.id);
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech -ErrorAction Stop; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; try { $voiceId=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + Buffer.from(id, "utf8").toString("base64") + "')); $text=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + Buffer.from(clean, "utf8").toString("base64") + "')); $voice=$s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Id -eq $voiceId } | Select-Object -First 1; if($null -eq $voice){throw 'La voz seleccionada ya no está instalada.'}; $s.SelectVoice($voice.VoiceInfo.Name); $s.Speak($text) } finally { $s.Dispose() }";
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encodePowerShell(script)], { windowsHide: true, shell: false, stdio: ["ignore", "ignore", "pipe"] });
  qbitTtsProcesses.set(event.sender.id, child);
  let stderr = "";
  child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
  child.on("error", error => { if (qbitTtsProcesses.get(event.sender.id) === child) qbitTtsProcesses.delete(event.sender.id); console.warn("[QBIT TTS]", error.message); });
  child.on("close", code => {
    if (qbitTtsProcesses.get(event.sender.id) === child) qbitTtsProcesses.delete(event.sender.id);
    if (code !== 0 && stderr.trim()) console.warn("[QBIT TTS]", stderr.trim());
  });
  return { ok: true };
});
ipcMain.handle("qbit:tts-stop", event => {
  if (!isQbitTtsSender(event.sender)) throw new Error("No autorizado.");
  stopQbitTts(event.sender.id);
  return { ok: true };
});
ipcMain.handle("qbit:audio-devices",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-CimInstance Win32_SoundDevice | Select-Object Name,Status | ConvertTo-Json -Compress"],8000);let a=JSON.parse(raw||"[]");if(!Array.isArray(a))a=[a];return{ok:true,message:a.length?"Dispositivos de audio detectados:\n"+a.map(x=>"• "+x.Name+" · "+(x.Status||"estado no disponible")).join("\n"):"Windows no informó dispositivos de audio."};});

ipcMain.handle("qbit:clipboard-write", async (_event, value) => {
  if (typeof value !== "string" || !value.length || value.length > 20000) throw new Error("El texto debe tener entre 1 y 20.000 caracteres.");
  clipboard.writeText(value);
  return { ok: true, message: "Texto copiado al portapapeles." };
});

ipcMain.handle("qbit:automation", async (_event, taskName) => {
  if (taskName !== "study") throw new Error("Automatización desconocida.");
  for (const file of ["calc.exe", "notepad.exe"]) { const child = spawn(file, [], { detached: true, stdio: "ignore", shell: false }); child.on("error", () => {}); child.unref(); }
  const error = await shell.openPath(app.getPath("documents"));
  if (error) throw new Error(error);
  return { ok: true, message: "Preparé el entorno de estudio: calculadora, Bloc de notas y Documentos." };
});

app.whenReady().then(() => {
  protocol.handle("qbit", request => {
    let valid=false;
    try{valid=qbitBrowserIsCanonicalHomeUrl(request.url);}catch{}
    if(!valid)return new Response("Not found",{status:404,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}});
    return new Response(qbitBrowserHomeHtml(),{status:200,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
  });
  app.setAppUserModelId("com.gotti23b.qbit");
  setupDisplayCapture();
  startConnectorServer().catch(error=>console.warn("[QBIT] No se pudo iniciar el puente local automáticamente:",error.message||error));
  loadPetSettings();
  createTray();
  // El arranque automático carga el renderer oculto para mantener la sesión,
  // la presencia y la cola de comandos; el icono de bandeja permite abrirlo.
  createWindow(!backgroundLaunch);
  if (!backgroundLaunch) createPetWindow();
  setupAutoUpdater();
});
app.on("before-quit", () => { isQuitting = true; stopConnectorServer(); if (petCursorHideTimer) clearTimeout(petCursorHideTimer); if (petCursorWindow && !petCursorWindow.isDestroyed()) petCursorWindow.destroy(); if (petOcrWorkerPromise) petOcrWorkerPromise.then(worker => worker.terminate()).catch(() => {}); });
app.on("window-all-closed", () => {
  if (isQuitting) app.quit();
});
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
    createPetWindow();
  } else if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
});
