// Supabase Edge Function: abaa-jobs
// ─────────────────────────────────────────────────────────────────────────
// Background jobs for ABAA Community:
//   • Google Calendar sync for meeting bookings (connect once, then automatic)
//   • Phone (web push) notifications
//   • Event + meeting reminder emails (run hourly by pg_cron)
//   • Weekly digest email (Mondays, Melbourne time)
//   • One-click digest unsubscribe link
//
// IMPORTANT: deploy with "Verify JWT" turned OFF. The hourly timer and the
// unsubscribe link call it without a login; every member action below checks
// the member's login itself, and the timer job is safe to run any number of
// times (each reminder is logged and only ever sent once).
//
// Secrets used: RESEND_API_KEY, EMAIL_FROM, APP_URL (already set),
//               GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (new — for calendar sync).
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
// ─────────────────────────────────────────────────────────────────────────

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") || "";
const FROM = Deno.env.get("EMAIL_FROM") || "ABAA Community <noreply@app.abaa.au>";
const APP_URL = Deno.env.get("APP_URL") || "https://app.abaa.au";
const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID") || "";
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CLIENT_SECRET") || "";
// Weekly digest pacing — keeps well inside Resend's free plan (100 emails/day).
// Raise DIGEST_PER_RUN in the function's secrets if you move to a paid plan.
const DIGEST_PER_RUN = Number(Deno.env.get("DIGEST_PER_RUN") || "5");
const TZ = "Australia/Melbourne";

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-internal-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

// ═══ small helpers ═══
const enc = new TextEncoder();
function b64u(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(s: string): Uint8Array {
  s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

async function secret(key: string, make: () => Promise<string>): Promise<string> {
  const { data } = await admin.from("app_secrets").select("value").eq("key", key).maybeSingle();
  if (data?.value) return data.value;
  const value = await make();
  await admin.from("app_secrets").upsert({ key, value }, { onConflict: "key", ignoreDuplicates: true });
  const { data: again } = await admin.from("app_secrets").select("value").eq("key", key).maybeSingle();
  return again?.value || value;
}

async function userFromRequest(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data } = await admin.auth.getUser(token);
  return data?.user || null;
}

// ═══════════════════════════════════════════════════════════════
// WEB PUSH (RFC 8291 aes128gcm encryption + RFC 8292 VAPID)
// ═══════════════════════════════════════════════════════════════
// @@WEBPUSH-START
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}

// Encrypts a push message for one browser subscription.
// asKeys/salt are only passed in by the test suite.
async function encryptPush(payload: Uint8Array, p256dh: string, auth: string,
  asKeys?: { privateKey: CryptoKey; publicRaw: Uint8Array }, saltIn?: Uint8Array): Promise<Uint8Array> {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  let asPrivate: CryptoKey, asPublic: Uint8Array;
  if (asKeys) { asPrivate = asKeys.privateKey; asPublic = asKeys.publicRaw; }
  else {
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
    asPrivate = kp.privateKey;
    asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  }
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPrivate, 256));
  const ikm = await hkdf(authSecret, ecdh, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = saltIn || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(payload, new Uint8Array([2]))));
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  return concat(header, asPublic, ct);
}

