const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, screen, dialog, clipboard, Notification, desktopCapturer, session, safeStorage, protocol } = require("electron");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { spawn, execFile } = require("node:child_process");
const http = require("node:http");
const crypto = require("node:crypto");
const { createQbitBrowser } = require("qbit-browser/src/index.cjs");
const { createFileOperations } = require("./file-operations.cjs");
const { createSpotifyIntegration } = require("./spotify.cjs");
const WebSocket = require("ws");
let autoUpdater = null;
try { ({ autoUpdater } = require("electron-updater")); } catch { autoUpdater = null; }

// Declarar el esquema antes de app.whenReady() permite que Chromium lo trate como seguro.
protocol.registerSchemesAsPrivileged([{ scheme: "qbit", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// Segundo plano: ninguna ventana de QBIT (chat, mascota, navegador) se pausa al
// minimizarse, quedar tapada o perder el foco. Así el chat y el conector siguen activos.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

let mainWindow;
let petWindow;
let petCursorWindow = null;
let petCursorHideTimer = null;
let tray;
let isQuitting = false;
const backgroundLaunch = process.argv.includes("--qbit-background");
let connectorServer=null,connectorSocket=null;
const connectorPending=new Map();
const webArtifactPending=new Map();
let petExpanded = false;
let petOcrWorkerPromise = null;
// Los canales "qbit:" solo los atienden las ventanas propias de QBIT (chat, mascota y manito),
// con su página local cargada. Una página web nunca llega a estos permisos (abrir programas,
// archivos, volumen, etc.), aunque algún día se colara en una de esas ventanas.
function isQbitAppSender(event) {
  const sender = event?.sender;
  if (!sender || sender.isDestroyed()) return false;
  const own = [mainWindow, petWindow, petCursorWindow].some(win => win && !win.isDestroyed() && win.webContents === sender);
  const frameUrl = String(event.senderFrame?.url || "");
  return own && frameUrl.startsWith("file:");
}
const qbitIpc = {
  handle(channel, listener) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isQbitAppSender(event)) throw new Error("Solicitud no autorizada.");
      return listener(event, ...args);
    });
  },
  on(channel, listener) {
    ipcMain.on(channel, (event, ...args) => { if (isQbitAppSender(event)) listener(event, ...args); });
  }
};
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


