"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isStopRequested = isStopRequested;
exports.resetStopFlag = resetStopFlag;
exports.broadcastLog = broadcastLog;
require("dotenv/config");
const express_1 = __importDefault(require("express"));
const kinnser_billing_automation_1 = require("./kinnser-billing-automation");
const waystar_processor_1 = require("./waystar-processor");
const waystar_config_1 = require("./waystar-config");
const office_config_1 = require("./office-config");
const insurance_helper_1 = require("./insurance-helper");
const fs_1 = require("fs");
const path_1 = require("path");
const app = (0, express_1.default)();
const PORT = process.env.PORT || 8080;
// Global safety net: keep the long-running server alive if a stray async error occurs
// (e.g. a dangling Playwright promise rejecting after the browser is closed mid-run).
// Without these, an unhandled rejection can terminate the process, which pm2 then restarts,
// killing an in-progress scheduled chain. We log and continue instead of crashing.
process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    console.error(`⚠️  [unhandledRejection] ${msg}`);
});
process.on('uncaughtException', (err) => {
    console.error(`⚠️  [uncaughtException] ${err && err.stack ? err.stack : err}`);
});
// Load insurance data
const insuranceHelper = new insurance_helper_1.InsuranceHelper("Insurance Instructions.xlsx");
// Set up log broadcasting
(0, kinnser_billing_automation_1.setLogBroadcaster)(broadcastLog);
// Set up stop check function
(0, kinnser_billing_automation_1.setStopCheckFunction)(isStopRequested);
app.use(express_1.default.json());
app.use(express_1.default.static("public"));
// Store SSE clients
const sseClients = [];
// Stop flag
let stopRequested = false;
// Function to check if stop is requested
function isStopRequested() {
    return stopRequested;
}
// Function to reset stop flag
function resetStopFlag() {
    stopRequested = false;
}
// Function to broadcast logs to all connected clients
function broadcastLog(message) {
    const timestamp = new Date().toISOString();
    const logMessage = `data: ${JSON.stringify({ timestamp, message })}\n\n`;
    sseClients.forEach(client => {
        try {
            client.write(logMessage);
        }
        catch (error) {
            // Client disconnected, will be removed on next broadcast
        }
    });
}
// SSE endpoint for live logs
app.get("/api/logs/stream", (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // Add this client to the list
    sseClients.push(res);
    // Send initial connection message
    res.write(`data: ${JSON.stringify({ timestamp: new Date().toISOString(), message: '✓ Connected to live log stream' })}\n\n`);
    // Remove client on disconnect
    req.on('close', () => {
        const index = sseClients.indexOf(res);
        if (index !== -1) {
            sseClients.splice(index, 1);
        }
    });
});
// ---------------------------------------------------------------------------
// Kinnser two-factor authentication: the login waits here for the authenticator code,
// which a user types into the box on the Billing page (POST /api/kinnser-2fa).
//   KINNSER_2FA_TIMEOUT_MIN  minutes to wait for the code (default 10)
//   KINNSER_2FA_NOTIFY       who is emailed when a code is needed (default SMTP_USER)
//   PUBLIC_URL               link used in that email
// The code is never logged or stored.
// ---------------------------------------------------------------------------
const KINNSER_2FA_TIMEOUT_MS = (() => { const m = parseInt(process.env.KINNSER_2FA_TIMEOUT_MIN, 10); return (Number.isInteger(m) && m > 0 ? m : 10) * 60 * 1000; })();
let twoFactor = { pending: false };
let twoFactorTimeoutOverrideMs = null; // the scheduler waits longer than a manual run
// ---------------------------------------------------------------------------
// Read the WellSky sign-in code from a mailbox (Microsoft 365, via Microsoft Graph).
// Kinnser emails the code to the Kinnser user; a mail rule forwards it to KINNSER_OTP_MAILBOX
// ("FW: Your WellSky sign-in code" — "Your WellSky two-step verification code is: 704727").
// Needs an Azure app registration with Mail.Read (application) limited to that mailbox:
//   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, KINNSER_OTP_MAILBOX
// Optional: KINNSER_OTP_SUBJECT (default "WellSky sign-in code"),
//           KINNSER_OTP_MAILBOX_WAIT_MIN (default 5), KINNSER_OTP_POLL_SEC (default 10).
// Off unless all four required settings are present. The code box on the website still works.
// ---------------------------------------------------------------------------
const usedOtpMessageIds = new Set();
function otpMailboxConfigured() {
    return !!(process.env.MS_TENANT_ID && process.env.MS_CLIENT_ID && process.env.MS_CLIENT_SECRET && process.env.KINNSER_OTP_MAILBOX);
}
async function graphAccessToken() {
    const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(process.env.MS_TENANT_ID)}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: process.env.MS_CLIENT_ID, client_secret: process.env.MS_CLIENT_SECRET,
            scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials"
        })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`Microsoft sign-in failed: ${j.error_description || j.error || r.status}`);
    return j.access_token;
}
function extractWellSkyCode(text) {
    const plain = String(text || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
    const m = plain.match(/two-step verification code is:?\s*([0-9]{6})\b/i);
    return m ? m[1] : null;
}
// Newest unused WellSky code received after sinceMs, or null.
async function findWellSkyCodeInMailbox(sinceMs) {
    const token = await graphAccessToken();
    const since = new Date(sinceMs).toISOString();
    const url = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(process.env.KINNSER_OTP_MAILBOX)}/messages` +
        `?$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}` +
        `&$orderby=${encodeURIComponent("receivedDateTime desc")}&$top=15&$select=id,subject,receivedDateTime,bodyPreview,body`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Mailbox read failed: ${(j.error && (j.error.code + " " + j.error.message)) || r.status}`);
    const subjectPart = (process.env.KINNSER_OTP_SUBJECT || "WellSky sign-in code").toLowerCase();
    for (const m of (j.value || [])) {
        if (usedOtpMessageIds.has(m.id)) continue;
        if (!String(m.subject || "").toLowerCase().includes(subjectPart)) continue;
        const code = extractWellSkyCode(m.bodyPreview) || extractWellSkyCode(m.body && m.body.content);
        if (code) return { code, id: m.id, receivedAt: m.receivedDateTime };
    }
    return null;
}
// Poll the mailbox for the code of THIS request; hand it to the login when found.
async function readCodeFromMailbox(requestId, timeoutMs) {
    const waitMs = Math.min(timeoutMs, (parseInt(process.env.KINNSER_OTP_MAILBOX_WAIT_MIN, 10) > 0 ? parseInt(process.env.KINNSER_OTP_MAILBOX_WAIT_MIN, 10) : 5) * 60 * 1000);
    const pollMs = (parseInt(process.env.KINNSER_OTP_POLL_SEC, 10) > 0 ? parseInt(process.env.KINNSER_OTP_POLL_SEC, 10) : 10) * 1000;
    const sinceMs = requestId - 2 * 60 * 1000; // the code is sent when the password is submitted, just before
    const until = Date.now() + waitMs;
    let lastErr = "";
    broadcastLog(`📬 Looking for the WellSky sign-in code in ${process.env.KINNSER_OTP_MAILBOX}...`);
    while (Date.now() < until) {
        if (!twoFactor.pending || twoFactor.requestedAt !== requestId) return; // entered on the website / finished
        try {
            const hit = await findWellSkyCodeInMailbox(sinceMs);
            if (hit && twoFactor.pending && twoFactor.requestedAt === requestId) {
                usedOtpMessageIds.add(hit.id);
                broadcastLog(`📬 WellSky sign-in code read from the mailbox (email received ${hit.receivedAt}) — continuing login`);
                finishTwoFactor(hit.code);
                return;
            }
        }
        catch (e) {
            if (e.message !== lastErr) { lastErr = e.message; console.error(`⚠️  ${e.message}`); broadcastLog(`⚠️  ${e.message}`); }
        }
        await new Promise(r => setTimeout(r, pollMs));
    }
    if (twoFactor.pending && twoFactor.requestedAt === requestId) {
        broadcastLog(`⚠️  No WellSky sign-in code found in the mailbox within ${Math.round(waitMs / 60000)} min — enter it on the Billing page`);
        notifyTwoFactorNeeded(Math.max(0, twoFactor.expiresAt - Date.now()));
    }
}
function finishTwoFactor(code) {
    const resolve = twoFactor.resolve;
    if (twoFactor.timer) clearInterval(twoFactor.timer);
    twoFactor = { pending: false };
    if (resolve) resolve(code);
}
async function notifyTwoFactorNeeded(timeoutMs) {
    const to = process.env.KINNSER_2FA_NOTIFY || process.env.SMTP_USER;
    if (!to) return;
    try {
        const { sendEmail } = require('./email-helper');
        const link = (process.env.PUBLIC_URL || "https://billingfromwellsky.solifetec.com").replace(/\/+$/, "") + "/billing";
        await sendEmail({
            to,
            subject: "🔐 Kinnser needs the verification code",
            body: `The Kinnser billing run is waiting at the two-step verification page.\n\n` +
                `Kinnser has emailed a 6-digit code to the Kinnser user's mailbox.\n` +
                `Open ${link} and enter that code (or a backup code).\n` +
                `It waits ${Math.round((timeoutMs || KINNSER_2FA_TIMEOUT_MS) / 60000)} minutes; after that the run stops.`,
            attachments: []
        });
    }
    catch (e) {
        console.error(`⚠️  Could not send the 2FA notification email: ${e.message}`);
    }
}
(0, kinnser_billing_automation_1.setTwoFactorCodeProvider)((info) => new Promise((resolve) => {
    if (twoFactor.pending) finishTwoFactor(null); // only one Kinnser login runs at a time
    const now = Date.now();
    const timeoutMs = twoFactorTimeoutOverrideMs || KINNSER_2FA_TIMEOUT_MS;
    twoFactor = {
        pending: true, requestedAt: now, expiresAt: now + timeoutMs,
        attempt: (info && info.attempt) || 1,
        error: String((info && info.error) || "").slice(0, 200),
        resolve, timer: null
    };
    twoFactor.timer = setInterval(() => {
        if (!twoFactor.pending) return;
        if (Date.now() >= twoFactor.expiresAt) {
            broadcastLog(`⏱  Kinnser verification code not entered within ${Math.round(timeoutMs / 60000)} min — login stopped`);
            finishTwoFactor(null);
        }
        else if (stopRequested) {
            broadcastLog(`⏹  Stop requested while waiting for the Kinnser authenticator code`);
            finishTwoFactor(null);
        }
    }, 1000);
    broadcastLog(`🔐 KINNSER 2FA: enter the emailed verification code on the Billing page (waiting ${Math.round(timeoutMs / 60000)} min)`);
    // First try: read the code from the mailbox automatically (if set up); email a person
    // only if that is not set up or finds nothing. A rejected code always goes to a person.
    if (twoFactor.attempt === 1) {
        if (otpMailboxConfigured()) readCodeFromMailbox(now, timeoutMs).catch(e => console.error(`⚠️  Mailbox reader: ${e.message}`));
        else notifyTwoFactorNeeded(timeoutMs);
    }
    else if (otpMailboxConfigured()) notifyTwoFactorNeeded(timeoutMs); // the code read from the mailbox was rejected
}));
app.get("/api/kinnser-2fa", (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!twoFactor.pending) return res.json({ pending: false });
    res.json({
        pending: true, requestedAt: twoFactor.requestedAt, attempt: twoFactor.attempt, error: twoFactor.error,
        secondsLeft: Math.max(0, Math.round((twoFactor.expiresAt - Date.now()) / 1000))
    });
});
app.post("/api/kinnser-2fa", (req, res) => {
    const origin = req.headers.origin;
    if (origin) {
        try { if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: "Cross-site request blocked." }); }
        catch (e) { return res.status(403).json({ error: "Bad origin." }); }
    }
    const code = String((req.body && req.body.code) || "").replace(/[\s-]/g, "");
    if (!/^[A-Za-z0-9]{4,20}$/.test(code)) return res.status(400).json({ error: "Enter the 6-digit code Kinnser emailed, or a backup code." });
    if (!twoFactor.pending) return res.status(409).json({ error: "Kinnser is not waiting for a code right now." });
    broadcastLog("🔐 Authenticator code received — continuing Kinnser login");
    finishTwoFactor(code);
    res.json({ ok: true });
});
// "Verify Kinnser login" (website button) and the scheduler's pre-run login: log in once,
// enter the code if asked, and keep the trusted session for the rest of the day.
let kinnserLoginJob = { running: false, lastError: "", lastErrorAt: null };
async function ensureKinnserLogin(startedBy, timeoutMs) {
    if (automationLock.running) throw new Error(`A run is already in progress ("${automationLock.office}")`);
    automationLock = { running: true, office: "kinnser-login", startedAt: Date.now(), startedBy };
    kinnserLoginJob = { running: true, lastError: "", lastErrorAt: null };
    resetStopFlag();
    twoFactorTimeoutOverrideMs = timeoutMs || null;
    console.log(`🔐 Kinnser login check started (${startedBy})`);
    broadcastLog(`🔐 Checking the Kinnser login (${startedBy})...`);
    try {
        const r = await (0, kinnser_billing_automation_1.kinnserLoginCheck)();
        const st = (0, kinnser_billing_automation_1.getKinnserLoginStatus)();
        broadcastLog(`✅ Kinnser login OK${r.codeUsed ? " (verification code accepted)" : " (no code needed)"}` +
            (st.trustedUntil ? ` — device trusted until ${new Date(st.trustedUntil).toISOString()}` : ""));
        kinnserLoginJob = { running: false, lastError: "", lastErrorAt: null };
        return r;
    }
    catch (e) {
        kinnserLoginJob = { running: false, lastError: e.message, lastErrorAt: Date.now() };
        broadcastLog(`❌ Kinnser login failed: ${e.message}`);
        throw e;
    }
    finally {
        twoFactorTimeoutOverrideMs = null;
        automationLock = { running: false, office: null, startedAt: null, startedBy: null };
    }
}
app.get("/api/kinnser-login", (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const st = (0, kinnser_billing_automation_1.getKinnserLoginStatus)();
    let nextRunAt = null;
    try { if (process.env.DISABLE_SCHEDULER !== 'true') nextRunAt = msUntilNextRunIST().next.getTime(); } catch (e) { }
    const runHours = parseFloat(process.env.KINNSER_CHAIN_HOURS) > 0 ? parseFloat(process.env.KINNSER_CHAIN_HOURS) : 4;
    res.json({
        checking: kinnserLoginJob.running,
        waitingForCode: !!twoFactor.pending,
        busy: automationLock.running,
        busyWith: automationLock.running ? automationLock.office : null,
        lastError: kinnserLoginJob.lastError, lastErrorAt: kinnserLoginJob.lastErrorAt,
        lastLoginOkAt: st.lastLoginOkAt || null, lastVerifiedAt: st.lastVerifiedAt || null,
        trustedUntil: st.trustedUntil || null,
        nextRunAt,
        coversNextRun: !!(st.trustedUntil && nextRunAt && st.trustedUntil > nextRunAt + runHours * 3600 * 1000)
    });
});
app.post("/api/kinnser-login", (req, res) => {
    const origin = req.headers.origin;
    if (origin) {
        try { if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: "Cross-site request blocked." }); }
        catch (e) { return res.status(403).json({ error: "Bad origin." }); }
    }
    if (automationLock.running) return res.status(409).json({ error: `A run is in progress ("${automationLock.office}"). Try again when it finishes.` });
    ensureKinnserLogin("website", null).catch(() => { });
    res.json({ started: true });
});
// Health check
app.get("/health", (req, res) => {
    res.json({
        status: "ok",
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        version: "1.0.0"
    });
});
// API endpoint to get insurances for an office
app.get("/api/insurances/:stateCode", (req, res) => {
    try {
        const { stateCode } = req.params;
        const insurances = insuranceHelper.getProcessableInsurancesByLocation(stateCode);
        res.json({ insurances });
    }
    catch (error) {
        console.error("Failed to get insurances:", error);
        res.status(500).json({ error: "Failed to load insurances" });
    }
});
// Billing automation page
app.get("/billing", (req, res) => {
    // Generate office buttons
    const officeButtons = office_config_1.OFFICES.map(office => `
    <div class="office-card">
      <div class="office-header">
        <h3>${office.name}</h3>
        <span class="state-badge">${office.stateCode}</span>
      </div>
      <button class="office-btn" onclick="showInsuranceModal('${office.value}', '${office.name}', '${office.stateCode}')">
        <svg class="btn-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"></path>
        </svg>
        Select Insurances
      </button>
      <button class="waystar-btn" onclick="runWaystar('${office.stateCode}', '${office.name.replace(/'/g, "\\'")}')">
        <svg class="btn-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"></path>
        </svg>
        Waystar: Rejected Claims
      </button>
    </div>
  `).join('\n');
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Kinnser Billing Automation - SOLT Healthcare</title>
      <link rel="preconnect" href="https://fonts.googleapis.com">
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
      <style>
        * {
          margin: 0;
          padding: 0;
          box-sizing: border-box;
        }
        
        body {
          font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          min-height: 100vh;
          padding: 20px;
          color: #333;
        }
        
        .container {
          max-width: 1400px;
          margin: 0 auto;
        }
        
        .header {
          background: white;
          border-radius: 16px;
          padding: 40px;
          margin-bottom: 30px;
          box-shadow: 0 10px 40px rgba(0,0,0,0.1);
        }
        
        .header h1 {
          font-size: 2.5rem;
          font-weight: 700;
          color: #1a202c;
          margin-bottom: 10px;
        }
        
        .header .subtitle {
          font-size: 1.1rem;
          color: #718096;
          font-weight: 500;
        }
        
        .info-box {
          background: #edf2f7;
          border-left: 4px solid #667eea;
          padding: 20px 24px;
          border-radius: 8px;
          margin-top: 24px;
        }
        
        .info-box h3 {
          font-size: 1rem;
          font-weight: 600;
          color: #2d3748;
          margin-bottom: 12px;
          display: flex;
          align-items: center;
          gap: 8px;
        }
        
        .info-box ul {
          list-style: none;
          padding-left: 0;
        }
        
        .info-box li {
          padding: 6px 0;
          color: #4a5568;
          display: flex;
          align-items: start;
          gap: 8px;
        }
        
        .info-box li:before {
          content: "✓";
          color: #667eea;
          font-weight: bold;
          flex-shrink: 0;
        }
        
        .main-content {
          background: white;
          border-radius: 16px;
          padding: 40px;
          box-shadow: 0 10px 40px rgba(0,0,0,0.1);
        }
        
        .section-title {
          font-size: 1.5rem;
          font-weight: 600;
          color: #1a202c;
          margin-bottom: 24px;
          display: flex;
          align-items: center;
          gap: 12px;
        }
        
        .office-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
          gap: 20px;
          margin-bottom: 30px;
        }
        
        .office-card {
          background: #f7fafc;
          border: 2px solid #e2e8f0;
          border-radius: 12px;
          padding: 20px;
          transition: all 0.3s ease;
        }
        
        .office-card:hover {
          border-color: #667eea;
          box-shadow: 0 4px 12px rgba(102, 126, 234, 0.15);
          transform: translateY(-2px);
        }
        
        .office-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 16px;
        }
        
        .office-header h3 {
          font-size: 1.1rem;
          font-weight: 600;
          color: #2d3748;
        }
        
        .state-badge {
          background: #667eea;
          color: white;
          padding: 4px 12px;
          border-radius: 20px;
          font-size: 0.75rem;
          font-weight: 600;
          letter-spacing: 0.5px;
        }
        
        .office-btn {
          width: 100%;
          padding: 12px 20px;
          font-size: 0.95rem;
          font-weight: 600;
          border: none;
          cursor: pointer;
          border-radius: 8px;
          transition: all 0.3s;
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          color: white;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
        }
        
        .office-btn:hover:not(:disabled) {
          transform: translateY(-2px);
          box-shadow: 0 6px 20px rgba(102, 126, 234, 0.4);
        }
        
        .office-btn:disabled {
          background: #cbd5e0;
          cursor: not-allowed;
          transform: none;
        }
        
        .btn-icon {
          width: 20px;
          height: 20px;
        }
        
        .waystar-btn {
          width: 100%;
          margin-top: 10px;
          padding: 10px 20px;
          font-size: 0.9rem;
          font-weight: 600;
          border: 2px solid #319795;
          cursor: pointer;
          border-radius: 8px;
          transition: all 0.3s;
          background: white;
          color: #319795;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
        }
        
        .waystar-btn:hover:not(:disabled) {
          background: #319795;
          color: white;
          transform: translateY(-2px);
          box-shadow: 0 4px 12px rgba(49, 151, 149, 0.3);
        }
        
        .waystar-btn:disabled {
          border-color: #cbd5e0;
          color: #cbd5e0;
          cursor: not-allowed;
          transform: none;
        }
        
        .all-offices-section {
          margin-top: 30px;
          padding-top: 30px;
          border-top: 2px solid #e2e8f0;
        }
        
        .all-offices-btn {
          width: 100%;
          padding: 20px;
          font-size: 1.1rem;
          font-weight: 700;
          border: none;
          cursor: pointer;
          border-radius: 12px;
          transition: all 0.3s;
          background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%);
          color: white;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 12px;
          box-shadow: 0 4px 15px rgba(245, 87, 108, 0.3);
        }
        
        .all-offices-btn:hover:not(:disabled) {
          transform: translateY(-2px);
          box-shadow: 0 8px 25px rgba(245, 87, 108, 0.4);
        }
        
        .all-offices-btn:disabled {
          background: #cbd5e0;
          cursor: not-allowed;
          transform: none;
          box-shadow: none;
        }
        
        .waystar-all-btn {
          width: 100%;
          margin-top: 16px;
          padding: 18px;
          font-size: 1.05rem;
          font-weight: 700;
          border: none;
          cursor: pointer;
          border-radius: 12px;
          transition: all 0.3s;
          background: linear-gradient(135deg, #2c7a7b 0%, #319795 100%);
          color: white;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 12px;
          box-shadow: 0 4px 15px rgba(49, 151, 149, 0.3);
        }
        
        .waystar-all-btn:hover:not(:disabled) {
          transform: translateY(-2px);
          box-shadow: 0 8px 25px rgba(49, 151, 149, 0.4);
        }
        
        .waystar-all-btn:disabled {
          background: #cbd5e0;
          cursor: not-allowed;
          transform: none;
          box-shadow: none;
        }
        
        #results {
          margin-top: 30px;
          padding: 24px;
          border-radius: 12px;
          display: none;
          animation: slideIn 0.3s ease;
        }
        
        @keyframes slideIn {
          from {
            opacity: 0;
            transform: translateY(-10px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        
        #results.loading {
          background: #fff5e6;
          border: 2px solid #ffa726;
        }
        
        #results.success {
          background: #e8f5e9;
          border: 2px solid #66bb6a;
        }
        
        #results.error {
          background: #ffebee;
          border: 2px solid #ef5350;
        }
        
        .result-header {
          display: flex;
          align-items: center;
          gap: 12px;
          margin-bottom: 16px;
          font-size: 1.2rem;
          font-weight: 600;
        }
        
        .result-icon {
          width: 28px;
          height: 28px;
        }
        
        .result-details {
          background: white;
          padding: 16px;
          border-radius: 8px;
          margin-top: 12px;
        }
        
        .result-row {
          display: flex;
          justify-content: space-between;
          padding: 8px 0;
          border-bottom: 1px solid #e2e8f0;
        }
        
        .result-row:last-child {
          border-bottom: none;
        }
        
        .result-label {
          font-weight: 600;
          color: #4a5568;
        }
        
        .result-value {
          color: #2d3748;
        }
        
        .spinner {
          display: inline-block;
          width: 20px;
          height: 20px;
          border: 3px solid rgba(255,255,255,0.3);
          border-radius: 50%;
          border-top-color: white;
          animation: spin 1s ease-in-out infinite;
        }
        
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
        
        details {
          margin-top: 12px;
        }
        
        summary {
          cursor: pointer;
          font-weight: 600;
          color: #667eea;
          padding: 8px;
          border-radius: 4px;
          transition: background 0.2s;
        }
        
        summary:hover {
          background: #edf2f7;
        }
        
        pre {
          background: #f7fafc;
          padding: 12px;
          border-radius: 6px;
          overflow-x: auto;
          margin-top: 8px;
          font-size: 0.85rem;
        }
        
        .footer {
          text-align: center;
          margin-top: 30px;
          padding: 20px;
          color: white;
          font-size: 0.9rem;
        }
        
        @media (max-width: 768px) {
          .header h1 {
            font-size: 1.8rem;
          }
          
          .office-grid {
            grid-template-columns: 1fr;
          }
        }
        
        /* Modal Styles */
        .modal {
          display: none;
          position: fixed;
          z-index: 1000;
          left: 0;
          top: 0;
          width: 100%;
          height: 100%;
          background: rgba(0, 0, 0, 0.5);
          animation: fadeIn 0.3s ease;
        }
        
        .modal.show {
          display: flex;
          align-items: center;
          justify-content: center;
        }
        
        .modal-content {
          background: white;
          border-radius: 16px;
          padding: 32px;
          max-width: 900px;
          width: 90%;
          max-height: 80vh;
          overflow-y: auto;
          box-shadow: 0 20px 60px rgba(0,0,0,0.3);
          animation: slideUp 0.3s ease;
        }
        
        @keyframes fadeIn {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        
        @keyframes slideUp {
          from { 
            opacity: 0;
            transform: translateY(20px);
          }
          to { 
            opacity: 1;
            transform: translateY(0);
          }
        }
        
        .modal-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 24px;
          padding-bottom: 16px;
          border-bottom: 2px solid #e2e8f0;
        }
        
        .modal-header h2 {
          font-size: 1.5rem;
          color: #1a202c;
        }
        
        .close-btn {
          background: none;
          border: none;
          font-size: 28px;
          color: #718096;
          cursor: pointer;
          padding: 0;
          width: 32px;
          height: 32px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 4px;
          transition: all 0.2s;
        }
        
        .close-btn:hover {
          background: #f7fafc;
          color: #1a202c;
        }
        
        .insurance-list {
          margin: 20px 0;
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
          gap: 8px;
        }
        
        .insurance-item {
          display: flex;
          align-items: center;
          padding: 12px;
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          transition: all 0.2s;
        }
        
        .insurance-item:hover {
          background: #f7fafc;
          border-color: #cbd5e0;
        }
        
        .insurance-item input[type="checkbox"] {
          width: 20px;
          height: 20px;
          margin-right: 12px;
          cursor: pointer;
        }
        
        .insurance-item label {
          cursor: pointer;
          flex: 1;
          font-size: 0.95rem;
          color: #2d3748;
        }
        
        .select-all-section {
          margin-bottom: 16px;
          padding: 12px;
          background: #edf2f7;
          border-radius: 8px;
        }
        
        .select-all-section label {
          display: flex;
          align-items: center;
          cursor: pointer;
          font-weight: 600;
          color: #2d3748;
        }
        
        .select-all-section input[type="checkbox"] {
          width: 20px;
          height: 20px;
          margin-right: 12px;
          cursor: pointer;
        }
        
        .modal-actions {
          display: flex;
          gap: 12px;
          margin-top: 24px;
          padding-top: 20px;
          border-top: 2px solid #e2e8f0;
        }
        
        .modal-btn {
          flex: 1;
          padding: 14px 24px;
          font-size: 1rem;
          font-weight: 600;
          border: none;
          border-radius: 8px;
          cursor: pointer;
          transition: all 0.3s;
        }
        
        .modal-btn-primary {
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          color: white;
        }
        
        .modal-btn-primary:hover:not(:disabled) {
          transform: translateY(-2px);
          box-shadow: 0 6px 20px rgba(102, 126, 234, 0.4);
        }
        
        .modal-btn-primary:disabled {
          background: #cbd5e0;
          cursor: not-allowed;
        }
        
        /* Stop Button Styles */
        .stop-btn {
          margin-top: 20px;
          padding: 12px 24px;
          font-size: 1rem;
          font-weight: 600;
          border: 2px solid #ef5350;
          background: white;
          color: #ef5350;
          cursor: pointer;
          border-radius: 8px;
          transition: all 0.3s;
          display: flex;
          align-items: center;
          justify-content: center;
          width: 100%;
        }
        
        .stop-btn:hover:not(:disabled) {
          background: #ef5350;
          color: white;
          transform: translateY(-2px);
          box-shadow: 0 4px 12px rgba(239, 83, 80, 0.3);
        }
        
        .stop-btn:disabled {
          background: #f5f5f5;
          border-color: #cbd5e0;
          color: #cbd5e0;
          cursor: not-allowed;
          transform: none;
        }
        
        .modal-btn-secondary {
          background: #e2e8f0;
          color: #2d3748;
        }
        
        .modal-btn-secondary:hover {
          background: #cbd5e0;
        }
        
        .loading-spinner {
          text-align: center;
          padding: 20px;
          color: #718096;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <div style="display: flex; align-items: center; gap: 20px; margin-bottom: 20px;">
            <img src="/SOLT-LOGO-WITHOUT-TEXT.svg" alt="SOLT Healthcare" style="height: 60px; width: auto;">
            <div style="flex: 1;">
              <h1 style="margin: 0; display: flex; align-items: center; gap: 12px;">
                <img src="/WS_HomeHealthHospice_Stacked.svg" alt="WellSky Kinnser" style="height: 40px; width: auto;">
                <span>Kinnser Billing Automation</span>
              </h1>
              <p class="subtitle" style="margin: 8px 0 0 0;">SOLT Healthcare - Automated Claims Processing</p>
            </div>
          </div>
          
          <div class="info-box">
            <h3>
              <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
              </svg>
              How It Works
            </h3>
            <ul>
              <li>Select an office to process billing records for that location</li>
              <li>The system validates insurance and authorization data automatically</li>
              <li>Valid records are selected and saved to Excel for review</li>
              <li>Results are emailed to configured recipients with detailed reports</li>
              <li><strong>Note:</strong> Create button is disabled - records are selected for verification only</li>
            </ul>
          </div>
        </div>
        
        <div class="main-content">
          <!-- Kinnser two-step verification status -->
          <div id="kinnserLoginPanel" style="margin: 0 0 20px; padding: 14px 16px; border: 1px solid #cbd5e0; border-radius: 8px; background: #f7fafc; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between;">
            <div>
              <div style="font-weight: 600; color: #1a202c; margin-bottom: 4px;">🔐 Kinnser login (two-step verification)</div>
              <div id="kinnserLoginStatus" style="font-size: 14px; color: #4a5568;">Checking...</div>
            </div>
            <button id="kinnserLoginBtn" onclick="startKinnserLogin()" style="padding: 10px 16px; background: #2b6cb0; color: #fff; border: none; border-radius: 6px; font-weight: 600; cursor: pointer;">Verify Kinnser login now</button>
          </div>

          <h2 class="section-title">
            <svg width="24" height="24" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4"></path>
            </svg>
            Select Office
          </h2>
          
          <div class="office-grid">
            ${officeButtons}
          </div>
          
          <div class="all-offices-section">
            <button class="all-offices-btn" onclick="runAutomation('all', 'All Offices', 'ALL')">
              <svg class="btn-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path>
              </svg>
              Process All Offices (${office_config_1.OFFICES.length} locations)
            </button>

            <button id="waystarAllBtn" class="waystar-all-btn" onclick="runWaystarAll()" title="Run Waystar for all offices that have processed records">
              <svg class="btn-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
              </svg>
              <span id="waystarAllLabel">Process All — Waystar</span>
            </button>
          </div>

          <!-- Upload an Excel and run the Waystar step against it (local testing) -->
          <div class="waystar-upload-section" style="margin-top: 16px; padding: 16px; border: 1px dashed #cbd5e0; border-radius: 8px; background: #f7fafc;">
            <h3 style="margin: 0 0 8px; color: #1a202c; font-size: 15px;">🧪 Test Waystar with an uploaded Excel</h3>
            <p style="margin: 0 0 12px; color: #718096; font-size: 13px;">Upload a <strong>selected-records</strong> .xlsx (must have TOB, Claim #, 327 Reason and Insurance columns). The Waystar step runs against this file instead of auto-discovering one on disk.</p>
            <div style="display: flex; flex-wrap: wrap; gap: 10px; align-items: center;">
              <select id="waystarUploadState" style="padding: 8px; border: 1px solid #cbd5e0; border-radius: 6px;">
                ${waystar_config_1.WAYSTAR_ACCOUNTS.map(a => `<option value="${a.stateCode}">${a.stateCode} — ${a.officeName}</option>`).join("")}
              </select>
              <input type="file" id="waystarUploadFile" accept=".xlsx" style="padding: 6px; background: #fff; border: 1px solid #cbd5e0; border-radius: 6px;">
              <label style="font-size: 13px; color: #4a5568; display: flex; align-items: center; gap: 6px;">
                <input type="checkbox" id="waystarUploadSubmit"> Save Draft (persist edits for review)
              </label>
              <button class="waystar-all-btn" style="margin: 0;" onclick="runWaystarUpload()">
                <span>Run with uploaded Excel</span>
              </button>
            </div>
          </div>
          
          <p style="margin: 12px 0 0; font-size: 13px;">
            <a href="/files/today" target="_blank" style="color:#2b6cb0;">⬇ Download today's processed files</a>
            <span style="color:#718096;"> (Excel/PDF from today's runs, for sending manually if email fails)</span>
          </p>

          <div id="results"></div>
          
          <!-- Live Console Window -->
          <div id="liveConsole" style="display: none;">
            <h3 style="margin-top: 30px; color: #1a202c;">📊 Live Automation Console</h3>
            <div id="consoleOutput" style="
              background: #1a202c;
              color: #00ff00;
              font-family: 'Courier New', monospace;
              font-size: 13px;
              padding: 20px;
              border-radius: 8px;
              height: 400px;
              overflow-y: auto;
              margin-top: 10px;
              box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            "></div>
            <button onclick="clearConsole()" style="
              margin-top: 10px;
              padding: 10px 20px;
              background: #ef5350;
              color: white;
              border: none;
              border-radius: 6px;
              cursor: pointer;
              font-weight: 600;
            ">Clear Console</button>
          </div>
        </div>
        
        <div class="footer">
          <p>© 2026 SOLT Healthcare | Automated Billing System v2.3.0</p>
        </div>
      </div>

      <!-- Insurance Selection Modal -->
      <div id="insuranceModal" class="modal">
        <div class="modal-content">
          <div class="modal-header">
            <h2>Select Insurances</h2>
            <button class="close-btn" onclick="closeModal()">&times;</button>
          </div>
          
          <div id="modalBody">
            <div class="loading-spinner">Loading insurances...</div>
          </div>
          
          <div class="modal-actions">
            <button class="modal-btn modal-btn-secondary" onclick="closeModal()">Cancel</button>
            <button id="processBtn" class="modal-btn modal-btn-primary" onclick="processSelectedInsurances()" disabled>
              Process Selected
            </button>
          </div>
        </div>
      </div>

      <!-- Kinnser two-factor code box (shown while a Kinnser login waits for the code) -->
      <div id="twofaModal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.55); z-index:10000; align-items:center; justify-content:center;">
        <div style="background:#fff; border-radius:10px; padding:24px; width:min(420px, 92vw); box-shadow:0 10px 30px rgba(0,0,0,0.3);">
          <h2 style="margin:0 0 8px; font-size:20px; color:#1a202c;">🔐 Kinnser verification code</h2>
          <p style="margin:0 0 12px; color:#4a5568; font-size:14px;">Kinnser is asking for two-step verification. Enter the 6-digit code Kinnser emailed, or a backup code.</p>
          <p id="twofaError" style="display:none; margin:0 0 12px; color:#c53030; font-size:13px;"></p>
          <form id="twofaForm" onsubmit="submit2fa(event)">
            <input id="twofaCode" type="text" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="20" placeholder="123456" style="width:100%; font-size:24px; letter-spacing:6px; text-align:center; padding:10px; border:1px solid #cbd5e0; border-radius:6px; box-sizing:border-box;">
            <button id="twofaSubmit" type="submit" style="margin-top:12px; width:100%; padding:12px; background:#2b6cb0; color:#fff; border:none; border-radius:6px; font-weight:600; font-size:15px; cursor:pointer;">Submit code</button>
          </form>
          <p id="twofaTimer" style="margin:10px 0 0; color:#718096; font-size:12px; text-align:center;"></p>
        </div>
      </div>

      <script>
        let currentOffice = null;
        let eventSource = null;
        let autoScrollEnabled = true;
        let automationRunning = false;
        let reconnectAttempts = 0;
        let reconnectTimer = null;
        const MAX_RECONNECTS = 8;

        // Kinnser two-factor code box: poll the server and show the box while it waits.
        let twofaShownFor = null;
        async function check2fa() {
          try {
            const r = await fetch('/api/kinnser-2fa', { cache: 'no-store' });
            const s = await r.json();
            const modal = document.getElementById('twofaModal');
            if (s.pending) {
              const key = s.requestedAt + ':' + s.attempt;
              if (twofaShownFor !== key) {
                twofaShownFor = key;
                document.getElementById('twofaCode').value = '';
                const btn = document.getElementById('twofaSubmit');
                btn.disabled = false; btn.textContent = 'Submit code';
                const err = document.getElementById('twofaError');
                if (s.attempt > 1) {
                  err.textContent = 'The previous code was not accepted' + (s.error ? ' (' + s.error + ')' : '') + '. Enter the new code.';
                  err.style.display = 'block';
                } else {
                  err.style.display = 'none';
                }
                modal.style.display = 'flex';
                setTimeout(function () { document.getElementById('twofaCode').focus(); }, 50);
              }
              const m = Math.floor(s.secondsLeft / 60), sec = s.secondsLeft % 60;
              document.getElementById('twofaTimer').textContent = 'Waiting for the code: ' + m + ':' + (sec < 10 ? '0' : '') + sec + ' left';
            } else if (modal.style.display !== 'none') {
              modal.style.display = 'none';
              twofaShownFor = null;
            }
          } catch (e) { }
        }
        async function submit2fa(ev) {
          ev.preventDefault();
          const code = document.getElementById('twofaCode').value.replace(/[ -]/g, '');
          const err = document.getElementById('twofaError');
          if (!/^[A-Za-z0-9]{4,20}$/.test(code)) {
            err.textContent = 'Enter the 6-digit code from the email, or a backup code.';
            err.style.display = 'block';
            return;
          }
          const btn = document.getElementById('twofaSubmit');
          btn.disabled = true; btn.textContent = 'Sending...';
          try {
            const r = await fetch('/api/kinnser-2fa', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code }) });
            const j = await r.json().catch(function () { return {}; });
            if (!r.ok) {
              err.textContent = j.error || 'Could not send the code.';
              err.style.display = 'block';
              btn.disabled = false; btn.textContent = 'Submit code';
              return;
            }
            document.getElementById('twofaModal').style.display = 'none';
          } catch (e) {
            err.textContent = 'Network error, try again.';
            err.style.display = 'block';
            btn.disabled = false; btn.textContent = 'Submit code';
          }
        }
        check2fa();
        setInterval(check2fa, 3000);

        // Kinnser login panel: shows whether the device is trusted for the next scheduled run.
        function fmtTime(ms) { return new Date(ms).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }); }
        async function loadKinnserLogin() {
          try {
            const s = await (await fetch('/api/kinnser-login', { cache: 'no-store' })).json();
            const el = document.getElementById('kinnserLoginStatus');
            const btn = document.getElementById('kinnserLoginBtn');
            let html = '';
            if (s.checking) {
              html = s.waitingForCode ? '⏳ Waiting for the verification code that Kinnser just emailed. Enter it in the code box.' : '⏳ Logging in to Kinnser...';
            } else if (s.trustedUntil && s.trustedUntil > Date.now()) {
              html = '✅ Verified. Kinnser will not ask for a code until <strong>' + fmtTime(s.trustedUntil) + '</strong>.';
              if (s.nextRunAt && !s.coversNextRun) html += '<br>⚠️ That is before the next scheduled run (' + fmtTime(s.nextRunAt) + ') finishes, so the run will ask for a code. Verify again closer to the run.';
              else if (s.nextRunAt) html += '<br>The next scheduled run (' + fmtTime(s.nextRunAt) + ') will not need a code.';
            } else {
              html = '⚠️ Not verified. The next run will ask for the code Kinnser emails' + (s.nextRunAt ? ' (next scheduled run: ' + fmtTime(s.nextRunAt) + ')' : '') + '.';
            }
            if (!s.checking && s.lastError) html += '<br><span style="color:#c53030;">Last attempt failed: ' + s.lastError.replace(/</g, '&lt;') + '</span>';
            el.innerHTML = html;
            btn.disabled = !!s.busy;
            btn.style.opacity = s.busy ? '0.5' : '1';
            btn.title = s.busy ? ('Busy: ' + (s.busyWith || 'a run is in progress')) : '';
          } catch (e) { }
        }
        async function startKinnserLogin() {
          const btn = document.getElementById('kinnserLoginBtn');
          btn.disabled = true;
          try {
            const r = await fetch('/api/kinnser-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            const j = await r.json().catch(function () { return {}; });
            if (!r.ok) alert(j.error || 'Could not start the Kinnser login.');
          } catch (e) { alert('Network error.'); }
          loadKinnserLogin();
          setTimeout(check2fa, 4000);
        }
        loadKinnserLogin();
        setInterval(loadKinnserLogin, 5000);
        
        // Connect to live log stream
        function connectToLogStream() {
          if (eventSource) {
            eventSource.close();
          }
          
          automationRunning = true;
          if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
          eventSource = new EventSource('/api/logs/stream');

          eventSource.onopen = function() {
            // Connected (or reconnected): clear the failure counter. Note it only if we
            // had been retrying, so a normal first connect stays quiet.
            if (reconnectAttempts > 0) {
              appendToConsole(new Date().toISOString(), '✓ Reconnected to live log stream');
              reconnectAttempts = 0;
            }
          };

          eventSource.onmessage = function(event) {
            reconnectAttempts = 0;
            const data = JSON.parse(event.data);
            appendToConsole(data.timestamp, data.message);
            if (data.message && data.message.indexOf('KINNSER 2FA') !== -1) check2fa();
            // Check if automation completed
            if (data.message && (data.message.includes('Cleaning up browser') || data.message.includes('Automation complete') || data.message.includes('Error in billing automation'))) {
              automationRunning = false;
              // Close stream after a short delay to catch final messages
              setTimeout(() => {
                if (eventSource) {
                  eventSource.close();
                  eventSource = null;
                }
              }, 5000);
            }
          };
          
          eventSource.onerror = function(error) {
            // Always close the failed stream so the browser's own auto-retry doesn't stack
            // up alongside ours (that was causing a storm of reconnects).
            if (eventSource) { eventSource.close(); eventSource = null; }
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            if (!automationRunning) return; // finished — nothing to reconnect to

            reconnectAttempts++;
            if (reconnectAttempts > MAX_RECONNECTS) {
              // Give up quietly rather than looping forever (e.g. the server is down).
              appendToConsole(new Date().toISOString(), '⚠️  Live log disconnected. Reload the page to reconnect.');
              automationRunning = false;
              return;
            }
            // Notice ONCE, not on every attempt. Back off: 3s, 6s, 9s ... capped at 20s.
            if (reconnectAttempts === 1) {
              appendToConsole(new Date().toISOString(), '⚠️  Connection lost. Reconnecting...');
            }
            const delay = Math.min(3000 * reconnectAttempts, 20000);
            reconnectTimer = setTimeout(connectToLogStream, delay);
          };
        }
        
        function appendToConsole(timestamp, message) {
          const consoleOutput = document.getElementById('consoleOutput');
          const time = new Date(timestamp).toLocaleTimeString();
          const logLine = document.createElement('div');
          logLine.style.marginBottom = '4px';
          logLine.innerHTML = '<span style="color: #888;">[' + time + ']</span> ' + escapeHtml(message);
          consoleOutput.appendChild(logLine);
          // Only auto-scroll if user hasn't scrolled up
          if (autoScrollEnabled) {
            consoleOutput.scrollTop = consoleOutput.scrollHeight;
          }
        }
        
        // Detect user scroll to pause/resume auto-scroll
        document.addEventListener('DOMContentLoaded', function() {
          const consoleOutput = document.getElementById('consoleOutput');
          if (consoleOutput) {
            consoleOutput.addEventListener('scroll', function() {
              const atBottom = consoleOutput.scrollHeight - consoleOutput.clientHeight <= consoleOutput.scrollTop + 50;
              autoScrollEnabled = atBottom;
            });
          }
        });
        
        function escapeHtml(text) {
          const div = document.createElement('div');
          div.textContent = text;
          return div.innerHTML;
        }
        
        function clearConsole() {
          document.getElementById('consoleOutput').innerHTML = '';
        }
        
        async function sendManualEmail(officeName, stateCode) {
          if (!confirm('Send email with today\\'s files for ' + officeName + '?')) return;
          try {
            const response = await fetch('/send-email', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ officeName: officeName, stateCode: stateCode })
            });
            const data = await response.json();
            if (data.success) {
              alert('Email sent successfully!\\n\\nFiles: ' + data.files.join(', '));
            } else {
              alert('Failed to send email:\\n' + data.message);
            }
          } catch (error) {
            alert('Error: ' + error.message);
          }
        }
        
        async function stopAutomation() {
          if (confirm('Are you sure you want to stop the automation? It will finish the current record and then stop.')) {
            appendToConsole(new Date().toISOString(), '⚠️  Stop requested by user...');
            
            try {
              const response = await fetch('/stop-automation', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
              });
              
              if (response.ok) {
                appendToConsole(new Date().toISOString(), '✓ Stop signal sent. Automation will stop gracefully after current record.');
                
                // Disable stop button
                const stopBtn = document.getElementById('stopBtn');
                if (stopBtn) {
                  stopBtn.disabled = true;
                  stopBtn.innerHTML = '<svg style="width: 20px; height: 20px; margin-right: 8px;" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>Stopping...';
                }
              }
            } catch (error) {
              appendToConsole(new Date().toISOString(), '✗ Failed to send stop signal: ' + error.message);
            }
          }
        }
        
        function showConsole() {
          document.getElementById('liveConsole').style.display = 'block';
        }
        
        function hideConsole() {
          document.getElementById('liveConsole').style.display = 'none';
        }
        
        // Connect on page load
        window.addEventListener('load', connectToLogStream);
        
        async function showInsuranceModal(officeValue, officeName, stateCode) {
          console.log('showInsuranceModal called with:', { officeValue, officeName, stateCode });
          currentOffice = { officeValue, officeName, stateCode };
          clearConsole();
          autoScrollEnabled = true;
          console.log('currentOffice set to:', currentOffice);
          
          const modal = document.getElementById('insuranceModal');
          const modalBody = document.getElementById('modalBody');
          
          modal.classList.add('show');
          modalBody.innerHTML = '<div class="loading-spinner">Loading insurances...</div>';
          
          try {
            const response = await fetch(\`/api/insurances/\${stateCode}\`);
            const data = await response.json();
            
            if (data.insurances && data.insurances.length > 0) {
              let html = \`
                <div class="select-all-section">
                  <label>
                    <input type="checkbox" id="selectAll" onchange="toggleSelectAll(this)">
                    Select All (\${data.insurances.length} insurances)
                  </label>
                </div>
                <div class="insurance-list">
              \`;
              
              data.insurances.forEach((insurance, index) => {
                html += \`
                  <div class="insurance-item">
                    <input type="checkbox" id="insurance-\${index}" class="insurance-checkbox" 
                           value="\${insurance}" onchange="updateProcessButton()">
                    <label for="insurance-\${index}">\${insurance}</label>
                  </div>
                \`;
              });
              
              html += '</div>';
              modalBody.innerHTML = html;
              
              // Auto-select all insurances by default for convenience
              setTimeout(() => {
                const selectAllCheckbox = document.getElementById('selectAll');
                if (selectAllCheckbox) {
                  selectAllCheckbox.checked = true;
                  toggleSelectAll(selectAllCheckbox);
                }
              }, 100);
            } else {
              modalBody.innerHTML = '<p style="color: #718096; text-align: center;">No insurances found for this office.</p>';
            }
          } catch (error) {
            modalBody.innerHTML = '<p style="color: #ef5350; text-align: center;">Failed to load insurances. Please try again.</p>';
          }
        }
        
        function closeModal() {
          console.log('closeModal called');
          const modal = document.getElementById('insuranceModal');
          modal.classList.remove('show');
          // Don't reset currentOffice here - we need it for processing
          // currentOffice = null;
        }
        
        function toggleSelectAll(checkbox) {
          const checkboxes = document.querySelectorAll('.insurance-checkbox');
          checkboxes.forEach(cb => cb.checked = checkbox.checked);
          updateProcessButton();
        }
        
        function updateProcessButton() {
          const checkboxes = document.querySelectorAll('.insurance-checkbox');
          const anyChecked = Array.from(checkboxes).some(cb => cb.checked);
          document.getElementById('processBtn').disabled = !anyChecked;
          
          const selectAll = document.getElementById('selectAll');
          if (selectAll) {
            const allChecked = Array.from(checkboxes).every(cb => cb.checked);
            const someChecked = Array.from(checkboxes).some(cb => cb.checked);
            selectAll.checked = allChecked;
            selectAll.indeterminate = someChecked && !allChecked;
          }
        }
        
        async function processSelectedInsurances() {
          console.log('processSelectedInsurances called');
          console.log('currentOffice before processing:', currentOffice);
          
          if (!currentOffice) {
            console.error('No current office selected');
            alert('Error: No office selected. Please try again.');
            return;
          }
          
          const checkboxes = document.querySelectorAll('.insurance-checkbox:checked');
          const selectedInsurances = Array.from(checkboxes).map(cb => cb.value);
          
          console.log('Selected insurances:', selectedInsurances);
          
          if (selectedInsurances.length === 0) {
            alert('Please select at least one insurance');
            return;
          }
          
          // Save office info before closing modal
          const officeInfo = { ...currentOffice };
          
          closeModal();
          console.log('Starting automation for:', officeInfo.officeName);
          await runAutomation(officeInfo.officeValue, officeInfo.officeName, officeInfo.stateCode, selectedInsurances);
          
          // Reset after processing
          currentOffice = null;
        }
        
        async function runAutomation(officeValue, officeName, stateCode, selectedInsurances = null) {
          const buttons = document.querySelectorAll('button');
          buttons.forEach(btn => btn.disabled = true);
          
          // Show live console
          showConsole();
          clearConsole();
          autoScrollEnabled = true;
          appendToConsole(new Date().toISOString(), '🚀 Starting automation for ' + officeName + '...');
          
          const results = document.getElementById('results');
          results.style.display = 'block';
          results.className = 'loading';
          
          const insuranceInfo = selectedInsurances ? 
            \`<p style="color: #666; margin-top: 8px;">Processing \${selectedInsurances.length} selected insurance(s)...</p>\` : 
            '';
          
          results.innerHTML = \`
            <div class="result-header">
              <div class="spinner"></div>
              Processing <strong>\${officeName}</strong>...
            </div>
            <p style="color: #666; margin-top: 8px;">This may take several minutes. Please wait...</p>
            \${insuranceInfo}
            <button id="stopBtn" class="stop-btn" onclick="stopAutomation()">
              <svg style="width: 20px; height: 20px; margin-right: 8px;" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 10a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z"></path>
              </svg>
              Stop Automation
            </button>
          \`;
          
          try {
            const response = await fetch('/run-automation', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ officeValue, selectedInsurances })
            });
            
            const data = await response.json();
            
            if (response.ok) {
              results.className = 'success';
              results.innerHTML = \`
                <div class="result-header">
                  <svg class="result-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                  </svg>
                  Automation Completed Successfully!
                </div>
                <div class="result-details">
                  <div class="result-row">
                    <span class="result-label">Office:</span>
                    <span class="result-value">\${officeName}</span>
                  </div>
                  <div class="result-row">
                    <span class="result-label">Records Selected:</span>
                    <span class="result-value">\${data.totalRecords}</span>
                  </div>
                  <div class="result-row">
                    <span class="result-label">Excel Files Created:</span>
                    <span class="result-value">\${data.filesCreated}</span>
                  </div>
                  <div class="result-row">
                    <span class="result-label">Email Sent:</span>
                    <span class="result-value">\${data.emailSent ? '✓ Yes' : '✗ No'}</span>
                  </div>
                </div>
                <details>
                  <summary>View Detailed Summary</summary>
                  <pre>\${JSON.stringify(data.summary, null, 2)}</pre>
                </details>
              \`;
            } else {
              results.className = 'error';
              results.innerHTML = \`
                <div class="result-header">
                  <svg class="result-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                  </svg>
                  Error Occurred
                </div>
                <div class="result-details">
                  <p style="color: #c53030;">\${data.error}</p>
                </div>
              \`;
            }
          } catch (error) {
            results.className = 'error';
            results.innerHTML = \`
              <div class="result-header">
                <svg class="result-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                </svg>
                Connection Error
              </div>
              <div class="result-details">
                <p style="color: #c53030;">Failed to connect to server. Please check if the server is running.</p>
              </div>
            \`;
          } finally {
            buttons.forEach(btn => btn.disabled = false);
          }
        }
        
        // Debug trigger for the Waystar rejected-claims step (per office/state).
        async function runWaystar(stateCode, officeName) {
          // OK = run and SAVE DRAFT (reviewable). Cancel = abort the whole operation.
          const proceed = confirm(
            'Waystar step for ' + officeName + ' (' + stateCode + ').\\n\\n' +
            'Click OK to run and SAVE DRAFT on corrected claims (for review).\\n' +
            'Click Cancel to cancel the operation.'
          );
          if (!proceed) return; // user cancelled the whole run
          const submit = true;  // OK = perform the operation (Save Draft)
          const buttons = document.querySelectorAll('button');
          buttons.forEach(btn => btn.disabled = true);
          
          showConsole();
          clearConsole();
          autoScrollEnabled = true;
          appendToConsole(new Date().toISOString(), '🏥 Starting Waystar rejected-claims step for ' + officeName + ' (' + stateCode + ') — ' + (submit ? 'SAVE DRAFT MODE' : 'DRY RUN') + '...');
          connectToLogStream();
          
          const results = document.getElementById('results');
          results.style.display = 'block';
          results.className = 'loading';
          results.innerHTML = \`
            <div class="result-header">
              <div class="spinner"></div>
              Running Waystar step for <strong>\${officeName}</strong>...
            </div>
            <p style="color: #666; margin-top: 8px;">Logging in, switching account, downloading rejected-claims CSV, and enriching the Excel. Watch the live console below.</p>
          \`;
          
          try {
            const response = await fetch('/run-waystar', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ stateCode, officeName, submit })
            });
            const data = await response.json();
            
            if (response.ok && data.success) {
              const r = data.result || {};
              if (r.skipped) {
                results.className = 'loading';
                results.innerHTML = \`
                  <div class="result-header">
                    <svg class="result-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                    </svg>
                    Waystar step skipped
                  </div>
                  <div class="result-details"><p style="color: #975a16;">\${r.reason || 'Skipped'}</p></div>
                \`;
              } else {
                results.className = 'success';
                results.innerHTML = \`
                  <div class="result-header">
                    <svg class="result-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                    </svg>
                    Waystar step completed
                  </div>
                  <div class="result-details">
                    <div class="result-row"><span class="result-label">Account:</span><span class="result-value">\${r.account || ''}</span></div>
                    <div class="result-row"><span class="result-label">CSV mappings:</span><span class="result-value">\${r.csvMappings ?? 0}</span></div>
                    <div class="result-row"><span class="result-label">TOB 327 rows:</span><span class="result-value">\${r.tob327 ?? 0}</span></div>
                    <div class="result-row"><span class="result-label">Enriched (matched):</span><span class="result-value">\${r.matched ?? 0}</span></div>
                    <div class="result-row"><span class="result-label">Unmatched:</span><span class="result-value">\${(r.unmatched && r.unmatched.length) || 0}</span></div>
                    \${r.correction ? \`
                    <div class="result-row"><span class="result-label">Claims edited:</span><span class="result-value">\${r.correction.edited}</span></div>
                    <div class="result-row"><span class="result-label">Claims saved as draft:</span><span class="result-value">\${r.correction.savedDraft ?? r.correction.submitted ?? 0}\${r.submitEnabled ? '' : ' (dry run)'}</span></div>
                    <div class="result-row"><span class="result-label">Skipped / errored:</span><span class="result-value">\${r.correction.skipped} / \${r.correction.errored}</span></div>
                    \` : ''}
                  </div>
                  <details><summary>View raw result</summary><pre>\${JSON.stringify(r, null, 2)}</pre></details>
                \`;
              }
            } else {
              results.className = 'error';
              results.innerHTML = \`
                <div class="result-header">
                  <svg class="result-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                  </svg>
                  Waystar step failed
                </div>
                <div class="result-details"><p style="color: #c53030;">\${data.error || 'Unknown error'}</p></div>
              \`;
            }
          } catch (error) {
            results.className = 'error';
            results.innerHTML = \`
              <div class="result-header">Connection Error</div>
              <div class="result-details"><p style="color: #c53030;">\${error.message}</p></div>
            \`;
          } finally {
            buttons.forEach(btn => btn.disabled = false);
          }
        }

        // Poll readiness and enable the "Process All — Waystar" button once all
        // Waystar-mapped offices are processed. Runs on load and every 10s.
        async function refreshWaystarReady() {
          // The button is ALWAYS enabled (anyone can start it). This just shows an
          // informational count of how many offices currently have processed records.
          try {
            const resp = await fetch('/waystar-ready');
            const data = await resp.json();
            const btn = document.getElementById('waystarAllBtn');
            const label = document.getElementById('waystarAllLabel');
            if (!btn) return;
            btn.disabled = false;
            const readyCount = (data.readyStates || []).length;
            const total = (data.required || []).length;
            btn.title = 'Run Waystar for all offices that have processed records';
            label.textContent = readyCount > 0
              ? 'Process All — Waystar (' + readyCount + '/' + total + ' offices ready)'
              : 'Process All — Waystar';
          } catch (e) { /* leave button enabled on error */ }
        }
        window.addEventListener('load', refreshWaystarReady);
        setInterval(refreshWaystarReady, 10000);

        // Run Waystar across all processed offices, in processing order.
        async function runWaystarAll() {
          const proceed = confirm(
            'Run Waystar for ALL processed offices, in the order they were processed.\\n\\n' +
            'Click OK to run and SAVE DRAFT on corrected claims (for review).\\n' +
            'Click Cancel to cancel the operation.'
          );
          if (!proceed) return; // user cancelled the whole run
          const submit = true;  // OK = perform the operation (Save Draft)
          const buttons = document.querySelectorAll('button');
          buttons.forEach(btn => btn.disabled = true);

          showConsole();
          clearConsole();
          autoScrollEnabled = true;
          appendToConsole(new Date().toISOString(), '🏥 Starting Waystar for ALL offices — ' + (submit ? 'SAVE DRAFT MODE' : 'DRY RUN') + '...');
          connectToLogStream();

          const results = document.getElementById('results');
          results.style.display = 'block';
          results.className = 'loading';
          results.innerHTML = '<div class="result-header"><div class="spinner"></div> Running Waystar for all offices...</div>' +
            '<p style="color:#666;margin-top:8px;">Single login, switching accounts per office, in processing order. Watch the live console.</p>';

          try {
            const response = await fetch('/run-waystar-all', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ submit })
            });
            const data = await response.json();
            if (response.ok && data.success) {
              const offices = (data.result && data.result.offices) || [];
              const okCount = offices.filter(o => o.success).length;
              results.className = 'success';
              results.innerHTML = '<div class="result-header">✓ Waystar all-offices complete (' + okCount + '/' + offices.length + ')</div>' +
                '<details open><summary>Per-office results</summary><pre>' + escapeHtml(JSON.stringify(offices, null, 2)) + '</pre></details>';
            } else {
              results.className = 'error';
              results.innerHTML = '<div class="result-header">Waystar all-offices failed</div>' +
                '<div class="result-details"><p style="color:#c53030;">' + escapeHtml(data.error || 'Unknown error') + '</p>' +
                (data.missing ? '<pre>' + escapeHtml(JSON.stringify(data.missing, null, 2)) + '</pre>' : '') + '</div>';
            }
          } catch (error) {
            results.className = 'error';
            results.innerHTML = '<div class="result-header">Connection Error</div><div class="result-details"><p style="color:#c53030;">' + escapeHtml(error.message) + '</p></div>';
          } finally {
            buttons.forEach(btn => btn.disabled = false);
            refreshWaystarReady();
          }
        }

        // Upload a selected-records Excel and run the Waystar step against it.
        async function runWaystarUpload() {
          const stateSel = document.getElementById('waystarUploadState');
          const fileInput = document.getElementById('waystarUploadFile');
          const submitChk = document.getElementById('waystarUploadSubmit');
          const stateCode = stateSel ? stateSel.value : '';
          const file = fileInput && fileInput.files && fileInput.files[0];
          if (!file) { alert('Choose an .xlsx file to upload first.'); return; }
          // Checkbox checked = SAVE DRAFT mode (persist edits for review).
          // Unchecked = pure dry run (make edits in the form, do not save).
          const saveDraft = !!(submitChk && submitChk.checked);
          const proceed = confirm(
            (saveDraft
              ? 'Run Waystar for ' + stateCode + ' and SAVE DRAFT on corrected claims (for review).'
              : 'Run Waystar for ' + stateCode + ' as a DRY RUN (make edits but do NOT save).') +
            '\\n\\nClick OK to proceed.\\nClick Cancel to cancel the operation.'
          );
          if (!proceed) return; // user cancelled the whole run
          const submit = saveDraft; // submit=true means perform the Save Draft action

          const buttons = document.querySelectorAll('button');
          buttons.forEach(btn => btn.disabled = true);
          showConsole();
          clearConsole();
          autoScrollEnabled = true;
          appendToConsole(new Date().toISOString(), '📎 Uploading ' + file.name + ' and running Waystar for ' + stateCode + ' — ' + (submit ? 'SAVE DRAFT MODE' : 'DRY RUN') + '...');
          connectToLogStream();

          const results = document.getElementById('results');
          results.style.display = 'block';
          results.className = 'loading';
          results.innerHTML = '<div class="result-header"><div class="spinner"></div> Running Waystar with uploaded Excel for <strong>' + stateCode + '</strong>...</div>' +
            '<p style="color:#666;margin-top:8px;">Logging in, switching account, downloading rejected CSV, enriching the UPLOADED Excel, and correcting eligible claims. Watch the live console.</p>';

          try {
            const fd = new FormData();
            fd.append('stateCode', stateCode);
            fd.append('submit', submit ? 'true' : 'false');
            fd.append('file', file, file.name);
            const response = await fetch('/run-waystar-upload', { method: 'POST', body: fd });
            const data = await response.json();
            if (response.ok && data.success) {
              const r = data.result || {};
              if (r.skipped) {
                results.className = 'loading';
                results.innerHTML = '<div class="result-header">Waystar step skipped</div><div class="result-details"><p style="color:#975a16;">' + escapeHtml(r.reason || 'Skipped') + '</p></div>';
              } else {
                results.className = 'success';
                results.innerHTML = '<div class="result-header">✓ Waystar step completed (uploaded: ' + escapeHtml(data.uploaded || file.name) + ')</div>' +
                  '<details open><summary>View result</summary><pre>' + escapeHtml(JSON.stringify(r, null, 2)) + '</pre></details>';
              }
            } else {
              results.className = 'error';
              results.innerHTML = '<div class="result-header">Waystar upload run failed</div><div class="result-details"><p style="color:#c53030;">' + escapeHtml(data.error || 'Unknown error') + '</p></div>';
            }
          } catch (error) {
            results.className = 'error';
            results.innerHTML = '<div class="result-header">Connection Error</div><div class="result-details"><p style="color:#c53030;">' + escapeHtml(error.message) + '</p></div>';
          } finally {
            buttons.forEach(btn => btn.disabled = false);
          }
        }
      </script>
    </body>
    </html>
  `);
});
// Health check (moved to top, keeping this for backward compatibility)
app.get("/health", (req, res) => {
    res.json({
        status: "ok",
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        version: "1.0.0"
    });
});
// Server-side lock to prevent concurrent automation runs
let automationLock = { running: false, office: null, startedAt: null, startedBy: null };
// =====================================================================
// PROCESSED-OFFICE TRACKING (for the "Process All — Waystar" button)
// Records which offices completed Kinnser processing, in completion order,
// so the Waystar button can enable once all offices are done and run them
// in that same order. Persisted so it survives a server restart.
// =====================================================================
const PROCESSED_FILE = path_1.join(process.cwd(), ".waystar-processed.json");
// completion order: array of { value, stateCode, name, at }
let processedOffices = [];
function loadProcessedOffices() {
    try {
        if (fs_1.existsSync(PROCESSED_FILE)) {
            const data = JSON.parse(fs_1.readFileSync(PROCESSED_FILE, "utf8"));
            if (Array.isArray(data)) processedOffices = data;
        }
    } catch (e) { console.error("Could not load processed offices:", e.message); }
}
function saveProcessedOffices() {
    try { fs_1.writeFileSync(PROCESSED_FILE, JSON.stringify(processedOffices, null, 2)); }
    catch (e) { console.error("Could not save processed offices:", e.message); }
}
// Record that an office finished Kinnser processing. Keeps the LAST completion
// per office (re-processing moves it to the end of the order).
function recordProcessedOffice(office) {
    if (!office) return;
    processedOffices = processedOffices.filter(o => o.value !== office.value);
    processedOffices.push({ value: office.value, stateCode: office.stateCode, name: office.name, at: new Date().toISOString() });
    saveProcessedOffices();
}
// All Waystar-mapped stateCodes (CT/Stamford excluded — no account).
function waystarRequiredStates() {
    return waystar_config_1.WAYSTAR_ACCOUNTS.map(a => a.stateCode.toUpperCase());
}
// Is every Waystar-mapped office both processed AND has a selected-records file?
function computeWaystarReady() {
    const required = waystarRequiredStates();
    const processedStates = new Set(processedOffices.map(o => String(o.stateCode).toUpperCase()));
    const missing = [];
    const readyStates = []; // states that currently have a selected-records file (can be processed)
    for (const st of required) {
        const done = processedStates.has(st);
        const hasFile = !!findLatestSelectedRecords(st);
        if (hasFile) readyStates.push(st);
        if (!done || !hasFile) missing.push({ stateCode: st, processed: done, hasFile });
    }
    return { ready: missing.length === 0, required, missing, readyStates, processed: processedOffices };
}
// Find the newest selected-records-<state>-*.xlsx in cwd (mirrors the processor).
function findLatestSelectedRecords(stateCode) {
    try {
        const prefix = `selected-records-${stateCode}-`;
        const matches = fs_1.readdirSync(process.cwd())
            .filter(f => f.startsWith(prefix) && f.endsWith(".xlsx"))
            .map(f => ({ f, mtime: fs_1.statSync(path_1.join(process.cwd(), f)).mtimeMs }))
            .sort((a, b) => b.mtime - a.mtime);
        return matches.length ? matches[0].f : null;
    } catch (e) { return null; }
}
// Office lookup by its office-config value (e.g. "1406957,Clinic").
function officeByValue(value) {
    return office_config_1.OFFICES.find(o => o.value === value) || null;
}
loadProcessedOffices();

