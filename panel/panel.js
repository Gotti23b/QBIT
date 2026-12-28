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
      renderPages(data.pages || []);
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
  function renderPages(rows) {
    const body = $("pagesTable");
    body.replaceChildren();
    if (!rows.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 3;
      td.className = "empty";
      td.textContent = "Todavía no hay páginas registradas.";
      tr.append(td); body.append(tr); return;
    }
    rows.forEach((row) => {
      const tr = document.createElement("tr");
      [row.page, number(row.views), number(row.visitors)].forEach((value, index) => {
        const td = document.createElement("td");
        td.textContent = value;
        if (index > 0) td.className = "numeric";
        tr.append(td);
      });
      body.append(tr);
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
    ctx.font = "10px system-ui";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + plotH * i / 4;
      ctx.strokeStyle = "rgba(143,183,203,.12)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(width - pad.right, y); ctx.stroke();
      ctx.fillStyle = "#7894a7";
      ctx.fillText(number(Math.round(max * (4 - i) / 4)), pad.left - 8, y);
    }
    if (!values.length) return;
    const xAt = (i) => pad.left + (values.length === 1 ? plotW / 2 : plotW * i / (values.length - 1));
    const yAt = (v) => pad.top + plotH - (v / max) * plotH;
    const points = values.map((v, i) => [xAt(i), yAt(v)]);
    const gradient = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
    gradient.addColorStop(0, "rgba(53,213,232,.24)");
    gradient.addColorStop(1, "rgba(53,213,232,0)");
    ctx.beginPath();
    ctx.moveTo(points[0][0], pad.top + plotH);
    points.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(points[points.length - 1][0], pad.top + plotH);
    ctx.closePath(); ctx.fillStyle = gradient; ctx.fill();
    ctx.beginPath();
    points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = "#35d5e8"; ctx.lineWidth = 2.5; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.stroke();
    const labelCount = Math.min(5, chartRows.length);
    ctx.textAlign = "center"; ctx.textBaseline = "top"; ctx.fillStyle = "#7894a7";
    for (let i = 0; i < labelCount; i++) {
      const index = Math.round(i * (chartRows.length - 1) / Math.max(1, labelCount - 1));
      const label = String(chartRows[index].day || "");
      ctx.fillText(formatDate(label), xAt(index), pad.top + plotH + 9);
    }
  }

  $("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("loginButton");
    button.disabled = true; message("Verificando tu cuenta…");
    const email = $("email").value.trim();
    const password = $("password").value;
    try {
      const { data, error } = await db.auth.signInWithPassword({ email, password });
      if (error) throw error;
      if (!data.session) throw new Error("No se pudo iniciar la sesión.");
      showDashboard(data.session);
    } catch (error) {
      message(error.message || "No se pudo iniciar sesión.", true);
    } finally {
      button.disabled = false;
    }
  });
  $("refreshButton").addEventListener("click", loadData);
  $("rangeSelect").addEventListener("change", loadData);
  $("logoutButton").addEventListener("click", async () => {
    await db.auth.signOut();
    showLogin();
  });
  window.addEventListener("resize", () => { if (!$("dashboardView").classList.contains("hidden")) drawChart(); });

  db.auth.getSession().then(({ data }) => {
    if (data.session) showDashboard(data.session);
    else showLogin();
  }).catch(showLogin);
  db.auth.onAuthStateChange((_event, session) => {
    if (session && !activeSession) showDashboard(session);
    if (!session && activeSession) showLogin();
  });
})();
