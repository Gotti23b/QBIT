const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SPOTIFY_SCOPES = [
  "user-read-private",
  "user-read-email",
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing"
];

function createSpotifyIntegration({ app, shell, safeStorage }) {
  const sessionPath = () => path.join(app.getPath("userData"), "spotify-session.dat");
  const configPath = () => path.join(app.getPath("userData"), "spotify-oauth.json");

  function clientId() {
    try {
      const config = JSON.parse(fs.readFileSync(configPath(), "utf8"));
      return String(config.clientId || "").trim();
    } catch {
      return String(process.env.QBIT_SPOTIFY_CLIENT_ID || "").trim();
    }
  }

  function readSession() {
    try {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("El almacenamiento cifrado no está disponible.");
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(sessionPath())));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Error("No se pudo leer la sesión de Spotify: " + error.message);
    }
  }

  function writeSession(session) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("El almacenamiento cifrado de Windows no está disponible.");
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    const temp = sessionPath() + ".tmp";
    fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify(session)));
    fs.renameSync(temp, sessionPath());
  }

  function clearSession() {
    try { fs.unlinkSync(sessionPath()); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  async function exchangeToken(params) {
    const response = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      const reason = data.error_description || data.error || "Spotify no devolvió un token.";
      throw new Error(reason);
    }
    return data;
  }

  async function validAccessToken() {
    const saved = readSession();
    if (!saved?.refreshToken) throw new Error("Spotify no está conectado.");
    if (saved.accessToken && saved.expiresAt > Date.now() + 60000) return saved.accessToken;
    const id = clientId();
    if (!id) throw new Error("Falta configurar el Client ID de Spotify en spotify-oauth.json.");
    const refreshed = await exchangeToken({
      client_id: id,
      grant_type: "refresh_token",
      refresh_token: saved.refreshToken
    });
    const next = {
      ...saved,
      accessToken: refreshed.access_token,
      refreshToken: refreshed.refresh_token || saved.refreshToken,
      expiresAt: Date.now() + (Number(refreshed.expires_in) || 3600) * 1000,
      scope: refreshed.scope || saved.scope || ""
    };
    writeSession(next);
    return next.accessToken;
  }

  async function api(method, endpoint, body) {
    const token = await validAccessToken();
    const response = await fetch("https://api.spotify.com/v1" + endpoint, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (response.status === 204) return { ok: true };
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) throw new Error("Spotify rechazó la sesión. Desconectá y volvé a vincular tu cuenta.");
      if (response.status === 403) throw new Error("Spotify no permite esta acción con la cuenta, el dispositivo o los permisos actuales.");
      if (response.status === 404) throw new Error("No se encontró el recurso o no hay un dispositivo disponible.");
      throw new Error(data.error?.message || data.error_description || "Error de Spotify (" + response.status + ").");
    }
    return data;
  }

  async function connect() {
    const id = clientId();
    if (!/^[a-f0-9]{32}$/i.test(id)) {
      throw new Error("Falta un Client ID válido. Un adulto responsable debe registrar la aplicación QBIT en Spotify for Developers y colocar {\"clientId\":\"CLIENT_ID\"} en " + configPath() + ". No compartas el Client Secret: QBIT usa PKCE y no lo necesita.");
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error("El almacenamiento cifrado de Windows no está disponible.");
    const verifier = crypto.randomBytes(48).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const state = crypto.randomBytes(24).toString("hex");
    const server = http.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const redirectUri = "http://127.0.0.1:" + server.address().port + "/callback";
    const auth = new URL("https://accounts.spotify.com/authorize");
    for (const [key, value] of Object.entries({
      client_id: id,
      response_type: "code",
      redirect_uri: redirectUri,
      code_challenge_method: "S256",
      code_challenge: challenge,
      state,
      scope: SPOTIFY_SCOPES.join(" ")
    })) auth.searchParams.set(key, value);

    const result = new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer);
        server.close();
        error ? reject(error) : resolve(value);
      };
      const timer = setTimeout(() => finish(new Error("Se agotó el tiempo para autorizar Spotify.")), 180000);
      server.on("request", async (req, res) => {
        const url = new URL(req.url || "/", redirectUri);
        if (url.pathname !== "/callback") {
          res.writeHead(404); res.end(); return;
        }
        if (url.searchParams.get("state") !== state) {
          res.writeHead(400); res.end("Solicitud OAuth no válida.");
          finish(new Error("La respuesta OAuth de Spotify no coincide."));
          return;
        }
        if (url.searchParams.get("error")) {
          res.writeHead(400); res.end("No se autorizó Spotify. Podés volver a QBIT.");
          finish(new Error("Spotify no autorizó la conexión: " + url.searchParams.get("error")));
          return;
        }
        try {
          const tokens = await exchangeToken({
            client_id: id,
            grant_type: "authorization_code",
            code: url.searchParams.get("code") || "",
            redirect_uri: redirectUri,
            code_verifier: verifier
          });
          writeSession({
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
            scope: tokens.scope || ""
          });
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<meta charset=utf-8><title>Spotify conectado</title><main style='font:16px system-ui;padding:32px;color:#123'><h2>Spotify conectado a QBIT</h2><p>Ya podés cerrar esta pestaña y volver a QBIT.</p></main>");
          finish(null, { ok: true });
        } catch (error) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("No se pudo completar la conexión. Volvé a QBIT.");
          finish(error);
        }
      });
    });
    try { await shell.openExternal(auth.toString()); }
    catch (error) { server.close(); throw error; }
    return result;
  }

  async function status() {
    const saved = readSession();
    if (!saved?.refreshToken) return { connected: false };
    try {
      const profile = await api("GET", "/me");
      return { connected: true, displayName: profile.display_name || profile.id, email: profile.email || null, product: profile.product || null, id: profile.id };
    } catch (error) {
      return { connected: false, error: error.message };
    }
  }

  async function search(query, type = "track", limit = 10) {
    const q = String(query || "").trim();
    if (!q) throw new Error("Escribí qué querés buscar en Spotify.");
    const allowed = ["track", "artist", "album", "playlist"];
    if (!allowed.includes(type)) throw new Error("Tipo de búsqueda no válido.");
    const n = Math.max(1, Math.min(20, Number(limit) || 10));
    const data = await api("GET", "/search?" + new URLSearchParams({ q, type, limit: String(n) }));
    return data[type + "s"]?.items || [];
  }

  async function playlists(limit = 20) {
    const n = Math.max(1, Math.min(50, Number(limit) || 20));
    const data = await api("GET", "/me/playlists?limit=" + n);
    return data.items || [];
  }

  async function createPlaylist(name, description = "", isPublic = false) {
    const title = String(name || "").trim().slice(0, 100);
    if (!title) throw new Error("La playlist necesita un nombre.");
    return api("POST", "/me/playlists", {
      name: title,
      description: String(description || "").slice(0, 300),
      public: Boolean(isPublic)
    });
  }

  async function addTracks(playlistId, uris) {
    const id = String(playlistId || "").trim();
    const tracks = Array.isArray(uris) ? uris.filter(x => typeof x === "string" && /^spotify:track:[A-Za-z0-9]+$/.test(x)).slice(0, 100) : [];
    if (!id || !tracks.length) throw new Error("Indicá una playlist y al menos una canción válida.");
    return api("POST", "/playlists/" + encodeURIComponent(id) + "/tracks", { uris: tracks });
  }

  async function currentPlayback() {
    try { return await api("GET", "/me/player/currently-playing"); }
    catch (error) { if (/404|no se encontró/i.test(error.message)) return null; throw error; }
  }

  async function devices() {
    const data = await api("GET", "/me/player/devices");
    return data.devices || [];
  }

  async function playback(action, deviceId) {
    const routes = {
      play: ["PUT", "/me/player/play"],
      pause: ["PUT", "/me/player/pause"],
      next: ["POST", "/me/player/next"],
      previous: ["POST", "/me/player/previous"]
    };
    if (!routes[action]) throw new Error("Control de reproducción no válido.");
    const [method, route] = routes[action];
    const suffix = deviceId ? "?device_id=" + encodeURIComponent(String(deviceId)) : "";
    return api(method, route + suffix);
  }

  return {
    connect,
    disconnect: () => { clearSession(); return { ok: true }; },
    status,
    search,
    playlists,
    createPlaylist,
    addTracks,
    currentPlayback,
    devices,
    playback
  };
}

module.exports = { createSpotifyIntegration };
