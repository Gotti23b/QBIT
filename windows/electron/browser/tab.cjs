"use strict";
// Una pestaña de QBIT Browser: un WebContentsView con sus eventos y estado.

const path = require("node:path");
const { EventEmitter } = require("node:events");
const { WebContentsView } = require("electron");
const U = require("./url.cjs");

const PAGE_PRELOAD = path.join(__dirname, "ui", "page-preload.cjs");

function tabWebPreferences(partition) {
  return {
    partition,
    preload: PAGE_PRELOAD,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webviewTag: false,
    // El contenido sigue funcionando aunque la ventana esté minimizada o sin foco.
    backgroundThrottling: false,
    // Visor de PDF integrado de Chromium.
    plugins: true,
    spellcheck: true,
    safeDialogs: true,
    safeDialogsMessage: "Evitar que esta página muestre más cuadros de diálogo",
    navigateOnDragDrop: true,
    autoplayPolicy: "no-user-gesture-required"
  };
}

const NET_ERRORS = {
  "-2": "Se produjo un error inesperado al cargar la página.",
  "-6": "No se encontró el archivo.",
  "-7": "Se agotó el tiempo de espera.",
  "-10": "El acceso fue denegado.",
  "-20": "El administrador bloqueó esta página.",
  "-21": "Cambió la red mientras se cargaba la página.",
  "-100": "La conexión se cerró inesperadamente.",
  "-101": "Se restableció la conexión.",
  "-102": "El servidor rechazó la conexión.",
  "-104": "No se pudo establecer la conexión.",
  "-105": "No se encontró la dirección IP del servidor.",
  "-106": "No hay conexión a Internet.",
  "-109": "No se puede acceder a la dirección.",
  "-118": "Se agotó el tiempo de conexión.",
  "-130": "Hay un problema con el proxy.",
  "-137": "No se pudo resolver el nombre del servidor.",
  "-300": "La dirección no es válida.",
  "-310": "Demasiadas redirecciones.",
  "-312": "El puerto está bloqueado por seguridad.",
  "-324": "El servidor no envió datos.",
  "-501": "Se bloqueó el contenido inseguro."
};

let nextOrdinal = 1;

// Páginas de inicio de sesión de Google: ahí QBIT Browser se identifica como Electron.
const SIGNIN_HOSTS = new Set(["accounts.google.com", "accounts.youtube.com"]);
function isSigninUrl(raw) {
  const url = U.parseUrl(raw);
  return !!url && url.protocol === "https:" && SIGNIN_HOSTS.has(url.hostname.toLowerCase());
}

class Tab extends EventEmitter {
  /**
   * @param {object} opts
   * @param {import('./window.cjs').BrowserWindowController} opts.window
   * @param {string} opts.partition
   * @param {boolean} opts.private
   * @param {Electron.WebContents} [opts.webContents] - contenido a adoptar (window.open)
   * @param {object} [opts.webPreferences]
   */
  constructor(browser, opts) {
    super();
    this.browser = browser;
    this.window = opts.window;
    this.private = !!opts.private;
    this.partition = opts.partition;
    const viewOptions = { webPreferences: { ...tabWebPreferences(opts.partition), ...(opts.webPreferences || {}), partition: opts.partition, preload: PAGE_PRELOAD, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } };
    if (opts.webContents) viewOptions.webContents = opts.webContents;
    this.view = new WebContentsView(viewOptions);
    this.view.setBackgroundColor("#ffffff");
    this.webContents = this.view.webContents;
    this.id = this.webContents.id;
    this.ordinal = nextOrdinal++;
    this.pinned = !!opts.pinned;
    this.favicon = null;
    this.crashed = false;
    this.error = null; // { url, code, description, certificate }
    this.aiReady = false;
    this.aiInitPromise = null;
    this.lastCommittedUrl = "";
    this.openerTabId = opts.openerTabId || null;
    this.createdAt = Date.now();
    this.destroyed = false;
    this.findResult = null;
    this.webContents.setBackgroundThrottling(false);
    // El mismo agente de usuario en los encabezados HTTP y en JavaScript (sin "Electron"):
    // si no coinciden, sitios como Google lo toman como un navegador inseguro o automatizado.
    this.applyUserAgent(opts.initialUrl || "");
    // Ventana emergente de "Acceder con Google": Chromium arranca la primera carga con el agente
    // de la página que la abrió; si en la página quedó el otro, se recarga una vez (conserva opener).
    this.checkSigninUA = !!opts.webContents && isSigninUrl(opts.initialUrl || "");
    this.attachEvents();
  }

