/**
 * Ads Optimization Agent
 * =============================
 * מנתח קמפיינים, שולח המלצות ל-WhatsApp לאישורך.
 * ללא אישורך — אין שום פעולה ב-Ads Manager.
 *
 * הפעלה: node agent.js
 */

import * as dotenv from "dotenv";
import { writeFileSync } from "fs";
import {
  getActiveCampaign,
  getAdsets,
  getCampaignAdsetInsights,
} from "./facebook.js";
import {
  sendWhatsApp,
  buildReportMessage,
  buildNoCampaignMessage,
} from "./whatsapp.js";
import { savePending, loadConfig } from "./store.js";

dotenv.config();

const OWNER_PHONE = process.env.OWNER_PHONE;
const BRAND = process.env.BRAND_NAME || "Ads Agent";

// ============================
// THRESHOLDS (נלמד מהיסטוריה)
// ============================

const T = {
  fatigueWarnFreq: 2.0,
  fatigueCritFreq: 2.5,
  winnerCplRatio: 0.85,
  loserCplRatio: 1.5,
  minSpend: 150,
  scaleBudget: 1.3,
  historicalAvgCpl: Number(process.env.BENCHMARK_CPL || 60), // CPL היסטורי של החשבון שלך
  targetCpl: Number(process.env.TARGET_CPL || 65),
  zeroLeadsKill: 200,
};

// ============================
// ANALYSIS
// ============================

function extractLeads(actions = []) {
  return parseInt(actions.find(a => a.action_type === "lead")?.value || "0");
}

function calcCpl(spend, leads) {
  spend = parseFloat(spend || 0);
  leads = parseInt(leads || 0);
  return leads ? Math.round((spend / leads) * 100) / 100 : null;
}

function detectFatigue(insights, trend = []) {
  if (!insights) return { level: "unknown", signals: [], frequency: 0, cpl: null, ctr: 0, leads: 0, spend: 0 };

  const freq = parseFloat(insights.frequency || 0);
  const ctr = parseFloat(insights.ctr || 0);
  const spend = parseFloat(insights.spend || 0);
  const leads = extractLeads(insights.actions);
  const cpl = calcCpl(spend, leads);
  const signals = [];
  let level = "healthy";

  if (freq >= T.fatigueCritFreq) {
    signals.push(`תדירות קריטית: ${freq.toFixed(2)}`);
    level = "critical";
  } else if (freq >= T.fatigueWarnFreq) {
    signals.push(`תדירות גבוהה: ${freq.toFixed(2)}`);
    level = "warning";
  }

  if (cpl && cpl > T.historicalAvgCpl * 1.3) {
    signals.push(`CPL גבוה: ₪${cpl}`);
    if (level === "healthy") level = "warning";
  }

  if (ctr < 0.8 && spend > 100) {
    signals.push(`CTR נמוך: ${ctr.toFixed(2)}%`);
    if (level === "healthy") level = "warning";
  }

  if (trend.length >= 3) {
    const cpls = trend.slice(-3).map(d => calcCpl(d.spend, extractLeads(d.actions))).filter(Boolean);
    if (cpls.length >= 2 && cpls.at(-1) > cpls[0] * 1.3) {
      signals.push(`CPL עולה: ₪${Math.round(cpls[0])} → ₪${Math.round(cpls.at(-1))}`);
      if (level === "healthy") level = "warning";
    }
  }

  return { level, signals, frequency: freq, cpl, ctr, leads, spend };
}

function classifyAdset({ spend, leads, cpl }, avgCpl) {
  if (spend < T.minSpend) return "testing";
  if (cpl === null) return spend >= T.zeroLeadsKill ? "loser" : "testing";
  if (cpl <= avgCpl * T.winnerCplRatio) return "winner";
  if (cpl <= avgCpl * 1.1) return "average";
  if (cpl <= avgCpl * T.loserCplRatio) return "underperformer";
  return "loser";
}

async function analyzeCampaign(campaign) {
  const adsets = await getAdsets(campaign.id);
  console.log(`   ${adsets.length} Ad Sets`);

  const bundle = await getCampaignAdsetInsights(campaign.id, { insightDays: 14, trendDays: 7 });

  const results = [];
  for (const adset of adsets) {
    const insights = bundle.insights(adset.id);
    const trend = bundle.trend(adset.id);
    const demographics = bundle.demographics(adset.id);
    results.push({
      id: adset.id,
      name: adset.name,
      status: adset.status,
      budgetIls: Math.round(parseFloat(adset.daily_budget || 0) / 100),
      fatigue: detectFatigue(insights, trend),
      demographics,
    });
  }

  // CPL של הקמפיין = סך ההוצאה / סך הלידים, כמו ב-Ads Manager.
  // (ממוצע של CPL-ים לפי ad set מתעלם מכסף שהוצא על ad sets בלי לידים ומוריד את הרף באופן מלאכותי.)
  const totalSpend = results.reduce((s, r) => s + r.fatigue.spend, 0);
  const totalLeads = results.reduce((s, r) => s + r.fatigue.leads, 0);
  const avgCpl = totalLeads
    ? Math.round(totalSpend / totalLeads * 100) / 100
    : T.historicalAvgCpl;

  for (const r of results) {
    r.classification = classifyAdset(r.fatigue, avgCpl);
  }

  return { campaign, adsets: results, avgCpl, date: new Date().toLocaleString("he-IL") };
}

