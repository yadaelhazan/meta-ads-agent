/**
 * Webhook Server — WhatsApp chatbot + action approvals
 * הפעלה: node webhook.js
 */

process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT:", err.message, err.stack);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  console.error("UNHANDLED:", err?.message || err);
  process.exit(1);
});

import { createServer } from "http";
import { sendWhatsApp, buildActionConfirmation, buildDetailedReport } from "./whatsapp.js";
import { loadPending, savePending, clearPending, loadLeads, saveLeads, clearLeads, loadConfig, saveConfig } from "./store.js";
import {
  pauseAdset, updateAdsetBudget, duplicateCampaign,
  createLeadCampaign, resumeAdset, narrowAdsetAudience,
  getActiveAdsWithBudget,
} from "./facebook.js";
import * as dotenv from "dotenv";

dotenv.config();

const PORT = process.env.PORT || 3000;
const WA_VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN;
const OWNER_PHONE = process.env.OWNER_PHONE;

// מניעת עיבוד כפול של אותה הודעת WhatsApp
const processedMessages = new Set();
function isDuplicate(msgId) {
  if (!msgId || processedMessages.has(msgId)) return true;
  processedMessages.add(msgId);
  if (processedMessages.size > 200) {
    const first = processedMessages.values().next().value;
    processedMessages.delete(first);
  }
  return false;
}

// ============================
// COMMAND PARSER
// ============================

function parseCommand(text) {
  const t = text.trim().toLowerCase();

  if (["לא", "no", "ביטול", "cancel"].some(w => t === w))
    return { type: "reject" };

  if (["כן הכל", "yes all", "הכל", "all"].some(w => t === w))
    return { type: "approve_all" };

  if (["כן"].some(w => t === w) && !text.match(/\d/))
    return { type: "approve_all" };

  if (["פרטים", "details", "מפורט", "detail"].some(w => t.includes(w)))
    return { type: "details" };

  if (["ניתוח", "נתח", "analyze", "run", "הרץ", "בדוק",
       "אופטימיזציה", "optimize", "שפר", "שיפור", "סרוק", "סריקה", "scan",
       "המלצות", "תמליץ", "בדיקה"].some(w => t.includes(w)))
    return { type: "run_analysis" };

  if (["מצב", "סטטוס", "status", "מה קורה", "מה המצב"].some(w => t.includes(w)))
    return { type: "status" };

  if (["מודעות", "מה רץ", "רשימת מודעות", "כמה אני מוציא", "ads"].some(w => t.includes(w)))
    return { type: "list_ads" };

  if (["צור קמפיין", "create campaign", "קמפיין חדש"].some(w => t.includes(w)))
    return { type: "create_campaign" };

  if (["עזרה", "help", "פקודות", "commands", "?", "מה אפשר"].some(w => t.includes(w)))
    return { type: "help" };

  const budgetMatch = t.match(/^(?:תקציב(?:\s+יומי)?|budget)\s+(\d+)$/);
  if (budgetMatch) return { type: "set_budget", amount: parseInt(budgetMatch[1]) };

  if (["לידים", "leads", "סיכום לידים", "לידים שבועיים"].some(w => t.includes(w)))
    return { type: "fetch_leads" };

  if (["עדכן", "עדכן קהלים", "update audiences", "שמור קהלים"].some(w => t.includes(w)))
    return { type: "update_audiences" };

  // Lead classification: "נסגר 1,3" / "פולואפ 2" / "לא 4,6"
  const classifyPatterns = [
    { re: /^נסגר\s+([\d,\s]+)$/, classification: "נסגר" },
    { re: /^פולואפ\s+([\d,\s]+)$/, classification: "פולואפ" },
    { re: /^(?:לא\s+רלוונטי|לא)\s+([\d,\s]+)$/, classification: "לא רלוונטי" },
  ];
  for (const { re, classification } of classifyPatterns) {
    const m = t.match(re);
    if (m) {
      const indices = m[1].match(/\d+/g).map(n => parseInt(n) - 1);
      return { type: "classify_leads", classification, indices };
    }
  }

  const numbers = t.match(/\d+/g);
  if (numbers && (t.includes("כן") || t.match(/^\d[\d,\s]+$/)))
    return { type: "approve_specific", indices: numbers.map(n => parseInt(n) - 1) };

  return { type: "unknown", text };
}