const connectorSockets=new Set();
function connectorConnected(){return [...connectorSockets].some(s=>s.readyState===WebSocket.OPEN);}
// Para enviar consultas de IA se prefiere la extensión del navegador externo (Chrome/Edge):
// las pestañas de IA de QBIT Browser ya se atienden directamente. Si no hay otra, se usa la integrada.
function pickConnectorSocket(){
  const open=[...connectorSockets].filter(s=>s.readyState===WebSocket.OPEN&&s.qbitRole==="qbit-extension");
  const integrated=qbitBrowser.integratedExtensionId();
  return open.reverse().find(s=>s.qbitExtensionId!==integrated)||open[0]||null;
}
function notifyConnectorState(){
  if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send("qbit:connector-state",{running:!!connectorServer,connected:connectorConnected()});
}
function bundledExtensionVersion(){
  const dir=app.isPackaged?path.join(process.resourcesPath,"browser-extension"):path.join(getAppRoot(),"browser-extension");
  try{return JSON.parse(fs.readFileSync(path.join(dir,"manifest.json"),"utf8")).version||null;}catch{return null;}
}
function startConnectorServer(){
  if(connectorServer)return Promise.resolve({ok:true,message:"El conector ya está iniciado."});
  return new Promise((resolve,reject)=>{
    const server=new WebSocket.Server({host:"127.0.0.1",port:17614,path:"/qbit-extension",maxPayload:65536});
    connectorServer=server;
    server.once("listening",()=>{notifyConnectorState();resolve({ok:true,message:"Conector local iniciado. Esperando QBIT Extension."});});
    server.once("error",err=>{
      connectorServer=null;
      reject(new Error(err.code==="EADDRINUSE"?"El puerto 17614 ya está ocupado. Cerrá la otra instancia de QBIT.":err.message));
    });
    server.on("connection",(socket,request)=>{
      if(!/^chrome-extension:\/\/[a-p]{32}$/.test(String(request.headers.origin||""))){socket.close(1008,"Origen no permitido");return;}
      socket.qbitRole=null;
      socket.on("message",raw=>{
        let msg;
        try{msg=JSON.parse(String(raw));}catch{return;}
        if(msg.type==="hello"){
          if(msg.role!=="qbit-extension"&&msg.role!=="desktop-ai"){socket.close(1008,"Se requiere QBIT Extension unificada");return;}
          // Se aceptan varias extensiones a la vez (no se desconectan entre sí).
          socket.qbitRole="qbit-extension";
          socket.qbitExtensionId=String(request.headers.origin||"").replace("chrome-extension://","");
          connectorSockets.add(socket);
          connectorSocket=socket;
          socket.send(JSON.stringify({type:"hello_ack",role:"qbit-extension"}));
          const bundled=bundledExtensionVersion();
          if(bundled&&msg.version&&isNewerVersion(bundled,String(msg.version)))socket.send(JSON.stringify({type:"reload_extension",version:bundled}));
          notifyConnectorState();
          return;
        }
        if(msg.type==="ai_result"&&socket.qbitRole==="qbit-extension"&&typeof msg.id==="string"){
          const pending=connectorPending.get(msg.id);
          if(!pending)return;
          clearTimeout(pending.timer);
          connectorPending.delete(msg.id);
          msg.ok&&typeof msg.answer==="string"?pending.resolve({answer:msg.answer,provider:String(msg.provider||"IA del navegador")}):pending.reject(new Error(String(msg.error||"La IA no pudo responder.")));
          return;
        }
        if(msg.type==="web_artifact_request"&&socket.qbitRole==="qbit-extension"&&typeof msg.id==="string"&&msg.call&&typeof msg.call==="object"){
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
        connectorSockets.delete(socket);
        if(connectorSocket===socket){
          connectorSocket=pickConnectorSocket();
          if(!connectorSocket)for(const [id,p] of connectorPending){clearTimeout(p.timer);p.reject(new Error("QBIT Extension se desconectó."));connectorPending.delete(id);}
        }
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
  for(const socket of connectorSockets){try{socket.close(1000,"Desconectado desde QBIT");}catch{}}
  connectorSockets.clear();
  connectorSocket=null;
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
qbitIpc.handle("qbit:update-state-get", e => {
  if (!mainWindow || e.sender !== mainWindow.webContents) throw new Error("No autorizado.");
  return { ...updateState, current: app.getVersion() };
});
qbitIpc.handle("qbit:update-check", async e => {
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
qbitIpc.handle("qbit:auth-storage-get", (event, key) => {
  if (!isMainAuthStorageSender(event.sender) || typeof key !== "string" || key.length > 180) throw new Error("No autorizado.");
  const store = readQbitAuthStore();
  return typeof store[key] === "string" ? store[key] : null;
});
qbitIpc.handle("qbit:auth-storage-set", (event, key, value) => {
  if (!isMainAuthStorageSender(event.sender) || typeof key !== "string" || key.length > 180 || typeof value !== "string" || value.length > 100000) throw new Error("No autorizado.");
  const store = readQbitAuthStore();
  store[key] = value;
  writeQbitAuthStore(store);
  return true;
});
qbitIpc.handle("qbit:auth-storage-remove", (event, key) => {
  if (!isMainAuthStorageSender(event.sender) || typeof key !== "string" || key.length > 180) throw new Error("No autorizado.");
  const store = readQbitAuthStore();
  delete store[key];
  writeQbitAuthStore(store);
  return true;
});
qbitIpc.handle("qbit:app-version", () => app.getVersion());
const spotify = createSpotifyIntegration({ app, shell, safeStorage });

qbitIpc.handle("qbit:spotify-connect", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.connect();
});
qbitIpc.handle("qbit:spotify-disconnect", e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.disconnect();
});
qbitIpc.handle("qbit:spotify-status", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.status();
});
qbitIpc.handle("qbit:spotify-search", async (e, query, type, limit) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.search(query, type, limit);
});
qbitIpc.handle("qbit:spotify-playlists", async (e, limit) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.playlists(limit);
});
qbitIpc.handle("qbit:spotify-create-playlist", async (e, name, description, isPublic) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.createPlaylist(name, description, isPublic);
});
qbitIpc.handle("qbit:spotify-add-tracks", async (e, playlistId, uris) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.addTracks(playlistId, uris);
});
qbitIpc.handle("qbit:spotify-current", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.currentPlayback();
});
qbitIpc.handle("qbit:spotify-devices", async e => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.devices();
});
qbitIpc.handle("qbit:spotify-playback", async (e, action, deviceId) => {
  if (!isMainAuthStorageSender(e.sender)) throw new Error("No autorizado.");
  return spotify.playback(action, deviceId);
});


function getAppRoot() {
  const candidates = [path.join(__dirname, ".."), path.join(__dirname, "..", "..")];
  return candidates.find(candidate => fs.existsSync(path.join(candidate, "index.html"))) || candidates[0];
}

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

// ── QBIT Browser ────────────────────────────────────────────────────────────
// El navegador integrado vive en windows/electron/browser/ (pestañas, descargas,
// extensiones de Chrome Web Store, menús, páginas internas qbit://, etc.).
const qbitBrowser = createQbitBrowser({ getAppRoot: () => getAppRoot(), classroomConnect: () => qbitClassroomConnect() });
async function askBrowserAI(message){
 if(typeof message!=="string"||!message.trim()||message.length>12000)throw new Error("Mensaje no válido.");
 // 1) Una pestaña de IA abierta en QBIT Browser (aunque no sea la pestaña visible).
 const fromTab=await qbitBrowser.askAI(message);
 if(fromTab)return fromTab;
 // 2) Una pestaña de IA abierta en la app QBIT Browser, si está abierta.
 const link=await connectStandalone();
 if(link){try{const fromApp=await standaloneRequest(link,"ask_ai",{message},900000);if(fromApp)return fromApp;}catch{}}
 // 3) QBIT Extension conectada (la integrada en QBIT Browser o la de Chrome/Edge).
 const socket=pickConnectorSocket();
 if(socket){
  const id=crypto.randomUUID();
  return await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{connectorPending.delete(id);reject(new Error("La IA todavía no terminó de responder. El mensaje se envió; revisá la conversación en la pestaña del proveedor y volvé a intentar si hace falta."));},900000);connectorPending.set(id,{resolve,reject,timer});try{socket.send(JSON.stringify({type:"dispatch_ai",id,provider:"auto",message:message.slice(0,12000)}));}catch(error){clearTimeout(timer);connectorPending.delete(id);reject(new Error("Se perdió la conexión con la extensión de IA: "+(error?.message||error)));}});
 }
 throw new Error("No hay una pestaña de IA lista en QBIT Browser ni una extensión conectada. Abrí ChatGPT, Gemini, Claude, DeepSeek o Qwen y esperá a que termine de cargar.");
}