// Shared: acquire lock, run automation, release lock. Used by both the
// manual /run-automation endpoint and the daily scheduler.
async function executeAutomation(officeValue, selectedInsurances, startedBy) {
    // ACQUIRE LOCK
    automationLock = { running: true, office: officeValue, startedAt: Date.now(), startedBy: startedBy || 'unknown' };
    console.log(`🔒 Lock acquired: ${officeValue} (from ${startedBy})`);
    // Reset stop flag at the start
    resetStopFlag();
    console.log(`Starting Kinnser automation for: ${officeValue}`);
    if (selectedInsurances) {
        console.log(`Selected insurances: ${selectedInsurances.join(', ')}`);
    }
    try {
        const result = await (0, kinnser_billing_automation_1.loginAndProcessOffices)(officeValue, selectedInsurances);
        console.log(`🔓 Lock released: ${automationLock.office} (ran for ${Math.round((Date.now() - automationLock.startedAt) / 1000)}s)`);
        automationLock = { running: false, office: null, startedAt: null, startedBy: null };
        // Record completion order for the "Process All — Waystar" gate.
        if (officeValue === 'all') {
            office_config_1.OFFICES.forEach(o => recordProcessedOffice(o));
        } else {
            const office = officeByValue(officeValue);
            if (office) recordProcessedOffice(office);
        }
        return result;
    }
    catch (error) {
        console.log(`🔓 Lock released (error): ${automationLock.office}`);
        automationLock = { running: false, office: null, startedAt: null, startedBy: null };
        throw error;
    }
}
// API endpoint to run automation
app.post("/run-automation", async (req, res) => {
    try {
        // CHECK LOCK: Reject if another run is in progress
        if (automationLock.running) {
            const runningFor = Math.round((Date.now() - automationLock.startedAt) / 1000);
            const msg = `Automation already running for "${automationLock.office}" (started ${runningFor}s ago). Please wait for it to complete or click Stop.`;
            console.log(`⚠️  REJECTED: Concurrent run attempt while "${automationLock.office}" is processing`);
            broadcastLog(`⚠️  ${msg}`);
            return res.status(409).json({ success: false, error: msg });
        }
        const { officeValue, selectedInsurances } = req.body;
        const result = await executeAutomation(officeValue, selectedInsurances, req.ip);
        res.json({
            success: true,
            totalRecords: result.totalRecords,
            filesCreated: result.filesCreated,
            emailSent: result.emailSent,
            summary: result.summary
        });
    }
    catch (error) {
        console.error("Automation failed:", error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : "Unknown error"
        });
    }
});
// API endpoint to run the Waystar post-processing step for a single office.
// Debug/manual trigger: expects { stateCode, officeName? } and enriches the
// matching selected-records-<state>-*.xlsx (TOB 327 rows) with Claim ID + Claim URL.
let waystarLock = { running: false, stateCode: null, startedAt: null };
app.post("/run-waystar", async (req, res) => {
    try {
        if (waystarLock.running) {
            const runningFor = Math.round((Date.now() - waystarLock.startedAt) / 1000);
            const msg = `Waystar step already running for "${waystarLock.stateCode}" (started ${runningFor}s ago).`;
            broadcastLog(`⚠️  ${msg}`);
            return res.status(409).json({ success: false, error: msg });
        }
        const { stateCode, officeName, submit, correct } = req.body || {};
        if (!stateCode) {
            return res.status(400).json({ success: false, error: "stateCode is required" });
        }
        waystarLock = { running: true, stateCode, startedAt: Date.now() };
        console.log(`🔒 Waystar lock acquired: ${stateCode}${submit === true ? " (SUBMIT ENABLED)" : " (dry run)"}`);
        try {
            const result = await (0, waystar_processor_1.processWaystarForOffice)({
                stateCode,
                officeName,
                submit: submit === true,
                correct: correct === false ? false : true
            });
            res.json({ success: true, result });
        }
        finally {
            console.log(`🔓 Waystar lock released: ${waystarLock.stateCode}`);
            waystarLock = { running: false, stateCode: null, startedAt: null };
        }
    }
    catch (error) {
        console.error("Waystar step failed:", error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : "Unknown error"
        });
    }
});
// ---------------------------------------------------------------------------
// Upload an Excel and run the Waystar step against THAT file (local testing).
// Accepts multipart/form-data with:
//   - file:       the .xlsx (selected-records style: needs TOB, Claim #, 327 Reason,
//                 Insurance columns)
//   - stateCode:  office stateCode (e.g. MA) — required to pick the Waystar account
//   - officeName: optional
//   - submit:     "true" to actually resubmit (irreversible); otherwise dry run
//   - correct:    "false" to skip correction (enrich only)
// A minimal multipart parser is used to avoid adding a dependency (multer).
// ---------------------------------------------------------------------------
function parseMultipart(buffer, contentType) {
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
    const boundary = m ? (m[1] || m[2]).trim() : null;
    if (!boundary) throw new Error("No multipart boundary in Content-Type");
    const delimiter = Buffer.from(`--${boundary}`);
    const parts = [];
    let start = buffer.indexOf(delimiter);
    if (start === -1) return { fields: {}, files: [] };
    start += delimiter.length;
    const fields = {};
    const files = [];
    while (start < buffer.length) {
        // After a delimiter we expect either "--" (end) or CRLF then headers.
        if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break; // trailing "--"
        if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2; // skip CRLF
        const next = buffer.indexOf(delimiter, start);
        if (next === -1) break;
        // The part is buffer[start .. next]. It ends with a trailing CRLF before the delimiter.
        let partEnd = next;
        if (buffer[partEnd - 2] === 0x0d && buffer[partEnd - 1] === 0x0a) partEnd -= 2;
        const part = buffer.slice(start, partEnd);
        // Split headers / body at the first double CRLF.
        const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
        if (headerEnd !== -1) {
            const headerStr = part.slice(0, headerEnd).toString("utf8");
            const body = part.slice(headerEnd + 4);
            const disp = /content-disposition:[^\n]*/i.exec(headerStr);
            const dispLine = disp ? disp[0] : "";
            const nameM = /name="([^"]*)"/i.exec(dispLine);
            const fileM = /filename="([^"]*)"/i.exec(dispLine);
            const name = nameM ? nameM[1] : null;
            if (fileM && fileM[1]) {
                files.push({ field: name, filename: fileM[1], data: body });
            } else if (name) {
                fields[name] = body.toString("utf8").trim();
            }
        }
        start = next + delimiter.length;
    }
    return { fields, files };
}

