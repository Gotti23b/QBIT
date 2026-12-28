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
function sectionRows(dataRows: any[], section: string) {
  return dataRows.filter((row) => row.section === section).map((row) => ({
    label: String(row.label || "Sin identificar"),
    views: Number(row.views || 0),
    visitors: Number(row.visitors || 0)
  })).sort((a, b) => b.views - a.views);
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
  const endpointName = `qbit_analytics_dashboard_${days}d`;

  try {
    const response = await fetch(
      `${POSTHOG_HOST}/api/projects/${PROJECT_ID}/endpoints/${endpointName}/run?version=2`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${posthogKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ refresh: "cache" })
      }
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("[qbit-analytics-dashboard] PostHog endpoint failed:", response.status);
      return json(req, { error: "POSTHOG_ENDPOINT_FAILED" }, response.status === 429 ? 429 : 502);
    }

    const dataRows = rows(payload);
    const summaryRow = dataRows.find((row: any) => row.section === "summary") || {};
    const daily = dataRows.filter((row: any) => row.section === "daily").map((row: any) => ({
      day: row.label,
      views: Number(row.views || 0),
      visitors: Number(row.visitors || 0)
    }));
    const pages = sectionRows(dataRows, "page").map((row) => ({ page: row.label, views: row.views, visitors: row.visitors }));
    const featuresUsed = sectionRows(dataRows, "feature_used");
    const featuresViewed = sectionRows(dataRows, "feature_viewed");
    const users = dataRows.filter((row: any) => row.section === "user").map((row: any) => ({
      user: String(row.label || "Usuario sin identificar"),
      views: Number(row.views || 0),
      sessions: Number(row.sessions || 0)
    })).sort((a: any, b: any) => b.views - a.views);
    const vitals = dataRows.filter((row: any) => row.section === "vital").map((row: any) => ({
      label: String(row.label || ""),
      value: row.views === null || row.views === "" ? null : Number(row.views),
      samples: Number(row.visitors || 0)
    }));

    return json(req, {
      summary: {
        views: Number(summaryRow.views || 0),
        visitors: Number(summaryRow.visitors || 0),
        sessions: Number(summaryRow.sessions || 0),
        feature_uses: featuresUsed.reduce((total, row) => total + row.views, 0),
        feature_views: featuresViewed.reduce((total, row) => total + row.views, 0)
      },
      daily,
      pages,
      users,
      breakdowns: {
        devices: sectionRows(dataRows, "device"),
        browsers: sectionRows(dataRows, "browser"),
        countries: sectionRows(dataRows, "country"),
        sources: sectionRows(dataRows, "source"),
        features_used: featuresUsed,
        features_viewed: featuresViewed
      },
      vitals,
      range_days: days,
      generated_at: new Date().toISOString()
    });
  } catch (error) {
    console.error("[qbit-analytics-dashboard]", error instanceof Error ? error.message : "UNKNOWN");
    return json(req, { error: "ANALYTICS_UNAVAILABLE" }, 502);
  }
});
