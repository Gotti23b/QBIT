(() => {
  "use strict";
  const STORAGE_KEY = "qbit-offline-session-v1";
  const listeners = new Set();
  let realClient = null;
  const pendingAuthListeners = new Set();

  function savedSession() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      return value && value.user ? value : null;
    } catch { return null; }
  }
  function emit(event, session) {
    for (const callback of listeners) {
      try { callback(event, session); } catch (error) { console.warn("[QBIT offline]", error); }
    }
  }
  function sdkAvailable() {
    const sdk = window.supabase;
    return sdk && sdk !== facade && typeof sdk.createClient === "function";
  }
  let clientOptions = {};
  function getRealClient() {
    if (!navigator.onLine) return null;
    if (realClient) return realClient;
    if (!sdkAvailable()) return null;
    try {
      realClient = window.supabase.createClient(window.QBIT_SUPABASE_URL, window.QBIT_SUPABASE_KEY, clientOptions);
      for (const callback of pendingAuthListeners) {
        realClient.auth.onAuthStateChange(callback);
      }
      pendingAuthListeners.clear();
      return realClient;
    } catch (error) {
      console.warn("[QBIT] No se pudo activar la conexión con Supabase:", error);
      return null;
    }
  }
  function offlineUser() {
    const id = "offline-" + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
    return { id, is_anonymous: true, is_offline: true, user_metadata: { app: "QBIT", offline: true } };
  }
  function createOfflineSession() {
    let session = savedSession();
    if (!session) {
      const user = offlineUser();
      session = { user, access_token: "offline-local", refresh_token: "offline-local", token_type: "bearer", expires_in: 0, expires_at: 0 };
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(session)); } catch {}
    }
    return session;
  }
  function isNetworkError(error) {
    return /fetch|network|failed to fetch|networkerror|load failed|timeout/i.test(String(error?.message || error || ""));
  }
  function offlineQuery(table) {
    const query = { table, action: "select", payload: null, result: null };
    const chain = {
      select() { return this; }, order() { return this; }, eq() { return this; }, neq() { return this; },
      in() { return this; }, limit() { return this; }, range() { return this; }, match() { return this; },
      insert(payload) { query.action = "insert"; query.payload = payload; return this; },
      upsert(payload) { query.action = "upsert"; query.payload = payload; return this; },
      update(payload) { query.action = "update"; query.payload = payload; return this; },
      delete() { query.action = "delete"; return this; },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      single() {
        return Promise.resolve({ data: null, error: { message: "Guardar cambios en la nube requiere Internet." } });
      },
      then(resolve, reject) {
        const result = query.action === "select"
          ? { data: [], error: null }
          : { data: null, error: { message: "Guardar cambios en la nube requiere Internet." } };
        return Promise.resolve(result).then(resolve, reject);
      }
    };
    return chain;
  }
  const facade = {
    createClient(url, key, options = {}) {
      window.QBIT_SUPABASE_URL = url;
      window.QBIT_SUPABASE_KEY = key;
      clientOptions = options || {};
      const auth = {
        async getSession() {
          const real = getRealClient();
          if (real) return real.auth.getSession();
          const session = savedSession();
          return { data: { session }, error: null };
        },
        async signInAnonymously(options) {
          const real = getRealClient();
          if (real) {
            try {
              const result = await real.auth.signInAnonymously(options);
              if (!result.error || !isNetworkError(result.error)) return result;
            } catch (error) {
              if (!isNetworkError(error)) throw error;
            }
          }
          const session = createOfflineSession();
          emit("SIGNED_IN", session);
          return { data: { user: session.user, session }, error: null };
        },
        async signInWithPassword(credentials) {
          const real = getRealClient();
          return real ? real.auth.signInWithPassword(credentials) : { data: { user: null, session: null }, error: { message: "No hay conexión con Supabase. El inicio de sesión con cuenta requiere Internet." } };
        },
        async signUp(credentials) {
          const real = getRealClient();
          return real ? real.auth.signUp(credentials) : { data: { user: null, session: null }, error: { message: "No hay conexión con Supabase. Crear una cuenta requiere Internet." } };
        },
        async signOut() {
          const local = savedSession();
          const real = getRealClient();
          if (real && !local) return real.auth.signOut();
          if (real && local) { try { await real.auth.signOut(); } catch {} }
          try { localStorage.removeItem(STORAGE_KEY); } catch {}
          emit("SIGNED_OUT", null);
          return { error: null };
        },
        onAuthStateChange(callback) {
          listeners.add(callback);
          const real = getRealClient();
          if (real) return real.auth.onAuthStateChange(callback);
          pendingAuthListeners.add(callback);
          return { data: { subscription: { unsubscribe() { listeners.delete(callback); pendingAuthListeners.delete(callback); } } } };
        }
      };
      return {
        auth,
        from(table) {
          const real = getRealClient();
          return real ? real.from(table) : offlineQuery(table);
        },
        storage: { from(name) { const real = getRealClient(); return real ? real.storage.from(name) : { upload: async () => ({ data: null, error: { message: "El almacenamiento en la nube requiere Internet." } }) }; } }
      };
    }
  };
  window.supabase = facade;
  window.addEventListener("qbit:supabase-ready", () => {
    const real = getRealClient();
    if (!real) return;
    real.auth.getSession().then(({ data }) => {
      if (data?.session) emit("SIGNED_IN", data.session);
    }).catch(error => console.warn("[QBIT Auth] No se pudo restaurar la sesión:", error));
  });
  const externalResources = [
    "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2",
    "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/codemirror.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/mode/meta.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/mode/javascript/javascript.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/mode/xml/xml.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/mode/css/css.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/mode/python/python.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/mode/markdown/markdown.min.js",
    "https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.min.js",
    "https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js",
    "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js",
    "https://cdn.jsdelivr.net/npm/docx@8.5.0/build/index.umd.js",
    "https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js"
  ];
  let resourcesStarted = false;
  async function loadExternalResources() {
    if (resourcesStarted || !navigator.onLine) return;
    resourcesStarted = true;
    for (const href of [
      "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/codemirror.min.css",
      "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.20/theme/material-darker.min.css"
    ]) {
      const link = document.createElement("link");
      link.rel = "stylesheet"; link.href = href;
      link.onerror = () => console.info("[QBIT] Recurso opcional no disponible:", href);
      document.head.append(link);
    }
    for (const src of externalResources) {
      await new Promise(resolve => {
        const script = document.createElement("script");
        script.src = src; script.async = false;
        script.onload = () => {
          if (src.includes("supabase-js")) window.dispatchEvent(new Event("qbit:supabase-ready"));
          resolve();
        };
        script.onerror = () => { console.info("[QBIT] Recurso opcional no disponible:", src); resolve(); };
        document.head.append(script);
      });
    }
  }
  window.QBITOffline = Object.freeze({ isAvailable: () => !navigator.onLine, hasLocalSession: () => !!savedSession() });
  window.addEventListener("load", () => setTimeout(loadExternalResources, 900), { once: true });
  window.addEventListener("online", () => setTimeout(loadExternalResources, 250));
})();