app.post("/run-waystar-upload", express_1.default.raw({ type: "multipart/form-data", limit: "25mb" }), async (req, res) => {
    let savedPath = null;
    try {
        if (waystarLock.running) {
            const runningFor = Math.round((Date.now() - waystarLock.startedAt) / 1000);
            const msg = `Waystar step already running for "${waystarLock.stateCode}" (started ${runningFor}s ago).`;
            broadcastLog(`⚠️  ${msg}`);
            return res.status(409).json({ success: false, error: msg });
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({ success: false, error: "No multipart body received (expected a file upload)." });
        }
        const { fields, files } = parseMultipart(req.body, req.headers["content-type"]);
        const stateCode = (fields.stateCode || "").trim();
        const officeName = (fields.officeName || "").trim() || undefined;
        const submit = String(fields.submit) === "true";
        const correct = String(fields.correct) === "false" ? false : true;
        if (!stateCode) {
            return res.status(400).json({ success: false, error: "stateCode is required" });
        }
        const upload = files.find(f => /\.xlsx$/i.test(f.filename || "")) || files[0];
        if (!upload || !upload.data || upload.data.length === 0) {
            return res.status(400).json({ success: false, error: "No .xlsx file found in the upload." });
        }
        // Save into an uploads dir in cwd so the processor (and report) can read it.
        const uploadsDir = path_1.join(process.cwd(), "downloads", "waystar-uploads");
        if (!fs_1.existsSync(uploadsDir)) fs_1.mkdirSync(uploadsDir, { recursive: true });
        const safeName = (upload.filename || "upload.xlsx").replace(/[^a-zA-Z0-9._-]/g, "_");
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        savedPath = path_1.join(uploadsDir, `${stateCode}-${ts}-${safeName}`);
        fs_1.writeFileSync(savedPath, upload.data);

        waystarLock = { running: true, stateCode, startedAt: Date.now() };
        console.log(`🔒 Waystar lock acquired (UPLOAD): ${stateCode}${submit ? " (SUBMIT ENABLED)" : " (dry run)"}`);
        broadcastLog(`📎 Waystar upload run for ${stateCode} using ${path_1.basename(savedPath)} — ${submit ? "RESUBMIT" : "DRY RUN"}`);
        try {
            const result = await (0, waystar_processor_1.processWaystarForOffice)({
                stateCode,
                officeName,
                submit,
                correct,
                excelFiles: [savedPath]
            });
            res.json({ success: true, result, uploaded: path_1.basename(savedPath) });
        }
        finally {
            console.log(`🔓 Waystar lock released (UPLOAD): ${waystarLock.stateCode}`);
            waystarLock = { running: false, stateCode: null, startedAt: null };
        }
    }
    catch (error) {
        console.error("Waystar upload run failed:", error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : "Unknown error"
        });
    }
});
// Whether the "Process All — Waystar" button should be enabled: all Waystar-mapped
// offices processed AND each has a selected-records file. Also returns order info.
app.get("/waystar-ready", (req, res) => {
    try {
        const status = computeWaystarReady();
        res.json(status);
    } catch (error) {
        res.status(500).json({ ready: false, error: error instanceof Error ? error.message : "Unknown error" });
    }
});
// Run Waystar for ALL processed offices, in the order they were processed,
// using a single login. Only allowed once every Waystar-mapped office is ready.
app.post("/run-waystar-all", async (req, res) => {
    try {
        if (waystarLock.running) {
            const runningFor = Math.round((Date.now() - waystarLock.startedAt) / 1000);
            return res.status(409).json({ success: false, error: `Waystar already running (${runningFor}s).` });
        }
        const { submit } = req.body || {};
        // Always allowed. Build the office list to attempt:
        //  - Prefer completion order from processedOffices (Waystar-mapped only).
        //  - Add any Waystar-mapped state that has a selected-records file on disk
        //    but isn't in the processed list (e.g. after a restart).
        //  - If nothing is in processedOffices, fall back to ALL Waystar-mapped states.
        // Offices with NO selected-records file are still passed through; the
        // processor skips them gracefully ("no file — skipping"), so a records-less
        // office never blocks the run.
        const orderedMap = new Map();
        for (const o of processedOffices) {
            if (waystar_config_1.getWaystarAccountForState(o.stateCode)) {
                orderedMap.set(String(o.stateCode).toUpperCase(), { stateCode: o.stateCode, name: o.name });
            }
        }
        // Append Waystar-mapped states that have a file but weren't tracked.
        for (const acct of waystar_config_1.WAYSTAR_ACCOUNTS) {
            const st = acct.stateCode.toUpperCase();
            if (!orderedMap.has(st) && findLatestSelectedRecords(acct.stateCode)) {
                orderedMap.set(st, { stateCode: acct.stateCode, name: acct.officeName });
            }
        }
        // Fallback: if still empty, attempt all Waystar-mapped offices.
        let ordered = Array.from(orderedMap.values());
        if (ordered.length === 0) {
            ordered = waystar_config_1.WAYSTAR_ACCOUNTS.map(a => ({ stateCode: a.stateCode, name: a.officeName }));
        }

        waystarLock = { running: true, stateCode: "ALL", startedAt: Date.now() };
        console.log(`🔒 Waystar ALL lock acquired (${ordered.length} office(s) to attempt)${submit === true ? " (SUBMIT ENABLED)" : " (dry run)"}`);
        try {
            const result = await (0, waystar_processor_1.processWaystarForAllOffices)(ordered, { submit: submit === true });
            res.json({ success: true, result });
        } finally {
            console.log(`🔓 Waystar ALL lock released`);
            waystarLock = { running: false, stateCode: null, startedAt: null };
        }
    } catch (error) {
        console.error("Waystar ALL failed:", error);
        res.status(500).json({ success: false, error: error instanceof Error ? error.message : "Unknown error" });
    }
});
// API endpoint to stop automation
app.post("/stop-automation", (req, res) => {
    console.log("⚠️  STOP REQUESTED BY USER");
    stopRequested = true;
    broadcastLog("⚠️  STOP REQUESTED - Automation will stop after current record...");
    // Lock will be released when the automation function returns (after it detects the stop flag)
    res.json({ success: true, message: "Stop requested - will stop gracefully after current record" });
});
// API endpoint to check automation status
app.get("/automation-status", (req, res) => {
    if (automationLock.running) {
        const runningFor = Math.round((Date.now() - automationLock.startedAt) / 1000);
        res.json({ running: true, office: automationLock.office, runningForSeconds: runningFor, startedBy: automationLock.startedBy });
    } else {
        res.json({ running: false });
    }
});
// ---------------------------------------------------------------------------
// Download the files each run EMAILED (use when email is not working).
//   GET  /files/today            → page: attachments grouped by email run, tick + zip
//                                  (?from=YYYY-MM-DD&to=YYYY-MM-DD range; ?date= still works)
//   POST /files/zip              → zip of the ticked files
//   POST /files/delete           → delete the ticked files (confirm dialog in the page)
//   GET  /files/today.zip        → every emailed file for the day
//   GET  /files/download?f=<key> → a single file
// Optional ?date=YYYY-MM-DD (default: today, server time) and ?q=<text> filter.
// Source of truth is downloads/email-manifest.json, written by the Kinnser run just
// before it sends the email (so failed sends are still listed). Downloads resolve
// only against that list — never against an arbitrary path from the request.
// ---------------------------------------------------------------------------
function emailFileType(name) {
    const n = name.toLowerCase();
    if (n.endsWith(".pdf")) return "Paper claim PDF";
    if (n.startsWith("ready-to-send-summary")) return "Ready To Send summary";
    if (n.startsWith("ready-to-send-electronic")) return "Electronic claims";
    if (n.startsWith("summary-")) return "All-offices summary";
    if (n.startsWith("selected-records")) return "Ready tab (selected records)";
    return "File";
}
function readEmailManifestFile() {
    try {
        const p = path_1.join(process.cwd(), "downloads", "email-manifest.json");
        if (!fs_1.existsSync(p)) return [];
        const d = JSON.parse(fs_1.readFileSync(p, "utf8"));
        return Array.isArray(d) ? d : [];
    } catch (e) { return []; }
}
function fileInfo(full) {
    const base = path_1.basename(full);
    try {
        const st = fs_1.statSync(full);
        if (!st.isFile()) return null;
        return { key: full, name: base, full, size: st.size, mtime: st.mtime, missing: false, type: emailFileType(base) };
    } catch (e) {
        return { key: full, name: base, full, size: 0, mtime: null, missing: true, type: emailFileType(base) };
    }
}
// The files each Kinnser run EMAILED on the given (server-local) day, taken from
// downloads/email-manifest.json — exactly the attachments of that run's email:
// per-office selected-records Excel, the all-offices SUMMARY Excel (multi-office
// runs), the Ready-To-Send summary + electronic-claims Excel, and paper-claim PDFs.
// Runs from before the manifest existed fall back to the old name-contains-date scan.
function emailRunsForDate(range, q) {
    const { format } = require("date-fns");
    const needle = (q || "").toLowerCase();
    const keep = (f) => f && (!needle || f.name.toLowerCase().includes(needle));
    const dayOf = (e) => { try { return format(new Date(e.at), "yyyy-MM-dd"); } catch (x) { return ""; } };
    const inRange = (d) => d >= range.from && d <= range.to;     // yyyy-MM-dd compares correctly as text
    const dayEntries = readEmailManifestFile().filter(e => { const d = dayOf(e); return d && inRange(d); });
    // Days the manifest knows about (even if every file was later deleted / filtered out).
    const coveredDays = new Set(dayEntries.map(dayOf));
    const runs = dayEntries
        .map(e => ({
            id: e.id, legacy: false, at: new Date(e.at), offices: e.offices || [],
            emailSent: !!e.emailSent, error: e.error || null,
            files: (e.files || []).map(fileInfo).filter(keep)
        }))
        .filter(r => r.files.length > 0);
    // For days the manifest covers, trust it — do NOT fall back, or deleted/other files that
    // merely have that date in their name would reappear.
    // Fallback ONLY for days in the range with no manifest entries (runs from before the
    // manifest existed): just the file kinds the email attaches, with the date in the name.
    const cwd = process.cwd();
    const files = [];
    const EMAIL_NAME = /^(selected-records|summary-|ready-to-send-)/i;
    const scan = (dir, exts, nameRe) => {
        try {
            for (const f of fs_1.readdirSync(dir)) {
                if (!nameRe.test(f)) continue;     // also skips FAILED-records / waystar reports, etc.
                const dm = f.match(/(\d{4}-\d{2}-\d{2})/);
                if (dm && inRange(dm[1]) && !coveredDays.has(dm[1]) && exts.some(x => f.endsWith(x))) {
                    const fi = fileInfo(path_1.join(dir, f));
                    if (keep(fi)) files.push(fi);
                }
            }
        } catch (e) { /* ignore */ }
    };
    scan(cwd, [".xlsx"], EMAIL_NAME);
    if (fs_1.existsSync(path_1.join(cwd, "downloads"))) scan(path_1.join(cwd, "downloads"), [".pdf"], /^paper-claim-/i);
    if (files.length === 0) return runs;
    return runs.concat([{ id: "legacy", legacy: true, at: null, offices: [], emailSent: null, error: null, files }]);
}
function listFilesForDate(range, q) {
    const seen = new Set(), out = [];
    for (const r of emailRunsForDate(range, q)) {
        for (const f of r.files) if (!seen.has(f.key)) { seen.add(f.key); out.push(f); }
    }
    return out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
}