async function vapidHeader(endpoint: string, vapid: { publicKey: string; privateJwk: JsonWebKey }): Promise<string> {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://app.abaa.au" })));
  const key = await crypto.subtle.importKey("jwk", vapid.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}

async function makeVapid(): Promise<string> {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const publicKey = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
  const privateJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  return JSON.stringify({ publicKey, privateJwk });
}
// @@WEBPUSH-END

let vapidCache: { publicKey: string; privateJwk: JsonWebKey } | null = null;
async function getVapid() {
  if (!vapidCache) vapidCache = JSON.parse(await secret("vapid", makeVapid));
  return vapidCache!;
}

type PushMsg = { title: string; body: string; url?: string; tag?: string };
async function pushToUser(userId: string, msg: PushMsg): Promise<number> {
  const { data: subs } = await admin.from("push_subscriptions").select("id,endpoint,p256dh,auth").eq("user_id", userId);
  if (!subs?.length) return 0;
  const vapid = await getVapid();
  const payload = enc.encode(JSON.stringify({ title: msg.title, body: msg.body, url: msg.url || APP_URL, tag: msg.tag }));
  let sent = 0;
  for (const s of subs) {
    try {
      const body = await encryptPush(payload, s.p256dh, s.auth);
      const res = await fetch(s.endpoint, {
        method: "POST",
        headers: { Authorization: await vapidHeader(s.endpoint, vapid), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "normal" },
        body,
      });
      if (res.status === 404 || res.status === 410) await admin.from("push_subscriptions").delete().eq("id", s.id);
      else if (res.ok) sent++;
    } catch (_) { /* one bad device never stops the rest */ }
  }
  return sent;
}

// ═══════════════════════════════════════════════════════════════
// GOOGLE CALENDAR SYNC
// ═══════════════════════════════════════════════════════════════
async function googleAccessToken(userId: string): Promise<string | null> {
  const { data: link } = await admin.from("google_calendar_links").select("refresh_token").eq("user_id", userId).maybeSingle();
  if (!link?.refresh_token || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return null;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, refresh_token: link.refresh_token, grant_type: "refresh_token" }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Access was removed in Google — forget the link so the app shows "Connect" again
    if (j?.error === "invalid_grant") await admin.from("google_calendar_links").delete().eq("user_id", userId);
    return null;
  }
  return j.access_token || null;
}

const gcalId = (bookingId: string) => "abaa" + String(bookingId).replace(/-/g, "").toLowerCase();

async function syncBookingFor(userId: string, booking: any, other: { name?: string; email?: string } | null, token?: string | null) {
  const access = token ?? await googleAccessToken(userId);
  if (!access) return "not_connected";
  const id = gcalId(booking.id);
  const base = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
  const H = { Authorization: `Bearer ${access}`, "Content-Type": "application/json" };
  const active = booking.status === "confirmed" && new Date(booking.end_time) > new Date(Date.now() - 86400000);
  if (!active) {
    const r = await fetch(`${base}/${id}`, { method: "DELETE", headers: H });
    return r.ok || r.status === 404 || r.status === 410 ? "removed" : "error";
  }
  const who = other?.name || "an ABAA member";
  const event = {
    id,
    status: "confirmed",
    summary: `Meeting with ${who} · ABAA`,
    location: booking.meeting_link || "Online",
    description: [
      `ABAA Community meeting with ${who}${other?.email ? ` (${other.email})` : ""}.`,
      booking.guest_note ? `Note: "${booking.guest_note}"` : "",
      booking.meeting_link ? `Video call: ${booking.meeting_link}` : "",
      `Manage in the app: ${APP_URL}?bookings=1`,
    ].filter(Boolean).join("\n\n"),
    start: { dateTime: new Date(booking.start_time).toISOString(), timeZone: TZ },
    end: { dateTime: new Date(booking.end_time).toISOString(), timeZone: TZ },
    source: { title: "ABAA Community", url: APP_URL },
    reminders: { useDefault: true },
  };
  let r = await fetch(`${base}/${id}`, { method: "PUT", headers: H, body: JSON.stringify(event) });
  if (r.status === 404) r = await fetch(base, { method: "POST", headers: H, body: JSON.stringify(event) });
  return r.ok ? "synced" : "error";
}

async function syncBooking(booking: any) {
  const ids = [booking.host_id, booking.guest_id].filter(Boolean);
  const { data: people } = await admin.from("profiles").select("id,name,email").in("id", ids);
  const byId: Record<string, any> = Object.fromEntries((people || []).map((p) => [p.id, p]));
  const host = byId[booking.host_id] || {};
  const guest = byId[booking.guest_id] || { name: booking.guest_name, email: booking.guest_email };
  const out: Record<string, string> = {};
  if (booking.host_id) out.host = await syncBookingFor(booking.host_id, booking, { name: guest.name || booking.guest_name, email: guest.email || booking.guest_email });
  if (booking.guest_id) out.guest = await syncBookingFor(booking.guest_id, booking, { name: host.name, email: host.email });
  return out;
}

