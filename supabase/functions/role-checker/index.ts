import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-qbit-automation-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

const fromB64url = (value: string) => {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

const encodeJson = (value: unknown) =>
  b64url(new TextEncoder().encode(JSON.stringify(value)));

const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

const envJson = (name: string) => {
  const value = Deno.env.get(name);
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
};

const projectUrl = Deno.env.get("SUPABASE_URL")!;
const publishableKeys = envJson("SUPABASE_PUBLISHABLE_KEYS");
const publishableKey = publishableKeys?.default ?? Deno.env.get("SUPABASE_ANON_KEY");
const secretKeys = envJson("SUPABASE_SECRET_KEYS");
const serviceKey = secretKeys?.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

const admin = projectUrl && serviceKey
  ? createClient(projectUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

async function authenticate(req: Request) {
  const header = req.headers.get("Authorization");
  if (!header?.startsWith("Bearer ") || !publishableKey) return null;
  const client = createClient(projectUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: header } },
  });
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) return null;
  return data.user.app_metadata?.qbit_email_verified === true ? data.user : null;
}

async function membership(userId: string) {
  const { data } = await admin!.from("rolechecker_memberships")
    .select("role,status").eq("user_id", userId).maybeSingle();
  return data?.status === "active" ? data : null;
}

async function activeSigningKey() {
  const { data, error } = await admin!.from("rolechecker_signing_keys")
    .select("kid,public_jwk").eq("status", "active")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error || !data) return null;
  return data;
}

async function ensureSigningKey() {
  const existing = await activeSigningKey();
  if (existing) return true;

  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const newKid = "qbit-rolechecker-" + crypto.randomUUID();

  const { data, error } = await admin!.rpc("rolechecker_initialize_signing_key", {
    p_kid: newKid,
    p_public_jwk: publicJwk,
    p_private_jwk: JSON.stringify(privateJwk),
  });
  if (error || !data) throw new Error("SIGNING_KEY_STORAGE_FAILED");
  return true;
}

async function signCredential(payload: Record<string, unknown>) {
  const signingKey = await activeSigningKey();
  if (!signingKey) throw new Error("SIGNING_KEY_NOT_CONFIGURED");

  const { data: privateValue, error } = await admin!.rpc("rolechecker_get_signing_private_jwk");
  if (error || typeof privateValue !== "string") {
    throw new Error("SIGNING_KEY_NOT_CONFIGURED");
  }
  let privateJwk: JsonWebKey;
  try { privateJwk = JSON.parse(privateValue); }
  catch { throw new Error("SIGNING_KEY_NOT_CONFIGURED"); }

  const key = await crypto.subtle.importKey(
    "jwk", privateJwk, { name: "Ed25519" }, false, ["sign"],
  );
  const header = encodeJson({ alg: "EdDSA", typ: "JWT", kid: signingKey.kid });
  const body = encodeJson(payload);
  const input = new TextEncoder().encode(header + "." + body);
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", key, input));
  return { token: header + "." + body + "." + b64url(signature), kid: signingKey.kid };
}

async function verifySignature(token: string, jwk: JsonWebKey) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      "Ed25519", key, fromB64url(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1]),
    );
    if (!valid) return null;
    return JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
  } catch { return null; }
}

