// ═══════════════════════════════════════════════════════════════
// ABAA Community — English / 繁體中文 switch
//
// The app is written in English. When Chinese is chosen, a translator
// (src/i18n-zh.js, downloaded only for members who use Chinese) swaps
// known interface phrases for their Traditional Chinese versions.
// Member-written content — names, bios, posts, event titles — is left
// exactly as typed. The choice is remembered on the device and saved to
// the member's profile so emails arrive in the same language.
// ═══════════════════════════════════════════════════════════════

const KEY = "abaa_lang";
let current = "en";
let engine = null;

async function loadEngine() {
  if (!engine) engine = await import("./i18n-zh.js");
  return engine;
}

export function hasChosenLang() {
  try { const v = localStorage.getItem(KEY); return v === "en" || v === "zh"; } catch (e) { return false; }
}

export function getLang() {
  try { const v = localStorage.getItem(KEY); if (v === "en" || v === "zh") return v; } catch (e) {}
  const n = (typeof navigator !== "undefined" && (navigator.language || "")).toLowerCase();
  return /^zh-(hk|tw|mo|hant)/.test(n) ? "zh" : "en";
}

export async function setLang(lang, { remember = true } = {}) {
  current = lang === "zh" ? "zh" : "en";
  if (remember) { try { localStorage.setItem(KEY, current); } catch (e) {} }
  document.documentElement.lang = current === "zh" ? "zh-Hant-HK" : "en";
  if (current === "zh" || engine) (await loadEngine()).apply(current);
  window.dispatchEvent(new CustomEvent("abaa-lang", { detail: current }));
}

export function initI18n() {
  current = getLang();
  document.documentElement.lang = current === "zh" ? "zh-Hant-HK" : "en";
  if (current === "zh") loadEngine().then((e) => e.apply("zh"));
}
