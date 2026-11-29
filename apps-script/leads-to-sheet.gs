/**
 * לידים מ-Meta Lead Ads → Google Sheets + מייל + התראת וואטסאפ דרך הבוט.
 *
 * כל ההגדרות נשמרות ב"מאפייני הסקריפט" ולא בקוד
 * (Project Settings ← Script Properties). ראו apps-script/README.md.
 */
const CFG = PropertiesService.getScriptProperties().getProperties();
const SHEET_NAME = CFG.SHEET_NAME || "Sheet1";
const VERIFY_TOKEN = CFG.VERIFY_TOKEN;
const FACEBOOK_ACCESS_TOKEN = CFG.FB_ACCESS_TOKEN;
const NOTIFY_EMAIL = CFG.NOTIFY_EMAIL;
const FORM_ID = CFG.FORM_ID;
const PAGE_ID = CFG.PAGE_ID;
const BOT_ALERT_URL = String(CFG.BOT_URL || "").replace(/\/+$/, "") + "/lead-alert";
const BOT_SECRET = CFG.BOT_SECRET;

function doGet(e) {
  if (e.parameter["hub.mode"] === "subscribe" &&
      e.parameter["hub.verify_token"] === VERIFY_TOKEN) {
    return ContentService.createTextOutput(e.parameter["hub.challenge"]);
  }
  return ContentService.createTextOutput("Verification failed");
}

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    Logger.log("doPost received: " + JSON.stringify(data));
    if (data.entry && data.entry[0].changes) {
      const change = data.entry[0].changes[0].value;
      const leadId = change.leadgen_id;
      Logger.log("Lead ID: " + leadId);
      const leadDetails = getLeadDetails(leadId);
      if (leadDetails) {
        saveLeadToSheet(leadDetails);
        sendEmailNotification(leadDetails);
        markLeadProcessed(leadId);
        notifyWhatsApp(leadId);
      } else {
        Logger.log("getLeadDetails returned null for: " + leadId);
      }
    }
    return ContentService.createTextOutput("Success").setMimeType(ContentService.MimeType.TEXT);
  } catch (error) {
    Logger.log("Error in doPost: " + error);
    return ContentService.createTextOutput("Error").setMimeType(ContentService.MimeType.TEXT);
  }
}

// Polling — runs every 5 min via time-based trigger
function checkNewLeads() {
  keepBotAwake();
  const props = PropertiesService.getScriptProperties();
  const lastCheck = props.getProperty('LAST_CHECK_TIME') || new Date(Date.now() - 3600000).toISOString();
  const processedIds = new Set((props.getProperty('PROCESSED_IDS') || '').split(',').filter(Boolean));

  const url = 'https://graph.facebook.com/v21.0/' + FORM_ID +
    '/leads?fields=id,created_time,field_data,ad_name,adset_name,campaign_name&limit=20&access_token=' + FACEBOOK_ACCESS_TOKEN;
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const json = JSON.parse(response.getContentText());

  if (json.error) {
    Logger.log('FB API Error: ' + json.error.message);
    return;
  }

  const now = new Date().toISOString();
  const newLeads = (json.data || []).filter(function(l) {
    return l.created_time > lastCheck && !processedIds.has(l.id) && !isTestLead(l);
  }).reverse();

  Logger.log('checkNewLeads: ' + newLeads.length + ' new leads found');

  for (var i = 0; i < newLeads.length; i++) {
    var lead = newLeads[i];
    var details = parseLeadFromRaw(lead);
    if (details.name) {
      saveLeadToSheet(details);
      sendEmailNotification(details);
      Logger.log('Processed: ' + details.name);
      notifyWhatsApp(lead.id);
    }
    processedIds.add(lead.id);
  }

  props.setProperty('LAST_CHECK_TIME', now);
  props.setProperty('PROCESSED_IDS', Array.from(processedIds).slice(-200).join(','));
}

function markLeadProcessed(leadId) {
  var props = PropertiesService.getScriptProperties();
  var ids = (props.getProperty('PROCESSED_IDS') || '').split(',').filter(Boolean);
  ids.push(leadId);
  props.setProperty('PROCESSED_IDS', ids.slice(-200).join(','));
}

function isTestLead(lead) {
  return (lead.field_data || []).some(function(f) {
    return (f.values || []).some(function(v) {
      return String(v).includes('dummy data') || String(v).includes('test lead');
    });
  });
}

function parseLeadFromRaw(lead) {
  var fields = {};
  (lead.field_data || []).forEach(function(field) { fields[field.name] = field.values[0]; });
  var standardKeys = {"full_name":1,"full name":1,"name":1,"email":1,"phone_number":1,"phone number":1,"phone":1};
  var customFields = Object.keys(fields).filter(function(k) { return !standardKeys[k]; });
  return {
    name: fields["full_name"] || fields["full name"] || fields["name"] || "",
    phone: fields["phone_number"] || fields["phone number"] || fields["phone"] || "",
    email: fields["email"] || "",
    screening: customFields.length > 0 ? fields[customFields[0]] : "",
    package: customFields.length > 1 ? fields[customFields[1]] : "",
    ad_name: lead.ad_name || "",
    adset_name: lead.adset_name || "",
    campaign_name: lead.campaign_name || "",
  };
}