// Minimal ZIP writer (stored, no compression — xlsx/pdf are already compressed).
const ZIP_CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();
function zipCrc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = ZIP_CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}
function buildStoredZip(entries) {
    const locals = [], centrals = [];
    let offset = 0;
    const used = new Set();
    for (const e of entries) {
        let name = e.name;
        if (used.has(name)) name = e.dupPrefix + "_" + name;   // keep names unique
        used.add(name);
        const nameBuf = Buffer.from(name, "utf8");
        const data = e.data;
        const crc = zipCrc32(data);
        const d = e.mtime instanceof Date ? e.mtime : new Date();
        const dosTime = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF;
        const dosDate = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
        lh.writeUInt16LE(0, 8); lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
        lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
        locals.push(lh, nameBuf, data);
        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
        ch.writeUInt16LE(0, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14);
        ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
        ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
        ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
        centrals.push(ch, nameBuf);
        offset += lh.length + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, centralBuf, eocd]);
}
// Date range for the files pages: ?from=YYYY-MM-DD&to=YYYY-MM-DD (either may be omitted;
// the old single ?date= still works). Defaults to today; a reversed range is swapped; the
// span is capped at 366 days. Dates are server-local, like the rest of the page.
function filesRangeParam(req) {
    const { format } = require("date-fns");
    const src = Object.assign({}, req.query || {}, req.body || {});
    const valid = (v) => {
        const t = String(v || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return "";
        const [y, m, d] = t.split("-").map(Number);
        const dt = new Date(y, m - 1, d);
        return format(dt, "yyyy-MM-dd") === t ? t : "";     // rejects 2026-02-31 etc.
    };
    const today = format(new Date(), "yyyy-MM-dd");
    let from = valid(src.from), to = valid(src.to);
    const single = valid(src.date);
    if (!from && !to && single) from = to = single;
    if (!from && !to) from = to = today;
    if (!from) from = to;
    if (!to) to = from;
    if (from > to) { const t = from; from = to; to = t; }
    let clamped = false;
    const [ty, tm, td] = to.split("-").map(Number);
    const floor = format(new Date(ty, tm - 1, td - 365), "yyyy-MM-dd");
    if (from < floor) { from = floor; clamped = true; }
    const same = from === to;
    return {
        from, to, clamped, same,
        label: same ? from : from + " → " + to,
        slug: same ? from : from + "_to_" + to,
        qs: "from=" + from + "&to=" + to
    };
}
function sendZip(res, files, range) {
    const entries = files.map(f => ({ name: f.name, data: fs_1.readFileSync(f.full), mtime: f.mtime || new Date(), dupPrefix: "dup" }));
    const zip = buildStoredZip(entries);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="billing-files-${range.slug}.zip"`);
    res.setHeader("Content-Length", zip.length);
    res.end(zip);
}
app.get("/files/today", (req, res) => {
    const range = filesRangeParam(req);
    const q = String(req.query.q || "").trim();
    const runs = emailRunsForDate(range, q);
    const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const fmtSize = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : (n / 1024).toFixed(1) + " KB";
    const all = listFilesForDate(range, q);
    const present = all.filter(f => !f.missing);
    const rq = range.qs;                                      // from=..&to=..
    // Quick ranges (server-local dates).
    const { format: fmtDate } = require("date-fns");
    const dayAgo = (n) => { const d = new Date(); return fmtDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n), "yyyy-MM-dd"); };
    const monthStart = (() => { const d = new Date(); return fmtDate(new Date(d.getFullYear(), d.getMonth(), 1), "yyyy-MM-dd"); })();
    const todayStr = dayAgo(0);
    const chips = [
        ["Today", todayStr, todayStr], ["Yesterday", dayAgo(1), dayAgo(1)],
        ["Last 7 days", dayAgo(6), todayStr], ["Last 30 days", dayAgo(29), todayStr], ["This month", monthStart, todayStr]
    ].map(([label, f, t]) => {
        const on = range.from === f && range.to === t;
        return `<a class="chip${on ? " on" : ""}" href="/files/today?from=${f}&amp;to=${t}${q ? "&amp;q=" + encodeURIComponent(q) : ""}"${on ? ' aria-current="true"' : ""}>${label}</a>`;
    }).join("");
    const totalBytes = present.reduce((a, f) => a + f.size, 0);

    // Result banner after a delete (numbers + an optional error text from the server redirect).
    const num = (v) => { const n = parseInt(v, 10); return isFinite(n) && n > 0 ? n : 0; };
    const nDel = num(req.query.deleted), nClean = num(req.query.cleaned);
    const errText = String(req.query.err || "").slice(0, 300);
    let flash = "";
    if (nDel || nClean) {
        const parts = [];
        if (nDel) parts.push("deleted " + nDel + " file" + (nDel === 1 ? "" : "s"));
        if (nClean) parts.push("removed " + nClean + " stale entr" + (nClean === 1 ? "y" : "ies") + " from the list");
        const msg = parts.join(", ");
        flash += `<div class="flash ok" role="status">✓ ${esc(msg.charAt(0).toUpperCase() + msg.slice(1))}.</div>`;
    }
    if (errText) flash += `<div class="flash bad" role="alert">⚠ ${esc(errText)}</div>`;

    const cards = runs.map((r, ri) => {
        const badge = r.legacy
            ? `<span class="badge warn">found by file name</span>`
            : r.emailSent
                ? `<span class="badge ok">email sent</span>`
                : `<span class="badge bad">email NOT sent</span>`;
        const sub = r.legacy
            ? "No email record for " + (range.same ? "this date" : "these dates") + " — listed by the date in the file name."
            : esc((r.offices || []).join(", ") || "run") + (!r.emailSent && r.error ? " · " + esc(r.error) : "");
        const title = r.legacy ? "Files without an email record" : esc(range.same ? r.at.toLocaleTimeString() : r.at.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + r.at.toLocaleTimeString());
        const rows = r.files.map(f => {
            const cb = `<input type="checkbox" name="k" value="${esc(f.key)}" class="fchk" data-run="${ri}" data-size="${f.missing ? 0 : f.size}" data-name="${esc(f.name)}" data-missing="${f.missing ? 1 : 0}" aria-label="Select ${esc(f.name)}" checked>`;
            return f.missing
                ? `<tr class="gone"><td class="c">${cb}</td><td>${esc(f.name)}<div class="hint">already deleted — selecting it removes it from this list</div></td><td>${esc(f.type)}</td><td class="r">—</td></tr>`
                : `<tr><td class="c">${cb}</td><td><a href="/files/download?${rq}&amp;f=${encodeURIComponent(f.key)}">${esc(f.name)}</a></td><td>${esc(f.type)}</td><td class="r">${fmtSize(f.size)}</td></tr>`;
        }).join("");
        return `<section class="card"><header class="cardhead"><label class="runsel"><input type="checkbox" class="runchk" data-run="${ri}" aria-label="Select all files in this run"><span class="rtitle">${title}</span></label><span class="rsub">${sub}</span>${badge}</header><table><tbody>${rows}</tbody></table></section>`;
    }).join("");

    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Emailed files ${esc(range.label)}</title>
<style>
*{box-sizing:border-box}[hidden]{display:none!important}
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#f7fafc;color:#2d3748}
.wrap{max-width:1040px;margin:0 auto;padding:24px 20px 60px}
h1{font-size:22px;margin:0 0 4px}.sub{color:#718096;font-size:13px;line-height:1.5}
.filters{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:16px 0}
.filters input{padding:7px 9px;border:1px solid #cbd5e0;border-radius:6px;font-size:14px}
.btn{display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border-radius:7px;border:1px solid #cbd5e0;background:#fff;color:#2d3748;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer}
.btn:hover{background:#edf2f7}.btn.primary{background:#2b6cb0;border-color:#2b6cb0;color:#fff}.btn.primary:hover{background:#2c5282}
.btn.danger{background:#fff5f5;border-color:#feb2b2;color:#c53030}.btn.danger:hover{background:#fed7d7}
.btn.danger.solid{background:#c53030;border-color:#c53030;color:#fff}.btn.danger.solid:hover{background:#9b2c2c}
.btn:disabled{opacity:.45;cursor:not-allowed}
.toolbar{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:10px 14px;margin:0 0 16px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.toolbar .spacer{flex:1}.master{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;margin:0 0 14px;overflow:hidden}
.cardhead{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 14px;background:#f7fafc;border-bottom:1px solid #e2e8f0}
.runsel{display:flex;align-items:center;gap:8px;font-weight:700;font-size:14px}.rsub{color:#718096;font-size:13px;flex:1;min-width:120px}
.badge{font-size:12px;font-weight:600;padding:3px 9px;border-radius:999px}
.badge.ok{background:#c6f6d5;color:#22543d}.badge.bad{background:#fed7d7;color:#9b2c2c}.badge.warn{background:#feebc8;color:#7b341e}
table{border-collapse:collapse;width:100%}td{padding:8px 14px;border-bottom:1px solid #edf2f7;font-size:14px;vertical-align:top}
tr:last-child td{border-bottom:0}td.c{width:36px}td.r{text-align:right;white-space:nowrap;color:#4a5568}
tr.gone td{color:#a0aec0}.hint{font-size:12px;color:#a0aec0}
a{color:#2b6cb0}input[type=checkbox]{width:16px;height:16px;cursor:pointer}
.flash{padding:10px 14px;border-radius:8px;font-size:14px;margin:0 0 12px}.flash.ok{background:#f0fff4;border:1px solid #9ae6b4;color:#22543d}.flash.bad{background:#fff5f5;border:1px solid #feb2b2;color:#9b2c2c}
.range{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0 0}
.chip{display:inline-block;padding:5px 12px;border:1px solid #cbd5e0;border-radius:999px;background:#fff;color:#2d3748;font-size:13px;text-decoration:none}
.chip:hover{background:#edf2f7}.chip.on{background:#2b6cb0;border-color:#2b6cb0;color:#fff}
.empty{background:#fff;border:1px dashed #cbd5e0;border-radius:10px;padding:28px;text-align:center;color:#718096}
dialog{border:0;border-radius:12px;padding:22px 24px;max-width:480px;width:calc(100% - 32px);box-shadow:0 20px 50px rgba(0,0,0,.3)}
dialog::backdrop{background:rgba(26,32,44,.55)}dialog h2{margin:0 0 8px;font-size:18px}dialog p{margin:0 0 10px;font-size:14px;color:#4a5568;line-height:1.5}
dialog ul{margin:0 0 12px;padding:8px 8px 8px 26px;background:#f7fafc;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;max-height:180px;overflow:auto;word-break:break-all}
.ack{display:flex;align-items:center;gap:8px;font-size:14px;margin:0 0 14px}.dlgbtns{display:flex;justify-content:flex-end;gap:10px}
</style></head><body><div class="wrap">
<h1>Files sent by email — ${esc(range.label)}</h1>
<div class="sub">The Excel and PDF attachments each run emails: Ready-tab selected-records, all-offices SUMMARY, Ready To Send summary, electronic claims and paper-claim PDFs. ${present.length} file(s), ${fmtSize(totalBytes)} · server time.${range.clamped ? " Range limited to the last 366 days." : ""}</div>
<div class="range" role="group" aria-label="Quick ranges">${chips}</div>
<form method="get" class="filters" aria-label="Date range and filter"><label>From <input type="date" name="from" id="rfrom" value="${esc(range.from)}"></label>
<label>To <input type="date" name="to" id="rto" value="${esc(range.to)}"></label>
<label>Filter <input name="q" value="${esc(q)}" placeholder="e.g. Taunton, MA, paper-claim"></label><button class="btn">Show / refresh</button>
${present.length ? `<a class="btn" href="/files/today.zip?${rq}${q ? "&amp;q=" + encodeURIComponent(q) : ""}">Download all as .zip</a>` : ""}</form>
<script>(function(){var f=document.getElementById('rfrom'),t=document.getElementById('rto');if(!f||!t)return;
f.addEventListener('change',function(){if(f.value&&(!t.value||t.value<f.value))t.value=f.value;});
t.addEventListener('change',function(){if(t.value&&(!f.value||f.value>t.value))f.value=t.value;});})();</script>
${flash}
${all.length ? `<form method="post" action="/files/zip" id="zf">
<input type="hidden" name="from" value="${esc(range.from)}"><input type="hidden" name="to" value="${esc(range.to)}">
<div class="toolbar" role="toolbar" aria-label="Bulk actions">
<label class="master"><input type="checkbox" id="master" aria-label="Select all files"><span id="selText">0 selected</span></label>
<span class="spacer"></span>
<button type="submit" class="btn primary" id="zipBtn">⬇ Download selected (.zip)</button>
<button type="button" class="btn danger" id="delBtn">🗑 Delete selected…</button>
</div>
${cards}
</form>
<form method="post" action="/files/delete" id="df"><input type="hidden" name="from" value="${esc(range.from)}"><input type="hidden" name="to" value="${esc(range.to)}"><input type="hidden" name="q" value="${esc(q)}"></form>
<dialog id="delDlg" aria-labelledby="delTitle" aria-describedby="delDesc">
<h2 id="delTitle">Delete files?</h2><p id="delDesc"></p><ul id="delList"></ul>
<label class="ack" id="ackRow" hidden><input type="checkbox" id="ack"> I understand this cannot be undone</label>
<div class="dlgbtns"><button type="button" class="btn" id="delCancel">Cancel</button><button type="button" class="btn danger solid" id="delConfirm">Delete permanently</button></div>
</dialog>` : `<div class="empty">No emailed files found for ${esc(range.label)}${q ? " matching &quot;" + esc(q) + "&quot;" : ""}.<br>Run an office first, or pick another date range.</div>`}
<p style="margin-top:26px"><a href="/billing">← Back to billing</a></p>
</div>
<script>
(function(){
  var form=document.getElementById('zf'); if(!form) return;
  var boxes=[].slice.call(form.querySelectorAll('.fchk'));
  var runBoxes=[].slice.call(form.querySelectorAll('.runchk'));
  var master=document.getElementById('master'), selText=document.getElementById('selText');
  var zipBtn=document.getElementById('zipBtn'), delBtn=document.getElementById('delBtn');
  var dlg=document.getElementById('delDlg'), df=document.getElementById('df');
  var list=document.getElementById('delList'), ackRow=document.getElementById('ackRow'), ack=document.getElementById('ack');
  var confirmBtn=document.getElementById('delConfirm'), cancelBtn=document.getElementById('delCancel');
  function fmt(n){return n>=1048576?(n/1048576).toFixed(1)+' MB':(n/1024).toFixed(1)+' KB';}
  function uniq(onlyChecked){var seen={},out=[];boxes.forEach(function(b){if((!onlyChecked||b.checked)&&!seen[b.value]){seen[b.value]=1;out.push(b);}});return out;}
  function refresh(){
    var sel=uniq(true), tot=uniq(false).length;
    var bytes=sel.reduce(function(a,b){return a+Number(b.getAttribute('data-size')||0);},0);
    selText.textContent=sel.length===0?'None selected':(sel.length+' of '+tot+' selected \u00b7 '+fmt(bytes));
    master.checked=tot>0&&sel.length===tot; master.indeterminate=sel.length>0&&sel.length<tot;
    zipBtn.disabled=sel.length===0; delBtn.disabled=sel.length===0;
    runBoxes.forEach(function(rb){
      var rs=boxes.filter(function(b){return b.getAttribute('data-run')===rb.getAttribute('data-run');});
      var n=rs.filter(function(b){return b.checked;}).length;
      rb.checked=rs.length>0&&n===rs.length; rb.indeterminate=n>0&&n<rs.length;
    });
  }
  boxes.forEach(function(b){b.addEventListener('change',refresh);});
  master.addEventListener('change',function(){boxes.forEach(function(b){b.checked=master.checked;});refresh();});
  runBoxes.forEach(function(rb){rb.addEventListener('change',function(){
    boxes.forEach(function(b){if(b.getAttribute('data-run')===rb.getAttribute('data-run'))b.checked=rb.checked;});refresh();});});
  function submitDelete(sel){
    [].slice.call(df.querySelectorAll('input[name=k]')).forEach(function(n){n.remove();});
    sel.forEach(function(b){var i=document.createElement('input');i.type='hidden';i.name='k';i.value=b.value;df.appendChild(i);});
    df.submit();
  }
  delBtn.addEventListener('click',function(){
    var sel=uniq(true); if(!sel.length) return;
    var real=sel.filter(function(b){return b.getAttribute('data-missing')!=='1';});
    var stale=sel.length-real.length;
    var bytes=real.reduce(function(a,b){return a+Number(b.getAttribute('data-size')||0);},0);
    var staleTxt=stale+' already-deleted entr'+(stale===1?'y':'ies');
    document.getElementById('delTitle').textContent=real.length
      ? 'Delete '+real.length+' file'+(real.length===1?'':'s')+'?'
      : 'Remove '+stale+' stale entr'+(stale===1?'y':'ies')+'?';
    document.getElementById('delDesc').textContent=real.length
      ? 'This permanently deletes '+fmt(bytes)+' from the server. It cannot be undone.'+(stale?' '+staleTxt+' will also be removed from the list.':'')
      : 'These files are already gone from the server; this only clears them from the list.';
    list.textContent='';
    real.slice(0,8).forEach(function(b){var li=document.createElement('li');li.textContent=b.getAttribute('data-name');list.appendChild(li);});
    if(real.length>8){var more=document.createElement('li');more.textContent='\u2026and '+(real.length-8)+' more';list.appendChild(more);}
    list.hidden=real.length===0;
    ackRow.hidden=!(sel.length>=5); ack.checked=false; confirmBtn.disabled=!ackRow.hidden;
    if(typeof dlg.showModal!=='function'){ if(window.confirm('Permanently delete '+real.length+' file(s)? This cannot be undone.')) submitDelete(sel); return; }
    dlg.showModal(); cancelBtn.focus();
  });
  ack.addEventListener('change',function(){confirmBtn.disabled=!ack.checked;});
  cancelBtn.addEventListener('click',function(){dlg.close();});
  dlg.addEventListener('click',function(e){if(e.target===dlg)dlg.close();});
  confirmBtn.addEventListener('click',function(){var sel=uniq(true);dlg.close();submitDelete(sel);});
  refresh();
})();
</script></body></html>`);
});
// Delete the selected files. Only files on the day's emailed list can be removed (the
// request carries keys, never trusted as paths), only inside the project folder, never
// while a billing run is active, and same-origin only. Also prunes them (and any
// already-missing entries that were selected) from downloads/email-manifest.json.
app.post("/files/delete", express_1.default.urlencoded({ extended: false, limit: "1mb" }), (req, res) => {
    const range = filesRangeParam(req);
    const q = String((req.body && req.body.q) || "").trim();
    const back = (params) => res.redirect(303, "/files/today?" + range.qs + (q ? "&q=" + encodeURIComponent(q) : "") + (params || ""));
    const origin = req.headers.origin;
    if (origin) {
        try { if (new URL(origin).host !== req.headers.host) return res.status(403).send("Cross-site request blocked."); }
        catch (e) { return res.status(403).send("Bad origin."); }
    }
    if (automationLock.running) {
        return back("&err=" + encodeURIComponent("A billing run is in progress — wait for it to finish before deleting files."));
    }
    let keys = req.body && req.body.k;
    keys = Array.isArray(keys) ? keys : (keys ? [keys] : []);
    const want = new Set(keys.map(String));
    if (want.size === 0) return back("&err=" + encodeURIComponent("No files were selected."));
    const targets = listFilesForDate(range, "").filter(f => want.has(f.key));
    if (targets.length === 0) return back("&err=" + encodeURIComponent("Those files are no longer in the list — nothing was deleted."));

    let root = process.cwd();
    try { root = fs_1.realpathSync(root); } catch (e) { /* keep cwd */ }
    const removed = new Set();
    const failures = [];
    let deleted = 0, cleaned = 0;
    for (const f of targets) {
        if (f.missing) { removed.add(f.full); cleaned++; continue; }
        try {
            const real = fs_1.realpathSync(f.full);
            if (real !== root && !real.startsWith(root + path_1.sep)) throw Object.assign(new Error("outside the project folder"), { code: "OUTSIDE" });
            fs_1.unlinkSync(f.full);
            removed.add(f.full);
            deleted++;
        } catch (e) {
            if (e && e.code === "ENOENT") { removed.add(f.full); cleaned++; }
            else failures.push(f.name + " (" + ((e && (e.code || e.message)) || "error") + ")");
        }
    }
    if (removed.size > 0) {
        try {
            const mp = path_1.join(process.cwd(), "downloads", "email-manifest.json");
            if (fs_1.existsSync(mp)) {
                const abs = (p) => path_1.isAbsolute(p) ? p : path_1.join(process.cwd(), p);
                const next = readEmailManifestFile()
                    // Keep an entry even when it ends up with no files: its existence tells the
                    // list page this date is manifest-covered, so it shows "no files" instead
                    // of falling back to scanning file names.
                    .map(e => Object.assign({}, e, { files: (e.files || []).filter(p => !removed.has(abs(p))) }));
                fs_1.writeFileSync(mp, JSON.stringify(next, null, 2));
            }
        } catch (e) { console.error("manifest prune failed:", e.message || e); }
    }
    console.log(`🗑️  /files/delete (${range.label}): deleted ${deleted}, cleaned ${cleaned}, failed ${failures.length}`);
    failures.forEach(f => console.log(`   ✗ ${f}`));
    const extra = (deleted ? "&deleted=" + deleted : "") + (cleaned ? "&cleaned=" + cleaned : "") +
        (failures.length ? "&err=" + encodeURIComponent(failures.length + " file" + (failures.length === 1 ? "" : "s") + " could not be deleted: " + failures.slice(0, 3).join(", ") + (failures.length > 3 ? ", …" : "")) : "");
    return back(extra);
});
// Zip exactly the files that were ticked (keys are re-resolved against the day's list).
app.post("/files/zip", express_1.default.urlencoded({ extended: false, limit: "1mb" }), (req, res) => {
    const range = filesRangeParam(req);
    let keys = req.body && req.body.k;
    keys = Array.isArray(keys) ? keys : (keys ? [keys] : []);
    const want = new Set(keys.map(String));
    const files = listFilesForDate(range, "").filter(f => !f.missing && want.has(f.key));
    if (files.length === 0) return res.status(404).send("No matching files (they may have changed — go back and refresh).");
    try { sendZip(res, files, range); }
    catch (e) { console.error("zip build failed:", e); res.status(500).send("Could not build zip: " + (e.message || e)); }
});
// Every emailed file for the day in one zip.
app.get("/files/today.zip", (req, res) => {
    const range = filesRangeParam(req);
    const q = String(req.query.q || "").trim();
    const files = listFilesForDate(range, q).filter(f => !f.missing);
    if (files.length === 0) return res.status(404).send(`No files found for ${range.label}`);
    try { sendZip(res, files, range); }
    catch (e) { console.error("zip build failed:", e); res.status(500).send("Could not build zip: " + (e.message || e)); }
});
app.get("/files/download", (req, res) => {
    const range = filesRangeParam(req);
    const key = String(req.query.f || "");
    // Resolve only against the range's emailed-file list; never use the input as a path.
    const hit = listFilesForDate(range, "").find(x => x.key === key && !x.missing);
    if (!hit) return res.status(404).send("File not found");
    res.download(hit.full, hit.name);
});