  get url() {
    if (this.destroyed || this.webContents.isDestroyed()) return "";
    if (this.error?.url) return this.error.url;
    return this.webContents.getURL() || this.pendingUrl || "";
  }

  get title() {
    if (this.destroyed || this.webContents.isDestroyed()) return "";
    if (this.error) return this.error.title || U.hostOf(this.error.url) || "Error";
    const title = this.webContents.getTitle();
    const url = this.webContents.getURL();
    if (!url && this.pendingUrl) return U.isNewTabUrl(this.pendingUrl) ? "Nueva pestaña" : this.pendingUrl;
    if (U.isNewTabUrl(url)) return "Nueva pestaña";
    return title || url || "Nueva pestaña";
  }

  get loading() {
    return !this.destroyed && !this.webContents.isDestroyed() && this.webContents.isLoading();
  }

  security() {
    const url = this.url;
    const parsed = U.parseUrl(url);
    if (!parsed) return { level: "none", label: "" };
    if (this.error?.certificate) return { level: "danger", label: "No seguro" };
    if (this.certificateBypassed) return { level: "danger", label: "No seguro" };
    if (parsed.protocol === "qbit:") return U.isNewTabUrl(url) ? { level: "none", label: "" } : { level: "internal", label: "QBIT" };
    if (parsed.protocol === "https:") return { level: "secure", label: "Conexión segura" };
    if (parsed.protocol === "http:") {
      if (/^(localhost|127\.|\[::1\])/.test(parsed.host)) return { level: "neutral", label: "Local" };
      return { level: "insecure", label: "No seguro" };
    }
    if (parsed.protocol === "file:") return { level: "file", label: "Archivo" };
    if (parsed.protocol === "chrome-extension:") return { level: "extension", label: "Extensión" };
    if (parsed.protocol === "view-source:") return { level: "neutral", label: "Código fuente" };
    return { level: "neutral", label: "" };
  }

  snapshot() {
    const wc = this.webContents;
    const alive = !this.destroyed && !wc.isDestroyed();
    const history = alive ? wc.navigationHistory : null;
    return {
      id: this.id,
      title: this.title,
      url: this.url,
      displayUrl: U.displayUrl(this.url),
      favicon: this.favicon,
      loading: this.loading,
      pinned: this.pinned,
      audible: alive ? wc.isCurrentlyAudible() : false,
      muted: alive ? wc.isAudioMuted() : false,
      crashed: this.crashed,
      private: this.private,
      canGoBack: alive ? history.canGoBack() : false,
      canGoForward: alive ? history.canGoForward() : false,
      zoom: alive ? Math.round(wc.getZoomFactor() * 100) : 100,
      security: this.security(),
      isNewTab: U.isNewTabUrl(this.url),
      isInternal: U.isInternalUrl(this.url),
      provider: this.browser.ai.providerFor(this.url),
      aiReady: this.aiReady,
      error: this.error ? { code: this.error.code } : null,
      bookmarked: !!(this.url && this.browser.bookmarks.findByUrl(this.url))
    };
  }

  changed(kind = "tab") {
    if (this.destroyed) return;
    this.emit("changed", kind);
  }