async function syncAllForUser(userId: string) {
  const token = await googleAccessToken(userId);
  if (!token) return 0;
  const { data: bookings } = await admin.from("bookings").select("*")
    .or(`host_id.eq.${userId},guest_id.eq.${userId}`)
    .eq("status", "confirmed").gte("end_time", new Date().toISOString());
  let n = 0;
  for (const b of bookings || []) {
    const otherId = b.host_id === userId ? b.guest_id : b.host_id;
    let other: any = b.host_id === userId ? { name: b.guest_name, email: b.guest_email } : null;
    if (!other && otherId) { const { data } = await admin.from("profiles").select("name,email").eq("id", otherId).maybeSingle(); other = data; }
    if (await syncBookingFor(userId, b, other, token) === "synced") n++;
  }
  return n;
}

// ═══════════════════════════════════════════════════════════════
// EMAIL (same look as the send-email function)
// ═══════════════════════════════════════════════════════════════
function wrap(title: string, body: string, cta?: { label: string; url: string }, footer?: string) {
  return `<!DOCTYPE html><html><body style="margin:0;background:#0a0e1a;font-family:-apple-system,Segoe UI,Roboto,'PingFang HK','Microsoft JhengHei',sans-serif;">
    <div style="max-width:480px;margin:0 auto;padding:32px 24px;">
      <div style="background:#14182a;border:1px solid #232a42;border-radius:20px;padding:32px;">
        <div style="font-size:22px;font-weight:700;color:#a78bfa;margin-bottom:8px;">ABAA Community</div>
        <h1 style="color:#fff;font-size:20px;margin:16px 0;">${title}</h1>
        <div style="color:#b8c0d8;font-size:15px;line-height:1.6;">${body}</div>
        ${cta ? `<a href="${cta.url}" style="display:inline-block;margin-top:24px;background:linear-gradient(135deg,#7c6fe0,#a78bfa);color:#fff;text-decoration:none;padding:12px 28px;border-radius:14px;font-weight:600;">${cta.label}</a>` : ""}
        <div style="color:#667;font-size:12px;margin-top:32px;border-top:1px solid #232a42;padding-top:16px;">${footer || "You're receiving this because you're part of the ABAA founder community."}</div>
      </div>
    </div></body></html>`;
}
const box = (inner: string) => `<div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;">${inner}</div>`;

async function sendMail(to: string, subject: string, html: string) {
  if (!RESEND_KEY || !to) return false;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM, to: [to], subject, html }),
  });
  return res.ok;
}