// API endpoint to manually send email with today's files
app.post("/send-email", async (req, res) => {
    try {
        const { officeName, stateCode } = req.body || {};
        const fs = require('fs');
        const path = require('path');
        const { format } = require('date-fns');
        const { sendEmail } = require('./email-helper');
        const today = format(new Date(), 'yyyy-MM-dd');
        const cwd = process.cwd();
        // Find today's files - all xlsx and pdf with today's date
        const allFiles = fs.readdirSync(cwd);
        const todayFiles = allFiles.filter(f => f.includes(today) && (f.endsWith('.xlsx') || f.endsWith('.pdf')));
        // Also check downloads folder
        const downloadsPath = path.join(cwd, 'downloads');
        let downloadFiles = [];
        if (fs.existsSync(downloadsPath)) {
            downloadFiles = fs.readdirSync(downloadsPath)
                .filter(f => f.includes(today) && f.endsWith('.pdf'))
                .map(f => path.join(downloadsPath, f));
        }
        const attachments = [...todayFiles.map(f => path.join(cwd, f)), ...downloadFiles];
        if (attachments.length === 0) {
            return res.json({ success: false, message: `No files found for today (${today}) for ${officeName || 'any office'}` });
        }
        const emailBody = `
Manual Email Send - Kinnser Billing Automation
Generated: ${format(new Date(), 'yyyy-MM-dd HH:mm:ss')}
Office: ${officeName || 'Unknown'}

This email was triggered manually because the automated email failed to send.

ATTACHED FILES (${attachments.length}):
${attachments.map(f => `  - ${path.basename(f)}`).join('\n')}
`;
        await sendEmail({
            to: process.env.EMAIL_RECIPIENTS || "nvenu@solifetec.com",
            subject: `Kinnser Billing Report - ${officeName || 'Manual'} - ${today} [MANUAL SEND]`,
            body: emailBody,
            attachments: attachments
        });
        console.log(`✓ Manual email sent with ${attachments.length} attachments for ${officeName}`);
        broadcastLog(`✓ Manual email sent with ${attachments.length} attachments for ${officeName}`);
        res.json({ success: true, message: `Email sent with ${attachments.length} files`, files: attachments.map(f => path.basename(f)) });
    } catch (error) {
        console.error(`✗ Failed to send manual email:`, error.message || error);
        res.json({ success: false, message: `Failed: ${error.message}` });
    }
});
app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
    console.log(`Open your browser and visit: http://localhost:${PORT}`);
});
// =====================================================================
// DAILY AUTOMATED SCHEDULER
// Runs every day at 11:00 AM IST (05:30 UTC).
// Processes offices/insurances in a fixed sequence with a 15-second
// break between every step. If a step fails, it is logged and a
// notification is sent, and the chain continues with the next step.
// =====================================================================
const SCHEDULE_BREAK_MS = 15 * 1000; // 15-second break between steps
// Schedule time (IST). Configurable via .env (SCHEDULE_HOUR_IST / SCHEDULE_MINUTE_IST).
// Defaults to 11:00 AM IST if not set or invalid. Editing .env avoids touching this file.
const SCHEDULE_HOUR_IST = (() => { const h = parseInt(process.env.SCHEDULE_HOUR_IST, 10); return Number.isInteger(h) && h >= 0 && h <= 23 ? h : 11; })();
const SCHEDULE_MINUTE_IST = (() => { const m = parseInt(process.env.SCHEDULE_MINUTE_IST, 10); return Number.isInteger(m) && m >= 0 && m <= 59 ? m : 0; })();
// Office value lookup by name (from office-config)
function officeValueByName(name) {
    const office = office_config_1.OFFICES.find(o => o.name === name);
    if (!office) {
        console.error(`⚠️  Scheduler: office "${name}" not found in office-config`);
        return null;
    }
    return office.value;
}
// The daily processing chain, in order.
// type 'office'   -> run all insurances for that office (selectedInsurances = null)
// type 'insurance'-> run Taunton (MA) filtered to the given insurance name(s)
function buildDailyChain() {
    const taunton = officeValueByName("Nightingale - Taunton");
    // MA insurances already handled individually (excluded from the final "rest" run)
    const maHandledIndividually = [
        "Senior whole Health (BID)",
        "Senior whole Health",
        "COMMONWEALTH CARE ALLIANCE",
        "FALLON COMMUNITY HEALTH PLAN MAV",
        "FALLON COMMUNITY HEALTH PLAN",
        "Tufts Health Plan",
        "United health care MA"
    ];
    // Compute the "rest" of Taunton's processable MA insurances (everything not handled above)
    let maRest = [];
    try {
        const allMA = insuranceHelper.getProcessableInsurancesByLocation("MA");
        const handledLower = maHandledIndividually.map(n => n.toLowerCase().trim());
        maRest = allMA.filter(n => !handledLower.includes(n.toLowerCase().trim()));
    }
    catch (e) {
        console.error("⚠️  Scheduler: failed to compute MA 'rest' insurances:", e.message);
    }
    const chain = [
        { label: "Aspire - Scottsdale (all)", officeValue: officeValueByName("Aspire - Scottsdale"), insurances: null },
        { label: "Nightingale - Stamford (all)", officeValue: officeValueByName("Nightingale - Stamford"), insurances: null },
        { label: "Aspire - San Diego (all)", officeValue: officeValueByName("Aspire - San Diego"), insurances: null },
        { label: "Nightingale - Pompano Beach (all)", officeValue: officeValueByName("Nightingale - Pompano Beach"), insurances: null },
        { label: "Nightingale - Willowbrook (all)", officeValue: officeValueByName("Nightingale - Willowbrook"), insurances: null },
        { label: "Nightingale - Minnetonka (all)", officeValue: officeValueByName("Nightingale - Minnetonka"), insurances: null },
        { label: "Nightingale - Las Vegas (all)", officeValue: officeValueByName("Nightingale - Las Vegas"), insurances: null },
        { label: "Aspire - Dublin (all)", officeValue: officeValueByName("Aspire - Dublin"), insurances: null },
        { label: "Aspire - Yuba City (all)", officeValue: officeValueByName("Aspire - Yuba City"), insurances: null },
        // Taunton (MA) by insurance, in order
        { label: "Taunton: Senior whole Health (BID)", officeValue: taunton, insurances: ["Senior whole Health (BID)"] },
        { label: "Taunton: Senior whole Health", officeValue: taunton, insurances: ["Senior whole Health"] },
        { label: "Taunton: COMMONWEALTH CARE ALLIANCE", officeValue: taunton, insurances: ["COMMONWEALTH CARE ALLIANCE"] },
        { label: "Taunton: FALLON COMMUNITY HEALTH PLAN MAV", officeValue: taunton, insurances: ["FALLON COMMUNITY HEALTH PLAN MAV"] },
        { label: "Taunton: FALLON COMMUNITY HEALTH PLAN", officeValue: taunton, insurances: ["FALLON COMMUNITY HEALTH PLAN"] },
        { label: "Taunton: Tufts Health Plan", officeValue: taunton, insurances: ["Tufts Health Plan"] },
        { label: "Taunton: United health care MA", officeValue: taunton, insurances: ["United health care MA"] },
        { label: `Taunton: all remaining MA insurances (${maRest.length})`, officeValue: taunton, insurances: maRest }
    ];
    return chain;
}
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
// Send a notification email listing any failed steps.
async function notifyScheduleFailures(failures, startedAt) {
    if (failures.length === 0)
        return;
    try {
        const { sendEmail } = require('./email-helper');
        const { format } = require('date-fns');
        const today = format(new Date(), 'yyyy-MM-dd HH:mm:ss');
        const body = `Kinnser Daily Scheduled Run - FAILURE NOTIFICATION\n` +
            `Run started: ${startedAt}\n` +
            `Generated: ${today}\n\n` +
            `The following ${failures.length} step(s) FAILED during the daily automated run:\n\n` +
            failures.map((f, i) => `${i + 1}. ${f.label}\n   Error: ${f.error}`).join('\n\n') +
            `\n\nThe scheduler continued with the remaining steps after each failure.`;
        await sendEmail({
            to: process.env.EMAIL_RECIPIENTS || "nvenu@solifetec.com",
            subject: `⚠️ Kinnser Daily Run - ${failures.length} step(s) FAILED - ${format(new Date(), 'yyyy-MM-dd')}`,
            body,
            attachments: []
        });
        console.log(`✉️  Failure notification sent for ${failures.length} failed step(s)`);
    }
    catch (e) {
        console.error("⚠️  Scheduler: failed to send failure notification email:", e.message);
    }
}
// Run the full daily chain sequentially.
let scheduledChainRunning = false;
async function runDailyChain(options = {}) {
    // Weekday-only guard: the automated daily run must only run Monday–Friday (IST), not on
    // Saturday or Sunday. Computed in IST since the schedule fires at 11:00 AM IST.
    // A manual trigger can bypass this by passing { force: true }.
    if (!options.force) {
        const istNow = new Date(Date.now() + (5 * 60 + 30) * 60 * 1000); // shift UTC -> IST
        const istDay = istNow.getUTCDay(); // 0 = Sunday, 6 = Saturday (using UTC getters on the shifted time)
        if (istDay === 0 || istDay === 6) {
            const dayName = istDay === 0 ? 'Sunday' : 'Saturday';
            console.log(`⏰ Scheduler: today is ${dayName} (IST) - skipping. Automation runs Monday–Friday only.`);
            return;
        }
    }
    if (scheduledChainRunning) {
        console.log("⚠️  Scheduler: a scheduled chain is already running - skipping this trigger");
        return;
    }
    if (automationLock.running) {
        console.log(`⚠️  Scheduler: a manual run is in progress ("${automationLock.office}") - skipping today's scheduled chain`);
        return;
    }
    scheduledChainRunning = true;
    const startedAt = new Date().toISOString();
    const chain = buildDailyChain();
    const failures = [];
    // Kinnser two-step verification: log in once BEFORE the chain. If the trusted device has
    // expired, this asks for the emailed code (code box on the Billing page + email) and waits
    // up to KINNSER_2FA_SCHEDULED_TIMEOUT_MIN (default 60). Every step then reuses the session.
    try {
        const waitMin = parseInt(process.env.KINNSER_2FA_SCHEDULED_TIMEOUT_MIN, 10) > 0 ? parseInt(process.env.KINNSER_2FA_SCHEDULED_TIMEOUT_MIN, 10) : 60;
        await ensureKinnserLogin("scheduler", waitMin * 60 * 1000);
    }
    catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        console.error(`⛔ Scheduler: Kinnser login failed — today's chain NOT run: ${errMsg}`);
        failures.push({ label: "Kinnser login (two-step verification) — daily chain not run", error: errMsg });
        await notifyScheduleFailures(failures, startedAt);
        scheduledChainRunning = false;
        return;
    }
    console.log(`\n${'='.repeat(80)}`);
    console.log(`⏰ DAILY SCHEDULED CHAIN STARTED (${startedAt}) - ${chain.length} steps`);
    console.log(`${'='.repeat(80)}`);
    broadcastLog(`⏰ Daily scheduled chain started - ${chain.length} steps`);
    for (let i = 0; i < chain.length; i++) {
        const step = chain[i];
        const stepNum = `[${i + 1}/${chain.length}]`;
        if (!step.officeValue) {
            const msg = `Missing office value`;
            console.error(`${stepNum} ⚠️  SKIP "${step.label}": ${msg}`);
            failures.push({ label: step.label, error: msg });
            continue;
        }
        if (Array.isArray(step.insurances) && step.insurances.length === 0) {
            console.log(`${stepNum} ⚠️  SKIP "${step.label}": no insurances to process`);
        }
        else {
            console.log(`\n${stepNum} ▶️  Starting: ${step.label}`);
            broadcastLog(`${stepNum} ▶️  ${step.label}`);
            try {
                await executeAutomation(step.officeValue, step.insurances, 'scheduler');
                console.log(`${stepNum} ✓ Completed: ${step.label}`);
            }
            catch (error) {
                const errMsg = error instanceof Error ? error.message : String(error);
                console.error(`${stepNum} ❌ FAILED: ${step.label} - ${errMsg}`);
                broadcastLog(`${stepNum} ❌ FAILED: ${step.label} - ${errMsg}`);
                failures.push({ label: step.label, error: errMsg });
                // A missing/rejected verification code would make every later step wait too — stop.
                if (/Kinnser (verification|authenticator) code/i.test(errMsg)) {
                    console.error(`⛔ Stopping the daily chain: Kinnser verification code problem`);
                    failures.push({ label: `Remaining ${chain.length - i - 1} step(s) not run`, error: "Stopped after the Kinnser verification code problem" });
                    break;
                }
                // continue with next step
            }
        }
        // 15-second break between steps (not after the last step)
        if (i < chain.length - 1) {
            console.log(`   ⏸️  ${SCHEDULE_BREAK_MS / 1000}s break before next step...`);
            await sleep(SCHEDULE_BREAK_MS);
        }
    }
    console.log(`\n${'='.repeat(80)}`);
    console.log(`⏰ DAILY SCHEDULED CHAIN FINISHED - ${chain.length - failures.length} succeeded, ${failures.length} failed`);
    console.log(`${'='.repeat(80)}`);
    broadcastLog(`⏰ Daily chain finished - ${failures.length} failed`);
    await notifyScheduleFailures(failures, startedAt);
    // Waystar step: correct today's TOB-327 claims, then email the run report.
    try {
        await runWaystarAfterKinnser(startedAt);
    } catch (e) {
        console.error("⚠️  Scheduler: Waystar after Kinnser threw:", e);
    }
    scheduledChainRunning = false;
}
// After the daily Kinnser chain: run Waystar for every Waystar-mapped office that has a
// selected-records Excel from TODAY (the chain's start day, or today if the chain ran past
// midnight), then email the run report (per-claim actions) with the report files attached.
// Disable with WAYSTAR_AFTER_KINNSER=false. Save Draft only when WAYSTAR_SUBMIT=true;
// otherwise it is a dry run (edits made, nothing saved). No per-claim pause (unattended).
async function runWaystarAfterKinnser(chainStartedAt) {
    if (process.env.WAYSTAR_AFTER_KINNSER === 'false') {
        console.log("⏭️  Waystar after Kinnser disabled (WAYSTAR_AFTER_KINNSER=false)");
        return;
    }
    const { format } = require('date-fns');
    const { sendEmail } = require('./email-helper');
    const to = process.env.EMAIL_RECIPIENTS || "nvenu@solifetec.com";
    const dates = Array.from(new Set([format(new Date(chainStartedAt), 'yyyy-MM-dd'), format(new Date(), 'yyyy-MM-dd')]));
    const dayLabel = dates.join(" / ");
    const submit = process.env.WAYSTAR_SUBMIT === 'true';
    const mode = submit ? "Save Draft" : "DRY RUN (edits made, nothing saved)";
    // After the Waystar step, remove selected-records Excel files from previous days.
    const cleanupOldFiles = () => {
        try {
            const c = waystar_processor_1.deleteOldSelectedRecordsFiles(dates);
            return `\nOLD EXCEL CLEANUP: deleted ${c.deleted.length} selected-records file(s) from before ${dates[0]}` +
                (c.deleted.length ? `\n${c.deleted.map(f => `  - ${f}`).join("\n")}` : "") +
                (c.failed.length ? `\nCould not delete:\n${c.failed.map(f => `  - ${f.name}: ${f.error}`).join("\n")}` : "") + "\n";
        } catch (e) {
            console.error(`⚠️  Old selected-records cleanup failed: ${e.message}`);
            return `\nOLD EXCEL CLEANUP FAILED: ${e.message}\n`;
        }
    };
    const notify = async (subject, body, attachments = []) => {
        try { await sendEmail({ to, subject, body, attachments }); console.log(`✉️  Waystar email sent: ${subject}`); }
        catch (e) { console.error(`⚠️  Waystar email failed: ${e.message}`); }
    };
    if (waystarLock.running) {
        const msg = `A Waystar run ("${waystarLock.stateCode}") was already in progress, so the automatic Waystar step was skipped.`;
        console.log(`⚠️  ${msg}`);
        await notify(`⚠️ Waystar run SKIPPED - ${dayLabel}`, msg);
        return;
    }
    const offices = waystar_config_1.WAYSTAR_ACCOUNTS
        .filter(a => waystar_processor_1.findAllSelectedRecordsFiles(a.stateCode, dates).length > 0)
        .map(a => ({ stateCode: a.stateCode, name: a.officeName }));
    if (offices.length === 0) {
        console.log(`⏭️  Waystar after Kinnser: no selected-records files for ${dayLabel} — nothing to do`);
        const cleanup = cleanupOldFiles();
        await notify(`Waystar Run Report - ${dayLabel} - no files`, `No selected-records Excel files were created for ${dayLabel}, so no Waystar claims were processed.\n` + cleanup);
        return;
    }
    console.log(`\n${'='.repeat(80)}\n▶️  WAYSTAR AFTER KINNSER — ${offices.map(o => o.stateCode).join(", ")} | files for ${dayLabel} | ${mode}\n${'='.repeat(80)}`);
    broadcastLog(`▶️  Waystar after Kinnser: ${offices.map(o => o.stateCode).join(", ")} (${mode})`);
    waystarLock = { running: true, stateCode: "AUTO", startedAt: Date.now() };
    let result;
    try {
        result = await waystar_processor_1.processWaystarForAllOffices(offices, { submit, autoConfirm: true, onlyDates: dates });
    } catch (e) {
        result = { success: false, error: e.message, offices: [], report: null };
    } finally {
        waystarLock = { running: false, stateCode: null, startedAt: null };
    }
    const cleanup = cleanupOldFiles();
    const report = result && result.report;
    const t = (report && report.totals) || {};
    const files = report ? [report.xlsxPath, report.txtPath].filter(f => f && fs_1.existsSync(f)) : [];
    let reportText = "";
    try { if (report && report.txtPath) reportText = fs_1.readFileSync(report.txtPath, 'utf8'); } catch (_) {}
    const failedOffices = ((result && result.offices) || []).filter(o => !o.success && !o.skipped);
    const body = `Waystar automatic run after Kinnser\n` +
        `Files from: ${dayLabel}\n` +
        `Mode: ${mode}\n` +
        `Offices: ${offices.map(o => `${o.name} (${o.stateCode})`).join(", ")}\n` +
        (result && result.error ? `\nRUN ERROR: ${result.error}\n` : "") +
        (failedOffices.length ? `\nFAILED OFFICES:\n${failedOffices.map(o => `  - ${o.stateCode}: ${o.error || "unknown error"}`).join("\n")}\n` : "") +
        `\nTOTALS: claims=${t.claims || 0}, saved as draft=${t.savedDraft || 0}, edited=${t.edited || 0}, skipped=${t.skipped || 0}, errors=${t.errored || 0}, ` +
        `not corrected=${t.notCorrected || 0}, 327 not found in Waystar=${t.unmatched327 || 0}\n` +
        cleanup + `\n` +
        (reportText || "(no run report was produced)");
    const subject = `Waystar Run Report - ${dayLabel} - ${t.savedDraft || 0} saved as draft` +
        ((t.errored || failedOffices.length || (result && result.error)) ? " - ⚠️ errors" : "") + (submit ? "" : " [DRY RUN]");
    // List the report on the /files page too (same manifest the Kinnser emails use).
    let manifestId = null;
    try { manifestId = kinnser_billing_automation_1.recordEmailManifest({ offices: ["Waystar " + offices.map(o => o.stateCode).join("/")], files }); } catch (_) {}
    try {
        await sendEmail({ to, subject, body, attachments: files });
        console.log(`✉️  Waystar run report emailed to ${to}`);
        try { kinnser_billing_automation_1.updateEmailManifest(manifestId, { emailSent: true }); } catch (_) {}
    } catch (e) {
        console.error(`⚠️  Waystar run report email failed: ${e.message}`);
        try { kinnser_billing_automation_1.updateEmailManifest(manifestId, { emailSent: false, error: String(e.message || e).slice(0, 300) }); } catch (_) {}
    }
}
// Compute ms until the next 11:00 AM IST (05:30 UTC) and schedule the chain.
function msUntilNextRunIST() {
    const now = new Date();
    // Target time today in UTC that corresponds to 11:00 AM IST (IST = UTC+5:30)
    const targetUtcHour = SCHEDULE_HOUR_IST - 5; // 11 - 5 = 6
    const targetUtcMinute = SCHEDULE_MINUTE_IST - 30; // 0 - 30 = -30 -> handled via Date normalization
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), targetUtcHour, targetUtcMinute, 0, 0));
    // Date.UTC normalizes -30 minutes to 05:30 of the same day.
    if (next.getTime() <= now.getTime()) {
        // Already past for today -> schedule for tomorrow
        next.setUTCDate(next.getUTCDate() + 1);
    }
    return { ms: next.getTime() - now.getTime(), next };
}
function scheduleDailyRun() {
    const { ms, next } = msUntilNextRunIST();
    const hours = Math.floor(ms / 3600000);
    const mins = Math.round((ms % 3600000) / 60000);
    const istLabel = `${String(SCHEDULE_HOUR_IST).padStart(2, "0")}:${String(SCHEDULE_MINUTE_IST).padStart(2, "0")} IST`;
    console.log(`⏰ Daily scheduler armed. Next run: ${next.toISOString()} (UTC) = ${istLabel}. In ~${hours}h ${mins}m.`);
    setTimeout(async () => {
        try {
            await runDailyChain();
        }
        catch (e) {
            console.error("⚠️  Scheduler: runDailyChain threw:", e);
            scheduledChainRunning = false;
        }
        finally {
            // Re-arm for the next day
            scheduleDailyRun();
        }
    }, ms);
}
// Manual trigger endpoint for testing the full chain on demand.
app.post("/run-daily-chain", async (req, res) => {
    if (scheduledChainRunning) {
        return res.status(409).json({ success: false, error: "Daily chain already running" });
    }
    if (automationLock.running) {
        return res.status(409).json({ success: false, error: `Automation already running for "${automationLock.office}"` });
    }
    res.json({ success: true, message: "Daily chain started - watch the logs" });
    // Run in background (do not block the response). Manual trigger bypasses the weekday-only guard.
    runDailyChain({ force: true }).catch(e => console.error("Daily chain error:", e));
});
// Arm the scheduler on startup (can be disabled with DISABLE_SCHEDULER=true)
if (process.env.DISABLE_SCHEDULER === 'true') {
    console.log("⏰ Daily scheduler DISABLED via DISABLE_SCHEDULER=true");
}
else {
    scheduleDailyRun();
}