function getLeadDetails(leadId) {
  const url = "https://graph.facebook.com/v21.0/" + leadId +
    "?fields=field_data,ad_name,adset_name,campaign_name,created_time&access_token=" + FACEBOOK_ACCESS_TOKEN;
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const responseText = response.getContentText();
  Logger.log("Facebook API response: " + responseText);
  const json = JSON.parse(responseText);
  if (json.error) { Logger.log("API Error: " + JSON.stringify(json.error)); return null; }
  if (!json.field_data) { Logger.log("No field_data"); return null; }
  const fields = {};
  (json.field_data || []).forEach(function(field) { fields[field.name] = field.values[0]; });
  const standardKeys = {"full_name":1,"full name":1,"name":1,"email":1,"phone_number":1,"phone number":1,"phone":1};
  const customFields = Object.keys(fields).filter(function(k) { return !standardKeys[k]; });
  return {
    name: fields["full_name"] || fields["full name"] || fields["name"] || "",
    phone: fields["phone_number"] || fields["phone number"] || fields["phone"] || "",
    email: fields["email"] || "",
    screening: customFields.length > 0 ? fields[customFields[0]] : "",
    package: customFields.length > 1 ? fields[customFields[1]] : "",
    ad_name: json.ad_name || "",
    adset_name: json.adset_name || "",
    campaign_name: json.campaign_name || "",
  };
}

function saveLeadToSheet(details) {
  const ss = SpreadsheetApp.openById(CFG.SHEET_ID);
  const sheet = ss.getSheetByName(SHEET_NAME);
  sheet.appendRow([
    details.name, details.phone, details.email, details.screening,
    details.adset_name || details.ad_name, new Date(), "", "חדש", details.package, ""
  ]);
}

function sendEmailNotification(details) {
  const subject = "🔥 ליד חדש: " + details.name + " | " + (details.adset_name || details.ad_name || "לא ידוע");
  const body = "ליד חדש נכנס!\n\nשם: " + details.name + "\nטלפון: " + details.phone +
    "\nאימייל: " + details.email + "\nשאלת סינון: " + details.screening +
    "\nאיזה תכנית: " + details.package + "\n\nקמפיין: " + details.campaign_name +
    "\nסדרת מודעות: " + details.adset_name + "\nמודעה: " + details.ad_name +
    "\n\nזמן: " + new Date().toLocaleString("he-IL");
  MailApp.sendEmail(NOTIFY_EMAIL, subject, body);
}

function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'checkNewLeads') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkNewLeads').timeBased().everyMinutes(5).create();
  Logger.log('Trigger created: checkNewLeads every 5 minutes');
}

function initializeTracking() {
  var props = PropertiesService.getScriptProperties();
  props.setProperty('LAST_CHECK_TIME', new Date().toISOString());
  props.deleteProperty('PROCESSED_IDS');
  Logger.log('Tracking initialized. LAST_CHECK_TIME = now');
}

function testEmail() {
  const details = { name:"בדיקה", phone:"050-0000000", email:"test@test.com",
    screening:"בדיקה", package:"פאונדרס", ad_name:"מודעת בדיקה", adset_name:"סט בדיקה", campaign_name:"קמפיין בדיקה" };
  sendEmailNotification(details);
  Logger.log("Email sent to: " + NOTIFY_EMAIL);
}

function testAPI() {
  var url = "https://graph.facebook.com/v21.0/" + PAGE_ID + "/leadgen_forms?access_token=" + FACEBOOK_ACCESS_TOKEN;
  var response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  var text = response.getContentText();
  Logger.log("leadgen_forms: " + text);
  var json = JSON.parse(text);
  if (json.error) { Logger.log("TOKEN INVALID: " + json.error.message); }
  else { Logger.log("TOKEN VALID! " + (json.data ? json.data.length : 0) + " forms"); }
}

// ============================================================
// התראת וואטסאפ - מעביר את מזהה הליד לבוט, שמושך פרטים ושולח.
// נקרא תמיד *אחרי* הכתיבה לשיטס והמייל, ולעולם לא זורק:
// כישלון כאן לא יפגע בשיטס ולא במייל.
// ============================================================
function notifyWhatsApp(leadId) {
  try {
    if (!leadId) return;
    UrlFetchApp.fetch(BOT_ALERT_URL + "?secret=" + encodeURIComponent(BOT_SECRET), {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({
        leadgen_id: leadId,
        page_id: PAGE_ID,
        form_id: FORM_ID
      }),
      muteHttpExceptions: true
    });
    Logger.log("notifyWhatsApp sent for: " + leadId);
  } catch (err) {
    Logger.log("notifyWhatsApp failed (ignored): " + err);
  }
}


// ============================================================
// השכמת הבוט - שרת Render בחבילה החינמית נרדם אחרי 15 דקות בלי פעילות,
// והתעוררות לוקחת כמעט דקה. בזמן הזה התראת וואטסאפ על ליד הולכת לאיבוד.
// נקרא בתחילת checkNewLeads (כל 5 דקות) ולכן הבוט תמיד ער.
// לעולם לא זורק: כישלון כאן לא יפגע בשיטס ובמייל.
// ============================================================
function keepBotAwake() {
  try {
    UrlFetchApp.fetch(BOT_ALERT_URL.replace("/lead-alert", "/health"), { muteHttpExceptions: true });
  } catch (err) {
    Logger.log("keepBotAwake failed (ignored): " + err);
  }
}