// ============================
// EXECUTE ACTIONS
// ============================

async function executeActions(approvedIndices, pending) {
  const actions = pending.actions;
  const toExecute = approvedIndices === "all"
    ? actions
    : actions.filter((_, i) => approvedIndices.includes(i));

  const executed = [], failed = [];

  for (const action of toExecute) {
    try {
      await executeAction(action);
      executed.push(action.title);
      console.log(`✅ בוצע: ${action.title}`);
    } catch (err) {
      failed.push(`${action.title} (${err.message})`);
      console.error(`❌ נכשל: ${action.title}`, err.message);
    }
  }

  const skipped = actions
    .filter((a, i) => approvedIndices !== "all" && !approvedIndices.includes(i))
    .map(a => a.title);

  return { executed, failed, skipped };
}

async function executeAction(action) {
  switch (action.type) {
    case "pause_adset":        return pauseAdset(action.adsetId);
    case "scale_budget":       return updateAdsetBudget(action.adsetId, action.newBudgetIls);
    case "duplicate_campaign": return duplicateCampaign(action.campaignId, action.newName);
    case "create_campaign":    return createLeadCampaign(action.name, action.hooks);
    case "resume_adset":       return resumeAdset(action.adsetId);
    case "transfer_budget":
      await pauseAdset(action.fromAdsetId);
      return updateAdsetBudget(action.toAdsetId, action.newBudgetIls);
    case "narrow_audience":
      return narrowAdsetAudience(action.adsetId, action.targetGender, action.targetAgeMin, action.targetAgeMax);
    default: throw new Error(`פעולה לא מוכרת: ${action.type}`);
  }
}

// ============================
// HANDLE MESSAGE
// ============================