function fmtWhen(iso: string, zh: boolean) {
  const d = new Date(iso);
  if (zh) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone: TZ, year: "numeric", month: "numeric", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit", hour12: false })
      .formatToParts(d).map((x) => [x.type, x.value]));
    const wd: Record<string, string> = { Sun: "日", Mon: "一", Tue: "二", Wed: "三", Thu: "四", Fri: "五", Sat: "六" };
    return `${p.month}月${p.day}日（星期${wd[p.weekday] || ""}）${p.hour}:${p.minute}`;
  }
  return new Intl.DateTimeFormat("en-AU", { timeZone: TZ, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(d);
}

// Same formulas as the app, so the QR in the email matches the one on screen
const ticketCode = (eventId: string, userId: string) => `ABAA-TICKET:${eventId}:${userId}`;
const shortCode = (eventId: string, userId: string) =>
  `${String(eventId).replace(/-/g, "").slice(0, 4)}-${String(userId).replace(/-/g, "").slice(0, 4)}`.toUpperCase();
const qrUrl = (eventId: string, userId: string) =>
  `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=10&data=${encodeURIComponent(ticketCode(eventId, userId))}`;

// Claim a reminder slot — returns true only the first time (makes the timer safe to re-run)
async function claim(kind: string, refId: string, userId: string) {
  const { data } = await admin.from("reminder_log")
    .upsert({ kind, ref_id: refId, user_id: userId }, { onConflict: "kind,ref_id,user_id", ignoreDuplicates: true })
    .select("kind");
  return !!(data && data.length);
}

// ═══ Event reminders: ~24 hours and ~2 hours before ═══
async function eventReminders() {
  const now = Date.now(), H = 3600000;
  const windows = [
    { kind: "event_24h", from: now + 22 * H, to: now + 24 * H },
    { kind: "event_2h", from: now + 1 * H, to: now + 2 * H },
  ];
  let sent = 0;
  for (const w of windows) {
    const { data: events } = await admin.from("events").select("id,title,event_date,location,is_approved")
      .gt("event_date", new Date(w.from).toISOString()).lte("event_date", new Date(w.to).toISOString());
    for (const ev of (events || []).filter((e) => e.is_approved !== false)) {
      const { data: att } = await admin.from("event_attendees").select("user_id,status").eq("event_id", ev.id).eq("status", "approved");
      const ids = (att || []).map((a) => a.user_id);
      if (!ids.length) continue;
      const { data: people } = await admin.from("profiles").select("id,name,email,lang").in("id", ids);
      for (const p of people || []) {
        if (!(await claim(w.kind, ev.id, p.id))) continue;
        const zh = p.lang === "zh";
        const soon = w.kind === "event_2h";
        const when = fmtWhen(ev.event_date, zh);
        const subject = zh
          ? (soon ? `⏰ 即將開始：${ev.title}` : `📅 明天見：${ev.title}`)
          : (soon ? `⏰ Starting soon: ${ev.title}` : `📅 See you tomorrow: ${ev.title}`);
        const html = wrap(
          zh ? (soon ? "活動快將開始" : "活動提醒") : (soon ? "Your event starts soon" : "Your event is tomorrow"),
          `${zh ? `${esc(p.name || "你好")}，提提你：` : `Hi ${esc(p.name || "there")}, a quick reminder:`}
           ${box(`<div style="color:#fff;font-size:16px;font-weight:600;margin-bottom:6px;">${esc(ev.title)}</div>
             <div style="color:#b8c0d8;font-size:14px;">📅 ${when}</div>
             ${ev.location ? `<div style="color:#8b93ab;font-size:14px;margin-top:4px;">📍 ${esc(ev.location)}</div>` : ""}
             <div style="text-align:center;margin-top:16px;"><img src="${qrUrl(ev.id, p.id)}" width="180" height="180" alt="Ticket QR" style="background:#fff;padding:10px;border-radius:12px;"/>
             <div style="color:#8b93ab;font-size:11px;letter-spacing:1px;margin-top:12px;">${zh ? "門票編號" : "TICKET CODE"}</div>
             <div style="color:#fff;font-size:20px;font-weight:700;letter-spacing:3px;">${shortCode(ev.id, p.id)}</div></div>`)}
           ${zh ? "入場時出示此 QR 碼即可。如果去唔到，請在應用程式取消登記，把名額讓給其他人。" : "Show this QR at the door. If you can't make it, please cancel in the app so someone on the waitlist can have your spot."}`,
          { label: zh ? "查看活動" : "View event", url: `${APP_URL}?event=${ev.id}` });
        if (p.email && await sendMail(p.email, subject, html)) sent++;
        await pushToUser(p.id, {
          title: zh ? (soon ? "活動即將開始" : "明天的活動") : (soon ? "Starting soon" : "Tomorrow"),
          body: `${ev.title} · ${when}`, url: `${APP_URL}?event=${ev.id}`, tag: `ev-${ev.id}`,
        });
      }
    }
  }
  return sent;
}

// ═══ Meeting reminders: ~1 hour before (phone notification + email) ═══
async function bookingReminders() {
  const now = Date.now();
  const { data: bookings } = await admin.from("bookings").select("*").eq("status", "confirmed")
    .gt("start_time", new Date(now + 15 * 60000).toISOString()).lte("start_time", new Date(now + 75 * 60000).toISOString());
  let sent = 0;
  for (const b of bookings || []) {
    const ids = [b.host_id, b.guest_id].filter(Boolean);
    const { data: people } = await admin.from("profiles").select("id,name,email,lang").in("id", ids);
    const byId: Record<string, any> = Object.fromEntries((people || []).map((p) => [p.id, p]));
    for (const uid of ids) {
      if (!(await claim("booking_1h", b.id, uid))) continue;
      const me = byId[uid] || {};
      const otherName = uid === b.host_id ? b.guest_name : byId[b.host_id]?.name || "your host";
      const zh = me.lang === "zh";
      const when = fmtWhen(b.start_time, zh);
      const html = wrap(zh ? "會議將於一小時內開始" : "Your meeting starts within the hour",
        `${zh ? `與 <strong>${esc(otherName)}</strong> 的會議：` : `Your meeting with <strong>${esc(otherName)}</strong>:`}
         ${box(`<div style="color:#fff;font-size:15px;">📅 ${when}</div>${b.meeting_link ? `<div style="color:#8b93ab;font-size:14px;margin-top:6px;">🎥 <a href="${b.meeting_link}" style="color:#a78bfa;">${b.meeting_link}</a></div>` : ""}`)}`,
        b.meeting_link ? { label: zh ? "加入視像通話" : "Join the video call", url: b.meeting_link } : undefined);
      if (me.email && await sendMail(me.email, zh ? `⏰ 會議提醒 — ${when}` : `⏰ Meeting reminder — ${when}`, html)) sent++;
      await pushToUser(uid, { title: zh ? "會議即將開始" : "Meeting soon", body: `${otherName} · ${when}`, url: b.meeting_link || `${APP_URL}?bookings=1`, tag: `bk-${b.id}` });
    }
  }
  return sent;
}

// ═══ Weekly digest (Monday 9am → Wednesday 8pm Melbourne, paced) ═══
function melbourneParts(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone: TZ, weekday: "short", hour: "numeric", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return { weekday: p.weekday as string, hour: Number(p.hour) % 24, ymd: `${p.year}-${p.month}-${p.day}` };
}
function weekKey(d = new Date()) {
  // Monday (Melbourne) of the current week, e.g. "2026-12-14"
  const { weekday } = melbourneParts(d);
  const back = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[weekday] ?? 0;
  return melbourneParts(new Date(d.getTime() - back * 86400000)).ymd;
}
async function hmac(text: string) {
  const k = await secret("hmac", async () => b64u(crypto.getRandomValues(new Uint8Array(32))));
  const key = await crypto.subtle.importKey("raw", unb64u(k), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(text))).slice(0, 22);
}

