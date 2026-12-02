(() => {
  "use strict";
  const STORAGE_KEY = "qbit-offline-session-v1";
  const listeners = new Set();
  let realClient = null;
  let realClientPromise = null;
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
  function getRealClient() {
    if (realClient) return realClient;
    if (!sdkAvailable()) return null;
    try {
      realClient = window.supabase.createClient(window.QBIT_SUPABASE_URL, window.QBIT_SUPABASE_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
      });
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
        const payload = Array.isArray(query.payload) ? query.payload[0] : query.payload;
        return Promise.resolve({ data: query.action === "insert" || query.action === "upsert" ? { id: "offline-row-" + Date.now(), ...(payload || {}) } : null, error: null });
      },
      then(resolve, reject) {
        return Promise.resolve({ data: [], error: null }).then(resolve, reject);
      }
    };
    return chain;
  }
  const facade = {
    createClient(url, key) {
      window.QBIT_SUPABASE_URL = url;
      window.QBIT_SUPABASE_KEY = key;
      const auth = {
        async getSession() {
          const real = getRealClient();
          if (real) return real.auth.getSession();
          const session = savedSession();
          return { data: { session }, error: null };
        },
        async signInAnonymously(options) {
          const real = getRealClient();
          if (real) return real.auth.signInAnonymously(options);
          let session = savedSession();
          if (!session) {
            const user = offlineUser();
            session = { user, access_token: "offline-local", refresh_token: "offline-local", token_type: "bearer", expires_in: 0, expires_at: 0 };
            try { localStorage.setItem(STORAGE_KEY, JSON.stringify(session)); } catch {}
          }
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
          const real = getRealClient();
          if (real) return real.auth.signOut();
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
  window.QBITOffline = Object.freeze({ isAvailable: () => !navigator.onLine, hasLocalSession: () => !!savedSession() });
})();
