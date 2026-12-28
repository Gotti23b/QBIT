(() => {
  "use strict";
  const SUPABASE_URL = "https://jtxyzfjgspnmzlvztjqx.supabase.co";
  const SUPABASE_KEY = "sb_publishable_s6GXW0tRJR9vo2T2VdPH7Q_otjhGunV";
  const FUNCTION_URL = SUPABASE_URL + "/functions/v1/qbit-analytics-dashboard";
  const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });
  const $ = (id) => document.getElementById(id);
  let activeSession = null;
  let chartRows = [];
  const featureNames = {
    navigation: "Navegación", chat: "Chat", account: "Cuenta", qbit_browser: "QBIT Browser",
    ai_connector: "Conector de IA", downloads: "Descargas", connected_devices: "Dispositivos conectados",
    workspace: "Workspace", ai_sandbox: "AI Sandbox", mascot: "Mascota", spotify: "Spotify"
  };
  const countryNames = { "United States": "Estados Unidos", Spain: "España" };

  function message(text, error = false) {
    $("loginMessage").textContent = text || "";
    $("loginMessage").style.color = error ? "#ffb7a7" : "#8be3c5";
  }
  function setStatus(text, error = false) {
    $("statusText").textContent = text;
    $("statusBar").classList.toggle("error", error);
  }
  function showLogin() {
    $("loginView").classList.remove("hidden");
    $("dashboardView").classList.add("hidden");
    activeSession = null;
  }
  function showDashboard(session) {
    activeSession = session;
    $("loginView").classList.add("hidden");
    $("dashboardView").classList.remove("hidden");
    loadData();
  }
  function number(value) {
    return new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 }).format(Number(value || 0));
  }
  function formatDate(value) {
    return new Date(value + "T12:00:00").toLocaleDateString("es-AR", { day: "2-digit", month: "short" });
  }
  function displayLabel(value) {
    const label = String(value || "Sin identificar");
    if (label === "$direct") return "Tráfico directo";
    return featureNames[label] || countryNames[label] || label;
  }
  async function loadData() {
    if (!activeSession?.access_token) return;
    $("refreshButton").disabled = true;
    $("refreshButton").textContent = "…";
    setStatus("Consultando PostHog…");
    try {
      const days = Number($("rangeSelect").value);
      const response = await fetch(FUNCTION_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": SUPABASE_KEY,
          "Authorization": "Bearer " + activeSession.access_token
        },
        body: JSON.stringify({ days })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 401) throw new Error("La sesión venció. Volvé a iniciar sesión.");
        if (response.status === 403) throw new Error("Tu cuenta no tiene el rol OWNER requerido.");
        if (data.error === "POSTHOG_NOT_CONFIGURED") throw new Error("Falta configurar la clave privada de PostHog en Supabase.");
        if (data.error === "POSTHOG_ENDPOINT_FAILED") throw new Error("PostHog rechazó el endpoint. Revisá que la clave tenga el permiso endpoint:read.");
        throw new Error(data.error || "No se pudieron cargar las estadísticas.");
      }
      $("viewsValue").textContent = number(data.summary?.views);
      $("visitorsValue").textContent = number(data.summary?.visitors);
      $("sessionsValue").textContent = number(data.summary?.sessions);
      $("featureUsesValue").textContent = number(data.summary?.feature_uses);
      $("featureViewsValue").textContent = number(data.summary?.feature_views);
      renderPages(data.pages || []);
      renderUsers(data.users || []);
      const breakdowns = data.breakdowns || {};
      renderBreakdown("devicesTable", breakdowns.devices, "No hay datos de dispositivos.");
      renderBreakdown("browsersTable", breakdowns.browsers, "No hay datos de navegadores.");
      renderBreakdown("countriesTable", breakdowns.countries, "No hay datos de ubicación.");
      renderBreakdown("sourcesTable", breakdowns.sources, "No hay datos de procedencia.");
      renderBreakdown("featuresUsedTable", breakdowns.features_used, "Todavía no se registraron usos.");
      renderBreakdown("featuresViewedTable", breakdowns.features_viewed, "Todavía no se registraron vistas.");
      renderVitals(data.vitals || []);
      chartRows = data.daily || [];
      drawChart();
      $("pageCount").textContent = (data.pages || []).length + " páginas";
      $("lastUpdated").textContent = "Actualizado " + new Date(data.generated_at).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" });
      setStatus("Datos actualizados · últimos " + days + " días");
    } catch (error) {
      setStatus(error.message || "Error de conexión.", true);
    } finally {
      $("refreshButton").disabled = false;
      $("refreshButton").textContent = "↻";
    }
  }
  function renderUsers(rows) {
    const body = $("usersTable");
    body.replaceChildren();
    if (!rows.length) {
      const tr = document.createElement("tr"), td = document.createElement("td");
      td.colSpan = 3; td.className = "empty";
      td.textContent = "Todavía no hay usuarios identificados. Las cuentas e invitados aparecerán a medida que vuelvan a usar QBIT.";
      tr.append(td); body.append(tr); return;
    }
    rows.forEach((row) => {
      const tr = document.createElement("tr");
      [displayLabel(row.user), number(row.views), number(row.sessions)].forEach((value, index) => {
        const td = document.createElement("td"); td.textContent = value;
        if (index > 0) td.className = "numeric";
        tr.append(td);
      });
      body.append(tr);
    });
  }
  function renderPages(rows) {
    const body = $("pagesTable");
    body.replaceChildren();
    if (!rows.length) {
      const tr = document.createElement("tr"), td = document.createElement("td");
      td.colSpan = 3; td.className = "empty"; td.textContent = "Todavía no hay páginas registradas.";
      tr.append(td); body.append(tr); return;
    }
    rows.forEach((row) => {
      const tr = document.createElement("tr");
      [displayLabel(row.page), number(row.views), number(row.visitors)].forEach((value, index) => {
        const td = document.createElement("td"); td.textContent = value;
        if (index > 0) td.className = "numeric";
        tr.append(td);
      });
      body.append(tr);
    });
  }
  function renderBreakdown(id, rows, emptyText) {
    const body = $(id);
    body.replaceChildren();
    if (!rows?.length) {
      const tr = document.createElement("tr"), td = document.createElement("td");
      td.colSpan = 3; td.className = "empty"; td.textContent = emptyText;
      tr.append(td); body.append(tr); return;
    }
    rows.forEach((row) => {
      const tr = document.createElement("tr");
      [displayLabel(row.label), number(row.views), number(row.visitors)].forEach((value, index) => {
        const td = document.createElement("td"); td.textContent = value;
        if (index > 0) td.className = "numeric";
        tr.append(td);
      });
      body.append(tr);
    });
  }
  function renderVitals(rows) {
    const find = (prefix) => rows.find((row) => row.label.startsWith(prefix));
    const configs = [
      { key: "LCP", value: "lcpValue", meta: "lcpMeta", status: "lcpStatus", unit: "ms", good: 2500, okay: 4000, decimals: 0 },
      { key: "INP", value: "inpValue", meta: "inpMeta", status: "inpStatus", unit: "ms", good: 200, okay: 500, decimals: 0 },
      { key: "CLS", value: "clsValue", meta: "clsMeta", status: "clsStatus", unit: "", good: 0.1, okay: 0.25, decimals: 3 }
    ];
    configs.forEach((config) => {
      const row = find(config.key);
      const value = row && row.value !== null ? Number(row.value) : NaN;
      const count = Number(row?.samples || 0);
      const formatted = config.decimals ? new Intl.NumberFormat("es-AR", { maximumFractionDigits: config.decimals }).format(value) : number(value);
      $(config.value).textContent = Number.isFinite(value) && count ? formatted + (config.unit ? " " + config.unit : "") : "—";
      $(config.meta).textContent = count ? number(count) + " mediciones · P75" : "Todavía no hay mediciones suficientes";
      const status = $(config.status);
      status.className = "vital-status";
      if (!Number.isFinite(value) || !count) { status.textContent = "Sin datos"; status.classList.add("neutral"); }
      else if (value <= config.good) { status.textContent = "Bueno"; status.classList.add("good"); }
      else if (value <= config.okay) { status.textContent = "A mejorar"; status.classList.add("warn"); }
      else { status.textContent = "Necesita mejorar"; status.classList.add("bad"); }
    });
  }
  function drawChart() {
    const canvas = $("trafficChart");
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    const width = Math.max(320, rect.width);
    const height = Math.max(180, rect.height);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    ctx.scale(ratio, ratio);
    ctx.clearRect(0, 0, width, height);
    const pad = { left: 34, right: 8, top: 12, bottom: 28 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const values = chartRows.map((row) => Number(row.views || 0));
    const max = Math.max(4, ...values);
    ctx.font = "10px system-ui"; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + plotH * i / 4;
      ctx.strokeStyle = "rgba(143,183,203,.12)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(width - pad.right, y); ctx.stroke();
      ctx.fillStyle = "#7894a7"; ctx.fillText(number(Math.round(max * (4 - i) / 4)), pad.left - 8, y);
    }
    if (!values.length) return;
    const xAt = (i) => pad.left + (values.length === 1 ? plotW / 2 : plotW * i / (values.length - 1));
    const yAt = (v) => pad.top + plotH - (v / max) * plotH;
    const points = values.map((v, i) => [xAt(i), yAt(v)]);
    const gradient = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
    gradient.addColorStop(0, "rgba(53,213,232,.24)"); gradient.addColorStop(1, "rgba(53,213,232,0)");
    ctx.beginPath(); ctx.moveTo(points[0][0], pad.top + plotH);
    points.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(points[points.length - 1][0], pad.top + plotH); ctx.closePath(); ctx.fillStyle = gradient; ctx.fill();
    ctx.beginPath(); points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = "#35d5e8"; ctx.lineWidth = 2.5; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.stroke();
    const labelCount = Math.min(5, chartRows.length);
    ctx.textAlign = "center"; ctx.textBaseline = "top"; ctx.fillStyle = "#7894a7";
    for (let i = 0; i < labelCount; i++) {
      const index = Math.round(i * (chartRows.length - 1) / Math.max(1, labelCount - 1));
      ctx.fillText(formatDate(String(chartRows[index].day || "")), xAt(index), pad.top + plotH + 9);
    }
  }

  $("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("loginButton"); button.disabled = true; message("Verificando tu cuenta…");
    const email = $("email").value.trim(), password = $("password").value;
    try {
      const { data, error } = await db.auth.signInWithPassword({ email, password });
      if (error) throw error;
      if (!data.session) throw new Error("No se pudo iniciar la sesión.");
      showDashboard(data.session);
    } catch (error) { message(error.message || "No se pudo iniciar sesión.", true); }
    finally { button.disabled = false; }
  });
  $("refreshButton").addEventListener("click", loadData);
  $("rangeSelect").addEventListener("change", loadData);
  $("logoutButton").addEventListener("click", async () => { await db.auth.signOut(); showLogin(); });
  window.addEventListener("resize", () => { if (!$("dashboardView").classList.contains("hidden")) drawChart(); });
  db.auth.getSession().then(({ data }) => { if (data.session) showDashboard(data.session); else showLogin(); }).catch(showLogin);
  db.auth.onAuthStateChange((_event, session) => {
    if (session && !activeSession) showDashboard(session);
    if (!session && activeSession) showLogin();
  });
})();