async function weeklyDigest(force = false) {
  const { weekday, hour } = melbourneParts();
  const inWindow = (weekday === "Mon" && hour >= 9) || weekday === "Tue" || (weekday === "Wed" && hour < 20);
  if (!force && !inWindow) return 0;
  const week = weekKey();
  const { data: done } = await admin.from("digest_log").select("user_id").eq("week", week);
  const doneSet = new Set((done || []).map((d) => d.user_id));
  const { data: members } = await admin.from("profiles").select("*").eq("is_approved", true);
  const all = members || [];
  const due = all.filter((m) => m.email && !m.digest_opt_out && !doneSet.has(m.id)).slice(0, DIGEST_PER_RUN);
  if (!due.length) return 0;

  const nowIso = new Date().toISOString();
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const twoWeeks = new Date(Date.now() + 14 * 86400000).toISOString();
  const [{ data: events }, { data: perks }, { data: asks }] = await Promise.all([
    admin.from("events").select("id,title,event_date,location,is_approved").gte("event_date", nowIso).lte("event_date", twoWeeks).order("event_date").limit(10),
    admin.from("perks").select("id,business_name,offer,title,owner_id,created_at").gte("created_at", weekAgo).order("created_at", { ascending: false }).limit(5),
    admin.from("community_posts").select("id,kind,title,user_id,created_at,status").eq("status", "open").gte("created_at", weekAgo).order("created_at", { ascending: false }).limit(8),
  ]);
  const evs = (events || []).filter((e) => e.is_approved !== false).slice(0, 3);
  let sent = 0;

  for (const m of due) {
    // Mark first so a slow or failed send is never repeated
    await admin.from("digest_log").upsert({ user_id: m.id, week }, { onConflict: "user_id,week", ignoreDuplicates: true });
    const zh = m.lang === "zh";
    const { data: links } = await admin.from("match_requests").select("from_user_id,to_user_id").or(`from_user_id.eq.${m.id},to_user_id.eq.${m.id}`);
    const known = new Set([m.id, ...(links || []).flatMap((l) => [l.from_user_id, l.to_user_id])]);
    const myOpen: string[] = Array.isArray(m.open_to) ? m.open_to : [];
    const people = all.filter((p) => !known.has(p.id) && p.name)
      .map((p) => {
        let s = 0;
        if (p.project_industry && p.project_industry === m.project_industry) s += 2;
        if (Array.isArray(p.open_to) && p.open_to.some((x: string) => myOpen.includes(x))) s += 1;
        if (p.location && m.location && String(p.location).split(",")[0] === String(m.location).split(",")[0]) s += 1;
        if (p.avatar_url) s += 1;
        if (p.created_at && Date.now() - new Date(p.created_at).getTime() < 30 * 86400000) s += 1;
        return { p, s: s + Math.random() * 0.5 };
      }).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.p);
    const myAsks = (asks || []).filter((a) => a.user_id !== m.id).slice(0, 3);
    const myPerks = (perks || []).filter((p) => p.owner_id !== m.id).slice(0, 2);
    if (!people.length && !evs.length && !myAsks.length && !myPerks.length) continue;

    const sec = (t: string) => `<div style="color:#8b93ab;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;margin:24px 0 10px;">${t}</div>`;
    const row = (inner: string, href: string) => `<a href="${href}" style="display:block;text-decoration:none;background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:12px 14px;margin-bottom:8px;">${inner}</a>`;
    let body = zh ? `${esc(m.name || "你好")}，這是你本週的 ABAA 精選：` : `Hi ${esc(m.name || "there")}, here's your week on ABAA:`;
    if (people.length) {
      body += sec(zh ? "值得認識的人" : "People you should meet");
      body += people.map((p) => row(`<div style="color:#fff;font-size:15px;font-weight:600;">${esc(p.name)}</div><div style="color:#8b93ab;font-size:13px;">${esc([p.role, p.location].filter(Boolean).join(" · "))}</div>`, `${APP_URL}?card=${p.id}`)).join("");
    }
    if (evs.length) {
      body += sec(zh ? "即將舉行的活動" : "Upcoming events");
      body += evs.map((e) => row(`<div style="color:#fff;font-size:15px;font-weight:600;">${esc(e.title)}</div><div style="color:#8b93ab;font-size:13px;">${fmtWhen(e.event_date, zh)}${e.location ? ` · ${esc(String(e.location).split(",")[0])}` : ""}</div>`, `${APP_URL}?event=${e.id}`)).join("");
    }
    if (myAsks.length) {
      body += sec(zh ? "社群需求與提供" : "Can you help?");
      body += myAsks.map((a) => row(`<div style="color:${a.kind === "ask" ? "#fbbf24" : "#34d399"};font-size:11px;font-weight:700;">${a.kind === "ask" ? (zh ? "需求" : "ASK") : (zh ? "提供" : "OFFER")}</div><div style="color:#fff;font-size:14px;">${esc(a.title)}</div>`, APP_URL)).join("");
    }
    if (myPerks.length) {
      body += sec(zh ? "新會員優惠" : "New member perks");
      body += myPerks.map((p) => row(`<div style="color:#c4b5fd;font-size:16px;font-weight:800;">${esc(p.offer)}</div><div style="color:#fff;font-size:14px;">${esc(p.title)}</div><div style="color:#8b93ab;font-size:12px;">${esc(p.business_name)}</div>`, APP_URL)).join("");
    }
    const sig = await hmac(`digest:${m.id}`);
    const unsub = `${SUPABASE_URL}/functions/v1/abaa-jobs?unsubscribe=digest&u=${m.id}&s=${sig}`;
    const footer = zh
      ? `你收到此郵件是因為你是 ABAA 社群會員。<a href="${unsub}" style="color:#8b93ab;">取消訂閱每週精選</a>`
      : `You're receiving this weekly summary as an ABAA Community member. <a href="${unsub}" style="color:#8b93ab;">Unsubscribe from the weekly digest</a>`;
    const html = wrap(zh ? "你的每週精選" : "Your week on ABAA", body, { label: zh ? "開啟 ABAA" : "Open ABAA", url: APP_URL }, footer);
    if (await sendMail(m.email, zh ? "✨ 你的 ABAA 每週精選" : "✨ Your week on ABAA", html)) sent++;
  }
  return sent;
}

