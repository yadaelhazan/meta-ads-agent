import { readFileSync, writeFileSync, existsSync } from "fs";

const PENDING_FILE = "./pending_actions.json";
const LEADS_FILE = "./pending_leads.json";

// ============================
// ACTIONS (campaign approvals)
// ============================

export function loadPending() {
  if (!existsSync(PENDING_FILE)) return null;
  try { return JSON.parse(readFileSync(PENDING_FILE, "utf8")); }
  catch { return null; }
}

export function savePending(data) {
  writeFileSync(PENDING_FILE, JSON.stringify(data, null, 2), "utf8");
}

export function clearPending() {
  if (existsSync(PENDING_FILE)) writeFileSync(PENDING_FILE, "{}", "utf8");
}

// ============================
// CONFIG (budget cap etc.)
// ============================

const CONFIG_FILE = "./config.json";

export function loadConfig() {
  if (!existsSync(CONFIG_FILE)) return {};
  try { return JSON.parse(readFileSync(CONFIG_FILE, "utf8")); }
  catch { return {}; }
}

export function saveConfig(data) {
  const current = loadConfig();
  writeFileSync(CONFIG_FILE, JSON.stringify({ ...current, ...data }, null, 2), "utf8");
}

// ============================
// LEADS (weekly classification)
// ============================

export function loadLeads() {
  if (!existsSync(LEADS_FILE)) return null;
  try {
    const content = readFileSync(LEADS_FILE, "utf8");
    if (!content || content === "{}") return null;
    return JSON.parse(content);
  } catch { return null; }
}

export function saveLeads(data) {
  writeFileSync(LEADS_FILE, JSON.stringify(data, null, 2), "utf8");
}

export function clearLeads() {
  if (existsSync(LEADS_FILE)) writeFileSync(LEADS_FILE, "{}", "utf8");
}