// QBIT Browser instalado como app aparte (repo Gotti23b/QBIT-Browser): si está, QBIT abre ese en
// lugar del navegador de adentro. Su instalador lo registra en Windows como navegador.
let standaloneBrowserCache={at:0,path:null};
function findStandaloneBrowser(){
  if(process.platform!=="win32")return Promise.resolve(null);
  if(Date.now()-standaloneBrowserCache.at<30000)return Promise.resolve(standaloneBrowserCache.path);
  const key="\\Software\\Clients\\StartMenuInternet\\QBIT Browser\\shell\\open\\command";
  const query=hive=>new Promise(resolve=>execFile("reg",["query",hive+key,"/ve"],{windowsHide:true},(error,stdout)=>{
    const m=!error&&String(stdout).match(/REG_SZ\s+"?([^"\r\n]+?\.exe)"?/i);
    resolve(m&&fs.existsSync(m[1])?m[1]:null);
  }));
  return query("HKCU").then(found=>found||query("HKLM")).then(found=>{standaloneBrowserCache={at:Date.now(),path:found};return found;});
}
// Conexión con la app QBIT Browser para que el agente del chat la maneje. La app publica su
// puerto y una clave en control.json, dentro de su carpeta de datos (solo la lee esta cuenta).
let standaloneLink=null;
function readStandaloneControl(){
  try{
    const info=JSON.parse(fs.readFileSync(path.join(app.getPath("appData"),"QBIT Browser","control.json"),"utf8"));
    if(!Number.isInteger(info.port)||typeof info.token!=="string")return null;
    process.kill(info.pid,0);
    return info;
  }catch{return null;}
}
function openStandaloneSocket(info){
  return new Promise(resolve=>{
    const ws=new WebSocket("ws://127.0.0.1:"+info.port+"/qbit-control",{headers:{"x-qbit-token":info.token},maxPayload:4*1024*1024});
    const timer=setTimeout(()=>{try{ws.terminate();}catch{}resolve(null);},5000);
    ws.once("open",()=>{clearTimeout(timer);resolve(ws);});
    ws.once("error",()=>{clearTimeout(timer);resolve(null);});
    ws.once("unexpected-response",()=>{clearTimeout(timer);resolve(null);});
  });
}
async function connectStandalone({launch=false}={}){
  if(standaloneLink&&standaloneLink.ws.readyState===WebSocket.OPEN)return standaloneLink;
  let info=readStandaloneControl();
  if(!info&&launch){
    const exe=await findStandaloneBrowser();
    if(!exe)return null;
    try{await new Promise((resolve,reject)=>{const child=spawn(exe,[],{detached:true,stdio:"ignore"});child.once("error",reject);child.once("spawn",()=>{child.unref();resolve();});});}catch{return null;}
    for(let i=0;i<60&&!info;i++){await new Promise(r=>setTimeout(r,250));info=readStandaloneControl();}
  }
  if(!info)return null;
  const ws=await openStandaloneSocket(info);
  if(!ws)return null;
  const link={ws,pending:new Map(),seq:0};
  ws.on("message",raw=>{let m;try{m=JSON.parse(String(raw));}catch{return;}const p=link.pending.get(m.id);if(!p)return;link.pending.delete(m.id);clearTimeout(p.timer);p.resolve(m);});
  ws.on("close",()=>{for(const p of link.pending.values()){clearTimeout(p.timer);p.reject(new Error("Se cerró QBIT Browser."));}link.pending.clear();if(standaloneLink===link)standaloneLink=null;});
  ws.on("error",()=>{});
  standaloneLink=link;
  return link;
}
function standaloneRequest(link,type,payload,timeout=120000){
  return new Promise((resolve,reject)=>{
    const id="q"+(++link.seq);
    const timer=setTimeout(()=>{link.pending.delete(id);reject(new Error("QBIT Browser no respondió a tiempo."));},timeout);
    link.pending.set(id,{resolve,reject,timer});
    try{link.ws.send(JSON.stringify({id,type,payload}));}catch(error){clearTimeout(timer);link.pending.delete(id);reject(error);}
  }).then(m=>{if(!m.ok)throw new Error(m.error||"QBIT Browser no pudo hacerlo.");return m.result;});
}
// Abre una dirección (o una ventana) en QBIT Browser: la app aparte si está instalada, si no el de QBIT.
async function openInBrowser(url){
  const running=await connectStandalone();
  if(running){try{await standaloneRequest(running,"open",{url:url||""});return{ok:true,app:"standalone"};}catch{}}
  const exe=await findStandaloneBrowser();
  if(exe){
    try{
      await new Promise((resolve,reject)=>{const child=spawn(exe,url?["--single-argument",url]:[],{detached:true,stdio:"ignore",windowsHide:false});child.once("error",reject);child.once("spawn",()=>{child.unref();resolve();});});
      return{ok:true,app:"standalone"};
    }catch{standaloneBrowserCache={at:0,path:null};}
  }
  await qbitBrowser.open(url||"");
  return{ok:true,app:"embedded"};
}
qbitIpc.handle("qbit:browser-open",async(e,url)=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return openInBrowser(typeof url==="string"?url:"");});
// Agente de IA del chat (browser_control): maneja la app QBIT Browser si está instalada (la abre si
// hace falta); si no, el navegador de QBIT.
qbitIpc.handle("qbit:browser-action",async(e,p={})=>{
  if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");
  const link=await connectStandalone({launch:true});
  if(link)return standaloneRequest(link,"action",p&&typeof p==="object"?p:{});
  return qbitBrowser.executeAction(p);
});
qbitIpc.handle("qbit:browser-target",async e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");standaloneBrowserCache.at=0;return{standalone:!!(readStandaloneControl()||await findStandaloneBrowser())};});
qbitIpc.handle("qbit:browser-ai-control",async(e,task)=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return qbitBrowser.aiControl(task,askBrowserAI);});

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
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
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
      sandbox: true,
      backgroundThrottling: false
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
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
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

qbitIpc.handle("qbit:pet-cursor-move", (event, x, y, mode = "pointer") => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  const px = Number(x), py = Number(y);
  const display = screen.getPrimaryDisplay();
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < display.bounds.x || py < display.bounds.y || px >= display.bounds.x + display.bounds.width || py >= display.bounds.y + display.bounds.height) throw new Error("El punto está fuera de la pantalla principal.");
  sendPetCursorState({ visible: true, x: px, y: py, mode: mode === "hand" ? "hand" : "pointer" });
  schedulePetCursorHide();
  return { ok: true };
});

