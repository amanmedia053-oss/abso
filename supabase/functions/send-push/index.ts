import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";

const PROJECT_ID = "arwapoh";
const DATABASE_URL = "https://arwapoh-default-rtdb.firebaseio.com";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DB_SCOPE = "https://www.googleapis.com/auth/firebase.database";
const EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email";
const jwks = createRemoteJWKSet(new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"));
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(status: number, value: Record<string, unknown>) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function b64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function pemBytes(pem: string): Uint8Array {
  const clean = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(clean);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function getGoogleAccessToken(account: Record<string, string>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." +
    b64url(JSON.stringify({
      iss: account.client_email,
      scope: FCM_SCOPE + " " + DB_SCOPE + " " + EMAIL_SCOPE,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }));
  const key = await crypto.subtle.importKey(
    "pkcs8", pemBytes(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned),
  ));
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + b64url(signature),
    }),
  });
  const result = await response.json();
  if (!response.ok || !result.access_token) throw new Error("Google service-account token exchange failed");
  return result.access_token as string;
}

async function dbGet(path: string, access: string): Promise<any> {
  const response = await fetch(DATABASE_URL + "/" + path + ".json", {
    headers: { "Authorization": "Bearer " + access },
  });
  if (!response.ok) throw new Error("Firebase database read failed (" + response.status + "): " + (await response.text()).slice(0, 500));
  return await response.json();
}

async function dbPut(path: string, value: unknown, access: string): Promise<void> {
  const response = await fetch(DATABASE_URL + "/" + path + ".json", {
    method: "PUT",
    headers: { "Authorization": "Bearer " + access, "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
  if (!response.ok) throw new Error("Firebase database write failed (" + response.status + "): " + (await response.text()).slice(0, 500));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  try {
    const auth = req.headers.get("Authorization") ?? "";
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) return reply(401, { error: "Missing Firebase ID token" });

    const verified = await jwtVerify(match[1], jwks, {
      issuer: "https://securetoken.google.com/" + PROJECT_ID,
      audience: PROJECT_ID,
    });
    const uid = String(verified.payload.sub ?? "");
    if (!uid) return reply(401, { error: "Invalid Firebase user" });

    const input = await req.json();
    const type = input?.type;
    const eventId = String(input?.eventId ?? "");
    const title = String(input?.title ?? "").slice(0, 100);
    const body = String(input?.body ?? "").slice(0, 220);
    if ((type !== "poems" && type !== "images") ||
        !/^[A-Za-z0-9_-]{5,120}$/.test(eventId) || !title || !body) {
      return reply(400, { error: "Invalid notification payload" });
    }

    const secret = Deno.env.get("FIREBASE_SERVICE_ACCOUNT");
    if (!secret) return reply(500, { error: "Missing Firebase service account secret" });
    const account = JSON.parse(secret);
    if (account.project_id !== PROJECT_ID || !account.client_email || !account.private_key) {
      return reply(500, { error: "Invalid Firebase service account secret" });
    }
    const access = await getGoogleAccessToken(account);
    const admin = await dbGet("admins/" + encodeURIComponent(uid), access);
    if (!admin || admin.role !== "admin") {
      return reply(403, { error: "Only an authorized admin can send notifications" });
    }

    const eventPath = "notification_events/" + eventId;
    if (await dbGet(eventPath, access)) return reply(200, { sent: 0, duplicate: true });

    const [tokensByUser, preferences] = await Promise.all([
      dbGet("fcm_tokens", access),
      dbGet("notification_preferences", access),
    ]);
    let sent = 0;
    let failed = 0;
    const stale: Array<{ uid: string; key: string }> = [];
    const users = tokensByUser && typeof tokensByUser === "object" ? tokensByUser : {};

    for (const [targetUid, tokenMap] of Object.entries(users)) {
      if (preferences?.[targetUid]?.[type] !== true || !tokenMap || typeof tokenMap !== "object") continue;
      for (const [tokenKey, tokenValue] of Object.entries(tokenMap as Record<string, unknown>)) {
        const token = String(tokenValue ?? "");
        if (!token) continue;
        const fcm = await fetch("https://fcm.googleapis.com/v1/projects/" + PROJECT_ID + "/messages:send", {
          method: "POST",
          headers: { "Authorization": "Bearer " + access, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: {
              token,
              notification: { title, body },
              android: {
                priority: "high",
                notification: { channel_id: "adabi_notifications", sound: "default" },
              },
              data: { type, eventId },
            },
          }),
        });
        if (fcm.ok) {
          sent++;
        } else {
          failed++;
          let errorData: any = {};
          try { errorData = await fcm.json(); } catch (_) {}
          const details = errorData?.error?.details ?? [];
          if (errorData?.error?.status === "NOT_FOUND" ||
              details.some((item: any) => item?.errorCode === "UNREGISTERED")) {
            stale.push({ uid: targetUid, key: tokenKey });
          }
        }
      }
    }

    for (const item of stale) {
      await dbPut("fcm_tokens/" + encodeURIComponent(item.uid) + "/" + encodeURIComponent(item.key), null, access);
    }
    await dbPut(eventPath, {
      type, createdAt: Date.now(), createdBy: uid, sent, failed,
    }, access);
    return reply(200, { sent, failed, stale: stale.length });
  } catch (error) {
    console.error("send-push error", error);
    return reply(500, { error: "Notification delivery failed" });
  }
});
