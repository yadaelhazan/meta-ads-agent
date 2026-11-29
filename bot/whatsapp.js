/**
 * WhatsApp Cloud API — שליחת הודעות לבעל החשבון (OWNER_PHONE)
 */

const WA_API = "https://graph.facebook.com/v21.0";
const BRAND = process.env.BRAND_NAME || "Ads Agent";

function getPhoneId() {
  const id = process.env.WA_PHONE_NUMBER_ID;
  if (!id) throw new Error("WA_PHONE_NUMBER_ID לא מוגדר ב-.env");
  return id;
}

function getToken() {
  return process.env.WA_ACCESS_TOKEN || process.env.FB_ACCESS_TOKEN;
}

// ============================
// SEND
// ============================

export async function sendWhatsApp(to, text) {
  const phoneId = getPhoneId();
  const res = await fetch(`${WA_API}/${phoneId}/messages`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getToken()}`,
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: to.replace(/\D/g, ""), // strip non-digits
      type: "text",
      text: { body: text },
    }),
  });

  const data = await res.json();
  if (data.error) throw new Error(`WhatsApp API: ${data.error.message}`);
  return data;
}

// ============================
// TEMPLATE SEND
// ============================

/**
 * שליחת הודעת תבנית מאושרת.
 * בניגוד לטקסט חופשי, תבנית נמסרת בכל זמן - בלי תלות בחלון 24 השעות.
 * מטא דוחה פרמטר ריק ופרמטר שמכיל שורה חדשה, לכן מנקים לפני שליחה.
 */
export async function sendWhatsAppTemplate(to, templateName, langCode, params = []) {
  const phoneId = getPhoneId();
  const clean = params.map(v =>
    String(v ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {5,}/g, "    ").trim() || "-"
  );

  const res = await fetch(`${WA_API}/${phoneId}/messages`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: to.replace(/\D/g, ""),
      type: "template",
      template: {
        name: templateName,
        language: { code: langCode },
        components: clean.length
          ? [{ type: "body", parameters: clean.map(text => ({ type: "text", text })) }]
          : [],
      },
    }),
  });

  const data = await res.json();
  if (data.error) throw new Error(`WhatsApp template: ${data.error.message}`);
  return data;
}

// ============================
// MESSAGE BUILDERS
// ============================

export function buildReportMessage(analysis, actions) {
  const { avgCpl, campaign, date } = analysis;
  const winners = analysis.adsets.filter(a => a.classification === "winner").length;
  const losers = analysis.adsets.filter(a => a.classification === "loser").length;
  // רק אדסטים פעילים עם נתונים - אדסט כבוי בלי insights מקבל "unknown" ולא עייפות
  const fatigue = analysis.adsets.filter(a =>
    a.status === "ACTIVE" && (a.fatigue.level === "warning" || a.fatigue.level === "critical")
  ).length;

  let msg = `🤖 *${BRAND} — ניתוח יומי*\n`;
  msg += `📅 ${date}\n\n`;
  msg += `📊 *ממוצע CPL:* ₪${avgCpl} (יעד: ₪65)\n`;
  msg += `🏆 מנצחים: ${winners} | ❌ מפסידים: ${losers} | ⚠️ עייפות: ${fatigue}\n`;
  msg += `📣 קמפיין: ${campaign.name}\n\n`;

  if (actions.length === 0) {
    msg += `✅ *הכל תקין — אין פעולות נדרשות*`;
    return msg;
  }

  msg += `*פעולות מוצעות:*\n`;
  actions.forEach((action, i) => {
    msg += `\n${i + 1}️⃣ ${action.emoji} *${action.title}*\n`;
    msg += `   ${action.detail}\n`;
  });

  msg += `\n━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `השב:\n`;
  msg += `✅ *כן הכל* — לאשר הכל\n`;
  msg += `✅ *כן 1,3* — לאשר פעולות ספציפיות\n`;
  msg += `❌ *לא* — לבטל הכל\n`;
  msg += `📋 *פרטים* — לקבל ניתוח מפורט`;

  return msg;
}

export function buildActionConfirmation(executed, skipped) {
  let msg = `✅ *${BRAND} — בוצע*\n\n`;

  if (executed.length > 0) {
    msg += `*בוצע (${executed.length}):*\n`;
    executed.forEach(a => { msg += `  ✔️ ${a}\n`; });
  }

  if (skipped.length > 0) {
    msg += `\n*לא בוצע (${skipped.length}):*\n`;
    skipped.forEach(a => { msg += `  ⏭️ ${a}\n`; });
  }

  msg += `\n_הסוכן ינתח שוב מחר בבוקר_`;
  return msg;
}

export function buildNoCampaignMessage() {
  return `⚠️ *${BRAND} — אין קמפיין פעיל*\n\n` +
    `לא נמצא קמפיין ${BRAND} פעיל.\n\n` +
    `האם ליצור קמפיין חדש לפי התבנית המנצחת?\n\n` +
    `✅ *צור קמפיין* — ליצור קמפיין חדש לפי התבנית\n` +
    `❌ *לא* — לדלג להפעם`;
}

export function buildDetailedReport(analysis) {
  let msg = `📊 *${BRAND} — ניתוח מפורט*\n\n`;

  const sorted = [...analysis.adsets].sort((a, b) =>
    (a.fatigue.cpl || 9999) - (b.fatigue.cpl || 9999)
  );

  for (const r of sorted) {
    const f = r.fatigue;
    const e = { winner: "🏆", average: "📊", underperformer: "⚠️", loser: "❌", testing: "🧪" }[r.classification] || "📋";
    const cpl = f.cpl ? `₪${f.cpl}` : "אין לידים";
    msg += `${e} *${r.name}*\n`;
    msg += `   CPL: ${cpl} | Freq: ${f.frequency.toFixed(2)} | לידים: ${f.leads}\n`;
    if (f.signals.length) msg += `   ${f.signals.join(" | ")}\n`;
    msg += `\n`;
  }

  return msg;
}
