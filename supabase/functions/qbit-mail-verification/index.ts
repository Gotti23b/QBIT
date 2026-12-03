import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@^9";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

const envJson = (name: string) => {
  const value = Deno.env.get(name);
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
};
const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const publishableKey = envJson("SUPABASE_PUBLISHABLE_KEYS")?.default ?? Deno.env.get("SUPABASE_ANON_KEY");
const serviceKey = envJson("SUPABASE_SECRET_KEYS")?.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const admin = supabaseUrl && serviceKey
  ? createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

function hex(bytes: Uint8Array) {
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}
async function hashCode(userId: string, code: string) {
  const pepper = Deno.env.get("QBIT_EMAIL_CODE_PEPPER");
  if (!pepper) throw new Error("MAIL_SECRET_MISSING");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pepper),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key,
    new TextEncoder().encode(userId + ":" + code));
  return hex(new Uint8Array(digest));
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
async function authenticate(req: Request) {
  const header = req.headers.get("Authorization");
  if (!header?.startsWith("Bearer ") || !publishableKey) return null;
  const client = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.getUser(header.slice(7));
  return error ? null : data.user;
}
function createMailer() {
  const user = Deno.env.get("SMTP_USER");
  const pass = Deno.env.get("SMTP_PASSWORD");
  const from = Deno.env.get("SMTP_FROM");
  if (!user || !pass || !from) throw new Error("SMTP_SECRET_MISSING");
  const transport = nodemailer.createTransport({
    host: "c2142046.ferozo.com",
    port: 465,
    secure: true,
    auth: { user, pass },
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 20000,
  });
  return { transport, from };
}
async function sendCode(userId: string, email: string) {
  if (!admin) throw new Error("BACKEND_NOT_CONFIGURED");
  const now = new Date();
  const nowIso = now.toISOString();
  const { data: previous, error: readError } = await admin.from("qbit_email_verifications")
    .select("email,verified_at,last_sent_at,send_window_started_at,sends_in_window")
    .eq("user_id", userId).maybeSingle();
  if (readError) throw new Error("VERIFICATION_STORAGE_ERROR");
  if (previous?.verified_at && previous.email?.toLowerCase() === email.toLowerCase()) {
    return { verified: true, already_verified: true };
  }
  if (previous?.last_sent_at && now.getTime() - Date.parse(previous.last_sent_at) < 60000) {
    return { error: "WAIT_BEFORE_RESENDING",
      retry_after: Math.ceil((60000 - (now.getTime() - Date.parse(previous.last_sent_at))) / 1000) };
  }
  const sameWindow = previous?.send_window_started_at &&
    now.getTime() - Date.parse(previous.send_window_started_at) < 60 * 60 * 1000;
  const sendsInWindow = sameWindow ? Number(previous?.sends_in_window || 0) : 0;
  if (sendsInWindow >= 5) return { error: "HOURLY_LIMIT_REACHED" };

  const random = new Uint32Array(1);
  crypto.getRandomValues(random);
  const code = String(100000 + (random[0] % 900000));
  const codeHash = await hashCode(userId, code);
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  const { transport, from } = createMailer();
  const { error: saveError } = await admin.from("qbit_email_verifications").upsert({
    user_id: userId, email, code_hash: codeHash, expires_at: expiresAt, attempts: 0,
    last_sent_at: nowIso,
    send_window_started_at: sameWindow ? previous.send_window_started_at : nowIso,
    sends_in_window: sendsInWindow + 1, verified_at: null, updated_at: nowIso,
  }, { onConflict: "user_id" });
  if (saveError) {
    await transport.close();
    throw new Error("VERIFICATION_STORAGE_ERROR");
  }

  try {
    await transport.sendMail({
      from,
      to: email,
      subject: "Tu código de verificación de QBIT",
      text: "Tu código de verificación de QBIT es: " + code +
        "\n\nVence en 10 minutos. Si no solicitaste este código, podés ignorar este mensaje.",
      html: '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:28px;background:#071b20;color:#eafafa;border-radius:16px"><div style="font-size:13px;letter-spacing:3px;color:#59dfe2;font-weight:bold">QBIT</div><h1 style="font-size:24px;margin:24px 0 8px">Verificá tu correo</h1><p style="color:#b9d2d5">Ingresá este código en QBIT para confirmar tu dirección de correo electrónico.</p><div style="margin:26px 0;padding:18px;text-align:center;background:#102d33;border:1px solid #27636a;border-radius:12px;font-size:34px;font-weight:bold;letter-spacing:9px;color:#68eff0">' +
        code + '</div><p style="font-size:13px;color:#a9c3c6">Este código vence en 10 minutos y solo se puede usar una vez.</p><p style="font-size:12px;color:#78979b;margin-top:28px">Si no solicitaste este código, ignorá este mensaje.</p></div>',
    });
    return { sent: true, expires_at: expiresAt };
  } catch (error) {
    await admin.from("qbit_email_verifications").update({
      code_hash: null, expires_at: null, updated_at: new Date().toISOString(),
    }).eq("user_id", userId);
    console.error("[QBIT Mail] SMTP delivery failed:", error instanceof Error ? error.message : "unknown");
    throw new Error("EMAIL_DELIVERY_FAILED");
  } finally {
    await transport.close();
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
  if (!admin || !publishableKey) return json({ error: "BACKEND_NOT_CONFIGURED" }, 503);
  const user = await authenticate(req);
  if (!user || user.is_anonymous || !user.email) return json({ error: "AUTHENTICATED_ACCOUNT_REQUIRED" }, 401);

  let body: Record<string, unknown>;
  try { body = await req.json(); }
  catch { return json({ error: "INVALID_JSON" }, 400); }
  const action = String(body.action || "");
  try {
    if (action === "status") {
      const { data, error } = await admin.from("qbit_email_verifications")
        .select("email,verified_at").eq("user_id", user.id).maybeSingle();
      if (error) throw new Error("VERIFICATION_STORAGE_ERROR");
      const rowVerified = !!data?.verified_at && data.email?.toLowerCase() === user.email.toLowerCase();
      const claimVerified = user.app_metadata?.qbit_email_verified === true;
      if (rowVerified !== claimVerified) {
        const appMetadata = { ...(user.app_metadata || {}), qbit_email_verified: rowVerified };
        const { error: metadataError } = await admin.auth.admin.updateUserById(user.id, { app_metadata: appMetadata });
        if (metadataError) throw new Error("VERIFICATION_METADATA_UPDATE_FAILED");
        return json({ verified: rowVerified, refresh_required: true });
      }
      return json({ verified: rowVerified });
    }
    if (action === "send") {
      const result = await sendCode(user.id, user.email);
      if (result.error === "WAIT_BEFORE_RESENDING" || result.error === "HOURLY_LIMIT_REACHED") {
        return json(result, 429);
      }
      return json(result);
    }
    if (action === "verify") {
      const code = String(body.code || "").trim();
      if (!/^\d{6}$/.test(code)) return json({ error: "INVALID_CODE_FORMAT" }, 400);
      const { data: row, error } = await admin.from("qbit_email_verifications")
        .select("email,code_hash,expires_at,attempts,verified_at")
        .eq("user_id", user.id).maybeSingle();
      if (error) throw new Error("VERIFICATION_STORAGE_ERROR");
      if (row?.verified_at && row.email?.toLowerCase() === user.email.toLowerCase()) {
        return json({ verified: true, already_verified: true });
      }
      if (!row || row.email?.toLowerCase() !== user.email.toLowerCase() || !row.code_hash || !row.expires_at) {
        return json({ error: "CODE_NOT_AVAILABLE" }, 400);
      }
      if (Date.parse(row.expires_at) <= Date.now()) return json({ error: "CODE_EXPIRED" }, 400);
      if (Number(row.attempts || 0) >= 5) return json({ error: "TOO_MANY_ATTEMPTS" }, 429);
      const candidate = await hashCode(user.id, code);
      if (!safeEqual(candidate, row.code_hash)) {
        await admin.from("qbit_email_verifications").update({
          attempts: Number(row.attempts || 0) + 1, updated_at: new Date().toISOString(),
        }).eq("user_id", user.id);
        return json({ error: "INCORRECT_CODE",
          attempts_remaining: 4 - Number(row.attempts || 0) }, 400);
      }
      const { error: updateError } = await admin.from("qbit_email_verifications").update({
        verified_at: new Date().toISOString(), code_hash: null, expires_at: null,
        updated_at: new Date().toISOString(),
      }).eq("user_id", user.id);
      if (updateError) throw new Error("VERIFICATION_STORAGE_ERROR");
      const appMetadata = { ...(user.app_metadata || {}), qbit_email_verified: true };
      const { error: metadataError } = await admin.auth.admin.updateUserById(user.id, { app_metadata: appMetadata });
      if (metadataError) {
        await admin.from("qbit_email_verifications").update({
          verified_at: null, code_hash: null, expires_at: null, updated_at: new Date().toISOString(),
        }).eq("user_id", user.id);
        throw new Error("VERIFICATION_METADATA_UPDATE_FAILED");
      }
      return json({ verified: true, refresh_required: true });
    }
    return json({ error: "UNKNOWN_ACTION" }, 400);
  } catch (error) {
    const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
    const status = message === "SMTP_SECRET_MISSING" || message === "MAIL_SECRET_MISSING" ? 503 : 500;
    console.error("[QBIT Mail] Request failed:", message);
    return json({ error: message }, status);
  }
});
