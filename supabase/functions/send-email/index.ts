// Supabase Edge Function: send-email
// Sends transactional emails via Resend. The Resend API key lives ONLY in
// Edge Function secrets (server-side) — never in the browser.
//
// Called from the app (and/or DB webhooks) with { type, to, data }.
// • Emails go out in the member's chosen language (English or 繁體中文).
// • Members who turned on phone notifications also get a push alert
//   (sent through the abaa-jobs function).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const RESEND_KEY = Deno.env.get("RESEND_API_KEY")!;
const FROM = Deno.env.get("EMAIL_FROM") || "ABAA Community <noreply@abaa.au>";
const APP_URL = Deno.env.get("APP_URL") || "https://app.abaa.au";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const admin = SERVICE_KEY ? createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } }) : null;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Simple branded HTML wrapper
let ZH = false; // set per request: recipient prefers Traditional Chinese
const T = (en: string, zh: string) => (ZH ? zh : en);

function wrap(title: string, body: string, cta?: { label: string; url: string }, unsub?: string) {
  return `<!DOCTYPE html><html><body style="margin:0;background:#0a0e1a;font-family:-apple-system,Segoe UI,Roboto,'PingFang HK','Microsoft JhengHei',sans-serif;">
    <div style="max-width:480px;margin:0 auto;padding:32px 24px;">
      <div style="background:#14182a;border:1px solid #232a42;border-radius:20px;padding:32px;">
        <div style="font-size:22px;font-weight:700;background:linear-gradient(135deg,#7cb9e8,#a78bfa);-webkit-background-clip:text;background-clip:text;color:#a78bfa;margin-bottom:8px;">ABAA Community</div>
        <h1 style="color:#fff;font-size:20px;margin:16px 0;">${title}</h1>
        <div style="color:#b8c0d8;font-size:15px;line-height:1.6;">${body}</div>
        ${cta ? `<a href="${cta.url}" style="display:inline-block;margin-top:24px;background:linear-gradient(135deg,#7c6fe0,#a78bfa);color:#fff;text-decoration:none;padding:12px 28px;border-radius:14px;font-weight:600;">${cta.label}</a>` : ""}
        <div style="color:#566;font-size:12px;margin-top:32px;border-top:1px solid #232a42;padding-top:16px;">${unsub ? `You received this because your business card was shared with an ABAA member. <a href="${unsub}" style="color:#8b93ab;">Unsubscribe</a>` : T("You're receiving this because you're part of the ABAA founder community.", "你收到此郵件是因為你是 ABAA 創辦人社群的會員。")}</div>
      </div>
    </div></body></html>`;
}