  attachEvents() {
    const wc = this.webContents;
    const b = this.browser;

    wc.setWindowOpenHandler(details => b.handleWindowOpen(this, details));

    wc.on("will-navigate", event => {
      this.guardNavigation(event, event.url, event.isMainFrame !== false, true);
      this.enterSignin(event);
    });
    wc.on("will-redirect", event => {
      this.guardNavigation(event, event.url, event.isMainFrame !== false, false);
      this.enterSignin(event);
    });
    wc.on("will-frame-navigate", event => {
      if (event.isMainFrame === false && event.url && /^(qbit|file|chrome-extension):/i.test(event.url)) {
        // Un sitio web no puede incrustar páginas internas ni archivos locales.
        const frameUrl = event.frame?.parent?.url || "";
        if (/^https?:/i.test(frameUrl)) event.preventDefault();
      }
    });

    wc.on("did-start-navigation", details => {
      if (details.isMainFrame && !details.isSameDocument) {
        this.pendingUrl = details.url;
        if (this.error && details.url !== "chrome-error://chromewebdata/") this.error = null;
        this.certificateBypassed = b.permissions.hasCertificateException(details.url);
      }
    });
    wc.on("did-start-loading", () => { this.aiReady = false; this.changed("loading"); });
    wc.on("did-stop-loading", () => { this.pendingUrl = null; this.changed("loading"); });
    wc.on("did-navigate", (_event, url, httpResponseCode) => {
      this.crashed = false;
      if (!isSigninUrl(url)) this.applyUserAgent(url); // salida del inicio de sesión de Google
      else if (this.checkSigninUA) {
        this.checkSigninUA = false;
        wc.executeJavaScript("navigator.userAgent").then(jsUA => {
          if (jsUA !== b.signinUserAgent && !wc.isDestroyed()) {
            // reload() conservaría el agente de la primera carga: se vuelve a cargar con el correcto.
            wc.setUserAgent(b.signinUserAgent);
            wc.loadURL(url, { userAgent: b.signinUserAgent }).then(() => { if (!wc.isDestroyed() && wc.navigationHistory.canGoBack()) wc.navigationHistory.removeEntryAtIndex(0); }).catch(() => {});
          }
        }).catch(() => {});
      }
      // Cuando falla una carga, Electron también avisa did-navigate (para la página de error):
      // en ese caso se conserva el error. El error se limpia al empezar otra navegación.
      if (this.error && this.error.url === url) { this.changed("navigate"); return; }
      if (url !== "chrome-error://chromewebdata/") {
        this.lastCommittedUrl = url;
        this.favicon = U.isInternalUrl(url) ? null : this.favicon && U.hostOf(this.faviconPageUrl) === U.hostOf(url) ? this.favicon : null;
        b.recordVisit(this, url, httpResponseCode);
        this.applyDefaultZoom(url);
      }
      this.changed("navigate");
    });
    wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      this.lastCommittedUrl = url;
      b.recordVisit(this, url, 200);
      this.changed("navigate");
      void b.ai.initTab(this);
    });
    wc.on("page-title-updated", (_event, title) => {
      if (!this.private && this.lastCommittedUrl) b.history.updateTitle(this.lastCommittedUrl, title);
      this.changed("title");
    });
    wc.on("page-favicon-updated", (_event, favicons) => {
      const icon = Array.isArray(favicons) ? favicons.find(x => /^(https?|data):/i.test(x)) : null;
      this.favicon = icon || null;
      this.faviconPageUrl = wc.getURL();
      if (icon && !this.private) b.rememberFavicon(wc.getURL(), icon);
      this.changed("favicon");
    });
    wc.on("did-finish-load", () => {
      void b.ai.initTab(this);
      this.changed("loaded");
    });
    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 /* ABORTED */) return;
      // -27: bloqueado por el cliente (por ejemplo, una extensión). Se muestra igual.
      this.showErrorPage({ url: validatedURL, code: errorCode, description: errorDescription });
    });
    wc.on("render-process-gone", (_event, details) => {
      if (details?.reason === "clean-exit") return;
      this.crashed = true;
      this.error = { url: this.lastCommittedUrl || this.url, code: "crash", title: "Se produjo un error", description: details?.reason || "crashed" };
      this.changed("crashed");
    });
    wc.on("unresponsive", () => b.handleUnresponsive(this));
    wc.on("audio-state-changed", () => this.changed("audio"));
    wc.on("media-started-playing", () => this.changed("audio"));
    wc.on("media-paused", () => this.changed("audio"));
    wc.on("zoom-changed", (_event, direction) => {
      b.zoom(this, direction === "in" ? "in" : "out");
    });
    wc.on("found-in-page", (_event, result) => {
      this.findResult = { active: result.activeMatchOrdinal, matches: result.matches, final: result.finalUpdate };
      this.window.sendShell("find-result", { tabId: this.id, ...this.findResult });
    });
    wc.on("context-menu", (_event, params) => b.menus.pageContextMenu(this, params));
    wc.on("before-input-event", (event, input) => {
      if (b.shortcuts.handle(this.window, input, { source: "tab", tab: this })) event.preventDefault();
    });
    wc.on("enter-html-full-screen", () => this.window.setHtmlFullScreen(true));
    wc.on("leave-html-full-screen", () => this.window.setHtmlFullScreen(false));
    wc.on("will-prevent-unload", event => {
      // La página pide confirmación para salir (formularios sin guardar, etc.).
      if (b.confirmLeavePage(this)) event.preventDefault();
    });
    wc.on("update-target-url", (_event, url) => this.window.sendShell("status-url", { tabId: this.id, url }));
    wc.on("destroyed", () => { this.destroyed = true; this.emit("destroyed"); });
  }

  /** Agente de usuario según el sitio al que se va a navegar. */
  applyUserAgent(url) {
    const b = this.browser;
    const wanted = isSigninUrl(url) ? b.signinUserAgent : b.userAgent;
    if (!wanted || this.webContents.isDestroyed() || this.webContents.getUserAgent() === wanted) return false;
    this.webContents.setUserAgent(wanted);
    return true;
  }

  /**
   * Al entrar a la página de inicio de sesión de Google (enlace, botón o redirección), la carga se
   * repite con el agente de usuario de Electron. Al salir no se interrumpe nada (podría ser un
   * formulario POST de vuelta al sitio): el agente limpio se vuelve a poner al confirmar la página.
   */
  enterSignin(event) {
    if (event.defaultPrevented || event.isMainFrame === false || !isSigninUrl(event.url)) return;
    if (this.webContents.getUserAgent() === this.browser.signinUserAgent) return;
    event.preventDefault();
    const target = event.url;
    setImmediate(() => { if (!this.destroyed) void this.loadURL(target); });
  }

  guardNavigation(event, url, isMainFrame, isUserNavigation) {
    if (!isMainFrame) return;
    const b = this.browser;
    if (U.isExternalScheme(url)) {
      event.preventDefault();
      if (isUserNavigation) void b.openExternalProtocol(this, url);
      return;
    }
    const current = this.webContents.getURL();
    // Un sitio web no puede abrir páginas internas, archivos locales ni páginas de extensiones.
    if (/^https?:/i.test(current) && /^(qbit|file|chrome-extension):/i.test(url)) {
      event.preventDefault();
      return;
    }
    if (!U.isAllowedTabUrl(url, { isExtensionLoaded: id => b.extensions.isLoaded(id) && !this.private })) event.preventDefault();
  }

  applyDefaultZoom(url) {
    const def = this.browser.settings.defaultZoom || 1;
    if (def === 1 || this.zoomInitialized === U.hostOf(url)) return;
    this.zoomInitialized = U.hostOf(url);
    // Chromium recuerda el zoom por sitio; solo se aplica el predeterminado si el sitio sigue en 100 %.
    if (Math.abs(this.webContents.getZoomFactor() - 1) < 0.001) this.webContents.setZoomFactor(def);
  }

  async showErrorPage(info) {
    const b = this.browser;
    const code = Number(info.code);
    const certificate = code <= -200 && code > -300;
    const host = U.hostOf(info.url);
    this.error = {
      url: info.url,
      code,
      description: info.description,
      certificate,
      title: certificate ? "Error de privacidad" : host || "Error"
    };
    this.changed("error");
    const message = certificate
      ? "Es posible que alguien esté intentando robar tu información de " + host + " (por ejemplo, contraseñas, mensajes o tarjetas de crédito)."
      : NET_ERRORS[String(code)] || "No se puede acceder a este sitio.";
    const payload = {
      url: info.url,
      host,
      code,
      name: info.description || "",
      message,
      certificate,
      offline: code === -106,
      title: certificate ? "Tu conexión no es privada" : code === -106 ? "No hay conexión a Internet" : "No se puede acceder a este sitio"
    };
    const script = `(${renderErrorPage.toString()})(${JSON.stringify(payload)})`;
    try { await this.webContents.executeJavaScript(script, true); } catch (error) { console.warn("[QBIT Browser] No se pudo mostrar la página de error:", error?.message || error); }
  }

  loadURL(url) {
    if (this.destroyed || this.webContents.isDestroyed()) return Promise.resolve();
    this.pendingUrl = url;
    this.error = null;
    this.applyUserAgent(url);
    return this.webContents.loadURL(url, { userAgent: this.webContents.getUserAgent() }).catch(error => {
      // Los errores de red ya los muestra did-fail-load; ERR_ABORTED ocurre cuando se navega a otra página.
      if (error?.code !== "ERR_ABORTED" && error?.errno !== -3) console.warn("[QBIT Browser] Navegación fallida:", url, error?.code || error?.message || error);
    });
  }

  reload(ignoreCache = false) {
    if (this.destroyed || this.webContents.isDestroyed()) return;
    if (this.crashed || this.error) {
      const url = this.error?.url || this.lastCommittedUrl;
      this.crashed = false;
      this.error = null;
      if (url) { void this.loadURL(url); return; }
    }
    if (ignoreCache) this.webContents.reloadIgnoringCache();
    else this.webContents.reload();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      if (!this.webContents.isDestroyed()) {
        if (this.webContents.isDevToolsOpened()) this.webContents.closeDevTools();
        this.webContents.close();
      }
    } catch {}
    this.emit("destroyed");
  }
}