// ============================
// BUILD ACTIONS LIST
// ============================

function buildActionsList(analysis, dailyBudgetCap) {
  const actions = [];
  const { adsets, avgCpl } = analysis;

  // Budget cap tracking — projected[id] = budget after all proposed changes
  const projected = {};
  for (const r of adsets) projected[r.id] = r.status === "ACTIVE" ? r.budgetIls : 0;
  const cap = dailyBudgetCap || Infinity;

  function projectedTotal() {
    return Object.values(projected).reduce((a, b) => a + b, 0);
  }
  function capBudget(adsetId, desired) {
    const others = projectedTotal() - (projected[adsetId] || 0);
    const allowed = Math.max(projected[adsetId] || 0, cap - others);
    return Math.min(desired, allowed);
  }

  const activeWinners = adsets.filter(r => r.classification === "winner" && r.status === "ACTIVE");
  const activeLosers  = adsets.filter(r => r.classification === "loser"  && r.status === "ACTIVE");

  // 1. העברת תקציב: מפסיד → מנצח (מזווג)
  const usedInTransfer = new Set();
  for (const loser of activeLosers) {
    const winner = activeWinners
      .filter(w => !usedInTransfer.has(w.id))
      .sort((a, b) => (a.fatigue.cpl || 9999) - (b.fatigue.cpl || 9999))[0];

    if (winner) {
      usedInTransfer.add(winner.id);
      projected[loser.id] = 0; // pausing loser frees budget
      const desired = winner.budgetIls + loser.budgetIls;
      const newBudget = capBudget(winner.id, desired);
      projected[winner.id] = newBudget;
      const extraLeads = (newBudget - winner.budgetIls) / (winner.fatigue.cpl || 1);
      const leadsStr = extraLeads >= 0.5 ? `צפי +${extraLeads.toFixed(1)} לידים/יום` : `חיסכון ₪${loser.budgetIls}/יום`;
      const cappedNote = newBudget < desired ? ` (מוגבל לתקציב יומי ₪${cap})` : "";
      actions.push({
        type: "transfer_budget",
        fromAdsetId: loser.id,
        toAdsetId: winner.id,
        newBudgetIls: newBudget,
        title: `העבר תקציב: "${loser.name}" → "${winner.name}"`,
        detail: `כבה "${loser.name}" (CPL ₪${loser.fatigue.cpl || "∞"}) | "${winner.name}": ₪${winner.budgetIls} → ₪${newBudget}/יום${cappedNote} | ${leadsStr}`,
        emoji: "💸",
        urgency: "high",
      });
    } else {
      actions.push({
        type: "pause_adset",
        adsetId: loser.id,
        title: `כבה "${loser.name}"`,
        detail: `CPL ₪${loser.fatigue.cpl || "∞"} | הוצאה ₪${Math.round(loser.fatigue.spend)} | חסכון ₪${loser.budgetIls}/יום`,
        emoji: "❌",
        urgency: "high",
      });
    }
  }

  // 2. הגדל תקציב מנצחים שלא קיבלו העברה
  for (const winner of activeWinners) {
    if (usedInTransfer.has(winner.id)) continue;
    const desired = Math.round(winner.budgetIls * T.scaleBudget);
    const newBudget = capBudget(winner.id, desired);
    projected[winner.id] = newBudget;
    if (newBudget <= winner.budgetIls) continue; // cap didn't allow any increase
    const cappedNote = newBudget < desired && dailyBudgetCap ? ` (מוגבל לתקציב יומי ₪${dailyBudgetCap})` : "";
    actions.push({
      type: "scale_budget",
      adsetId: winner.id,
      newBudgetIls: newBudget,
      title: `הגדל תקציב "${winner.name}"`,
      detail: `₪${winner.budgetIls} → ₪${newBudget}/יום (+${Math.round((newBudget/winner.budgetIls-1)*100)}%)${cappedNote} | CPL ₪${winner.fatigue.cpl} vs ממוצע ₪${avgCpl}`,
      emoji: "📈",
      urgency: "medium",
    });
  }

  // 3. צמצם תקציב אדסטים בינוניים (הפחתה — תמיד בגבולות התקציב)
  for (const r of adsets) {
    if (r.classification !== "underperformer" || r.status !== "ACTIVE") continue;
    const newBudget = Math.max(20, Math.round(r.budgetIls * 0.5));
    if (newBudget >= r.budgetIls) continue;
    projected[r.id] = newBudget;
    actions.push({
      type: "scale_budget",
      adsetId: r.id,
      newBudgetIls: newBudget,
      title: `צמצם תקציב "${r.name}"`,
      detail: `₪${r.budgetIls} → ₪${newBudget}/יום (-50%) | CPL ₪${r.fatigue.cpl} (${Math.round(r.fatigue.cpl / avgCpl * 100)}% מהממוצע)`,
      emoji: "📉",
      urgency: "medium",
    });
  }

  // 4. עייפות קריטית → שכפל קמפיין
  for (const r of adsets) {
    if (r.fatigue.level !== "critical" || r.status !== "ACTIVE") continue;
    if (actions.find(a => a.type === "duplicate_campaign")) break;
    actions.push({
      type: "duplicate_campaign",
      campaignId: analysis.campaign.id,
      newName: `${BRAND} - שכפול ${new Date().toLocaleDateString("he-IL")}`,
      title: `שכפל קמפיין (איפוס learning)`,
      detail: `תדירות ${r.fatigue.frequency.toFixed(2)} — קהל רווי | הקמפיין החדש יופעל ב-PAUSED לאישורך`,
      emoji: "🔄",
      urgency: "high",
    });
    break;
  }

  // 5. דיוק קהל לפי דמוגרפיה
  for (const r of adsets) {
    if (r.status !== "ACTIVE" || !r.demographics?.length) continue;
    const suggestion = buildAudienceSuggestion(r, avgCpl);
    if (suggestion) actions.push(suggestion);
  }

  const urgencyOrder = { high: 0, medium: 1, low: 2 };
  return actions.sort((a, b) => (urgencyOrder[a.urgency] ?? 1) - (urgencyOrder[b.urgency] ?? 1));
}