function buildEmail(type: string, data: any): { subject: string; html: string } {
  const cta = (label: string, path = "") => ({ label, url: `${APP_URL}${path}` });
  const B = (inner: string) => `<div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;">${inner}</div>`;
  switch (type) {
    case "welcome":
      return { subject: T("Welcome to ABAA Community 🎉", "歡迎加入 ABAA 社群 🎉"),
        html: wrap(T(`Welcome, ${data.name || "there"}!`, `歡迎你，${data.name || "朋友"}！`),
          T(`You've joined the ABAA founder community — where founders find co-founders, partners, and collaborators.<br><br>Complete your profile to start matching and unlock your free digital business card.`,
            `你已加入 ABAA 創辦人社群 — 在這裡找到聯合創辦人、合作夥伴和志同道合的人。<br><br>完成你的個人檔案，即可開始配對並使用免費電子名片。`),
          cta(T("Complete your profile", "完成個人檔案"), "")) };
    case "event_created":
      return { subject: T("Your event was submitted ✓", "已提交你的活動 ✓"),
        html: wrap(T("Event submitted for review", "活動已提交審批"),
          T(`Your event <strong>${data.title || ""}</strong> has been submitted. An admin will review and approve it shortly, then it'll be visible to the whole community.`,
            `你的活動 <strong>${data.title || ""}</strong> 已提交。管理員審批後，整個社群都會看到。`),
          cta(T("View events", "查看活動"), "")) };
    case "project_created":
      return { subject: T("Your project is live ✓", "你的項目已上線 ✓"),
        html: wrap(T("Project created", "已建立項目"),
          T(`Your project <strong>${data.projectName || ""}</strong> is now live in the community. Founders can discover it and request to join.`,
            `你的項目 <strong>${data.projectName || ""}</strong> 已在社群上線，創辦人可以發現並申請加入。`),
          cta(T("View your projects", "查看你的項目"), "")) };
    case "event_register":
      return { subject: T("Registration received ⏳", "已收到你的登記 ⏳"),
        html: wrap(T("You're on the list — pending approval", "已登記 — 等待批准"),
          T(`You registered for <strong>${data.title || "an event"}</strong>. The host will review your registration and confirm your spot.`,
            `你已登記參加 <strong>${data.title || "活動"}</strong>。主辦方會審核並確認你的名額。`),
          cta(T("View event", "查看活動"), "")) };
    case "event_approved":
      return { subject: T(`🎟️ You're confirmed — ${data.title || "event"}`, `🎟️ 已確認出席 — ${data.title || "活動"}`),
        html: wrap(T("Registration approved!", "登記已獲批准！"),
          `${T(`You're confirmed for <strong>${data.title || "the event"}</strong>.`, `你已確認出席 <strong>${data.title || "活動"}</strong>。`)}
           <div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;text-align:center;">
             ${data.when ? `<div style="color:#fff;font-size:15px;margin-bottom:6px;">📅 ${data.when}</div>` : ""}
             ${data.location ? `<div style="color:#8b93ab;font-size:14px;margin-bottom:14px;">📍 ${data.location}</div>` : ""}
             ${data.qr ? `<img src="${data.qr}" alt="Ticket QR" width="180" height="180" style="background:#fff;padding:10px;border-radius:12px;"/>` : ""}
             <div style="color:#8b93ab;font-size:11px;letter-spacing:1px;margin-top:14px;">${T("TICKET CODE", "門票編號")}</div>
             <div style="color:#fff;font-size:20px;font-weight:700;letter-spacing:3px;">${data.code || ""}</div>
           </div>
           ${T("Show the QR code at the door, or give the host your ticket code.", "入場時出示 QR 碼，或把門票編號告訴主辦方。")}`,
          cta(T("View event", "查看活動"), "")) };
    case "checked_in":
      return { subject: T(`✅ Checked in — ${data.title || "event"}`, `✅ 已簽到 — ${data.title || "活動"}`),
        html: wrap(T("Check-in confirmed", "簽到成功"),
          T(`${data.who === "you" ? "You have been" : `<strong>${data.who}</strong> has been`} checked in to <strong>${data.title || "the event"}</strong> at ${data.when || "just now"}.`,
            `${data.who === "you" ? "你" : `<strong>${data.who}</strong> `}已於 ${data.when || "剛才"} 簽到 <strong>${data.title || "活動"}</strong>。`),
          cta(T("View event", "查看活動"), "")) };
    case "now_connected":
      return { subject: T(`🤝 You're connected with ${data.contact?.name || "a new contact"}`, `🤝 你已與 ${data.contact?.name || "新朋友"} 聯繫`),
        html: wrap(T(`You're connected!`, `你們已聯繫！`),
          `${T(`You and <strong>${data.contact?.name || "your new contact"}</strong> are now connected on ABAA Community. Here are their details:`,
               `你和 <strong>${data.contact?.name || "新朋友"}</strong> 已在 ABAA 社群聯繫。以下是對方的資料：`)}
           <div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;">
             <div style="color:#fff;font-size:16px;font-weight:600;">${data.contact?.name || ""}</div>
             ${data.contact?.role ? `<div style="color:#8b93ab;font-size:13px;margin-bottom:10px;">${data.contact.role}</div>` : ""}
             ${data.contact?.email ? `<div style="color:#b8c0d8;font-size:14px;">✉️ ${data.contact.email}</div>` : ""}
             ${data.contact?.mobile ? `<div style="color:#b8c0d8;font-size:14px;">📱 ${data.contact.mobile}</div>` : ""}
             ${data.contact?.whatsapp ? `<div style="color:#b8c0d8;font-size:14px;">💬 WhatsApp: ${data.contact.whatsapp}</div>` : ""}
             ${data.contact?.linkedin ? `<div style="color:#b8c0d8;font-size:14px;">🔗 ${data.contact.linkedin}</div>` : ""}
             ${data.contact?.website ? `<div style="color:#b8c0d8;font-size:14px;">🌐 ${data.contact.website}</div>` : ""}
           </div>
           ${data.contact?.booking ? T(`Ready for a proper catch-up? Book a time that suits you both.`, `想約個時間詳談？預約一個雙方都方便的時間。`) : T(`Their full digital card has everything else you need.`, `對方的電子名片有其他所需資料。`)}`,
          data.contact?.booking
            ? { label: T("📅 Book a catch-up", "📅 預約見面"), url: data.contact.booking }
            : { label: T("💳 View their card", "💳 查看對方名片"), url: data.contact?.card || APP_URL }) };
    case "new_registration":
      return { subject: T("New registration for your event", "你的活動有新登記"),
        html: wrap(T("Someone wants to attend", "有人想參加"),
          T(`<strong>${data.attendeeName || "A member"}</strong> registered for your event <strong>${data.title || ""}</strong>. Review and approve them in the app.`,
            `<strong>${data.attendeeName || "一位會員"}</strong> 登記參加你的活動 <strong>${data.title || ""}</strong>。請在應用程式審批。`),
          cta(T("Review registrations", "審批登記"), "")) };
    case "partner_request":
      return { subject: T("New partnership request 🤝", "新的合作邀請 🤝"),
        html: wrap(T("Someone wants to connect", "有人想與你聯繫"),
          T(`<strong>${data.fromName || "A founder"}</strong> sent you a partnership request. Open the app to view their profile and respond.`,
            `<strong>${data.fromName || "一位創辦人"}</strong> 向你發送了合作邀請。開啟應用程式查看對方檔案並回覆。`),
          cta(T("View request", "查看邀請"), "")) };
    case "partner_accepted":
      return { subject: T("Partnership accepted! 🎉", "合作邀請已被接受！🎉"),
        html: wrap(T("You're connected", "你們已聯繫"),
          T(`<strong>${data.byName || "Your match"}</strong> accepted your partnership request. You can now message each other and see contact details.`,
            `<strong>${data.byName || "對方"}</strong> 接受了你的合作邀請。你們現在可以互相傳訊息及查看聯絡資料。`),
          cta(T("Open chat", "開啟聊天"), "")) };
    case "join_request":
      return { subject: T("Someone wants to join your project", "有人想加入你的項目"),
        html: wrap(T("New project join request", "新的項目加入申請"),
          T(`<strong>${data.fromName || "A member"}</strong> requested to join <strong>${data.projectName || "your project"}</strong> as ${data.role || "a collaborator"}.`,
            `<strong>${data.fromName || "一位會員"}</strong> 申請以 ${data.role || "合作者"} 身份加入 <strong>${data.projectName || "你的項目"}</strong>。`),
          cta(T("Review request", "查看申請"), "")) };
    case "join_accepted":
      return { subject: T("You're in! Project join accepted 🎉", "成功加入項目！🎉"),
        html: wrap(T("Join request accepted", "加入申請已獲接受"),
          T(`You've been accepted to <strong>${data.projectName || "the project"}</strong>. Contact details are now shared.`,
            `你已獲接受加入 <strong>${data.projectName || "項目"}</strong>，雙方聯絡資料已共享。`),
          cta(T("View project", "查看項目"), "")) };
    case "new_message":
      return { subject: T(`New message from ${data.fromName || "a connection"}`, `${data.fromName || "你的聯繫人"} 傳來新訊息`),
        html: wrap(T("You have a new message", "你有新訊息"),
          T(`<strong>${data.fromName || "Someone"}</strong> sent you a message in ABAA Community.`, `<strong>${data.fromName || "有人"}</strong> 在 ABAA 社群向你傳了訊息。`),
          cta(T("Read & reply", "閱讀及回覆"), "")) };
    case "new_booking":
      return { subject: T(`📅 New booking: ${data.guestName || "Someone"} — ${data.when || ""}`, `📅 新預約：${data.guestName || "有人"} — ${data.when || ""}`),
        html: wrap(T("You have a new meeting booked", "你有新的會議預約"),
          T(`<strong>${data.guestName || "Someone"}</strong> booked a meeting with you for <strong>${data.when || "an upcoming time"}</strong>.${data.note ? `<br><br>Their note: "${data.note}"` : ""}<br><br>You can manage your bookings in your profile.`,
            `<strong>${data.guestName || "有人"}</strong> 預約了 <strong>${data.when || "稍後"}</strong> 與你會面。${data.note ? `<br><br>對方留言："${data.note}"` : ""}<br><br>你可以在個人檔案管理預約。`),
          cta(T("View bookings", "查看預約"), "?bookings=1")) };
    case "event_waitlisted":
      return { subject: T(`📋 You're on the waitlist — ${data.title || "event"}`, `📋 你已加入候補名單 — ${data.title || "活動"}`),
        html: wrap(T("You're on the waitlist", "你在候補名單上"),
          T(`<strong>${data.title || "This event"}</strong> is currently full, so we've added you to the waitlist.<br><br>If a spot opens up, you'll be notified straight away and moved into the registration queue.`,
            `<strong>${data.title || "此活動"}</strong> 目前已滿，我們已把你加入候補名單。<br><br>一有名額，我們會即時通知你。`),
          cta(T("View event", "查看活動"), "")) };
    case "waitlist_promoted":
      return { subject: T(`🎉 A spot opened up — ${data.title || "event"}`, `🎉 有名額了 — ${data.title || "活動"}`),
        html: wrap(T("Good news — a spot opened up!", "好消息 — 有名額了！"),
          T(`A place has become available for <strong>${data.title || "the event"}</strong> and you've been moved off the waitlist.<br><br>Your registration is now with the host for approval.`,
            `<strong>${data.title || "活動"}</strong> 有新名額，你已離開候補名單。<br><br>你的登記正等待主辦方批准。`),
          cta(T("View event", "查看活動"), "")) };
    case "event_announcement":
      return { subject: T(`📣 Update: ${data.title || "your event"}`, `📣 活動更新：${data.title || "你的活動"}`),
        html: wrap(T(`Update from the host`, `主辦方的最新消息`),
          `<div style="color:#8b93ab;font-size:13px;margin-bottom:12px;">${T("Regarding", "關於")} <strong style="color:#fff;">${data.title || T("your event", "你的活動")}</strong></div>
           <div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;color:#b8c0d8;white-space:pre-wrap;">${data.body || ""}</div>`,
          cta(T("View event", "查看活動"), "")) };
    case "card_exchange":
      // Sent to non-members (no language preference) — always English
      return { subject: `${data.fromName || "An ABAA member"} shared their contact details with you`,
        html: wrap(`Great to meet you, ${data.theirName || "there"}!`,
          `<strong>${data.fromName || "An ABAA member"}</strong>${data.fromRole ? ` (${data.fromRole}${data.fromCompany ? `, ${data.fromCompany}` : ""})` : ""} saved your business card and wanted to share their details with you.
           <div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;">
             ${data.fromPhoto ? `<img src="${data.fromPhoto}" width="56" height="56" style="border-radius:999px;margin-bottom:10px;"/>` : ""}
             <div style="color:#fff;font-size:16px;font-weight:600;">${data.fromName || ""}</div>
             ${data.fromRole ? `<div style="color:#8b93ab;font-size:13px;margin-bottom:10px;">${data.fromRole}${data.fromCompany ? ` &middot; ${data.fromCompany}` : ""}</div>` : ""}
             ${data.fromEmail ? `<div style="color:#b8c0d8;font-size:14px;">&#9993;&#65039; ${data.fromEmail}</div>` : ""}
             ${data.fromMobile ? `<div style="color:#b8c0d8;font-size:14px;">&#128241; ${data.fromMobile}</div>` : ""}
             ${data.fromWhatsapp ? `<div style="color:#b8c0d8;font-size:14px;">&#128172; WhatsApp: ${data.fromWhatsapp}</div>` : ""}
             ${data.fromLinkedin ? `<div style="color:#b8c0d8;font-size:14px;">&#128279; ${data.fromLinkedin}</div>` : ""}
             ${data.fromWebsite ? `<div style="color:#b8c0d8;font-size:14px;">&#127760; ${data.fromWebsite}</div>` : ""}
           </div>
           <a href="${data.cardUrl}" style="color:#a78bfa;font-size:14px;">&#128190; Open their digital card to save these details to your phone</a>
           ${data.bookingUrl ? `<br><br>Want to continue the conversation? <a href="${data.bookingUrl}" style="color:#a78bfa;">Book a catch-up at a time that suits you.</a>` : ""}
           <br><br><div style="border-top:1px solid #232a42;padding-top:14px;">
             <div style="color:#fff;font-size:14px;font-weight:600;margin-bottom:8px;">What is ABAA Community?</div>
             <div style="color:#8b93ab;font-size:13px;line-height:1.6;">
               A free network for Australian founders. On ABAA you can:
               <br>&#8226; Find and match with co-founders and business partners
               <br>&#8226; List your own project and find people to join it
               <br>&#8226; Discover and register for founder events near you
               <br>&#8226; Get your own free digital business card like this one, with QR sharing and a built-in booking page
             </div>
           </div>`,
          { label: "✨ Join ABAA Community — Free", url: data.joinUrl || APP_URL },
          data.unsubUrl) };
    case "booking_request":
      return { subject: T(`📅 Meeting request from ${data.guestName || "someone"} — ${data.when || ""}`, `📅 ${data.guestName || "有人"} 想與你會面 — ${data.when || ""}`),
        html: wrap(T("You have a new meeting request", "你有新的會議邀請"),
          `${T(`<strong>${data.guestName || "Someone"}</strong> would like to meet with you.`, `<strong>${data.guestName || "有人"}</strong> 想與你會面。`)}
           <div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;">
             <div style="color:#fff;font-size:15px;margin-bottom:8px;">📅 <strong>${data.when || T("An upcoming time", "稍後")}</strong></div>
             <div style="color:#8b93ab;font-size:14px;margin-bottom:4px;">⏱️ ${data.duration || 30} ${T("minutes", "分鐘")}</div>
             <div style="color:#8b93ab;font-size:14px;margin-bottom:4px;">👤 ${data.guestName || ""}</div>
             ${data.guestEmail ? `<div style="color:#8b93ab;font-size:14px;">✉️ ${data.guestEmail}</div>` : ""}
             ${data.note ? `<div style="color:#b8c0d8;font-size:14px;margin-top:10px;padding-top:10px;border-top:1px solid #232a42;"><em>"${data.note}"</em></div>` : ""}
           </div>
           ${T(`Tap below to <strong>accept or decline</strong>. Once you accept, you'll both receive the video call link and a calendar invite.`, `點擊下方按鈕<strong>接受或拒絕</strong>。接受後，雙方都會收到視像通話連結和日曆邀請。`)}`,
          { label: T("✓ Review & Accept Booking", "✓ 查看及接受預約"), url: `${APP_URL}?bookings=1` }) };
    case "booking_submitted":
      return { subject: T(`Meeting request sent to ${data.hostName || "your host"} — ${data.when || ""}`, `已向 ${data.hostName || "對方"} 發送會議邀請 — ${data.when || ""}`),
        html: wrap(T("Your meeting request was sent ✓", "已發送你的會議邀請 ✓"),
          `${T(`Your request has been sent to <strong>${data.hostName || "your host"}</strong>.`, `你的邀請已發送給 <strong>${data.hostName || "對方"}</strong>。`)}
           <div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;">
             <div style="color:#fff;font-size:15px;margin-bottom:8px;">📅 <strong>${data.when || T("the selected time", "所選時間")}</strong></div>
             <div style="color:#8b93ab;font-size:14px;">⏱️ ${data.duration || 30} ${T("minutes", "分鐘")}</div>
           </div>
           ${T(`You'll get a confirmation email with the <strong>video call link</strong> and a calendar invite as soon as they accept.`, `對方接受後，你會收到附有<strong>視像通話連結</strong>和日曆邀請的確認電郵。`)}`,
          cta(T("Visit ABAA Community", "前往 ABAA 社群"), "")) };
    case "booking_accepted":
      return { subject: T(`✅ Meeting confirmed — ${data.when || ""}`, `✅ 會議已確認 — ${data.when || ""}`),
        html: wrap(T("Your meeting is confirmed! 🎉", "你的會議已確認！🎉"),
          `${T(`Your meeting with <strong>${data.hostName || "your contact"}</strong> is locked in.`, `你與 <strong>${data.hostName || "對方"}</strong> 的會議已確定。`)}
           <div style="background:#0d1120;border:1px solid #232a42;border-radius:14px;padding:16px;margin:18px 0;">
             <div style="color:#fff;font-size:15px;margin-bottom:8px;">📅 <strong>${data.when || T("the selected time", "所選時間")}</strong></div>
             <div style="color:#8b93ab;font-size:14px;margin-bottom:4px;">⏱️ ${data.duration || 30} ${T("minutes (Australian Eastern Time)", "分鐘（澳洲東部時間）")}</div>
             ${data.link ? `<div style="color:#8b93ab;font-size:14px;">🎥 ${T("Video call ready", "視像通話已準備好")}</div>` : ""}
           </div>
           ${data.link ? `${T("Click the button below at your meeting time to join the video room — no app or account needed.", "會議時間到時，點擊下方按鈕即可加入視像會議室 — 毋須下載或註冊。")}<br><br><span style="color:#8b93ab;font-size:13px;">${T("Or paste this link:", "或貼上此連結：")} <a href="${data.link}" style="color:#a78bfa;">${data.link}</a></span>` : ""}
           <br><br>📎 ${T("A calendar invite is attached — tap it to add this meeting to your calendar.", "已附上日曆邀請 — 點擊即可加入你的日曆。")}`,
          data.link ? { label: T("🎥 Join the Video Call", "🎥 加入視像通話"), url: data.link } : cta(T("Visit ABAA Community", "前往 ABAA 社群"), "")) };
    case "booking_declined":
      return { subject: T(`Meeting request declined — ${data.when || ""}`, `會議邀請未能接受 — ${data.when || ""}`),
        html: wrap(T("Meeting request declined", "會議邀請未能接受"),
          T(`Unfortunately <strong>${data.hostName || "the host"}</strong> couldn't make <strong>${data.when || "the selected time"}</strong> work. You're welcome to pick another time.`,
            `很抱歉，<strong>${data.hostName || "對方"}</strong> 未能出席 <strong>${data.when || "所選時間"}</strong>。歡迎選擇其他時間。`),
          cta(T("Book another time", "預約其他時間"), "")) };
    case "booking_cancelled":
      return { subject: T(`Meeting cancelled — ${data.when || ""}`, `會議已取消 — ${data.when || ""}`),
        html: wrap(T("Your meeting was cancelled", "你的會議已取消"),
          T(`Your meeting scheduled for <strong>${data.when || "the selected time"}</strong> has been cancelled by ${data.hostName || "the host"}. You're welcome to book another time.`,
            `原定於 <strong>${data.when || "所選時間"}</strong> 的會議已被 ${data.hostName || "對方"} 取消。歡迎預約其他時間。`),
          cta(T("Book again", "重新預約"), "")) };
    default:
      return { subject: "ABAA Community", html: wrap(T("Notification", "通知"), data.message || T("You have an update.", "你有新消息。")) };
  }
}