// ═══════════════════════════════════════════════════════════════
// REQUEST HANDLER
// ═══════════════════════════════════════════════════════════════
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);

  // One-click digest unsubscribe (link in the email footer)
  if (req.method === "GET" && url.searchParams.get("unsubscribe") === "digest") {
    const u = url.searchParams.get("u") || "", s = url.searchParams.get("s") || "";
    const ok = u && s && s === await hmac(`digest:${u}`);
    if (ok) await admin.from("profiles").update({ digest_opt_out: true }).eq("id", u);
    const msg = ok ? "You've been unsubscribed from the weekly digest. 已取消訂閱每週精選。" : "This link is not valid. 連結無效。";
    return new Response(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>ABAA</title></head><body style="margin:0;background:#0a0e1a;color:#fff;font-family:-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px;text-align:center"><div><div style="font-size:22px;font-weight:700;color:#a78bfa;margin-bottom:12px">ABAA Community</div><p style="color:#b8c0d8">${msg}</p><p style="color:#8b93ab;font-size:13px">You can turn it back on any time in your Profile.</p><a href="${APP_URL}" style="color:#a78bfa">Open ABAA →</a></div></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty body */ }
  const action = body.action || url.searchParams.get("action") || "";

  try {
    switch (action) {
      // ── Timer job (pg_cron, hourly) ──
      case "cron": {
        const events = await eventReminders();
        const meetings = await bookingReminders();
        const digest = await weeklyDigest(false);
        return json({ ok: true, events, meetings, digest });
      }

      // ── Phone notifications ──
      case "push_key":
        return json({ publicKey: (await getVapid()).publicKey });

      case "push": {
        // Internal only: called by the send-email function
        if (req.headers.get("x-internal-key") !== SERVICE_KEY) return json({ error: "forbidden" }, 403);
        let uid = body.user_id;
        if (!uid && body.email) {
          const { data } = await admin.from("profiles").select("id").eq("email", String(body.email).trim().toLowerCase()).maybeSingle();
          uid = data?.id;
        }
        if (!uid) return json({ ok: true, sent: 0 });
        return json({ ok: true, sent: await pushToUser(uid, body.msg) });
      }

      case "push_test": {
        const user = await userFromRequest(req);
        if (!user) return json({ error: "Please sign in" }, 401);
        const zh = body.lang === "zh";
        const n = await pushToUser(user.id, { title: zh ? "通知已開啟 ✓" : "Notifications are on ✓", body: zh ? "有新訊息和更新時，我們會通知你。" : "We'll let you know about new messages and updates.", url: APP_URL });
        return json({ ok: true, sent: n });
      }

      // ── Google Calendar ──
      case "calendar_connect": {
        const user = await userFromRequest(req);
        if (!user) return json({ error: "Please sign in" }, 401);
        if (!body.refresh_token) return json({ error: "Google didn't return calendar access — please try again" }, 400);
        if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return json({ error: "Calendar sync isn't switched on yet" }, 503);
        await admin.from("google_calendar_links").upsert({ user_id: user.id, refresh_token: body.refresh_token, connected_at: new Date().toISOString() });
        const synced = await syncAllForUser(user.id);
        return json({ ok: true, synced });
      }
      case "calendar_status": {
        const user = await userFromRequest(req);
        if (!user) return json({ connected: false });
        const { data } = await admin.from("google_calendar_links").select("connected_at").eq("user_id", user.id).maybeSingle();
        return json({ connected: !!data, connected_at: data?.connected_at || null, available: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) });
      }
      case "calendar_disconnect": {
        const user = await userFromRequest(req);
        if (!user) return json({ error: "Please sign in" }, 401);
        const { data } = await admin.from("google_calendar_links").select("refresh_token").eq("user_id", user.id).maybeSingle();
        if (data?.refresh_token) await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(data.refresh_token)}`, { method: "POST" }).catch(() => {});
        await admin.from("google_calendar_links").delete().eq("user_id", user.id);
        return json({ ok: true });
      }
      case "calendar_sync": {
        const user = await userFromRequest(req);
        if (!user) return json({ error: "Please sign in" }, 401);
        const { data: b } = await admin.from("bookings").select("*").eq("id", body.booking_id).maybeSingle();
        if (!b) return json({ error: "Booking not found" }, 404);
        if (b.host_id !== user.id && b.guest_id !== user.id) return json({ error: "forbidden" }, 403);
        return json({ ok: true, result: await syncBooking(b) });
      }

      default:
        return json({ error: "Unknown action" }, 400);
    }
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