async function handleIncomingMessage(from, text) {
  const normalizedFrom = from.replace(/\D/g, "");
  const normalizedOwner = OWNER_PHONE.replace(/\D/g, "");

  if (normalizedFrom !== normalizedOwner) {
    console.log(`⚠️ הודעה ממספר לא מורשה: ${from}`);
    return;
  }

  console.log(`📩 "${text}"`);
  const cmd = parseCommand(text);
  const pending = loadPending();
  const hasPending = pending?.actions?.length > 0;

  // --- עזרה ---
  if (cmd.type === "help" || cmd.type === "unknown") {
    await sendWhatsApp(OWNER_PHONE,
      `🤖 *Ads Agent — פקודות*\n\n` +
      `📊 *ניתוח* — הרץ ניתוח עכשיו\n` +
      `📺 *מודעות* — מה רץ עכשיו + תקציב יומי\n` +
      `📋 *מצב* — מה ממתין לאישור\n` +
      `🔍 *פרטים* — ניתוח מפורט\n` +
      `✅ *כן הכל* — אשר את כל הפעולות\n` +
      `✅ *כן 1,3* — אשר פעולות ספציפיות\n` +
      `❌ *לא* — בטל הכל\n` +
      `🆕 *צור קמפיין* — צור קמפיין חדש\n\n` +
      `👥 *לידים* — רשימת לידים שבועית\n` +
      `   *נסגר 1,3* | *פולואפ 2* | *לא 4* — סווג\n` +
      `   *עדכן* — שלח סטטוסים ל-Meta\n\n` +
      `💰 *תקציב 120* — הגדר תקציב יומי מקסימלי\n` +
      `💰 *תקציב 0* — בטל מגבלת תקציב`
    );
    return;
  }

  // --- הגדר תקציב יומי ---
  if (cmd.type === "set_budget") {
    if (cmd.amount === 0) {
      saveConfig({ dailyBudget: null });
      await sendWhatsApp(OWNER_PHONE, "✅ מגבלת תקציב יומי בוטלה.");
    } else {
      saveConfig({ dailyBudget: cmd.amount });
      await sendWhatsApp(OWNER_PHONE,
        `✅ תקציב יומי הוגדר: ₪${cmd.amount}\n` +
        `הסוכן לא יציע שינויים שיעקפו סכום זה.\n` +
        `שלח *תקציב 0* לביטול המגבלה.`
      );
    }
    return;
  }

  // --- הרץ ניתוח ---
  if (cmd.type === "run_analysis") {
    await sendWhatsApp(OWNER_PHONE, "⏳ מנתח קמפיין... אחזור בעוד רגע.");
    try {
      const { runAnalysis } = await import("./agent.js");
      await runAnalysis();
    } catch (err) {
      await sendWhatsApp(OWNER_PHONE, `❌ שגיאה בניתוח: ${err.message}`);
    }
    return;
  }

  // --- מצב ---
  if (cmd.type === "status") {
    if (!hasPending) {
      await sendWhatsApp(OWNER_PHONE, "✅ אין פעולות ממתינות.\nשלח *ניתוח* להרצת ניתוח חדש.");
      return;
    }
    const list = pending.actions.map((a, i) => `${i + 1}️⃣ ${a.emoji} ${a.title}`).join("\n");
    const ts = new Date(pending.timestamp).toLocaleString("he-IL");
    await sendWhatsApp(OWNER_PHONE, `📋 *פעולות ממתינות (${ts}):*\n\n${list}\n\nשלח *כן הכל* / *כן 1,3* / *לא*`);
    return;
  }

  // --- פרטים ---
  if (cmd.type === "details") {
    if (pending?.fullAnalysis) {
      await sendWhatsApp(OWNER_PHONE, buildDetailedReport(pending.fullAnalysis));
    } else {
      await sendWhatsApp(OWNER_PHONE, "אין ניתוח שמור. שלח *ניתוח* להרצה.");
    }
    return;
  }

  // --- מודעות פעילות + תקציב יומי (קריאה בלבד) ---
  if (cmd.type === "list_ads") {
    try {
      const ads = await getActiveAdsWithBudget();
      if (!ads.length) {
        await sendWhatsApp(OWNER_PHONE, "לא נמצאו מודעות פעילות כרגע.");
        return;
      }
      const lines = ads.map((a, i) =>
        `${i + 1}. ${a.adName} — ₪${a.dailyBudgetIls}/יום${a.sharesAdset ? " *" : ""}`
      ).join("\n");
      const total = ads.reduce((s, a) => s + (a.dailyBudgetIls || 0), 0);
      let msg = `📊 *מודעות פעילות*\n${ads[0].campaignName}\n` +
        `━━━━━━━━━━━━━━\n${lines}\n━━━━━━━━━━━━━━\n` +
        `💰 *סה"כ:* ₪${total}/יום`;
      if (ads.some(a => a.sharesAdset))
        msg += `\n\n_* התקציב משותף עם מודעות נוספות באותו ad set._`;
      await sendWhatsApp(OWNER_PHONE, msg);
    } catch (err) {
      const rate = /limit reached|rate limit|too many|\[(?:4|17|32|613)\]/i.test(err.message || "");
      await sendWhatsApp(OWNER_PHONE, rate
        ? "⏳ Meta חוסם כרגע (יותר מדי בקשות). נסה שוב בעוד דקה."
        : `❌ שגיאה בשליפת מודעות: ${err.message}`);
    }
    return;
  }

  // --- צור קמפיין ---
  if (cmd.type === "create_campaign") {
    await sendWhatsApp(OWNER_PHONE, "⏳ יוצר קמפיין...");
    try {
      await createLeadCampaign();
      clearPending();
      await sendWhatsApp(OWNER_PHONE, "✅ קמפיין חדש נוצר!\nפתח Ads Manager להפעלה.");
    } catch (err) {
      await sendWhatsApp(OWNER_PHONE, `❌ שגיאה: ${err.message}`);
    }
    return;
  }

  // --- לידים שבועיים ---
  if (cmd.type === "fetch_leads") {
    await sendWhatsApp(OWNER_PHONE, "⏳ מביא לידים מהשבוע האחרון...");
    try {
      const { fetchWeeklyLeads, sendLeadClassificationMessage } = await import("./leads.js");
      const { leads, since, until } = await fetchWeeklyLeads();
      saveLeads({ leads, since, until, classifications: {}, timestamp: new Date().toISOString() });
      await sendLeadClassificationMessage(leads, since, until);
    } catch (err) {
      await sendWhatsApp(OWNER_PHONE, `❌ שגיאה בטעינת לידים: ${err.message}`);
    }
    return;
  }

  // --- סיווג ליד ---
  if (cmd.type === "classify_leads") {
    const pendingLeads = loadLeads();
    if (!pendingLeads?.leads?.length) {
      await sendWhatsApp(OWNER_PHONE, "אין לידים פתוחים. שלח *לידים* לטעינה.");
      return;
    }
    const updated = { ...pendingLeads, classifications: { ...pendingLeads.classifications } };
    for (const idx of cmd.indices) {
      if (idx >= 0 && idx < pendingLeads.leads.length) {
        updated.classifications[String(idx)] = cmd.classification;
      }
    }
    saveLeads(updated);
    const classified = Object.keys(updated.classifications).length;
    const total = pendingLeads.leads.length;
    await sendWhatsApp(OWNER_PHONE,
      `✅ ${cmd.indices.length} לידים → *${cmd.classification}*\n` +
      `סה"כ סווגו: ${classified}/${total}\n` +
      `שלח *עדכן* לשליחה ל-Meta`
    );
    return;
  }

  // --- עדכן סטטוסים ב-Meta ---
  if (cmd.type === "update_audiences") {
    const pendingLeads = loadLeads();
    if (!pendingLeads?.leads?.length) {
      await sendWhatsApp(OWNER_PHONE, "אין לידים לעדכון. שלח *לידים* לטעינה.");
      return;
    }
    if (!Object.keys(pendingLeads.classifications || {}).length) {
      await sendWhatsApp(OWNER_PHONE, "לא סיווגת אף ליד עדיין.");
      return;
    }
    await sendWhatsApp(OWNER_PHONE, "⏳ מעדכן סטטוסים ב-Meta...");
    try {
      const { applyLeadClassifications, buildLeadUpdateMessage } = await import("./leads.js");
      const results = await applyLeadClassifications(pendingLeads.leads, pendingLeads.classifications);
      clearLeads();
      await sendWhatsApp(OWNER_PHONE, buildLeadUpdateMessage(results));
    } catch (err) {
      await sendWhatsApp(OWNER_PHONE, `❌ שגיאה בעדכון: ${err.message}`);
    }
    return;
  }

  // --- ביטול ---
  if (cmd.type === "reject") {
    clearPending();
    await sendWhatsApp(OWNER_PHONE, "❌ בוטל — לא בוצעו שינויים.");
    return;
  }

  // --- אישור ---
  if (!hasPending) {
    await sendWhatsApp(OWNER_PHONE, "אין פעולות ממתינות.\nשלח *ניתוח* להרצת ניתוח חדש.");
    return;
  }

  const indices = cmd.type === "approve_all" ? "all" : cmd.indices;
  const { executed, failed, skipped } = await executeActions(indices, pending);
  clearPending();
  await sendWhatsApp(OWNER_PHONE, buildActionConfirmation(executed, [...skipped, ...failed]));
}