// Short phone-notification text for each email type (only for things that need a reply or action)
function pushFor(type: string, data: any): { title: string; body: string; url?: string } | null {
  switch (type) {
    case "partner_request": return { title: T("New connection request", "新的聯繫邀請"), body: T(`${data.fromName || "A founder"} wants to connect`, `${data.fromName || "一位創辦人"} 想與你聯繫`) };
    case "partner_accepted": return { title: T("You're connected 🎉", "你們已聯繫 🎉"), body: T(`${data.byName || "Your match"} accepted — say hello`, `${data.byName || "對方"} 已接受 — 打個招呼吧`) };
    case "new_message": return { title: data.fromName || T("New message", "新訊息"), body: T("Sent you a message", "傳來一則訊息") };
    case "join_request": return { title: T("Project join request", "項目加入申請"), body: `${data.fromName || ""} → ${data.projectName || ""}` };
    case "join_accepted": return { title: T("You're in! 🎉", "成功加入！🎉"), body: data.projectName || "" };
    case "new_registration": return { title: T("New registration", "新登記"), body: `${data.attendeeName || ""} · ${data.title || ""}` };
    case "event_approved": return { title: T("You're confirmed 🎟️", "已確認出席 🎟️"), body: `${data.title || ""}${data.when ? ` · ${data.when}` : ""}` };
    case "waitlist_promoted": return { title: T("A spot opened up 🎉", "有名額了 🎉"), body: data.title || "" };
    case "event_announcement": return { title: T(`Update: ${data.title || "event"}`, `活動更新：${data.title || ""}`), body: String(data.body || "").slice(0, 140) };
    case "booking_request": return { title: T("Meeting request", "會議邀請"), body: `${data.guestName || ""} · ${data.when || ""}`, url: `${APP_URL}?bookings=1` };
    case "new_booking": return { title: T("New meeting booked", "新會議預約"), body: `${data.guestName || ""} · ${data.when || ""}`, url: `${APP_URL}?bookings=1` };
    case "booking_accepted": return { title: T("Meeting confirmed ✅", "會議已確認 ✅"), body: `${data.hostName || ""} · ${data.when || ""}` };
    case "booking_declined": return { title: T("Meeting declined", "會議未能接受"), body: `${data.hostName || ""} · ${data.when || ""}` };
    case "booking_cancelled": return { title: T("Meeting cancelled", "會議已取消"), body: `${data.hostName || ""} · ${data.when || ""}` };
    default: return null;
  }
}

