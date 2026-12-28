import { createClient } from "npm:@supabase/supabase-js@2";

const PROJECT_ID = "782611";
const POSTHOG_HOST = "https://us.posthog.com";
const allowedOrigins = new Set([
  "https://qbit.uno",
  "https://www.qbit.uno",
  "http://localhost:5500",
  "http://127.0.0.1:5500"
]);

function headersFor(req: Request) {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": allowedOrigins.has(origin) ? origin : "https://qbit.uno",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin"
  };
}
function json(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headersFor(req), "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}
function envJson(name: string) {
  try { return JSON.parse(Deno.env.get(name) || "null"); } catch { return null; }
}
function rows(data: any) {
  const columns: string[] = Array.isArray(data?.columns) ? data.columns : [];
  return (Array.isArray(data?.results) ? data.results : []).map((row: unknown[]) =>
    Object.fromEntries(columns.map((column, index) => [column, row[index]]))
  );
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: headersFor(req) });
  if (req.method !== "POST") return json(req, { error: "METHOD_NOT_ALLOWED" }, 405);

  const projectUrl = Deno.env.get("SUPABASE_URL") || "";
  const publishableKey = envJson("SUPABASE_PUBLISHABLE_KEYS")?.default
    || Deno.env.get("SUPABASE_ANON_KEY")
    || Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const secretKey = envJson("SUPABASE_SECRET_KEYS")?.default
    || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
    || Deno.env.get("SUPABASE_SECRET_KEY");
  const posthogKey = Deno.env.get("POSTHOG_PERSONAL_API_KEY");
  if (!projectUrl || !publishableKey || !secretKey) return json(req, { error: "BACKEND_NOT_CONFIGURED" }, 503);

  const authorization = req.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return json(req, { error: "AUTHENTICATION_REQUIRED" }, 401);
  const authClient = createClient(projectUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: authorization } }
  });
  const { data: authData, error: authError } = await authClient.auth.getUser();
  const user = authData?.user;
  if (authError || !user) return json(req, { error: "AUTHENTICATION_REQUIRED" }, 401);
  if (user.app_metadata?.qbit_email_verified !== true) return json(req, { error: "EMAIL_NOT_VERIFIED" }, 403);

  const admin = createClient(projectUrl, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: membership, error: membershipError } = await admin
    .from("rolechecker_memberships")
    .select("role,status")
    .eq("user_id", user.id)
    .maybeSingle();
  if (membershipError || membership?.status !== "active" || membership?.role !== "OWNER") {
    return json(req, { error: "OWNER_ACCESS_REQUIRED" }, 403);
  }
  if (!posthogKey) return json(req, { error: "POSTHOG_NOT_CONFIGURED" }, 503);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(req, { error: "INVALID_JSON" }, 400); }
  const days = [7, 30, 90].includes(Number(body.days)) ? Number(body.days) : 30;
  const interval = `INTERVAL ${days} DAY`;

  async function query(hogql: string) {
    const response = await fetch(`${POSTHOG_HOST}/api/projects/${PROJECT_ID}/query/`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${posthogKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ query: { kind: "HogQLQuery", query: hogql } })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("[qbit-analytics-dashboard] PostHog query failed:", response.status);
      throw new Error("POSTHOG_QUERY_FAILED");
    }
    return rows(payload);
  }

  const summarySql = `
    SELECT
      countIf(event = '$pageview') AS views,
      uniqExactIf(distinct_id, event = '$pageview') AS visitors,
      uniqExactIf(properties.$session_id, event = '$pageview' AND properties.$session_id IS NOT NULL) AS sessions
    FROM events
    WHERE timestamp >= now() - ${interval}
  `;
  const dailySql = `
    SELECT
      toDate(timestamp) AS day,
      count() AS views,
      uniqExact(distinct_id) AS visitors
    FROM events
    WHERE event = '$pageview' AND timestamp >= now() - ${interval}
    GROUP BY day
    ORDER BY day
  `;
  const pagesSql = `
    SELECT
      multiIf(
        properties.$pathname = '/', 'Inicio',
        properties.$pathname = '/about.html', 'Acerca de QBIT',
        match(toString(properties.$pathname), '^/C:/Users/[^/]+/AppData/Local/Programs/QBIT/resources/app\\.asar/index\\.html$'), 'QBIT Desktop / Inicio',
        match(toString(properties.$pathname), '^/C:/Users/[^/]+/AppData/Local/Programs/QBIT/resources/app\\.asar/about\\.html$'), 'QBIT Desktop / Acerca de QBIT',
        coalesce(nullIf(properties.title, ''), nullIf(properties.$pathname, ''), 'Página sin nombre')
      ) AS page,
      count() AS views,
      uniqExact(distinct_id) AS visitors
    FROM events
    WHERE event = '$pageview' AND timestamp >= now() - ${interval}
    GROUP BY page
    ORDER BY views DESC
    LIMIT 30
  `;

  try {
    const [summaryRows, daily, pages] = await Promise.all([
      query(summarySql), query(dailySql), query(pagesSql)
    ]);
    return json(req, {
      summary: summaryRows[0] || { views: 0, visitors: 0, sessions: 0 },
      daily,
      pages,
      range_days: days,
      generated_at: new Date().toISOString()
    });
  } catch (error) {
    console.error("[qbit-analytics-dashboard]", error instanceof Error ? error.message : "UNKNOWN");
    const code = error instanceof Error && error.message === "POSTHOG_QUERY_FAILED"
      ? "POSTHOG_QUERY_FAILED" : "ANALYTICS_UNAVAILABLE";
    return json(req, { error: code }, 502);
  }
});