// ============================
// HTTP SERVER
// ============================

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === "GET" && url.pathname === "/webhook") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    const modeOk = mode?.trim() === "subscribe";
    const tokenOk = token?.trim() === WA_VERIFY_TOKEN?.trim();
    console.log(`Verify: mode=${modeOk}, token=${tokenOk}`);
    if (modeOk && tokenOk) {
      console.log("✅ Webhook מאומת");
      res.writeHead(200); res.end(challenge);
    } else {
      res.writeHead(403); res.end("Forbidden");
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/webhook") {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", async () => {
      try {
        const data = JSON.parse(body);

        // --- ליד חדש מ-Meta Lead Ads (אירוע leadgen) ---
        // מטא שולחת object:"page" עם field:"leadgen" ברגע שליד נכנס.
        // עונים 200 מיד ומעבדים אחר כך, כדי שמטא לא תסמן timeout ותנסה שוב.
        const change = data.entry?.[0]?.changes?.[0];
        if (data.object === "page" && change?.field === "leadgen") {
          const leadgenId = change.value?.leadgen_id;
          res.writeHead(200); res.end("OK");
          if (leadgenId && !isDuplicate(`lead:${leadgenId}`)) {
            try {
              const { handleLeadgenEvent } = await import("./lead-alert.js");
              await handleLeadgenEvent(change.value);
            } catch (e) {
              console.error("Lead alert import/run failed:", e?.message || e);
            }
          }
          return;
        }

        // --- הודעת וואטסאפ נכנסת (הזרימה הקיימת) ---
        const entry = change?.value;
        const message = entry?.messages?.[0];
        if (message?.type === "text" && !isDuplicate(message.id)) {
          await handleIncomingMessage(message.from, message.text.body);
        }
        res.writeHead(200); res.end("OK");
      } catch (err) {
        console.error("Webhook error:", err.message);
        res.writeHead(500); res.end("Error");
      }
    });
    return;
  }

  // ============================
  // POST /lead-alert  — התראת ליד מגוגל אפס סקריפט
  // ============================
  // סקריפט הגוגל מקבל את אירוע ה-leadgen ממטא (הוא היעד הרשום),
  // כותב לשיטס ולמייל, ואז מעביר לכאן רק את מזהה הליד.
  // הבוט מושך את הפרטים ושולח וואטסאפ. גוף: {leadgen_id, page_id, form_id}
  if (req.method === "POST" && url.pathname === "/lead-alert") {
    if (url.searchParams.get("secret") !== process.env.CRON_SECRET) {
      res.writeHead(403); res.end("Forbidden");
      return;
    }
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", async () => {
      // עונים 200 מיד — הסקריפט לא ממתין לנו ולא ייתקע
      res.writeHead(200); res.end("OK");
      try {
        const p = JSON.parse(body || "{}");
        const leadgenId = p.leadgen_id;
        if (leadgenId && !isDuplicate(`lead:${leadgenId}`)) {
          const { handleLeadgenEvent } = await import("./lead-alert.js");
          await handleLeadgenEvent(p);
        }
      } catch (e) {
        console.error("Lead alert (POST) failed:", e?.message || e);
      }
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", time: new Date().toISOString() }));
    return;
  }

  // ניתוח שבועי אוטומטי — מופעל ע"י cron-job.org כל יום ראשון 10:00
  if (req.method === "GET" && url.pathname === "/cron") {
    const secret = url.searchParams.get("secret");
    if (secret !== process.env.CRON_SECRET) {
      res.writeHead(403); res.end("Forbidden");
      return;
    }
    res.writeHead(200); res.end("OK");
    // מריץ בנפרד כדי לא לעכב את התגובה
    (async () => {
      try {
        console.log("⏰ ניתוח שבועי אוטומטי מופעל");
        const { runAnalysis } = await import("./agent.js");
        await runAnalysis();
      } catch (err) {
        console.error("Cron error:", err.message);
        await sendWhatsApp(OWNER_PHONE, `❌ שגיאה בניתוח שבועי: ${err.message}`).catch(() => {});
      }
    })();
    return;
  }

  res.writeHead(404); res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`🚀 Webhook server פועל על פורט ${PORT}`);
  console.log(`🔑 VERIFY_TOKEN: "${WA_VERIFY_TOKEN}"`);
  console.log(`   פקודות: ניתוח | מודעות | מצב | פרטים | כן הכל | כן 1,3 | לא | עזרה`);
});

export { savePending };
