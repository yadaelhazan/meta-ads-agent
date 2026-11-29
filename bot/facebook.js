/**
 * Facebook Marketing API — Read + Write
 * כולל: קריאת נתונים, כיבוי Ad Sets, עדכון תקציב, שכפול קמפיין, יצירת קמפיין, Lead Ads, Custom Audiences
 */

const FB_API = "https://graph.facebook.com/v21.0";
const FB_TIMEOUT = 60_000;
const AD_ACCOUNT = process.env.FB_AD_ACCOUNT_ID;
// רק קמפיינים ששמם מכיל את הטקסט הזה ייכנסו לניתוח (ריק = כל הקמפיינים)
const CAMPAIGN_FILTER = (process.env.CAMPAIGN_NAME_FILTER || "").toLowerCase();

// ============================
// CORE REQUEST
// ============================

async function withRetry(fn, retries = 3, delayMs = 1000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isNetwork = err.name === "TypeError" || err.name === "AbortError" || err.message?.includes("fetch failed");
      const isRateLimit = err.message?.includes("[17]") || err.message?.includes("[4]");
      const retryable = isNetwork || isRateLimit;
      if (!retryable || attempt === retries) throw err;
      const wait = isRateLimit ? 10000 * attempt : delayMs * attempt;
      console.warn(`   ⚠️ ניסיון ${attempt} נכשל (${err.message}) — מנסה שוב בעוד ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

async function fbRequest(method, endpoint, params = {}, body = null) {
  const url = new URL(`${FB_API}/${endpoint}`);
  url.searchParams.set("access_token", process.env.FB_ACCESS_TOKEN);

  if (method === "GET") {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : v);
    }
  }

  const options = {
    method,
    signal: AbortSignal.timeout(FB_TIMEOUT),
    headers: method !== "GET" ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify({ ...body, access_token: process.env.FB_ACCESS_TOKEN }) : null,
  };

  return withRetry(async () => {
    const res = await fetch(url.toString(), { ...options, signal: AbortSignal.timeout(FB_TIMEOUT) });
    const data = await res.json();
    if (data.error) throw new Error(`FB API [${data.error.code}]: ${data.error.message}`);
    return data;
  });
}

async function fbGet(endpoint, params = {}) {
  return fbRequest("GET", endpoint, params);
}

async function fbPost(endpoint, body = {}) {
  return fbRequest("POST", endpoint, {}, body);
}

async function fbGetPaged(endpoint, params = {}) {
  const results = [];
  let data = await fbGet(endpoint, { ...params, limit: 50 });
  results.push(...(data.data || []));
  while (data.paging?.next) {
    try {
      const next = data.paging.next;
      data = await withRetry(() =>
        fetch(next, { signal: AbortSignal.timeout(FB_TIMEOUT) }).then(r => r.json())
      );
      results.push(...(data.data || []));
    } catch { break; }
  }
  return results;
}

// ============================
// READ
// ============================

export async function getActiveCampaign() {
  const campaigns = await fbGetPaged(`${AD_ACCOUNT}/campaigns`, {
    fields: "name,status,effective_status,objective,start_time,id",
    effective_status: "['ACTIVE']",
  });
  return campaigns.find(c => c.name.toLowerCase().includes(CAMPAIGN_FILTER)) || null;
}

export async function getAllCampaigns() {
  const campaigns = await fbGetPaged(`${AD_ACCOUNT}/campaigns`, {
    fields: "name,status,effective_status,objective,start_time,id,daily_budget,lifetime_budget",
    limit: 50,
  });
  return campaigns.filter(c => c.name.toLowerCase().includes(CAMPAIGN_FILTER));
}

export async function getAdsets(campaignId) {
  return fbGetPaged(`${campaignId}/adsets`, {
    fields: "name,status,daily_budget,bid_strategy,optimization_goal,destination_type,id,targeting,start_time",
  });
}

export async function getAdsetInsights(adsetId, days = 14) {
  const since = fmtDate(daysAgo(days));
  const until = fmtDate(new Date());
  const data = await fbGet(`${adsetId}/insights`, {
    fields: "spend,impressions,reach,frequency,ctr,cpc,actions",
    time_range: { since, until },
  });
  return data.data?.[0] || null;
}

export async function getDailyTrend(adsetId, days = 7) {
  const since = fmtDate(daysAgo(days));
  const until = fmtDate(new Date());
  const data = await fbGet(`${adsetId}/insights`, {
    fields: "spend,frequency,ctr,actions,date_start",
    time_range: { since, until },
    time_increment: "1",
  });
  return data.data || [];
}

// כל נתוני ה-insights של כל האדסטים בקמפיין — 3 קריאות במקום 3 לכל אדסט.
// במצב development_access המכסה קטנה, וקריאה לכל אדסט בנפרד הובילה לשגיאה [17].
// נשמר במטמון 10 דקות: הנתונים במטא מתעדכנים באיחור ממילא.
const INSIGHTS_CACHE_MS = 10 * 60 * 1000;
const _insightsCache = new Map();

function groupByAdset(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.adset_id)) map.set(row.adset_id, []);
    map.get(row.adset_id).push(row);
  }
  return map;
}

export async function getCampaignAdsetInsights(campaignId, { insightDays = 14, trendDays = 7 } = {}) {
  const key = `${campaignId}:${insightDays}:${trendDays}`;
  const hit = _insightsCache.get(key);
  if (hit && Date.now() - hit.at < INSIGHTS_CACHE_MS) return hit.data;

  const until = fmtDate(new Date());
  const range = (days) => ({ since: fmtDate(daysAgo(days)), until });

  const [totals, trend, demographics] = await Promise.all([
    fbGetPaged(`${campaignId}/insights`, {
      level: "adset",
      fields: "adset_id,spend,impressions,reach,frequency,ctr,cpc,actions",
      time_range: range(insightDays),
    }),
    fbGetPaged(`${campaignId}/insights`, {
      level: "adset",
      fields: "adset_id,spend,frequency,ctr,actions,date_start",
      time_range: range(trendDays),
      time_increment: "1",
    }),
    fbGetPaged(`${campaignId}/insights`, {
      level: "adset",
      fields: "adset_id,spend,actions,impressions",
      time_range: range(insightDays),
      breakdowns: "age,gender",
    }),
  ]);

  const totalsMap = groupByAdset(totals);
  const trendMap = groupByAdset(trend);
  const demoMap = groupByAdset(demographics);
  for (const rows of trendMap.values()) rows.sort((a, b) => a.date_start.localeCompare(b.date_start));

  const data = {
    insights: (adsetId) => totalsMap.get(adsetId)?.[0] || null,
    trend: (adsetId) => trendMap.get(adsetId) || [],
    demographics: (adsetId) => demoMap.get(adsetId) || [],
  };
  _insightsCache.set(key, { at: Date.now(), data });
  return data;
}

export async function getCampaignInsights(campaignId) {
  const data = await fbGet(`${campaignId}/insights`, {
    fields: "spend,impressions,reach,frequency,actions,results,cost_per_result",
    date_preset: "last_30d",
  });
  return data.data?.[0] || null;
}

// ============================
// WRITE — כל פעולה דורשת אישור לפני הקריאה!
// ============================

export async function pauseAdset(adsetId) {
  return fbPost(`${adsetId}`, { status: "PAUSED" });
}

export async function resumeAdset(adsetId) {
  return fbPost(`${adsetId}`, { status: "ACTIVE" });
}

export async function updateAdsetBudget(adsetId, newDailyBudgetIls) {
  const agorot = Math.round(newDailyBudgetIls * 100);
  return fbPost(`${adsetId}`, { daily_budget: agorot });
}

export async function duplicateCampaign(campaignId, newName) {
  return fbPost(`${campaignId}/copies`, {
    deep_copy: true,
    rename_options: {
      rename_suffix: newName || ` - שכפול ${new Date().toLocaleDateString("he-IL")}`,
    },
    status_option: "PAUSED", // starts paused, user activates manually
  });
}

// יצירת קמפיין לידים חדש לפי התבנית (כל ההגדרות מה-.env)
export async function createLeadCampaign(name, hooks = []) {
  // 1. Create campaign
  const campaign = await fbPost(`${AD_ACCOUNT}/campaigns`, {
    name: name || `קמפיין לידים ${new Date().toLocaleDateString("he-IL")}`,
    objective: "OUTCOME_LEADS",
    status: "PAUSED", // always start paused until user activates
    special_ad_categories: [],
  });

  const campaignId = campaign.id;

  // 2. Create ad sets for each hook
  const defaultHooks = hooks.length > 0 ? hooks
    : (process.env.DEFAULT_HOOKS || "Hook 1,Hook 2").split(",").map(s => s.trim()).filter(Boolean);

  const adsetIds = [];
  for (const hook of defaultHooks) {
    const adset = await createAdsetFromTemplate(campaignId, hook);
    adsetIds.push(adset.id);
  }

  return { campaignId, adsetIds, name };
}

async function createAdsetFromTemplate(campaignId, hookName) {
  return fbPost(`${AD_ACCOUNT}/adsets`, {
    campaign_id: campaignId,
    name: hookName,
    status: "PAUSED",
    optimization_goal: "LEAD_GENERATION",
    billing_event: "IMPRESSIONS",
    bid_strategy: "LOWEST_COST_WITHOUT_CAP",
    destination_type: "ON_AD",
    daily_budget: Math.round(Number(process.env.NEW_ADSET_DAILY_BUDGET || 30) * 100), // במטבע החשבון, באגורות/סנטים
    targeting: {
      age_min: Number(process.env.TARGET_AGE_MIN || 23),
      age_max: Number(process.env.TARGET_AGE_MAX || 40),
      geo_locations: {
        countries: (process.env.TARGET_COUNTRIES || "IL").split(",").map(s => s.trim()),
        location_types: ["home", "recent"],
      },
      // החרגות אזורים (אופציונלי): JSON בפורמט של Meta, למשל {"cities":[{"key":"123"}]}
      ...(process.env.TARGET_EXCLUDED_GEO ? { excluded_geo_locations: JSON.parse(process.env.TARGET_EXCLUDED_GEO) } : {}),
    },
  });
}

// ============================
// LEAD ADS API
// ============================

export async function getAdsetDemographicInsights(adsetId, days = 14) {
  const since = fmtDate(daysAgo(days));
  const until = fmtDate(new Date());
  const data = await fbGet(`${adsetId}/insights`, {
    fields: "spend,actions,impressions",
    time_range: { since, until },
    breakdowns: "age,gender",
  });
  return data.data || [];
}

export async function narrowAdsetAudience(adsetId, gender, ageMin, ageMax) {
  const adset = await fbGet(adsetId, { fields: "targeting" });
  const src = adset.targeting || {};

  // Meta returns read-only computed fields — only send known-writable fields
  const WRITABLE = ["age_min", "age_max", "genders", "geo_locations", "excluded_geo_locations",
    "locales", "publisher_platforms", "facebook_positions", "instagram_positions",
    "flexible_spec", "exclusions", "interests", "behaviors"];
  const targeting = Object.fromEntries(
    Object.entries(src).filter(([k]) => WRITABLE.includes(k))
  );

  if (gender && gender !== "unknown") targeting.genders = [gender === "male" ? 1 : 2];
  if (ageMin) targeting.age_min = ageMin;
  if (ageMax) targeting.age_max = ageMax;
  return fbPost(adsetId, { targeting });
}

// שינוי גיל בלבד — קורא את כל ה-targeting הקיים ושומר אותו (Advantage+, החרגות
// גאוגרפיות, מגדר, brand-safety), משנה רק age_min/age_max. age_range הוא שדה מחושב
// שמוחזר לקריאה בלבד — מסירים אותו כדי ש-Meta יגזור אותו מחדש מהגיל החדש.
export async function updateAdsetAge(adsetId, ageMin, ageMax) {
  const adset = await fbGet(adsetId, { fields: "targeting" });
  const targeting = { ...(adset.targeting || {}) };
  // שדות מחושבים / שהוסרו ע"י Meta — אסור לשלוח אותם חזרה בכתיבה
  delete targeting.age_range;
  delete targeting.targeting_optimization;
  if (ageMin) targeting.age_min = ageMin;
  if (ageMax) targeting.age_max = ageMax;
  return fbPost(adsetId, { targeting });
}

export async function getLeadById(leadId) {
  return fbGet(leadId, { fields: "id,created_time,field_data,form_id,ad_id,adgroup_id" });
}

export async function getLeadForms() {
  // Lead forms live on Pages, not on the ad account — use page access tokens
  const pagesUrl = new URL(`${FB_API}/me/accounts`);
  pagesUrl.searchParams.set("fields", "id,name,access_token");
  pagesUrl.searchParams.set("access_token", process.env.FB_ACCESS_TOKEN);
  pagesUrl.searchParams.set("limit", "50");
  const pagesRes = await fetch(pagesUrl.toString(), { signal: AbortSignal.timeout(FB_TIMEOUT) });
  const pagesData = await pagesRes.json();
  if (pagesData.error) throw new Error(`FB API [${pagesData.error.code}]: ${pagesData.error.message}`);

  const allForms = [];
  for (const page of (pagesData.data || [])) {
    const formsUrl = new URL(`${FB_API}/${page.id}/leadgen_forms`);
    formsUrl.searchParams.set("fields", "id,name,status,leads_count,created_time");
    formsUrl.searchParams.set("access_token", page.access_token);
    formsUrl.searchParams.set("limit", "50");
    const formsRes = await fetch(formsUrl.toString(), { signal: AbortSignal.timeout(FB_TIMEOUT) });
    const formsData = await formsRes.json();
    if (!formsData.error && formsData.data?.length) {
      allForms.push(...formsData.data.map(f => ({ ...f, pageToken: page.access_token })));
    }
  }
  return allForms;
}

export async function getLeadsFromForm(formId, sinceISO, untilISO, pageToken) {
  const sinceTs = Math.floor(new Date(sinceISO).getTime() / 1000);
  const untilTs = Math.floor(new Date(untilISO).getTime() / 1000);
  const token = pageToken || process.env.FB_ACCESS_TOKEN;

  const results = [];
  let currentUrl = (() => {
    const u = new URL(`${FB_API}/${formId}/leads`);
    u.searchParams.set("fields", "id,created_time,field_data");
    u.searchParams.set("access_token", token);
    u.searchParams.set("limit", "50");
    return u.toString();
  })();

  while (currentUrl) {
    const res = await fetch(currentUrl, { signal: AbortSignal.timeout(FB_TIMEOUT) });
    const data = await res.json();
    if (data.error) break;
    for (const lead of (data.data || [])) {
      const ts = Math.floor(new Date(lead.created_time).getTime() / 1000);
      if (ts >= sinceTs && ts <= untilTs) results.push(lead);
    }
    currentUrl = data.paging?.next || null;
  }
  return results;
}

// ============================
// LEAD QUALITY FEEDBACK
// ============================

// Status values: CONVERTED | IN_PROGRESS | NOT_QUALIFIED
export async function updateLeadStatus(leadId, status, pageToken) {
  const token = pageToken || process.env.FB_ACCESS_TOKEN;
  const url = new URL(`${FB_API}/${leadId}`);
  const res = await fetch(url.toString(), {
    method: "POST",
    signal: AbortSignal.timeout(FB_TIMEOUT),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      field_data: [{ name: "lead_status", values: [status] }],
      access_token: token,
    }),
  });
  const data = await res.json();
  if (data.error) throw new Error(`FB API [${data.error.code}]: ${data.error.message}`);
  return data;
}

// ============================
// AD CREATIVES — קריאה ועדכון קופי
// ============================

export async function getAdsInAdset(adsetId) {
  return fbGetPaged(`${adsetId}/ads`, {
    fields: "id,name,status,creative{id,name,body,title,object_story_spec,thumbnail_url,video_id,effective_object_story_id}",
  });
}

export async function getAdCreative(creativeId) {
  return fbGet(creativeId, {
    fields: "id,name,body,title,object_story_spec,thumbnail_url,video_id,call_to_action_type",
  });
}

export async function getVideoDetails(videoId) {
  return fbGet(videoId, {
    fields: "id,title,description,thumbnails,source,length",
  });
}

export async function getAdThumbnail(adId) {
  const data = await fbGet(`${adId}/previews`, {
    ad_format: "DESKTOP_FEED_STANDARD",
  });
  return data.data?.[0]?.body || null;
}

export async function updateAdCopy(adId, { primaryText, headline, description } = {}) {
  if (!adId || typeof adId !== "string") throw new Error("adId must be a non-empty string");
  if (primaryText !== undefined && typeof primaryText !== "string") throw new Error("primaryText must be a string");
  if (headline !== undefined && typeof headline !== "string") throw new Error("headline must be a string");
  if (description !== undefined && typeof description !== "string") throw new Error("description must be a string");

  const adData = await fbGet(adId, { fields: "creative{id,name,object_story_spec}" });
  const existingCreative = adData.creative;
  if (!existingCreative?.object_story_spec) throw new Error(`Ad ${adId} has no editable creative`);

  const storySpec = existingCreative.object_story_spec;
  let updatedSpec;

  if (storySpec.video_data) {
    const vd = storySpec.video_data;
    updatedSpec = {
      page_id: storySpec.page_id,
      instagram_user_id: storySpec.instagram_user_id,
      video_data: {
        video_id: vd.video_id,
        image_hash: vd.image_hash,
        call_to_action: vd.call_to_action,
        message: primaryText !== undefined ? primaryText : vd.message,
        title: headline !== undefined ? headline : vd.title,
        ...(description !== undefined && { link_description: description }),
      },
    };
  } else if (storySpec.link_data) {
    const ld = storySpec.link_data;
    updatedSpec = {
      page_id: storySpec.page_id,
      instagram_user_id: storySpec.instagram_user_id,
      link_data: {
        ...ld,
        image_url: undefined,
        message: primaryText !== undefined ? primaryText : ld.message,
        name: headline !== undefined ? headline : ld.name,
        ...(description !== undefined && { description }),
      },
    };
  } else {
    throw new Error(`Ad ${adId} uses an unsupported creative type`);
  }

  // Meta requires a new creative — cannot patch a live creative's object_story_spec
  const suffix = new Date().toISOString().slice(0, 10);
  const newCreative = await fbPost(`${AD_ACCOUNT}/adcreatives`, {
    name: `${existingCreative.name}-updated-${suffix}`,
    object_story_spec: updatedSpec,
  });

  await fbPost(adId, { creative: { creative_id: newCreative.id } });
  return { success: true, newCreativeId: newCreative.id };
}

export async function getActiveCampaignsWithCopy() {
  const campaigns = await getAllCampaigns();
  const results = [];

  for (const campaign of campaigns) {
    if (campaign.effective_status !== "ACTIVE") continue;
    let adsets;
    try { adsets = await getAdsets(campaign.id); } catch { continue; }

    for (const adset of adsets) {
      if (adset.status !== "ACTIVE") continue;
      let ads;
      try { ads = await getAdsInAdset(adset.id); } catch { continue; }

      for (const ad of ads) {
        if (ad.status !== "ACTIVE") continue;
        const creative = ad.creative || {};
        const spec = creative.object_story_spec || {};
        results.push({
          campaignName: campaign.name,
          adsetName: adset.name,
          adId: ad.id,
          adName: ad.name,
          primaryText: creative.body || spec.link_data?.message || spec.video_data?.message || "",
          headline: creative.title || spec.link_data?.name || spec.video_data?.title || "",
          thumbnailUrl: creative.thumbnail_url || null,
          videoId: creative.video_id || spec.video_data?.video_id || null,
          creativeId: creative.id || null,
        });
      }
    }
  }
  return results;
}

// ============================
// HELPERS
// ============================

function fmtDate(d) {
  return d.toISOString().split("T")[0];
}

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

// ============================
// BUDGET — קריאת תקציב יומי של מודעות פעילות + שינוי (CBO/ABO)
// ============================

// מחזיר כל מודעה פעילה עם התקציב היומי שמנהל אותה.
// ב-ABO התקציב יושב על ה-adset; ב-CBO הוא יושב על הקמפיין.
export async function getActiveAdsWithBudget() {
  const campaigns = await getAllCampaigns();
  const results = [];

  for (const campaign of campaigns) {
    if (campaign.effective_status !== "ACTIVE") continue;
    const campaignAgorot = campaign.daily_budget ? Number(campaign.daily_budget) : null;

    let adsets;
    // rate-limit חייב להתפוצץ החוצה — אחרת נחזיר "אין מודעות" מזויף. שגיאה נקודתית אחרת: דלג.
    try { adsets = await getAdsets(campaign.id); }
    catch (e) { if (isRateLimit(e)) throw e; else continue; }

    for (const adset of adsets) {
      if (adset.status !== "ACTIVE") continue;
      const adsetAgorot = adset.daily_budget ? Number(adset.daily_budget) : null;

      let ads;
      try { ads = await getAdsInAdset(adset.id); }
      catch (e) { if (isRateLimit(e)) throw e; else continue; }
      const activeAds = ads.filter(ad => ad.status === "ACTIVE");

      for (const ad of activeAds) {
        const budgetLevel = campaignAgorot ? "campaign" : "adset";
        const agorot = campaignAgorot != null ? campaignAgorot : adsetAgorot;
        results.push({
          campaignName: campaign.name,
          campaignId: campaign.id,
          adsetName: adset.name,
          adsetId: adset.id,
          adId: ad.id,
          adName: ad.name,
          budgetLevel,                                  // "campaign" (CBO) | "adset" (ABO)
          dailyBudgetIls: agorot != null ? agorot / 100 : null,
          sharesAdset: activeAds.length > 1,            // האם התקציב משותף למודעות נוספות
        });
      }
    }
  }
  return results;
}

// זיהוי חסימת קצב של Meta (codes 4/17/32/613) — כדי להבדיל בין "נחסמנו" ל"אין מודעות".
function isRateLimit(err) {
  return /limit reached|rate limit|too many|reduce the amount|\[(?:4|17|32|613)\]/i.test((err && err.message) || "");
}

// שינוי תקציב יומי ברמת הקמפיין (למקרה CBO). ב-ABO השתמש ב-updateAdsetBudget.
export async function updateCampaignBudget(campaignId, newDailyBudgetIls) {
  const agorot = Math.round(newDailyBudgetIls * 100);
  return fbPost(`${campaignId}`, { daily_budget: agorot });
}