async function issue(userId: string, role: string, issuerId: string | null) {
  const allowed = ["OWNER", "ADMIN", "DEVELOPER", "CONTRIBUTOR", "USER"];
  if (!allowed.includes(role)) throw new Error("INVALID_ROLE");
  const now = Math.floor(Date.now() / 1000);
  const expires = now + 60 * 60 * 24 * 365;
  const jti = crypto.randomUUID();
  const signed = await signCredential({
    iss: "https://rolchecker.qbit.uno",
    sub: userId, role, iat: now, exp: expires, jti,
  });
  const token = signed.token;
  const tokenHash = await sha256(token);

  const { error } = await admin!.from("rolechecker_credentials").insert({
    token_hash: tokenHash, user_id: userId, role, kid: signed.kid,
    issued_by: issuerId, expires_at: new Date(expires * 1000).toISOString(),
  });
  if (error) throw new Error("CREDENTIAL_STORE_FAILED");

  await admin!.from("rolechecker_audit_log").insert({
    actor_user_id: issuerId, target_user_id: userId, action: "credential_issued",
    details: { role, kid: signed.kid, expires_at: new Date(expires * 1000).toISOString() },
  });
  return { credential: token, role, expires_at: new Date(expires * 1000).toISOString() };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
  if (!admin || !publishableKey) return json({ error: "BACKEND_NOT_CONFIGURED" }, 503);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "INVALID_JSON" }, 400); }
  const action = String(body.action ?? "");

  try {
    if (action === "verify") {
      const token = String(body.credential ?? "").trim();
      if (!token || token.length > 8192) return json({ valid: false, error: "INVALID_CREDENTIAL" }, 400);
      const parts = token.split(".");
      if (parts.length !== 3) return json({ valid: false, error: "INVALID_CREDENTIAL" }, 200);
      const header = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
      if (header.alg !== "EdDSA" || typeof header.kid !== "string") {
        return json({ valid: false, error: "INVALID_CREDENTIAL" });
      }
      const { data: keyRow } = await admin.from("rolechecker_signing_keys")
        .select("public_jwk,status").eq("kid", header.kid).maybeSingle();
      if (!keyRow || keyRow.status !== "active") return json({ valid: false, error: "UNTRUSTED_KEY" });
      const claims = await verifySignature(token, keyRow.public_jwk as JsonWebKey);
      if (!claims || claims.iss !== "https://rolchecker.qbit.uno" ||
          typeof claims.sub !== "string" || typeof claims.role !== "string" ||
          typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) {
        return json({ valid: false, error: "INVALID_OR_EXPIRED_SIGNATURE" });
      }
      const hash = await sha256(token);
      const { data: row } = await admin.from("rolechecker_credentials")
        .select("id,user_id,role,status,expires_at").eq("token_hash", hash).maybeSingle();
      const currentMembership = await membership(row?.user_id ?? "");
      if (!row || row.status !== "active" || row.user_id !== claims.sub ||
          row.role !== claims.role || !currentMembership || currentMembership.role !== row.role ||
          (row.expires_at && Date.parse(row.expires_at) <= Date.now())) {
        return json({ valid: false, error: "REVOKED_OR_UNKNOWN_CREDENTIAL" });
      }
      await admin.from("rolechecker_credentials").update({ last_verified_at: new Date().toISOString() }).eq("id", row.id);
      return json({ valid: true, identity: "Verified QBIT account", role: row.role, expires_at: row.expires_at });
    }

    if (action === "auto_issue") {
      const automationKey = Deno.env.get("ROLECHECKER_AUTOMATION_KEY");
      if (!automationKey || req.headers.get("x-qbit-automation-key") !== automationKey) {
        return json({ error: "UNAUTHORIZED" }, 401);
      }
      const userId = String(body.user_id ?? "");
      if (!userId) return json({ error: "USER_ID_REQUIRED" }, 400);
      const { error: membershipError } = await admin.from("rolechecker_memberships").upsert({
        user_id: userId, role: "USER", status: "active",
      }, { onConflict: "user_id", ignoreDuplicates: true });
      if (membershipError) return json({ error: "MEMBERSHIP_SETUP_FAILED" }, 500);
      const current = await membership(userId);
      if (!current) return json({ error: "MEMBERSHIP_INACTIVE" }, 403);
      const result = await issue(userId, current.role, null);
      return json({ success: true, ...result });
    }

    const user = await authenticate(req);
    if (!user) return json({ error: "AUTHENTICATION_REQUIRED" }, 401);

    if (action === "ensure_my_credential") {
      const { error: membershipError } = await admin.from("rolechecker_memberships").upsert({
        user_id: user.id, role: "USER", status: "active",
      }, { onConflict: "user_id", ignoreDuplicates: true });
      if (membershipError) return json({ error: "MEMBERSHIP_SETUP_FAILED" }, 500);
      const ownMembership = await membership(user.id);
      if (!ownMembership) return json({ error: "MEMBERSHIP_INACTIVE" }, 403);
      if (ownMembership.role === "OWNER") {
        try { await ensureSigningKey(); }
        catch { return json({ error: "SIGNING_KEY_INITIALIZATION_FAILED" }, 503); }
      }
      const { data: activeCredential } = await admin.from("rolechecker_credentials")
        .select("id,role,issued_at,expires_at").eq("user_id", user.id)
        .eq("status", "active").order("issued_at", { ascending: false }).limit(1).maybeSingle();
      if (activeCredential) {
        return json({ success: true, already_issued: true, role: activeCredential.role,
          issued_at: activeCredential.issued_at, expires_at: activeCredential.expires_at });
      }
      const issued = await issue(user.id, ownMembership.role, user.id);
      return json({ success: true, already_issued: false, ...issued });
    }

    const actorRole = await membership(user.id);
    if (!actorRole) return json({ error: "ACCESS_DENIED" }, 403);

    if (action === "me") {
      const { data: rows } = await admin.from("rolechecker_credentials")
        .select("id,role,status,issued_at,expires_at,revoked_at,last_verified_at")
        .eq("user_id", user.id).order("issued_at", { ascending: false }).limit(20);
      return json({ membership: actorRole, credentials: rows ?? [] });
    }

    if (action === "assign_role") {
      if (!["OWNER", "ADMIN"].includes(actorRole.role)) return json({ error: "INSUFFICIENT_ROLE" }, 403);
      const targetId = String(body.user_id ?? "");
      const role = String(body.role ?? "");
      const allowed = ["OWNER", "ADMIN", "DEVELOPER", "CONTRIBUTOR", "USER"];
      if (!targetId || !allowed.includes(role)) return json({ error: "INVALID_ASSIGNMENT" }, 400);
      if (actorRole.role !== "OWNER" && ["OWNER", "ADMIN"].includes(role)) {
        return json({ error: "INSUFFICIENT_ROLE" }, 403);
      }
      const { data: existingTarget } = await admin.from("rolechecker_memberships")
        .select("role").eq("user_id", targetId).maybeSingle();
      if (actorRole.role !== "OWNER" && existingTarget &&
          ["OWNER", "ADMIN"].includes(existingTarget.role)) {
        return json({ error: "INSUFFICIENT_ROLE" }, 403);
      }
      if (existingTarget?.role === "OWNER" && role !== "OWNER") {
        const { count } = await admin.from("rolechecker_memberships")
          .select("user_id", { count: "exact", head: true }).eq("role", "OWNER").eq("status", "active");
        if ((count ?? 0) <= 1) return json({ error: "LAST_OWNER_PROTECTED" }, 409);
      }
      const { error } = await admin.from("rolechecker_memberships").upsert({
        user_id: targetId, role, status: "active", created_by: user.id, updated_at: new Date().toISOString(),
      }, { onConflict: "user_id" });
      if (error) return json({ error: "ROLE_ASSIGNMENT_FAILED" }, 500);
      await admin.from("rolechecker_credentials").update({
        status: "revoked", revoked_at: new Date().toISOString(), revoked_by: user.id,
      }).eq("user_id", targetId).eq("status", "active").neq("role", role);
      await admin.from("rolechecker_audit_log").insert({
        actor_user_id: user.id, target_user_id: targetId, action: "role_assigned",
        details: { role },
      });
      return json({ success: true, user_id: targetId, role });
    }

    if (action === "issue_by_email") {
      if (!["OWNER", "ADMIN"].includes(actorRole.role)) return json({ error: "INSUFFICIENT_ROLE" }, 403);
      const email = String(body.email ?? "").trim().toLowerCase();
      const role = String(body.role ?? "USER");
      if (!email || !email.includes("@")) return json({ error: "VALID_EMAIL_REQUIRED" }, 400);
      if (actorRole.role !== "OWNER" && ["OWNER", "ADMIN"].includes(role)) {
        return json({ error: "INSUFFICIENT_ROLE" }, 403);
      }
      let targetUser = null;
      for (let page = 1; page <= 20 && !targetUser; page++) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error) return json({ error: "USER_LOOKUP_FAILED" }, 500);
        targetUser = data.users.find((candidate) => candidate.email?.toLowerCase() === email) ?? null;
        if (data.users.length < 1000) break;
      }
      if (!targetUser) return json({ error: "QBIT_ACCOUNT_NOT_FOUND" }, 404);
      const { data: existingTarget } = await admin.from("rolechecker_memberships")
        .select("role").eq("user_id", targetUser.id).maybeSingle();
      if (actorRole.role !== "OWNER" && existingTarget &&
          ["OWNER", "ADMIN"].includes(existingTarget.role)) {
        return json({ error: "INSUFFICIENT_ROLE" }, 403);
      }
      if (existingTarget?.role === "OWNER" && role !== "OWNER") {
        const { count } = await admin.from("rolechecker_memberships")
          .select("user_id", { count: "exact", head: true }).eq("role", "OWNER").eq("status", "active");
        if ((count ?? 0) <= 1) return json({ error: "LAST_OWNER_PROTECTED" }, 409);
      }
      const { error: roleError } = await admin.from("rolechecker_memberships").upsert({
        user_id: targetUser.id, role, status: "active", created_by: user.id, updated_at: new Date().toISOString(),
      }, { onConflict: "user_id" });
      if (roleError) return json({ error: "ROLE_ASSIGNMENT_FAILED" }, 500);
      await admin.from("rolechecker_credentials").update({
        status: "revoked", revoked_at: new Date().toISOString(), revoked_by: user.id,
      }).eq("user_id", targetUser.id).eq("status", "active");
      const result = await issue(targetUser.id, role, user.id);
      await admin.from("rolechecker_audit_log").insert({
        actor_user_id: user.id, target_user_id: targetUser.id, action: "role_assigned",
        details: { role, email },
      });
      return json({ success: true, target: { user_id: targetUser.id, email: targetUser.email }, ...result });
    }

    if (action === "issue") {
      if (!["OWNER", "ADMIN"].includes(actorRole.role)) return json({ error: "INSUFFICIENT_ROLE" }, 403);
      const targetId = String(body.user_id ?? "");
      const role = String(body.role ?? "USER");
      if (!targetId) return json({ error: "USER_ID_REQUIRED" }, 400);
      if (actorRole.role !== "OWNER" && (role === "OWNER" || role === "ADMIN")) {
        return json({ error: "INSUFFICIENT_ROLE" }, 403);
      }
      const targetMembership = await membership(targetId);
      if (!targetMembership || targetMembership.role !== role) {
        return json({ error: "ROLE_NOT_ASSIGNED" }, 409);
      }
      const result = await issue(targetId, role, user.id);
      return json({ success: true, ...result });
    }

    if (action === "revoke") {
      const credentialId = String(body.credential_id ?? "");
      const { data: target } = await admin.from("rolechecker_credentials")
        .select("id,user_id,role,status").eq("id", credentialId).maybeSingle();
      if (!target) return json({ error: "CREDENTIAL_NOT_FOUND" }, 404);
      const isOwn = target.user_id === user.id;
      const canRevokeAny = actorRole.role === "OWNER" ||
        (actorRole.role === "ADMIN" && !["OWNER", "ADMIN"].includes(target.role));
      if (!isOwn && !canRevokeAny) return json({ error: "INSUFFICIENT_ROLE" }, 403);
      const { error } = await admin.from("rolechecker_credentials").update({
        status: "revoked", revoked_at: new Date().toISOString(), revoked_by: user.id,
      }).eq("id", credentialId).eq("status", "active");
      if (error) return json({ error: "REVOCATION_FAILED" }, 500);
      await admin.from("rolechecker_audit_log").insert({
        actor_user_id: user.id, target_user_id: target.user_id, action: "credential_revoked",
        details: { credential_id: credentialId },
      });
      return json({ success: true });
    }

    return json({ error: "UNKNOWN_ACTION" }, 400);
  } catch (error) {
    const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
    if (message === "SIGNING_KEY_NOT_CONFIGURED" || message === "SIGNING_KEY_STORAGE_FAILED") return json({ error: message }, 503);
    if (message === "INVALID_ROLE") return json({ error: message }, 400);
    if (message === "ACTIVE_CREDENTIAL_EXISTS") return json({ error: message }, 409);
    return json({ error: "INTERNAL_ERROR" }, 500);
  }
});