qbitIpc.handle("qbit:pet-cursor-action", async (event, action, args = {}) => {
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

qbitIpc.handle("qbit:pet-observe-screen", async event => {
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

qbitIpc.handle("qbit:pet-settings-get", event => {
  if ((!mainWindow || event.sender !== mainWindow.webContents) && (!petWindow || event.sender !== petWindow.webContents)) throw new Error("Solicitud no autorizada.");
  return { ...petSettings };
});
qbitIpc.handle("qbit:pet-settings-set", (event, settings) => {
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
qbitIpc.handle("qbit:pet-position-reset", event => {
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

qbitIpc.handle("qbit:pet-position", event => {
  if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return null;
  const [x, y] = petWindow.getPosition();
  return { x, y };
});
qbitIpc.handle("qbit:pet-resize", (event, expanded) => {
  if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return false;
  resizePet(Boolean(expanded));
  return true;
});
qbitIpc.handle("qbit:pet-move", (event, x, y) => {
  if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return false;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const [width, height] = petWindow.getSize();
  const pos = clampPetPosition(x, y, width, height);
  petWindow.setPosition(pos.x, pos.y, false);
  return true;
});
qbitIpc.handle("qbit:pet-send-message", (event, rawText) => {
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
qbitIpc.on("qbit:pet-reply", (event, rawText) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !petWindow || petWindow.isDestroyed()) return;
  if (typeof rawText === "string") petWindow.webContents.send("qbit:pet-reply", rawText.slice(0, 2000));
});
qbitIpc.handle("qbit:pet-show-main", event => {
  if (!petWindow || event.sender !== petWindow.webContents) return false;
  createWindow();
  return true;
});
qbitIpc.handle("qbit:pet-hide", event => {
  if (!petWindow || event.sender !== petWindow.webContents) return false;
  petWindow.hide();
  return true;
});

qbitIpc.handle("qbit:web-artifact-result",(e,id,result)=>{
  if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");
  const key=String(id||"");const pending=webArtifactPending.get(key);if(!pending)return {ok:false};
  clearTimeout(pending.timer);webArtifactPending.delete(key);
  if(pending.socket.readyState===WebSocket.OPEN)pending.socket.send(JSON.stringify({type:"web_artifact_result",id:key,ok:true,result:String(result||"")}));
  return {ok:true};
});
qbitIpc.handle("qbit:show-window",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");mainWindow.show();mainWindow.focus();return {ok:true};});
qbitIpc.handle("qbit:connector-start",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return startConnectorServer();});
qbitIpc.handle("qbit:connector-stop",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return stopConnectorServer();});
qbitIpc.handle("qbit:connector-status",e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return {running:!!connectorServer,connected:connectorConnected(),extensionVersion:bundledExtensionVersion()};});
qbitIpc.handle("qbit:connector-open-folder",async e=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");const extensionRoot=app.isPackaged?process.resourcesPath:getAppRoot();const err=await shell.openPath(extensionRoot);if(err)throw new Error(err);return {ok:true,path:extensionRoot};});
qbitIpc.handle("qbit:connector-open-chrome",async e=>{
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
  const extensionPaths=[path.join(extensionRoot,"browser-extension")];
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
  return {ok:true,browser:browser.name,profilePath,message:browser.name+" se inició con perfil independiente, flags de segundo plano y la única QBIT Extension cargada."};
});
qbitIpc.handle("qbit:connector-ask",async(e,msg)=>{if(!mainWindow||e.sender!==mainWindow.webContents)throw new Error("No autorizado.");return askBrowserAI(msg);});

qbitIpc.handle("qbit:open-url", async (_event, rawUrl) => {
  if (typeof rawUrl !== "string") throw new Error("Dirección web inválida.");
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error("La dirección web no es válida."); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Solo se pueden abrir direcciones HTTP o HTTPS.");
  await shell.openExternal(parsed.href);
  return { ok: true };
});

qbitIpc.handle("qbit:status", async () => {
  const cpus = os.cpus();
  const batteryText = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_Battery | Select-Object -First 1 -ExpandProperty EstimatedChargeRemaining) -join ''"], 5000).catch(() => "");
  const batteryPercent = /^\d{1,3}$/.test(batteryText) ? Number(batteryText) : null;
  return { os: os.type() + " " + os.release(), computer: os.hostname(), cpu: cpus[0]?.model || "No disponible", logicalProcessors: cpus.length, ramTotalGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)), ramFreeGB: Number((os.freemem() / 1024 ** 3).toFixed(1)), uptimeHours: Number((os.uptime() / 3600).toFixed(1)), batteryPercent };
});

qbitIpc.handle("qbit:open-app", async (_event, appName) => {
  if (typeof appName !== "string") throw new Error("Nombre de aplicación inválido.");
  const key = appName.toLocaleLowerCase("es").trim();
  const appSpec = allowedApps[key];
  if (!appSpec) throw new Error("Esa aplicación no está en la lista permitida.");
  const child = spawn(appSpec.file, appSpec.args, { detached: true, stdio: "ignore", shell: false, windowsHide: false });
  child.on("error", () => {}); child.unref();
  return { ok: true, message: "Abriendo " + key + "." };
});

qbitIpc.handle("qbit:open-anything", async (event, query) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  if (typeof query !== "string" || !query.trim() || query.length > 180) throw new Error("Nombre de archivo o aplicación inválido.");
  return openAnything(query.trim());
});

qbitIpc.handle("qbit:open-folder", async (_event, folderName) => {
  if (typeof folderName !== "string") throw new Error("Carpeta inválida.");
  const key = folderName.toLocaleLowerCase("es").trim();
  const getPath = knownFolders[key];
  if (!getPath) throw new Error("Esa carpeta no está en la lista permitida.");
  const error = await shell.openPath(getPath());
  if (error) throw new Error(error);
  return { ok: true, message: "Abriendo " + key + "." };
});

qbitIpc.handle("qbit:volume", async (_event, action, level) => {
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
qbitIpc.handle("qbit:open-settings", async (_event, page) => {
  const uri = SETTINGS_PAGES[String(page || "system").toLowerCase()];
  if (!uri) throw new Error("Esa sección de Configuración no está habilitada.");
  await shell.openExternal(uri);
  return { ok: true, message: "Abriendo Configuración de Windows." };
});
qbitIpc.handle("qbit:lock-pc", async () => {
  await runWindowsCommand("rundll32.exe", ["user32.dll,LockWorkStation"], 5000);
  return { ok: true, message: "Bloqueando la PC." };
});
qbitIpc.handle("qbit:battery-info", async () => {
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$b=Get-CimInstance Win32_Battery | Select-Object -First 1; if($null -eq $b){'null'}else{$b | Select-Object Name,Status,EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | ConvertTo-Json -Compress}"], 7000);
  if (!raw || raw === "null") return { ok: true, message: "Windows no detecta una batería en este equipo." };
  let b; try { b = JSON.parse(raw); } catch { throw new Error("No pude interpretar los datos de batería de Windows."); }
  return { ok: true, message: "Batería: " + (b.EstimatedChargeRemaining ?? "desconocido") + "%\nEstado: " + (b.Status || "no disponible") + "\nTiempo estimado: " + (b.EstimatedRunTime && b.EstimatedRunTime < 71582788 ? b.EstimatedRunTime + " minutos" : "no disponible") };
});
qbitIpc.handle("qbit:network-info", async () => {
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-NetIPConfiguration | Where-Object {$_.NetAdapter.Status -eq 'Up'} | Select-Object InterfaceAlias,@{N='IPv4';E={$_.IPv4Address.IPAddress -join ', '}},@{N='Gateway';E={$_.IPv4DefaultGateway.NextHop -join ', '}} | ConvertTo-Json -Compress"], 9000);
  if (!raw) return { ok: true, message: "Windows no informó conexiones de red activas." };
  let rows; try { rows = JSON.parse(raw); } catch { throw new Error("No pude interpretar la información de red."); }
  if (!Array.isArray(rows)) rows = [rows];
  return { ok: true, message: "Conexiones activas:\n" + rows.map(x => "• " + (x.InterfaceAlias || "Adaptador") + " · IP: " + (x.IPv4 || "sin IPv4") + " · Puerta de enlace: " + (x.Gateway || "no disponible")).join("\n") };
});
qbitIpc.handle("qbit:media-control", async (_event, action) => {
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
qbitIpc.handle("qbit:workspace-open-folder", async event => {
  if (!mainWindow || event.sender!==mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  const pick=await dialog.showOpenDialog(mainWindow,{title:"Abrir proyecto en QBIT Workspace",properties:["openDirectory"]});
  if(pick.canceled||!pick.filePaths?.[0])return{ok:false,cancelled:true};
  qbitWorkspaceRoot=await fs.promises.realpath(pick.filePaths[0]);
  return{ok:true,name:path.basename(qbitWorkspaceRoot),path:qbitWorkspaceRoot};
});
qbitIpc.handle("qbit:workspace-list", async (event, relativePath="") => {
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
qbitIpc.handle("qbit:workspace-read", async (event, relativePath) => {
  qbitWorkspaceAssertSender(event);
  const target=qbitWorkspaceResolve(relativePath),stat=await qbitWorkspaceCheckExisting(target);
  if(!stat.isFile())throw new Error("Solo se pueden abrir archivos.");
  if(stat.size>20*1024*1024)throw new Error("El archivo supera el límite de lectura de 20 MB.");
  const buffer=await fs.promises.readFile(target),ext=(path.extname(target).slice(1)||path.basename(target).replace(/^\./,"")).toLowerCase();
  const textExt=new Set(["txt","md","markdown","csv","tsv","json","jsonc","log","ini","conf","env","html","htm","css","scss","less","js","cjs","mjs","ts","tsx","jsx","py","ps1","bat","cmd","xml","yml","yaml","sql","java","c","cpp","h","hpp","sh","toml","rs","go","php","rb","swift","kt","gradle","properties","gitignore","dockerfile","cs","cc","cxx","hh","mts","cts","lua","pl","pm","bash","zsh","vue","svelte","dart","r","scala","clj","ex","exs","erl","hs","ml","fs","vb","asm","makefile","editorconfig","gitattributes","npmrc","prettierrc","eslintrc","babelrc","lock","tex","rst","adoc","graphql","gql","proto","tf","hcl","nix","cmake","cfg","svg"]);
  let content=null;
  if(textExt.has(ext)){
    try{content=new TextDecoder("utf-8",{fatal:true}).decode(buffer);}catch{content=null;}
  }
  const mime=({pdf:"application/pdf",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",webp:"image/webp",svg:"image/svg+xml",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation"})[ext]||"application/octet-stream";
  return{ok:true,name:path.basename(target),path:String(relativePath),ext,size:stat.size,content,base64:content===null?buffer.toString("base64"):null,mime};
});
qbitIpc.handle("qbit:workspace-write", async (event, relativePath, value, binary=false) => {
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
qbitIpc.handle("qbit:workspace-create-file", async (event, relativePath, content="") => {
  qbitWorkspaceAssertSender(event);
  const target=qbitWorkspaceResolve(relativePath);
  if(typeof content!=="string"||content.length>200000)throw new Error("El contenido inicial es demasiado grande.");
  await qbitWorkspaceCheckParent(target);
  try{await fs.promises.writeFile(target,content,{encoding:"utf8",flag:"wx"});}
  catch(error){if(error.code==="EEXIST")throw new Error("Ya existe un archivo con ese nombre.");throw error;}
  return{ok:true};
});
qbitIpc.handle("qbit:workspace-create-folder", async (event, relativePath) => {
  qbitWorkspaceAssertSender(event);
  const target=qbitWorkspaceResolve(relativePath);
  await qbitWorkspaceCheckParent(target);
  await fs.promises.mkdir(target,{recursive:false});
  return{ok:true};
});

// Renombrar y eliminar (a la Papelera) el archivo abierto del Workspace.
qbitIpc.handle("qbit:workspace-rename", async (event, relativePath, newName) => {
  qbitWorkspaceAssertSender(event);
  const name = String(newName || "").trim();
  if (!name || name.length > 200 || /[\\/:*?"<>|]/.test(name) || name === "." || name === "..") throw new Error("El nombre nuevo no es válido.");
  const source = qbitWorkspaceResolve(relativePath);
  await qbitWorkspaceCheckExisting(source);
  const target = path.join(path.dirname(source), name);
  qbitWorkspaceResolve(path.relative(qbitWorkspaceRoot, target).split(path.sep).join("/"));
  if (await fs.promises.lstat(target).then(() => true, () => false)) throw new Error("Ya existe un archivo o carpeta con ese nombre.");
  await fs.promises.rename(source, target);
  return { ok: true, path: path.relative(qbitWorkspaceRoot, target).split(path.sep).join("/") };
});
qbitIpc.handle("qbit:workspace-delete", async (event, relativePath) => {
  qbitWorkspaceAssertSender(event);
  const target = qbitWorkspaceResolve(relativePath);
  await qbitWorkspaceCheckExisting(target);
  await shell.trashItem(target);
  return { ok: true };
});

// ── Workspace: ejecutar el archivo abierto ──────────────────────────────
// Lo pide la persona con el botón "Ejecutar" (nunca la IA). Corre con la carpeta del archivo como
// directorio de trabajo, transmite la salida al Workspace y se puede detener o escribirle (stdin).
let qbitWorkspaceRun = null;
const QBIT_RUN_OUTPUT_LIMIT = 2 * 1024 * 1024;
function qbitWorkspaceRunners(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const nodeRunner = { label: "Node.js (incluido en QBIT)", command: process.execPath, args: [file], env: { ELECTRON_RUN_AS_NODE: "1" } };
  const win = process.platform === "win32";
  const table = {
    js: [nodeRunner], cjs: [nodeRunner], mjs: [nodeRunner], ts: [nodeRunner], mts: [nodeRunner], cts: [nodeRunner],
    py: win ? [{ label: "Python", command: "py", args: ["-3", "-u", file] }, { label: "Python", command: "python", args: ["-u", file] }]
            : [{ label: "Python", command: "python3", args: ["-u", file] }, { label: "Python", command: "python", args: ["-u", file] }],
    ps1: [{ label: "PowerShell", command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; & " + qbitPowerShellQuote(file)] }],
    bat: win ? [{ label: "Símbolo del sistema", command: "cmd.exe", args: ["/d", "/s", "/c", "\"chcp 65001 >nul && call \"" + file + "\"\""], verbatim: true }] : [],
    cmd: win ? [{ label: "Símbolo del sistema", command: "cmd.exe", args: ["/d", "/s", "/c", "\"chcp 65001 >nul && call \"" + file + "\"\""], verbatim: true }] : [],
    sh: [{ label: "Bash", command: "bash", args: [file] }],
    go: [{ label: "Go", command: "go", args: ["run", file] }],
    java: [{ label: "Java", command: "java", args: [file] }],
    rb: [{ label: "Ruby", command: "ruby", args: [file] }],
    php: [{ label: "PHP", command: "php", args: [file] }],
    lua: [{ label: "Lua", command: "lua", args: [file] }],
    pl: [{ label: "Perl", command: "perl", args: [file] }]
  };
  return table[ext] || null;
}
function qbitSendRun(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}
function qbitStopRun(run) {
  if (!run || run.done) return;
  run.stopped = true;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(run.child.pid), "/t", "/f"], { windowsHide: true }).on("error", () => {});
    else run.child.kill("SIGTERM");
  } catch {}
}
qbitIpc.handle("qbit:workspace-run", async (event, relativePath) => {
  qbitWorkspaceAssertSender(event);
  const target = qbitWorkspaceResolve(relativePath), stat = await qbitWorkspaceCheckExisting(target);
  if (!stat.isFile()) throw new Error("Solo se pueden ejecutar archivos.");
  const ext = path.extname(target).slice(1).toLowerCase();
  if (ext === "html" || ext === "htm") {
    await openInBrowser(require("node:url").pathToFileURL(target).href);
    return { ok: true, opened: "browser", message: "Abrí " + path.basename(target) + " en QBIT Browser." };
  }
  const runners = qbitWorkspaceRunners(target);
  if (!runners || !runners.length) throw new Error("QBIT todavía no sabe ejecutar archivos ." + (ext || "sin extensión") + ". Se pueden ejecutar: JavaScript, TypeScript, Python, PowerShell, BAT/CMD, Bash, Go, Java, Ruby, PHP, Lua, Perl y páginas HTML.");
  if (qbitWorkspaceRun && !qbitWorkspaceRun.done) throw new Error("Ya hay un programa en ejecución. Detenelo antes de ejecutar otro.");
  const runId = crypto.randomUUID();
  const startChild = index => new Promise((resolve, reject) => {
    const runner = runners[index];
    const child = spawn(runner.command, runner.args, {
      cwd: path.dirname(target),
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", FORCE_COLOR: "0", NO_COLOR: "1", ...(runner.env || {}) },
      windowsHide: true,
      windowsVerbatimArguments: !!runner.verbatim
    });
    child.once("spawn", () => resolve({ child, runner }));
    child.once("error", error => {
      if (error.code === "ENOENT" && index + 1 < runners.length) startChild(index + 1).then(resolve, reject);
      else if (error.code === "ENOENT") reject(new Error(runner.label + " no está instalado en esta PC (no encontré \"" + runner.command + "\"). Instalalo y volvé a intentar."));
      else reject(error);
    });
  });
  const { child, runner } = await startChild(0);
  const run = { id: runId, child, started: Date.now(), bytes: 0, done: false, stopped: false, truncated: false };
  qbitWorkspaceRun = run;
  const forward = stream => chunk => {
    if (run.truncated) return;
    run.bytes += chunk.length;
    if (run.bytes > QBIT_RUN_OUTPUT_LIMIT) {
      run.truncated = true;
      qbitSendRun("qbit:workspace-run-output", { runId, stream: "system", text: "\n[QBIT] La salida superó 2 MB: se dejó de mostrar (el programa sigue).\n" });
      return;
    }
    qbitSendRun("qbit:workspace-run-output", { runId, stream, text: chunk.toString("utf8") });
  };
  child.stdout.on("data", forward("stdout"));
  child.stderr.on("data", forward("stderr"));
  child.stdin.on("error", () => {});
  child.on("close", (code, signal) => {
    run.done = true;
    qbitSendRun("qbit:workspace-run-exit", { runId, code, signal, stopped: run.stopped, ms: Date.now() - run.started });
  });
  child.on("error", error => qbitSendRun("qbit:workspace-run-output", { runId, stream: "system", text: "\n[QBIT] " + error.message + "\n" }));
  return { ok: true, runId, runner: runner.label, cwd: path.relative(qbitWorkspaceRoot, path.dirname(target)) || "." };
});
qbitIpc.handle("qbit:workspace-run-stop", event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  qbitStopRun(qbitWorkspaceRun);
  return { ok: true };
});
qbitIpc.handle("qbit:workspace-run-input", (event, text) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud no autorizada.");
  const run = qbitWorkspaceRun;
  if (!run || run.done) throw new Error("No hay ningún programa en ejecución.");
  run.child.stdin.write(String(text ?? "").slice(0, 20000) + "\n");
  return { ok: true };
});
app.on("before-quit", () => qbitStopRun(qbitWorkspaceRun));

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
qbitIpc.handle("qbit:create-folder", async (_event, base, relativePath) => {
  const target = resolveKnownUserPath(base, relativePath);
  await fs.promises.mkdir(target, { recursive: true });
  return { ok: true, message: "Carpeta creada: " + path.basename(target) + "." };
});
qbitIpc.handle("qbit:create-file", async (_event, base, relativePath, content) => {
  const target = resolveKnownUserPath(base, relativePath);
  if (typeof content !== "string" || content.length > 20000) throw new Error("El contenido debe ser texto de hasta 20.000 caracteres.");
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try { await fs.promises.writeFile(target, content, { encoding: "utf8", flag: "wx" }); }
  catch (error) { if (error.code === "EEXIST") throw new Error("Ya existe un archivo con ese nombre. No lo sobrescribí."); throw error; }
  return { ok: true, message: "Archivo creado: " + path.basename(target) + "." };
});
qbitIpc.handle("qbit:search-files", async (_event, query) => {
  if (typeof query !== "string" || !query.trim() || query.length > 100) throw new Error("Escribí un nombre para buscar.");
  const matches = await findLocalMatches(query.trim());
  return { ok: true, matches: matches.filter(x => x.kind === "file").slice(0, 12).map(x => ({ name: x.name, folder: path.basename(path.dirname(x.path)) })) };
});
qbitIpc.handle("qbit:display-info", async () => {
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
qbitIpc.handle("qbit:brightness-info", async () => {
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$m=Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction SilentlyContinue | Select-Object -First 1; if($null -eq $m){'unsupported'}else{[string]$m.CurrentBrightness}"], 8000).catch(() => "");
  if (/^\d{1,3}$/.test(raw.trim())) return { ok: true, supported: true, level: Number(raw.trim()), message: "El brillo actual está al " + Number(raw.trim()) + "%." };
  const fallback = await readPowerPlanBrightness();
  if (fallback !== null) return { ok: true, supported: true, level: fallback, source: "powerplan", message: "El nivel configurado en el plan de energía es " + fallback + "%. Puede no coincidir con el brillo físico actual." };
  return { ok: false, supported: false, message: "Windows no ofrece un control de brillo compatible mediante WMI ni mediante el plan de energía. Puede ser una limitación del controlador o de la pantalla." };
});
qbitIpc.handle("qbit:brightness-set", async (_event, level) => {
  const target = Number(level);
  if (!Number.isInteger(target) || target < 0 || target > 100) throw new Error("El brillo tiene que ser un número entero entre 0 y 100.");
  const method = await applyBrightness(target);
  if (method === "unsupported") return { ok: false, supported: false, message: "Windows no pudo modificar el brillo mediante WMI ni el plan de energía. Revisá el controlador de pantalla." };
  if (method.startsWith("failed:")) throw new Error("Windows no pudo aplicar el brillo. Código: " + method);
  return { ok: true, message: "Brillo establecido al " + target + "%." + (method === "powerplan" ? " Se aplicó mediante el plan de energía." : "") };
});
qbitIpc.handle("qbit:brightness-adjust", async (_event, delta) => {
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
qbitIpc.handle("qbit:manage-files", async (event, action, args = {}) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Solicitud de administración de archivos no autorizada.");
  if (typeof action !== "string" || action.length > 40) throw new Error("La operación de archivos no es válida.");
  return qbitManageFiles(action, args && typeof args === "object" ? args : {});
});

const qbitTimers=new Map();
function qbitPowerShellQuote(v){return "'"+String(v).replace(/'/g,"''")+"'";}
async function findArtifactFile(query){if(typeof query!=="string"||!query.trim()||query.length>100)throw new Error("Indicá el nombre del archivo.");const a=(await findLocalMatches(query.trim())).filter(x=>x.kind==="file");if(!a.length)throw new Error("No encontré ese archivo en tus carpetas habituales.");if(a.length>1&&a[0].score===a[1].score)throw new Error("Encontré varios archivos parecidos. Indicá un nombre más exacto.");return a[0];}
qbitIpc.handle("qbit:empty-recycle-bin",async()=>{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Clear-RecycleBin -Force -ErrorAction Stop"],20000);return{ok:true,message:"La Papelera de reciclaje quedó vacía."};});
qbitIpc.handle("qbit:get-processes",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 ProcessName,Id,@{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}} | ConvertTo-Json -Compress"],10000);let a=JSON.parse(raw||"[]");if(!Array.isArray(a))a=[a];return{ok:true,message:"Procesos activos (hasta 15):\n"+a.map(x=>"• "+x.ProcessName+" · PID "+x.Id+" · RAM "+x.RAM_MB+" MB").join("\n")};});
qbitIpc.handle("qbit:cpu-usage",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average"],8000);const n=Number(raw);if(!Number.isFinite(n))throw new Error("No pude medir el uso del procesador.");return{ok:true,message:"Uso del procesador (muestra de Windows): "+n.toFixed(0)+"%."};});
qbitIpc.handle("qbit:ram-usage",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","$o=Get-CimInstance Win32_OperatingSystem;$t=[math]::Round($o.TotalVisibleMemorySize/1MB,2);$f=[math]::Round($o.FreePhysicalMemory/1MB,2);@{total=$t;free=$f;used=[math]::Round($t-$f,2);percent=[math]::Round((($t-$f)/$t)*100,1)}|ConvertTo-Json -Compress"],8000);const x=JSON.parse(raw);return{ok:true,message:"RAM: "+x.used+" GB usados de "+x.total+" GB ("+x.percent+"%). Libres: "+x.free+" GB."};});
qbitIpc.handle("qbit:disk-usage",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,@{N='TotalGB';E={[math]::Round($_.Size/1GB,1)}},@{N='FreeGB';E={[math]::Round($_.FreeSpace/1GB,1)}} | ConvertTo-Json -Compress"],9000);let a=JSON.parse(raw||"[]");if(!Array.isArray(a))a=[a];return{ok:true,message:"Espacio en discos:\n"+a.map(x=>"• "+x.DeviceID+" · "+(x.TotalGB-x.FreeGB).toFixed(1)+" GB usados de "+x.TotalGB+" GB · "+x.FreeGB+" GB libres").join("\n")};});
qbitIpc.handle("qbit:night-light-settings",async()=>{await shell.openExternal("ms-settings:nightlight");return{ok:true,message:"Abrí la configuración de Luz nocturna. Activala o desactivala desde ese panel; Windows no ofrece un interruptor universal compatible para automatizarlo desde QBIT."};});
qbitIpc.handle("qbit:toggle-wifi",async(_e,action)=>{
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
qbitIpc.handle("qbit:minimize-all",async()=>{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","(New-Object -ComObject Shell.Application).MinimizeAll()"],7000);return{ok:true,message:"Minimicé todas las ventanas."};});
qbitIpc.handle("qbit:restore-all",async()=>{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","(New-Object -ComObject Shell.Application).UndoMinimizeAll()"],7000);return{ok:true,message:"Restauré las ventanas minimizadas."};});
function validateProcessQuery(q){if(typeof q!=="string"||!q.trim()||q.length>80||!/^[\p{L}\p{N} ._-]+$/u.test(q.trim()))throw new Error("Indicá un nombre de aplicación válido.");return q.trim();}
qbitIpc.handle("qbit:focus-app",async(_e,q)=>{const n=validateProcessQuery(q),s="$p=Get-Process | Where-Object {$_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "+qbitPowerShellQuote("*"+n+"*")+")} | Select-Object -First 1;if($null -eq $p){'missing';exit};$w=New-Object -ComObject WScript.Shell;if($w.AppActivate([int]$p.Id)){'ok'}else{'failed'}";const r=(await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command",s],8000)).trim();if(r==="missing")throw new Error("No encontré una ventana abierta que coincida con "+n+".");if(r!=="ok")throw new Error("Windows no pudo activar esa ventana.");return{ok:true,message:"Puse "+n+" en primer plano."};});
qbitIpc.handle("qbit:close-window",async(_e,q)=>{const n=validateProcessQuery(q),s="$p=Get-Process | Where-Object {$_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "+qbitPowerShellQuote("*"+n+"*")+")} | Select-Object -First 1;if($null -eq $p){'missing';exit};if($p.CloseMainWindow()){'sent'}else{'failed'}";const r=(await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command",s],8000)).trim();if(r==="missing")throw new Error("No encontré una ventana abierta que coincida con "+n+".");if(r!=="sent")throw new Error("La aplicación no aceptó la solicitud de cierre.");return{ok:true,message:"Envié la solicitud de cierre a "+n+". Si tiene cambios sin guardar, la aplicación puede pedirte confirmación."};});
qbitIpc.handle("qbit:open-file-location",async(_e,q)=>{const x=await findArtifactFile(q);shell.showItemInFolder(x.path);return{ok:true,message:"Mostrando "+x.name+" en su carpeta."};});
qbitIpc.handle("qbit:file-info",async(_e,q)=>{const x=await findArtifactFile(q),s=await fs.promises.stat(x.path);return{ok:true,message:"Archivo: "+x.name+"\nUbicación: "+path.dirname(x.path)+"\nTamaño: "+(s.size/1024).toFixed(1)+" KB\nModificado: "+s.mtime.toLocaleString("es-AR")};});
qbitIpc.handle("qbit:zip-file",async(_e,q)=>{const x=await findArtifactFile(q),dest=x.path+".zip";if(fs.existsSync(dest))throw new Error("Ya existe "+path.basename(dest)+". No lo sobrescribí.");await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Compress-Archive -LiteralPath "+qbitPowerShellQuote(x.path)+" -DestinationPath "+qbitPowerShellQuote(dest)+" -ErrorAction Stop"],20000);return{ok:true,message:"Creé el archivo ZIP: "+dest};});
qbitIpc.handle("qbit:unzip-file",async(_e,q)=>{const x=await findArtifactFile(q);if(path.extname(x.path).toLowerCase()!==".zip")throw new Error("El archivo elegido no tiene extensión .zip.");const dest=path.join(path.dirname(x.path),path.basename(x.path,path.extname(x.path)));if(fs.existsSync(dest))throw new Error("Ya existe la carpeta de destino. No mezclé ni sobrescribí archivos.");await fs.promises.mkdir(dest,{recursive:false});try{await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Expand-Archive -LiteralPath "+qbitPowerShellQuote(x.path)+" -DestinationPath "+qbitPowerShellQuote(dest)+" -ErrorAction Stop"],30000);}catch(e){await fs.promises.rm(dest,{recursive:true,force:true}).catch(()=>{});throw e;}return{ok:true,message:"Extraje el ZIP en "+dest};});
qbitIpc.handle("qbit:read-text-file",async(_e,q)=>{const x=await findArtifactFile(q),ext=path.extname(x.path).toLowerCase();if(![".txt",".md",".csv",".json",".log",".ini"].includes(ext))throw new Error("Por seguridad solo puedo leer TXT, MD, CSV, JSON, LOG e INI.");const st=await fs.promises.stat(x.path);if(st.size>30000)throw new Error("El archivo supera los 30 KB permitidos.");const content=await fs.promises.readFile(x.path,"utf8");return{ok:true,message:"Contenido de "+x.name+":\n"+content};});
qbitIpc.handle("qbit:show-notification",async(_e,title,message)=>{const t=String(title||"QBIT").slice(0,80),b=String(message||"").slice(0,240);if(!b.trim())throw new Error("La notificación necesita un mensaje.");new Notification({title:t,body:b}).show();return{ok:true,message:"Notificación mostrada."};});
qbitIpc.handle("qbit:set-timer",async(_e,seconds,label)=>{const d=Number(seconds);if(!Number.isInteger(d)||d<1||d>86400)throw new Error("El temporizador debe durar entre 1 y 86400 segundos.");const id="default",title=String(label||"Temporizador").slice(0,80),prev=qbitTimers.get(id);if(prev)clearTimeout(prev);const timer=setTimeout(()=>{qbitTimers.delete(id);new Notification({title:"QBIT · "+title,body:"¡Terminó el temporizador!"}).show();},d*1000);qbitTimers.set(id,timer);return{ok:true,message:"Temporizador iniciado: "+title+" ("+d+" segundos)."};});
qbitIpc.handle("qbit:cancel-timer",async(_e,id)=>{const key=String(id||"default"),timer=qbitTimers.get(key);if(!timer)return{ok:true,message:"No había un temporizador activo con ese ID."};clearTimeout(timer);qbitTimers.delete(key);return{ok:true,message:"Temporizador cancelado."};});
qbitIpc.handle("qbit:tts-voices", async event => {
  if (!isQbitTtsSender(event.sender)) throw new Error("No autorizado.");
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech -ErrorAction Stop; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; try { $items=@($s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { [pscustomobject]@{ name=$_.VoiceInfo.Name; culture=$_.VoiceInfo.Culture.Name; id=$_.VoiceInfo.Id } }); ConvertTo-Json -InputObject $items -Compress -Depth 4 } finally { $s.Dispose() }";
  const raw = await runWindowsCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], 15000);
  let voices = JSON.parse(raw || "[]");
  if (!Array.isArray(voices)) voices = [voices];
  return voices.filter(v => v && typeof v.name === "string" && typeof v.id === "string");
});
qbitIpc.handle("qbit:tts-speak", async (event, text, voiceId) => {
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
qbitIpc.handle("qbit:tts-stop", event => {
  if (!isQbitTtsSender(event.sender)) throw new Error("No autorizado.");
  stopQbitTts(event.sender.id);
  return { ok: true };
});
qbitIpc.handle("qbit:audio-devices",async()=>{const raw=await runWindowsCommand("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-CimInstance Win32_SoundDevice | Select-Object Name,Status | ConvertTo-Json -Compress"],8000);let a=JSON.parse(raw||"[]");if(!Array.isArray(a))a=[a];return{ok:true,message:a.length?"Dispositivos de audio detectados:\n"+a.map(x=>"• "+x.Name+" · "+(x.Status||"estado no disponible")).join("\n"):"Windows no informó dispositivos de audio."};});

qbitIpc.handle("qbit:clipboard-write", async (_event, value) => {
  if (typeof value !== "string" || !value.length || value.length > 20000) throw new Error("El texto debe tener entre 1 y 20.000 caracteres.");
  // En Electron 45 el portapapeles es asíncrono.
  await clipboard.writeText(value);
  return { ok: true, message: "Texto copiado al portapapeles." };
});

qbitIpc.handle("qbit:automation", async (_event, taskName) => {
  if (taskName !== "study") throw new Error("Automatización desconocida.");
  for (const file of ["calc.exe", "notepad.exe"]) { const child = spawn(file, [], { detached: true, stdio: "ignore", shell: false }); child.on("error", () => {}); child.unref(); }
  const error = await shell.openPath(app.getPath("documents"));
  if (error) throw new Error(error);
  return { ok: true, message: "Preparé el entorno de estudio: calculadora, Bloc de notas y Documentos." };
});

app.whenReady().then(() => {
  protocol.handle("qbit", request => qbitBrowser.serveInternal(request));
  // QBIT Browser se prepara en segundo plano (extensiones, QBIT Extension integrada).
  qbitBrowser.init().catch(error=>console.error("[QBIT Browser] No se pudo iniciar:",error));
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