// Build a minimal .ics calendar invite (works with Google/Apple/Outlook)
function buildICS(data: any): string | null {
  if (!data.startISO || !data.endISO) return null;
  const dt = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g,"").split(".")[0]+"Z";
  const uid = `${Date.now()}@abaa.au`;
  return [
    "BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//ABAA//Booking//EN","METHOD:REQUEST","BEGIN:VEVENT",
    `UID:${uid}`,`DTSTAMP:${dt(new Date().toISOString())}`,`DTSTART:${dt(data.startISO)}`,`DTEND:${dt(data.endISO)}`,
    `SUMMARY:Meeting with ${data.hostName || "ABAA member"}`,
    `DESCRIPTION:Video call: ${data.link || ""}`,
    data.link ? `LOCATION:${data.link}` : "LOCATION:Online",
    "STATUS:CONFIRMED","END:VEVENT","END:VCALENDAR",
  ].join("\r\n");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { type, to, data } = await req.json();
    if (!to || !type) return new Response(JSON.stringify({ error: "to and type required" }), { status: 400, headers: cors });

    // Look up the recipient: their language, and whether they're a member (for phone alerts)
    let recipient: { id: string; lang?: string } | null = null;
    if (admin && type !== "card_exchange") {
      const { data: p } = await admin.from("profiles").select("id,lang").eq("email", String(to).trim().toLowerCase()).maybeSingle();
      recipient = p || null;
    }
    ZH = recipient?.lang === "zh";

    const { subject, html } = buildEmail(type, data || {});

    const body: any = { from: FROM, to: [to], subject, html };
    // Attach a calendar invite for confirmed meetings
    if (type === "booking_accepted") {
      const ics = buildICS(data || {});
      if (ics) {
        body.attachments = [{ filename: "meeting.ics", content: btoa(ics) }];
      }
    }

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.message || "Resend error");

    // Phone notification (best-effort, never blocks the email)
    const push = recipient ? pushFor(type, data || {}) : null;
    if (push && SERVICE_KEY) {
      try {
        await fetch(`${SUPABASE_URL}/functions/v1/abaa-jobs`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-internal-key": SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ action: "push", user_id: recipient!.id, msg: { ...push, url: push.url || APP_URL, tag: type } }),
        });
      } catch (_) { /* ignore */ }
    }
    return new Response(JSON.stringify({ ok: true, id: json.id }), { headers: cors });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e?.message || e) }), { status: 500, headers: cors });
  }
});
