/**
 * Weekly Lead Classification Flow
 * שליפת לידים מ-Facebook Lead Ads → WhatsApp לסיווג → עדכון סטטוס ישיר ב-Meta
 */

import { getLeadForms, getLeadsFromForm, updateLeadStatus } from "./facebook.js";
import { sendWhatsApp } from "./whatsapp.js";

const OWNER_PHONE = process.env.OWNER_PHONE;

const STATUS_MAP = {
  "נסגר":       "CONVERTED",
  "פולואפ":     "IN_PROGRESS",
  "לא רלוונטי": "NOT_QUALIFIED",
};

// ============================
// FETCH
// ============================

export async function fetchWeeklyLeads() {
  const until = new Date();
  const since = new Date();
  since.setDate(since.getDate() - 7);

  const forms = await getLeadForms();
  if (!forms.length) throw new Error("לא נמצאו טפסי לידים בחשבון. צור טופס ב-Ads Manager.");

  const allLeads = [];
  for (const form of forms) {
    const leads = await getLeadsFromForm(form.id, since.toISOString(), until.toISOString(), form.pageToken);
    for (const lead of leads) {
      allLeads.push(parseLead(lead, form.name, form.pageToken));
    }
  }

  allLeads.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return { leads: allLeads, since: since.toISOString(), until: until.toISOString() };
}

export function parseLead(raw, formName, pageToken) {
  const fields = {};
  for (const f of (raw.field_data || [])) {
    fields[f.name?.toLowerCase()] = f.values?.[0] || "";
  }
  const name =
    fields["full_name"] || fields["שם_מלא"] || fields["name"] || fields["שם"] || "לא ידוע";
  const phone =
    fields["phone_number"] || fields["phone"] || fields["טלפון"] || fields["מספר_טלפון"] || "";
  const email =
    fields["email"] || fields["אימייל"] || fields["דוא\"ל"] || "";
  const preferredTime =
    fields["preferred_time"] ||
    Object.entries(fields).find(([k]) => k.includes("נוח") || k.includes("זמן") || k.includes("שיחה"))?.[1] || "";
  const under45 =
    fields["under_45"] ||
    Object.entries(fields).find(([k]) => k.includes("45") || k.includes("גיל"))?.[1] || "";

  return { id: raw.id, name, phone, email, preferredTime, under45, formName, createdAt: raw.created_time, pageToken };
}

// ============================
// SEND CLASSIFICATION MESSAGE
// ============================

export async function sendLeadClassificationMessage(leads, since, until) {
  const sinceDate = new Date(since).toLocaleDateString("he-IL");
  const untilDate = new Date(until).toLocaleDateString("he-IL");

  if (leads.length === 0) {
    return sendWhatsApp(OWNER_PHONE,
      `📋 *לידים שבועיים — ${sinceDate} עד ${untilDate}*\n\nאין לידים חדשים השבוע.`
    );
  }

  let msg = `📋 *לידים שבועיים — ${sinceDate} עד ${untilDate}*\n`;
  msg += `סה"כ: ${leads.length} לידים\n\n`;

  leads.forEach((lead, i) => {
    const phone = lead.phone ? ` | ${lead.phone}` : "";
    msg += `${i + 1}. *${lead.name}*${phone}\n`;
  });

  msg += `\n━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `*סמן כל ליד:*\n`;
  msg += `✅ *נסגר 1,3* — עסקה סגורה\n`;
  msg += `🔄 *פולואפ 2,5* — עדיין בתהליך\n`;
  msg += `❌ *לא 4,6* — לא רלוונטי\n`;
  msg += `\n📤 *עדכן* — שלח סטטוסים ל-Meta`;

  return sendWhatsApp(OWNER_PHONE, msg);
}

// ============================
// APPLY → META
// ============================

export async function applyLeadClassifications(leads, classifications) {
  const results = { converted: 0, inProgress: 0, notQualified: 0, failed: 0 };

  for (const [idxStr, classification] of Object.entries(classifications)) {
    const lead = leads[parseInt(idxStr)];
    if (!lead) continue;

    const metaStatus = STATUS_MAP[classification];
    if (!metaStatus) continue;

    try {
      await updateLeadStatus(lead.id, metaStatus, lead.pageToken);
      if (metaStatus === "CONVERTED")     results.converted++;
      if (metaStatus === "IN_PROGRESS")   results.inProgress++;
      if (metaStatus === "NOT_QUALIFIED") results.notQualified++;
    } catch {
      results.failed++;
    }
  }

  return results;
}

// ============================
// SUMMARY MESSAGE
// ============================

export function buildLeadUpdateMessage(results) {
  let msg = `✅ *סטטוסים עודכנו ב-Meta!*\n\n`;
  if (results.converted)   msg += `🏆 נסגר: ${results.converted} לידים\n`;
  if (results.inProgress)  msg += `🔄 פולואפ: ${results.inProgress} לידים\n`;
  if (results.notQualified) msg += `❌ לא רלוונטי: ${results.notQualified} לידים\n`;
  if (results.failed)      msg += `⚠️ נכשלו: ${results.failed} לידים\n`;
  msg += `\n_Meta תשתמש בפידבק לאופטימיזציית הקמפיין_`;
  return msg;
}
