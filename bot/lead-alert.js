/**
 * Real-time Lead Alert — התראת וואטסאפ מיידית על כל ליד חדש
 *
 * מטא שולחת אירוע leadgen ל-webhook ברגע שליד נכנס.
 * המודול הזה מושך את פרטי הליד ושולח אותם לוואטסאפ.
 *
 * חוק ברזל: אף פונקציה כאן לא זורקת. webhook.js עושה process.exit(1)
 * על unhandledRejection, אז חריגה לא מטופלת מפילה את כל הבוט.
 */

import { sendWhatsApp, sendWhatsAppTemplate } from "./whatsapp.js";
import { parseLead } from "./leads.js";

const FB_API = "https://graph.facebook.com/v21.0";
const OWNER_PHONE = process.env.OWNER_PHONE;
const TEMPLATE_NAME = process.env.WA_LEAD_TEMPLATE || "new_lead_alert";
const TEMPLATE_LANG = process.env.WA_LEAD_TEMPLATE_LANG || "he";

// Page token cache — נמנע מקריאת /me/accounts על כל ליד
let _pageTokenCache = { pageId: null, token: null, at: 0 };
const TOKEN_TTL_MS = 30 * 60 * 1000; // 30 דקות

async function getPageToken(pageId) {
  const now = Date.now();
  if (_pageTokenCache.pageId === pageId && _pageTokenCache.token && now - _pageTokenCache.at < TOKEN_TTL_MS) {
    return _pageTokenCache.token;
  }
  const url = `${FB_API}/me/accounts?fields=id,access_token&access_token=${process.env.FB_ACCESS_TOKEN}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const data = await res.json();
  if (data.error) throw new Error(`me/accounts: ${data.error.message}`);
  const page = (data.data || []).find(p => p.id === String(pageId));
  if (!page) throw new Error(`page ${pageId} not found in /me/accounts`);
  _pageTokenCache = { pageId: String(pageId), token: page.access_token, at: now };
  return page.access_token;
}

async function fetchLead(leadgenId, pageToken) {
  const url = `${FB_API}/${leadgenId}?fields=id,created_time,field_data,form_id&access_token=${pageToken}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const data = await res.json();
  if (data.error) throw new Error(`lead ${leadgenId}: ${data.error.message}`);
  return data;
}

async function fetchFormName(formId, pageToken) {
  try {
    const res = await fetch(`${FB_API}/${formId}?fields=name&access_token=${pageToken}`,
      { signal: AbortSignal.timeout(10_000) });
    const d = await res.json();
    return d.error ? "" : (d.name || "");
  } catch { return ""; }
}

// תקלה רגעית (ניתוק קצר מול מטא, שרת שהתעורר באמצע) לא תאבד ליד:
// עד 3 ניסיונות, עם המתנה הולכת וגדלה, וכל כישלון נרשם ללוג עם ההודעה המדויקת.
async function withRetry(label, fn, tries = 3, baseDelayMs = 3000) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      console.error(`⚠️ ${label} - ניסיון ${i}/${tries} נכשל: ${err.message}`);
      if (i < tries) await new Promise(r => setTimeout(r, baseDelayMs * i));
    }
  }
  throw lastErr;
}

export function buildLeadAlertMessage(lead) {
  const when = new Date(lead.createdAt).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" });
  const digits = String(lead.phone || "").replace(/\D/g, "");
  const intl = digits.startsWith("0") ? "972" + digits.slice(1) : digits;

  let m = `🔔 *ליד חדש נכנס!*\n\n`;
  m += `👤 *${lead.name || "לא ידוע"}*\n`;
  if (lead.phone)         m += `📞 ${lead.phone}\n`;
  if (lead.email)         m += `✉️ ${lead.email}\n`;
  if (lead.preferredTime) m += `🕐 זמן נוח: ${lead.preferredTime}\n`;
  if (lead.under45)       m += `📋 ${lead.under45}\n`;
  m += `\n🗓 ${when}\n`;
  if (lead.formName) m += `📄 ${lead.formName}\n`;
  if (intl) m += `\n💬 שיחה ישירה: https://wa.me/${intl}\n`;
  m += `\n_התראה אוטומטית - הליד כבר במייל ובשיטס_`;
  return m;
}

/**
 * מטפל באירוע leadgen בודד. לעולם לא זורק.
 * @returns {Promise<{ok: boolean, leadgenId?: string, error?: string}>}
 */
export async function handleLeadgenEvent(value) {
  const leadgenId = value?.leadgen_id;
  try {
    if (!leadgenId) return { ok: false, error: "no leadgen_id in payload" };

    const { raw, pageToken } = await withRetry(`fetch lead ${leadgenId}`, async () => {
      try {
        const token = await getPageToken(value.page_id);
        return { raw: await fetchLead(leadgenId, token), pageToken: token };
      } catch (err) {
        _pageTokenCache = { pageId: null, token: null, at: 0 }; // טוקן עמוד ישן? הניסיון הבא ימשוך חדש
        throw err;
      }
    });
    const formName = await fetchFormName(raw.form_id || value.form_id, pageToken);
    const lead = parseLead(raw, formName, pageToken);

    // תבנית מאושרת נמסרת תמיד. טקסט חופשי נמסר רק בתוך חלון 24 השעות
    // מההודעה האחרונה של בעל החשבון לבוט - לכן הוא רק גיבוי.
    let via = "template";
    try {
      await withRetry(`template ${leadgenId}`, () => sendWhatsAppTemplate(OWNER_PHONE, TEMPLATE_NAME, TEMPLATE_LANG, [
        lead.name,
        lead.phone,
        lead.preferredTime,
        new Date(lead.createdAt).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" }),
      ]));
    } catch (tplErr) {
      console.error(`⚠️ Template failed (${tplErr.message}) - נופל חזרה לטקסט חופשי`);
      await sendWhatsApp(OWNER_PHONE, buildLeadAlertMessage(lead));
      via = "text-fallback";
    }

    console.log(`✅ Lead alert sent via ${via}: ${leadgenId} (${lead.name})`);
    return { ok: true, leadgenId, via };
  } catch (err) {
    // נכשל בשקט — הליד עדיין מגיע למייל ולשיטס, ואסור להפיל את הבוט
    console.error(`❌ Lead alert failed (${leadgenId || "unknown"}):`, err.message);
    return { ok: false, leadgenId, error: err.message };
  }
}