// Esta función se ejecuta dentro de la página de error de Chromium (no tiene acceso a Node).
function renderErrorPage(p) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  document.documentElement.innerHTML = `<head><meta charset="utf-8"><title>${esc(p.certificate ? "Error de privacidad" : p.host || "Error")}</title><style>
  :root{color-scheme:light dark;font-family:"Segoe UI Variable","Segoe UI",system-ui,sans-serif}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:${p.certificate ? "#b3261e" : "#f4f7f9"};color:${p.certificate ? "#fff" : "#1f2b33"}}
  @media (prefers-color-scheme:dark){body{background:${p.certificate ? "#7d1a14" : "#0d1720"};color:#e8f1f5}}
  main{max-width:600px;padding:40px 28px}
  .icon{font-size:54px;line-height:1;margin-bottom:22px}
  h1{font-size:26px;font-weight:600;margin:0 0 14px}
  p{font-size:15px;line-height:1.55;margin:0 0 12px;opacity:.9}
  code{font:13px Consolas,monospace;opacity:.75}
  .row{display:flex;gap:12px;margin-top:26px;flex-wrap:wrap}
  button{border:0;border-radius:20px;padding:10px 22px;font:600 14px inherit;cursor:pointer}
  .primary{background:${p.certificate ? "#fff" : "#1a73e8"};color:${p.certificate ? "#b3261e" : "#fff"}}
  .secondary{background:transparent;color:inherit;border:1px solid currentColor;opacity:.85}
  details{margin-top:22px;font-size:14px}
  details a{color:inherit;text-decoration:underline;cursor:pointer}
  </style></head><body><main>
  <div class="icon">${p.certificate ? "⚠" : p.offline ? "⦸" : "☹"}</div>
  <h1>${esc(p.title)}</h1>
  <p>${p.certificate ? esc(p.message) : "<strong>" + esc(p.host || p.url) + "</strong> — " + esc(p.message)}</p>
  <p><code>${esc(p.name || "")}${p.code ? " (" + p.code + ")" : ""}</code></p>
  <div class="row"><button class="primary" id="retry">${p.certificate ? "Volver a un lugar seguro" : "Volver a cargar"}</button></div>
  ${p.certificate ? `<details><summary>Configuración avanzada</summary><p>El certificado del servidor no es válido para <strong>${esc(p.host)}</strong>. Solo continuá si confiás en este sitio.</p><a id="proceed">Acceder a ${esc(p.host)} (sitio no seguro)</a></details>` : ""}
  </main></body>`;
  document.getElementById("retry").onclick = () => {
    if (p.certificate) { if (window.qbitErrorPage) window.qbitErrorPage.goBack(); else history.back(); }
    else if (window.qbitErrorPage) window.qbitErrorPage.retry();
    else location.replace(p.url);
  };
  const proceed = document.getElementById("proceed");
  if (proceed) proceed.onclick = () => window.qbitErrorPage && window.qbitErrorPage.proceed();
}

module.exports = { Tab, tabWebPreferences, PAGE_PRELOAD };