function buildAudienceSuggestion(adset, avgCpl) {
  const genderHe = { male: "גברים", female: "נשים" };
  const segments = adset.demographics
    .map(d => {
      const leads = parseInt(d.actions?.find(a => a.action_type === "lead")?.value || "0");
      const spend = parseFloat(d.spend || 0);
      return { age: d.age, gender: d.gender, leads, spend, cpl: leads > 0 ? Math.round(spend / leads) : null };
    })
    .filter(s => s.leads >= 3 && s.spend >= 50 && s.cpl !== null);

  if (segments.length < 2) return null;

  const best  = [...segments].sort((a, b) => a.cpl - b.cpl)[0];
  const worst = [...segments].sort((a, b) => b.cpl - a.cpl)[0];
  if (worst.cpl < best.cpl * 1.5) return null; // הפרש לא מספיק משמעותי

  const bestLabel  = `${genderHe[best.gender]  || best.gender}  ${best.age}`;
  const worstLabel = `${genderHe[worst.gender] || worst.gender} ${worst.age}`;
  const [ageMin, ageMax] = best.age.split("-").map(Number);

  return {
    type: "narrow_audience",
    adsetId: adset.id,
    targetGender: best.gender,
    targetAgeMin: ageMin || 21,
    targetAgeMax: ageMax || 40,
    title: `דייק קהל "${adset.name}"`,
    detail: `${bestLabel}: CPL ₪${best.cpl} | ${worstLabel}: CPL ₪${worst.cpl} | הסר הסגמנט החלש`,
    emoji: "🎯",
    urgency: "medium",
  };
}

// ============================
// MAIN
// ============================

export async function runAnalysis() {
  console.log("\n🤖 Ads Optimization Agent");
  console.log(`📅 ${new Date().toLocaleString("he-IL")}\n`);

  if (!process.env.FB_ACCESS_TOKEN) {
    throw new Error("FB_ACCESS_TOKEN חסר ב-.env");
  }
  if (!OWNER_PHONE) {
    throw new Error("OWNER_PHONE חסר ב-.env");
  }

  // 1. מצא קמפיין פעיל
  console.log("🔍 מחפש קמפיין פעיל...");
  const campaign = await getActiveCampaign();

  // אין קמפיין פעיל
  if (!campaign) {
    console.log("⚠️ אין קמפיין פעיל — שולח הודעה");
    const msg = buildNoCampaignMessage();
    await sendWhatsApp(OWNER_PHONE, msg);
    savePending({
      actions: [{ type: "create_campaign", name: `${BRAND} ${new Date().toLocaleDateString("he-IL")}`, hooks: [] }],
      fullAnalysis: null,
      timestamp: new Date().toISOString(),
    });
    return;
  }

  console.log(`✅ ${campaign.name}`);

  // 2. נתח
  console.log("📊 מנתח Ad Sets...");
  const analysis = await analyzeCampaign(campaign);
  console.log(`   CPL ממוצע: ₪${analysis.avgCpl}`);

  // 3. בנה רשימת פעולות
  const config = loadConfig();
  const actions = buildActionsList(analysis, config.dailyBudget || null);
  console.log(`   פעולות מוצעות: ${actions.length}`);

  // 4. שמור פעולות ממתינות
  savePending({ actions, fullAnalysis: analysis, timestamp: new Date().toISOString() });

  // 5. שלח WhatsApp
  console.log("📱 שולח ל-WhatsApp...");
  const msg = buildReportMessage(analysis, actions);
  await sendWhatsApp(OWNER_PHONE, msg);

  console.log("✅ הודעה נשלחה! ממתין לאישורך ב-WhatsApp.\n");

  return analysis;
}

// הפעלה ישירה
if (process.argv[1].endsWith("agent.js")) {
  runAnalysis().catch(err => {
    console.error("❌ שגיאה:", err.message);
    process.exit(1);
  });
}
