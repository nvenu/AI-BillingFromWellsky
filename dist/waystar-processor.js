"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.processWaystarForOffice = processWaystarForOffice;
exports.processWaystarForAllOffices = processWaystarForAllOffices;
exports.parseClaimsCsv = parseClaimsCsv;
exports.enrichSelectedRecordsExcel = enrichSelectedRecordsExcel;
exports.findAllSelectedRecordsFiles = findAllSelectedRecordsFiles;
exports.deleteOldSelectedRecordsFiles = deleteOldSelectedRecordsFiles;
exports.correctAllClaims = correctAllClaims;
require("dotenv/config");
const playwright_1 = require("playwright");
const waystar_config_1 = require("./waystar-config");
const XLSX = __importStar(require("xlsx"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const WAYSTAR_LOGIN_URL = "https://login.zirmed.com/UI/Login";
// Landing page that reliably shows the header account selector. Per the manual
// flow we start here (appid=14) before switching accounts.
const CLAIMS_LISTING_URL = "https://claims.zirmed.com/Claims/Listing/Index?appid=14";
// Editor URL template. We swap the editclaimid value for each claim.
const CLAIM_EDITOR_URL_TEMPLATE =
    "https://claims.zirmed.com/Editor/V5010/Institutional/Main.aspx?&sec=0&draft=N&editclaimid={CLAIM_ID}&origin=ClaimListingNew&workgroupName=undefined&status=Rejected%20by%20Waystar";
// "All Rejected" option value from the CStatus <select>
const ALL_REJECTED_STATUS_VALUE = "12345";

// ---------------------------------------------------------------------------
// Logging (console.log is already captured by the server's broadcaster)
// ---------------------------------------------------------------------------
function log(msg) {
    console.log(msg);
}

// Build the claim editor URL for a given claim id.
function buildClaimUrl(claimId) {
    return CLAIM_EDITOR_URL_TEMPLATE.replace("{CLAIM_ID}", encodeURIComponent(String(claimId).trim()));
}

// ---------------------------------------------------------------------------
// Screenshots (best-effort; mirrors the Kinnser automation debug style)
// ---------------------------------------------------------------------------
async function screenshot(page, name) {
    try {
        const dir = path.join(process.cwd(), "downloads", "waystar-debug");
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_${Date.now()}.png`);
        await page.screenshot({ path: file, fullPage: false });
        log(`  📸 Screenshot: ${file}`);
    } catch (e) {
        // non-fatal
    }
}

// ---------------------------------------------------------------------------
// Step 1: Login
// ---------------------------------------------------------------------------
async function waystarLogin(page) {
    const username = process.env.WAYSTAR_USERNAME;
    const password = process.env.WAYSTAR_PASSWORD;
    if (!username || !password) {
        throw new Error("WAYSTAR_USERNAME / WAYSTAR_PASSWORD not set in .env");
    }
    log(`🔐 Logging into Waystar as ${username}...`);
    await page.goto(WAYSTAR_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(2000);

    // ALREADY LOGGED IN? The persistent browser profile keeps the session, so
    // hitting the login URL may redirect straight to a zirmed app page (no login
    // form). In that case skip the login entirely — otherwise we'd fail looking
    // for a username field that isn't there.
    const curUrl0 = page.url();
    const hasUserField = await page.evaluate(() => {
        const sels = ["#username", "input[name='username' i]", "input[name='UserName']", "input[type='email']"];
        return sels.some(s => { const el = document.querySelector(s); return el && el.offsetParent !== null; });
    }).catch(() => false);
    if (!/login\.zirmed\.com|\/UI\/Login/i.test(curUrl0) && !hasUserField) {
        log(`  ✓ Already logged in (redirected to ${curUrl0}) — skipping login form`);
        // Still handle a security-question challenge if one is shown.
        await handleSecurityQuestion(page);
        return;
    }

    // Username field - try several common selectors
    const userSelectors = [
        "#username", "input[name='username']", "input[name='Username']",
        "input[name='UserName']", "input[type='text']", "input[type='email']",
        "input[placeholder*='user' i]"
    ];
    let userFilled = false;
    for (const sel of userSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                await page.fill(sel, username);
                log(`  ✓ Username filled (${sel})`);
                userFilled = true;
                break;
            }
        } catch (e) { /* try next */ }
    }
    if (!userFilled) {
        // Could be an already-authenticated redirect that landed late — re-check.
        const nowUrl = page.url();
        if (!/login\.zirmed\.com|\/UI\/Login/i.test(nowUrl)) {
            log(`  ✓ No login form and not on the login page (URL ${nowUrl}) — treating as already logged in`);
            await handleSecurityQuestion(page);
            return;
        }
        await screenshot(page, "ERROR_username_not_found");
        throw new Error("Waystar username field not found");
    }

    // Password field
    const passSelectors = [
        "#password", "input[name='password']", "input[name='Password']",
        "input[type='password']", "input[placeholder*='pass' i]"
    ];
    let passFilled = false;
    for (const sel of passSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                await page.fill(sel, password);
                log(`  ✓ Password filled (${sel})`);
                passFilled = true;
                break;
            }
        } catch (e) { /* try next */ }
    }
    if (!passFilled) {
        await screenshot(page, "ERROR_password_not_found");
        throw new Error("Waystar password field not found");
    }

    // Submit
    const submitSelectors = [
        "#loginButton", "#btnLogin", "button[type='submit']", "input[type='submit']",
        "button:has-text('Log In')", "button:has-text('Login')", "button:has-text('Sign In')",
        "input[value='Log In']", "input[value='Login']"
    ];
    let submitted = false;
    for (const sel of submitSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                await Promise.all([
                    page.waitForLoadState("domcontentloaded", { timeout: 60000 }).catch(() => {}),
                    page.click(sel)
                ]);
                log(`  ✓ Clicked login (${sel})`);
                submitted = true;
                break;
            }
        } catch (e) { /* try next */ }
    }
    if (!submitted) {
        // Fallback: press Enter in password field
        try { await page.keyboard.press("Enter"); submitted = true; } catch (e) {}
    }
    if (!submitted) {
        await screenshot(page, "ERROR_login_button_not_found");
        throw new Error("Waystar login button not found");
    }

    await page.waitForTimeout(5000);
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await screenshot(page, "01_after_login");

    // A device Waystar doesn't recognize triggers a security-question challenge
    // ("Additional Authentication Required"). Answer it if present. This is NOT
    // a login failure — handle it BEFORE the failure check below.
    await handleSecurityQuestion(page);

    // Detect a TRUE failed login so we never cascade into more attempts (account
    // locks after 5 failures). Only the explicit "invalid combination" message or
    // the Login/Failed URL count — NOT the generic "account will be locked" note,
    // which also appears on the (non-failure) security-question page.
    const curUrl = page.url();
    const failedText = await page.evaluate(() => {
        const t = (document.body ? document.body.innerText : "") || "";
        return /login failed|combination of username and password is invalid/i.test(t);
    }).catch(() => false);
    if (/login\/failed/i.test(curUrl) || failedText) {
        throw new Error(
            "Waystar login FAILED (invalid username/password). " +
            "Not retrying — the account locks after 5 failed attempts. " +
            "Verify WAYSTAR_USERNAME / WAYSTAR_PASSWORD in .env."
        );
    }
    log(`  ✓ Logged in. URL: ${curUrl}`);
}

// Parse WAYSTAR_SECURITY_ANSWERS from .env into [{ match, answer }].
// Format: "question keyword=answer; another keyword=answer".
// Matching is done by checking if the keyword text appears in the question.
function getSecurityAnswers() {
    const raw = process.env.WAYSTAR_SECURITY_ANSWERS || "";
    return raw.split(";").map(pair => {
        const idx = pair.indexOf("=");
        if (idx === -1) return null;
        const match = pair.slice(0, idx).trim().toLowerCase();
        const answer = pair.slice(idx + 1).trim();
        return match && answer ? { match, answer } : null;
    }).filter(Boolean);
}

// If the "Additional Authentication Required" security-question page is shown,
// read the question, find the matching answer, type it, keep "Trust this device"
// checked, and submit. No-op if the page isn't present.
// Persist how many times Waystar has REJECTED the security answer. Waystar locks the
// account after 5 wrong answers, so we stop trying after WAYSTAR_SECURITY_MAX_FAILS
// (default 2) and require a human to fix the answer and clear this file.
function securityFailPath() {
    return path.join(process.cwd(), ".waystar-security-fails.json");
}
function readSecurityFails() {
    try { return JSON.parse(fs.readFileSync(securityFailPath(), "utf8")) || { count: 0 }; }
    catch (e) { return { count: 0 }; }
}
function writeSecurityFails(obj) {
    try { fs.writeFileSync(securityFailPath(), JSON.stringify(obj, null, 2)); } catch (e) { /* best effort */ }
}
function securityMaxFails() {
    const n = parseInt(process.env.WAYSTAR_SECURITY_MAX_FAILS, 10);
    return Number.isInteger(n) && n > 0 ? n : 2;
}

async function handleSecurityQuestion(page) {
    // Detect the challenge page by its heading / prompt text.
    const info = await page.evaluate(() => {
        const t = (document.body ? document.body.innerText : "") || "";
        const isChallenge = /additional authentication required|security question/i.test(t);
        if (!isChallenge) return { present: false };
        // The question is usually a bold line ending with "?".
        const bolds = Array.from(document.querySelectorAll("b, strong, label, p, span"))
            .map(el => (el.textContent || "").replace(/\s+/g, " ").trim())
            .filter(s => s.endsWith("?") && s.length > 8);
        return { present: true, question: bolds[0] || "" };
    }).catch(() => ({ present: false }));

    if (!info.present) return false;

    log(`  🔐 Security question challenge: "${info.question}"`);
    // LOCKOUT GUARD: if the answer was already rejected enough times, do NOT try again.
    // Each wrong answer counts toward Waystar's 5-failure lockout.
    const fails = readSecurityFails();
    const MAX = securityMaxFails();
    if ((fails.count || 0) >= MAX) {
        await screenshot(page, "ERROR_security_question_guard");
        throw new Error(
            `Waystar security answer was already REJECTED ${fails.count} time(s). NOT answering again ` +
            `to avoid the 5-failure account lockout. Fix the answer in WAYSTAR_SECURITY_ANSWERS (question: ` +
            `"${fails.lastQuestion || info.question}"), then delete ${path.basename(securityFailPath())} to reset. ` +
            `Tip: logging into Waystar once by hand with "Trust this device" ticked stops these challenges.`
        );
    }
    const answers = getSecurityAnswers();
    if (answers.length === 0) {
        await screenshot(page, "ERROR_security_question_no_answers");
        throw new Error(
            `Waystar asked a security question ("${info.question}") but WAYSTAR_SECURITY_ANSWERS ` +
            `is not set in .env. Add e.g. WAYSTAR_SECURITY_ANSWERS="city did your parents meet=carmel"`
        );
    }
    const q = (info.question || "").toLowerCase();
    // IMPORTANT: match by keyword ONLY. Never guess/fallback to a different
    // answer — a wrong answer counts toward the 5-failure account lockout.
    const matched = answers.find(a => q.includes(a.match));
    if (!matched) {
        await screenshot(page, "ERROR_security_question_unmatched");
        throw new Error(
            `Security question "${info.question}" has no matching entry in WAYSTAR_SECURITY_ANSWERS. ` +
            `NOT guessing (wrong answers risk locking the account). ` +
            `Add it, e.g. WAYSTAR_SECURITY_ANSWERS="parents meet=carmel; first job=<answer>".`
        );
    }

    // Fill the answer field (first visible text input on the challenge page).
    const answerSelectors = [
        "input[type='text']", "input[name*='answer' i]", "input[id*='answer' i]", "input:not([type])"
    ];
    let filled = false;
    for (const sel of answerSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) { await page.fill(sel, matched.answer); filled = true; break; }
        } catch (e) { /* next */ }
    }
    if (!filled) {
        await screenshot(page, "ERROR_security_answer_field");
        throw new Error("Could not find the security-answer input field.");
    }
    log(`  ✓ Answered security question (matched "${matched.match}")`);

    // Ensure "Trust this device for future logins" is checked (usually default).
    try {
        await page.evaluate(() => {
            const cb = document.querySelector("input[type='checkbox']");
            if (cb && !cb.checked) cb.checked = true;
        });
    } catch (e) { /* non-fatal */ }

    // Click Verify / Submit.
    const verifySelectors = [
        "button:has-text('Verify')", "input[value='Verify']",
        "button[type='submit']", "input[type='submit']", "button:has-text('Submit')"
    ];
    let verified = false;
    for (const sel of verifySelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                await Promise.all([
                    page.waitForLoadState("domcontentloaded", { timeout: 60000 }).catch(() => {}),
                    el.click()
                ]);
                verified = true;
                break;
            }
        } catch (e) { /* next */ }
    }
    if (!verified) { try { await page.keyboard.press("Enter"); verified = true; } catch (e) {} }
    log(`  ✓ Submitted security answer${verified ? "" : " (fallback)"}`);
    await page.waitForTimeout(4000);
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await screenshot(page, "01b_after_security_question");

    // Did Waystar ACCEPT the answer? If the challenge page is still showing, it was
    // rejected — record it and stop now (don't cascade into the account-switch step,
    // and don't let the next run blindly try again toward the 5-failure lockout).
    const stillChallenged = await page.evaluate(() => {
        const t = (document.body ? document.body.innerText : "") || "";
        return /additional authentication required|security question/i.test(t) ||
               /AdditionalAuthentication/i.test(location.href);
    }).catch(() => false);
    if (stillChallenged) {
        const next = { count: (fails.count || 0) + 1, lastAt: new Date().toISOString(), lastQuestion: info.question };
        writeSecurityFails(next);
        await screenshot(page, "ERROR_security_answer_rejected");
        throw new Error(
            `Waystar did NOT accept the security answer for "${info.question}" (rejection ${next.count} of max ${MAX}). ` +
            `NOT retrying — the account locks after 5 wrong answers. Verify the answer in WAYSTAR_SECURITY_ANSWERS, ` +
            `then delete ${path.basename(securityFailPath())} to reset. ` +
            `Best fix: log into Waystar once by hand and tick "Trust this device".`
        );
    }
    // Accepted — clear any recorded failures.
    if (fails.count) writeSecurityFails({ count: 0, lastAt: new Date().toISOString(), lastQuestion: info.question });
    log(`  ✓ Security question accepted — device should now be trusted`);
    return true;
}

// ---------------------------------------------------------------------------
// Step 2: Switch account via the header autocomplete input
// ---------------------------------------------------------------------------
async function switchAccount(page, account) {
    log(`🏢 Switching to account: ${account.displayText}`);
    // The account search is a ui-autocomplete input in the header. Per the manual
    // flow, ALWAYS land on the claims listing (appid=14) first so the header
    // account selector is reliably present — whether we're fresh after login or
    // deep inside a previous claim editor.
    const inputSelectors = [
        ".header-account-search-text",
        ".header-child-account-search-text",
        "input.ui-autocomplete-input",
        "input[data-search-url*='AccountSearch']"
    ];
    const findInput = async () => {
        for (const sel of inputSelectors) {
            try {
                const el = await page.$(sel);
                if (el) return sel;
            } catch (e) { /* next */ }
        }
        return null;
    };

    // Step 1: go to the appid=14 listing (shows the header account selector).
    log(`  🌐 Navigating to ${CLAIMS_LISTING_URL} for the account selector`);
    try {
        await page.goto(CLAIMS_LISTING_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForTimeout(3000);
        await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    } catch (e) { log(`  ⚠️  Navigation to claims listing failed: ${e.message}`); }

    let inputSel = await findInput();
    if (!inputSel) {
        await screenshot(page, "ERROR_account_input_not_found");
        // Diagnostics: say WHERE we are and what the page shows, so the cause is visible in the log/email.
        let diag = "";
        try {
            const info = await page.evaluate(() => ({
                title: document.title || "",
                text: ((document.body && document.body.innerText) || "").replace(/\s+/g, " ").trim().slice(0, 300),
                inputs: Array.from(document.querySelectorAll("input")).slice(0, 8).map(i => `${i.type}:${i.id || i.name || i.className}`).join(", ")
            }));
            diag = ` | URL: ${page.url()} | title: "${info.title}" | page text: "${info.text}" | inputs: [${info.inputs}]`;
        } catch (e) { diag = ` | URL: ${page.url()} (page not readable: ${e.message})`; }
        log(`  ❌ Account search input missing${diag}`);
        throw new Error("Waystar account search input not found" + diag);
    }

    // Clear and type the account name to trigger autocomplete suggestions.
    await page.click(inputSel);
    await page.fill(inputSel, "");
    await page.waitForTimeout(500);
    // Type the account id — most reliable unique token for the autocomplete.
    const typedQuery = account.accountName;
    await page.type(inputSel, typedQuery, { delay: 40 });
    log(`  ⌨️  Typed "${typedQuery}" into account search`);
    await page.waitForTimeout(2500);

    // Try to click the matching suggestion in the jQuery UI autocomplete menu.
    let picked = false;
    try {
        // jQuery UI renders suggestions as <li class="ui-menu-item"><a>...</a></li>
        const items = await page.$$(".ui-autocomplete .ui-menu-item, ul.ui-autocomplete li");
        for (const item of items) {
            const text = (await item.textContent() || "").trim();
            if (text.includes(account.accountId) ||
                text.toLowerCase().includes(account.accountName.toLowerCase())) {
                await item.click();
                log(`  ✓ Selected suggestion: "${text}"`);
                picked = true;
                break;
            }
        }
    } catch (e) {
        log(`  ⚠️  Autocomplete menu click failed: ${e.message}`);
    }

    if (!picked) {
        // Fallback: press ArrowDown + Enter to accept the first suggestion.
        log(`  ⚠️  No explicit match clicked; trying keyboard selection`);
        try {
            await page.keyboard.press("ArrowDown");
            await page.waitForTimeout(500);
            await page.keyboard.press("Enter");
            picked = true;
        } catch (e) {}
    }

    // Selecting an account navigates to the SuccessfulAccountChange confirmation
    // page (mgmt.zirmed.com/ExternalUserManagement/SuccessfulAccountChange/Index).
    await page.waitForTimeout(4000);
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await screenshot(page, "02_after_account_switch");

    const postSwitchUrl = page.url();
    log(`  ℹ️  After account switch, URL: ${postSwitchUrl}`);
    if (/SuccessfulAccountChange/i.test(postSwitchUrl)) {
        log(`  ✓ Account change confirmed (SuccessfulAccountChange page)`);
    } else {
        // Fall back to reading the header account input value (if still present).
        try {
            const currentVal = await page.$eval(inputSel, (el) => el.value).catch(() => "");
            if (currentVal && (currentVal.includes(account.accountId) ||
                currentVal.toLowerCase().includes(account.accountName.toLowerCase()))) {
                log(`  ✓ Account confirmed: ${currentVal}`);
            } else {
                log(`  ⚠️  Could not confirm account switch (URL "${postSwitchUrl}", input "${currentVal}"). Continuing.`);
            }
        } catch (e) {
            log(`  ⚠️  Could not verify account switch. Continuing.`);
        }
    }
}

// ---------------------------------------------------------------------------
// Step 3: Navigate to Institutional Claims listing
// ---------------------------------------------------------------------------
// Read the listing page's claim-type heading (e.g. "Institutional Claims" vs
// "Professional Claims") so we can tell which listing we are on.
async function readListingType(page) {
    return await page.evaluate(() => {
        const h = document.querySelector("h1, .page-title, .pageHeading");
        const title = (h ? h.textContent : document.title) || "";
        return title.replace(/\s+/g, " ").trim();
    }).catch(() => "");
}

async function navigateToClaims(page) {
    log(`🧭 Navigating to Institutional Claims listing...`);
    // After an account switch we land on the "SuccessfulAccountChange" page, which
    // carries the full header menu. Per the manual flow we CLICK, in order:
    //   CLAIMS PROCESSING → Institutional Claims → Claims (href appid=14).
    // The flyout reveals each level as you hover/click into it, so we hover-then-
    // click each step and wait for the next item to appear before proceeding.

    // Hover an element (menu opener) by exact/startsWith visible text.
    const hoverByText = async (text) => {
        const handle = await page.evaluateHandle((wanted) => {
            const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
            const t = norm(wanted);
            const els = Array.from(document.querySelectorAll("a, span, li, div, button"));
            return els.find(e => norm(e.textContent) === t)
                || els.find(e => norm(e.textContent).startsWith(t)) || null;
        }, text);
        const el = handle && handle.asElement && handle.asElement();
        if (el) { await el.scrollIntoViewIfNeeded().catch(() => {}); await el.hover().catch(() => {}); }
        try { if (handle) await handle.dispose(); } catch (_) {}
        return !!el;
    };

    // Click an element by EXACT visible text (menu togglers; href="#"). Does not
    // wait for navigation (these only expand the menu).
    const clickExactText = async (text) => {
        const handle = await page.evaluateHandle((wanted) => {
            const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
            const t = norm(wanted);
            const els = Array.from(document.querySelectorAll("a, span, li, button"));
            // EXACT match only — avoids "Claims" matching "Claims Processing".
            return els.find(e => norm(e.textContent) === t) || null;
        }, text);
        const el = handle && handle.asElement && handle.asElement();
        if (el) {
            await el.scrollIntoViewIfNeeded().catch(() => {});
            await el.hover().catch(() => {});
            await el.click().catch(() => {});
        }
        try { if (handle) await handle.dispose(); } catch (_) {}
        return !!el;
    };

    // 1. CLAIMS PROCESSING — hover + click to open the menu.
    await hoverByText("Claims Processing");
    const c1 = await clickExactText("Claims Processing");
    log(c1 ? `  ✓ Clicked "Claims Processing"` : `  ⚠️  "Claims Processing" not found`);
    await page.waitForTimeout(1200);

    // 2. Institutional Claims — hover + click to expand the institutional group.
    await hoverByText("Institutional Claims");
    const c2 = await clickExactText("Institutional Claims");
    log(c2 ? `  ✓ Clicked "Institutional Claims"` : `  ⚠️  "Institutional Claims" not found`);
    await page.waitForTimeout(1200);

    // 3. Claims — the "Claims" link lives inside the Institutional Claims block of
    //    the CLAIMS PROCESSING flyout. That flyout is class="hidden" by default,
    //    so a plain .click() on the anchor doesn't fire navigation (it reports
    //    success but we stay on the account-change page — the exact bug seen).
    //    Since the anchor carries a full absolute href, we READ that href from the
    //    Institutional block and navigate to it directly. We prefer the "Claims"
    //    anchor that sits under the "Institutional Claims" group (appid=14), and
    //    specifically the Claims/Listing/Index link (not Dashboard/Batches/etc.).
    const LISTING_URL_14 = "https://claims.zirmed.com/Claims/Listing/Index?appid=14";
    const claimsHref = await page.evaluate(() => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
        // All anchors that point at the Institutional (appid=14) Claims listing.
        const anchors = Array.from(document.querySelectorAll("a[href*='/Claims/Listing/Index']"));
        // Prefer one whose visible text is exactly "Claims" AND href has appid=14.
        const inst = anchors.find(a => /appid=14\b/.test(a.getAttribute("href") || "") && norm(a.textContent) === "claims");
        if (inst) return inst.href || inst.getAttribute("href");
        // Else any appid=14 Claims/Listing link.
        const any14 = anchors.find(a => /appid=14\b/.test(a.getAttribute("href") || ""));
        return any14 ? (any14.href || any14.getAttribute("href")) : "";
    });

    const targetUrl = claimsHref
        ? (claimsHref.startsWith("http") ? claimsHref : new URL(claimsHref, page.url()).toString())
        : LISTING_URL_14;
    log(`  🌐 Navigating to Institutional Claims listing: ${targetUrl}${claimsHref ? " (from menu anchor)" : " (default appid=14)"}`);
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(2500);
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});

    // GUARD: if somehow still not on the claims listing host, force the appid=14 URL.
    let curUrl = page.url();
    if (!/claims\.zirmed\.com\/Claims\/Listing/i.test(curUrl)) {
        log(`  ↪️  Still not on the claims listing (URL: ${curUrl}) — navigating directly to ${LISTING_URL_14}`);
        await page.goto(LISTING_URL_14, { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForTimeout(2500);
        await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
        curUrl = page.url();
        log(`  ℹ️  After direct navigation, URL: ${curUrl}`);
    }

    const listingType = await readListingType(page);
    log(`  ℹ️  Listing type: "${listingType}" | URL: ${page.url()}`);
    await screenshot(page, "03_claims_listing");

    // Verify we are on the INSTITUTIONAL listing. If we landed on Professional,
    // fail loudly rather than download the wrong (empty) CSV.
    if (/professional/i.test(listingType)) {
        throw new Error(
            `Landed on "${listingType}" instead of Institutional Claims. ` +
            `Verify the Claims listing link in the CLAIMS PROCESSING menu points to Institutional.`
        );
    }
    if (!/institutional/i.test(listingType)) {
        log(`  ⚠️  Could not confirm "Institutional" in the listing heading ("${listingType}"). Continuing, but the CSV screen-type check will catch a wrong listing.`);
    } else {
        log(`  ✓ On Institutional Claims listing`);
    }
}

// ---------------------------------------------------------------------------
// Step 4: Set CStatus = "All Rejected"
// ---------------------------------------------------------------------------
async function setAllRejectedFilter(page) {
    log(`🔎 Setting status filter to "All Rejected"...`);
    const statusSel = "#SearchCriteria_Status";
    try {
        await page.waitForSelector(statusSel, { timeout: 20000 });
        await page.selectOption(statusSel, ALL_REJECTED_STATUS_VALUE);
        log(`  ✓ Selected "All Rejected" (value ${ALL_REJECTED_STATUS_VALUE})`);
    } catch (e) {
        await screenshot(page, "ERROR_status_select_not_found");
        throw new Error(`Could not set status filter: ${e.message}`);
    }

    // Run the search with the claim-listing form's own Search button. A generic
    // "button containing 'Search'" match used to hit the "Saved Searches (0)" toggle
    // (#btnSavedSearchToggle) instead, so the search never ran and the CSV was empty.
    const searchSelectors = [
        "#ClaimListingSearchButtonTop", "#ClaimListingSearchButtonBottom",
        "#claimListingSearchForm input[type='submit'][value='Search']",
        "#claimListingSearchForm input[type='button'][value='Search']"
    ];
    let clicked = "";
    for (const sel of searchSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                await el.scrollIntoViewIfNeeded().catch(() => {});
                await el.click();
                clicked = sel;
                break;
            }
        } catch (e) { /* try next */ }
    }
    if (!clicked) {
        // Last resort: submit the claim-listing form directly.
        const submitted = await page.evaluate(() => {
            const f = document.getElementById("claimListingSearchForm");
            if (!f) return false;
            if (typeof f.requestSubmit === "function") f.requestSubmit(); else f.submit();
            return true;
        }).catch(() => false);
        if (submitted) clicked = "#claimListingSearchForm (submit)";
    }
    if (!clicked) {
        await screenshot(page, "ERROR_search_button_not_found");
        throw new Error("Claim listing Search button not found — cannot run the All Rejected search");
    }
    log(`  ✓ Clicked search (${clicked})`);
    await page.waitForTimeout(4000);
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    // Confirm the search actually ran (the empty state says "Please run a search").
    const state = await page.evaluate(() => {
        const t = (document.body && document.body.innerText) || "";
        const m = t.match(/(\d[\d,]*)\s+Results?/);
        return { notRun: /please run a search/i.test(t), count: m ? parseInt(m[1].replace(/,/g, ""), 10) : null };
    }).catch(() => ({ notRun: false, count: null }));
    await screenshot(page, "04_all_rejected_applied");
    if (state.notRun) {
        throw new Error("All Rejected search did not run (page still says \"Please run a search\")");
    }
    log(`  ✓ Search ran — ${state.count === null ? "result count not shown" : state.count + " rejected claim(s) listed"}`);
}

// ---------------------------------------------------------------------------
// Step 5: Download the CSV of rejected claims
// ---------------------------------------------------------------------------
async function downloadRejectedCsv(page, account) {
    log(`⬇️  Downloading rejected-claims CSV...`);
    const dir = path.join(process.cwd(), "downloads", "waystar");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const btnSel = "#downloadCsvBtn";
    try {
        await page.waitForSelector(btnSel, { timeout: 20000 });
    } catch (e) {
        await screenshot(page, "ERROR_download_btn_not_found");
        throw new Error("Download CSV button (#downloadCsvBtn) not found");
    }

    const downloadPromise = page.waitForEvent("download", { timeout: 60000 });
    await page.click(btnSel);
    log(`  ✓ Clicked Download CSV`);

    let download;
    try {
        download = await downloadPromise;
    } catch (e) {
        await screenshot(page, "ERROR_csv_download_timeout");
        throw new Error(`CSV download did not start: ${e.message}`);
    }

    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `waystar-rejected-${account.stateCode}-${account.accountId}-${ts}.csv`;
    const filepath = path.join(dir, filename);
    await download.saveAs(filepath);
    log(`  ✓ CSV saved: ${filepath}`);
    return filepath;
}

// ---------------------------------------------------------------------------
// CSV parsing: build Claim Number -> Claim ID map
// ---------------------------------------------------------------------------
// Minimal CSV line splitter that handles quoted fields and escaped quotes.
function splitCsvLine(line) {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
            if (ch === '"') {
                if (line[i + 1] === '"') { cur += '"'; i++; }
                else inQuotes = false;
            } else cur += ch;
        } else {
            if (ch === '"') inQuotes = true;
            else if (ch === ",") { out.push(cur); cur = ""; }
            else cur += ch;
        }
    }
    out.push(cur);
    return out.map(s => s.trim());
}

function normHeader(h) {
    return String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Waystar exports wrap text-protected cells as Excel formulas, e.g. ="67096418".
// Strip the leading = and surrounding quotes so we get the raw value.
function stripCsvCell(v) {
    let s = String(v == null ? "" : v).trim();
    if (s.startsWith("=")) s = s.slice(1).trim();
    // remove one layer of surrounding double quotes
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        s = s.slice(1, -1);
    }
    return s.replace(/""/g, '"').trim();
}

/**
 * Parse a Waystar claims CSV into:
 *   { byClaimNumber: Map<claimNumber, claimId>, headers, rowCount }
 * Header matching is case/space/punctuation-insensitive.
 */
function parseClaimsCsv(filepath) {
    const raw = fs.readFileSync(filepath, "utf8").replace(/^\uFEFF/, "");
    const lines = raw.split(/\r?\n/).filter(l => l.length > 0);
    if (lines.length === 0) {
        return { byClaimNumber: new Map(), headers: [], rowCount: 0 };
    }

    // Candidate header names for the claim NUMBER and claim ID columns.
    const numberCandidates = ["claimnumber", "claimno", "claimnum", "patientcontrolnumber", "pcn"];
    const idCandidates = ["claimid", "editclaimid", "waystarclaimid", "internalclaimid"];

    const findIdx = (normHeaders, candidates) => {
        for (const c of candidates) {
            const idx = normHeaders.indexOf(c);
            if (idx !== -1) return idx;
        }
        // partial contains match as a fallback
        for (let i = 0; i < normHeaders.length; i++) {
            if (candidates.some(c => normHeaders[i].includes(c))) return i;
        }
        return -1;
    };

    // Waystar CSVs have several preamble lines before the real header row
    // (e.g. "Generated by...", "Account:...", filters). Scan for the first row
    // that contains BOTH a claim-number and a claim-id header.
    let headerLine = -1, headers = [], numIdx = -1, idIdx = -1;
    for (let i = 0; i < lines.length; i++) {
        const cols = splitCsvLine(lines[i]).map(stripCsvCell);
        const norm = cols.map(normHeader);
        const n = findIdx(norm, numberCandidates);
        const d = findIdx(norm, idCandidates);
        if (n !== -1 && d !== -1) {
            headerLine = i; headers = cols; numIdx = n; idIdx = d;
            break;
        }
    }

    // Detect the claim-screen type from the preamble (e.g. "Institutional Claims
    // Screen" vs "Professional Claims Screen") so we can warn on a mismatch.
    const screenLine = lines.slice(0, Math.max(headerLine, 0) + 1)
        .find(l => /claims screen/i.test(l)) || "";
    const screenType = /institutional/i.test(screenLine) ? "Institutional"
        : /professional/i.test(screenLine) ? "Professional" : "Unknown";

    const byClaimNumber = new Map();
    if (headerLine === -1) {
        log(`  ⚠️  Could not find a header row containing both Claim Number and Claim ID`);
        return { byClaimNumber, headers: [], rowCount: 0, numIdx, idIdx, screenType };
    }
    log(`  📑 Claim screen type: ${screenType}${screenLine ? ` ("${screenLine.trim()}")` : ""}`);

    log(`  📑 Header row at line ${headerLine + 1} (${headers.length} cols)`);
    log(`  📑 Claim Number column: "${headers[numIdx]}" (idx ${numIdx})`);
    log(`  📑 Claim ID column:     "${headers[idIdx]}" (idx ${idIdx})`);

    let rowCount = 0;
    for (let i = headerLine + 1; i < lines.length; i++) {
        const cols = splitCsvLine(lines[i]).map(stripCsvCell);
        const num = (cols[numIdx] || "").trim();
        const id = (cols[idIdx] || "").trim();
        if (num && id) {
            byClaimNumber.set(num, id);
            rowCount++;
        }
    }
    log(`  ✓ Parsed ${rowCount} claim-number → claim-id mappings`);
    return { byClaimNumber, headers, rowCount, numIdx, idIdx, screenType };
}

// ---------------------------------------------------------------------------
// Excel enrichment: add Claim ID + Claim URL to TOB-327 rows
// ---------------------------------------------------------------------------
// Find the newest selected-records Excel file for a given stateCode in cwd.
function findSelectedRecordsFile(stateCode) {
    const cwd = process.cwd();
    const prefix = `selected-records-${stateCode}-`;
    const matches = fs.readdirSync(cwd)
        .filter(f => f.startsWith(prefix) && f.endsWith(".xlsx"))
        .map(f => ({ f, mtime: fs.statSync(path.join(cwd, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    return matches.length > 0 ? path.join(cwd, matches[0].f) : null;
}

// Find ALL selected-records Excel files for a given stateCode in cwd.
// A state (e.g. MA/Taunton) can have one file PER INSURANCE, so Waystar must
// process every file, not just the newest. Sorted by name (stable order).
// onlyDates (optional): array of "yyyy-MM-dd" — keep only files whose filename
// timestamp (…-yyyy-MM-dd_HH-mm-ss.xlsx, written by Kinnser) is one of those days.
function findAllSelectedRecordsFiles(stateCode, onlyDates) {
    const cwd = process.cwd();
    const prefix = `selected-records-${stateCode}-`;
    const dates = Array.isArray(onlyDates) && onlyDates.length ? onlyDates : null;
    return fs.readdirSync(cwd)
        .filter(f => f.startsWith(prefix) && f.endsWith(".xlsx"))
        .filter(f => !dates || dates.some(d => f.includes(`-${d}_`)))
        .sort()
        .map(f => path.join(cwd, f));
}

// Delete selected-records-*.xlsx files (in cwd) whose filename date is BEFORE the
// earliest of keepDates ("yyyy-MM-dd"). Files without a date in the name, and files
// from keepDates or later, are left alone. Returns { deleted: [names], failed: [{name,error}] }.
function deleteOldSelectedRecordsFiles(keepDates) {
    const cwd = process.cwd();
    const dates = (Array.isArray(keepDates) ? keepDates : []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    const out = { deleted: [], failed: [] };
    if (dates.length === 0) return out; // never delete without a cutoff
    const cutoff = dates[0];
    for (const f of fs.readdirSync(cwd)) {
        const m = f.match(/^selected-records-.+-(\d{4}-\d{2}-\d{2})_\d{2}-\d{2}-\d{2}\.xlsx$/);
        if (!m || m[1] >= cutoff) continue;
        try { fs.unlinkSync(path.join(cwd, f)); out.deleted.push(f); }
        catch (e) { out.failed.push({ name: f, error: e.message }); }
    }
    if (out.deleted.length || out.failed.length)
        log(`🗑  Deleted ${out.deleted.length} selected-records file(s) older than ${cutoff}${out.failed.length ? ` (${out.failed.length} could not be deleted)` : ""}`);
    return out;
}

// Read the primary Insurance value from a selected-records Excel (first data row's
// Insurance column) for labeling the report. Returns "" if not found.
function readInsuranceFromExcel(excelPath) {
    try {
        const wb = XLSX.readFile(excelPath);
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" });
        if (rows.length < 2) return "";
        const header = rows[0].map(h => String(h).trim().toLowerCase());
        const ii = header.indexOf("insurance");
        if (ii === -1) return "";
        for (let r = 1; r < rows.length; r++) {
            const v = String(rows[r][ii] || "").trim();
            if (v) return v;
        }
        return "";
    } catch (e) { return ""; }
}

/**
 * Open the selected-records Excel for a state, and for every row where TOB === "327",
 * look up its Claim # in the CSV map, then write two columns: "Claim ID" and "Claim URL".
 * Returns a summary of what was matched.
 */
function enrichSelectedRecordsExcel(excelPath, byClaimNumber, opts) {
    // stateCode of the office this Excel belongs to (used to gate office-specific flows).
    const officeState = String((opts && opts.stateCode) || "").trim().toUpperCase();
    log(`\n📊 Enriching Excel: ${path.basename(excelPath)}`);
    const wb = XLSX.readFile(excelPath);
    const sheetName = wb.SheetNames[0];
    const ws = wb.Sheets[sheetName];
    // Convert to array-of-arrays to work with header indices directly.
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    if (rows.length === 0) {
        log(`  ⚠️  Excel is empty`);
        return { matched: 0, tob327: 0, unmatched: [] };
    }

    const header = rows[0].map(h => String(h));
    const idxTob = header.findIndex(h => h.trim().toLowerCase() === "tob");
    const idxClaimNo = header.findIndex(h => h.trim().toLowerCase() === "claim #" || h.trim().toLowerCase() === "claim#");
    // "327 Reason" tells WHY the claim became 327. Waystar date-correction only
    // applies to DUPLICATE-DATE 327s — NOT TCODE/Partnership/etc. 327s.
    const idx327Reason = header.findIndex(h => h.trim().toLowerCase() === "327 reason");
    // Insurance columns (used to gate the TCODE correction to Senior Whole Health).
    // The Kinnser export has both a short "Insurance" and an "Insurance (Full)" column.
    const idxInsurance = header.findIndex(h => h.trim().toLowerCase() === "insurance");
    const idxInsuranceFull = header.findIndex(h => h.trim().toLowerCase() === "insurance (full)");
    // Authorization columns (used for the Boston Medical Center T-code rule).
    const idxAuth = header.findIndex(h => h.trim().toLowerCase() === "authorization");
    const idxAuthFull = header.findIndex(h => h.trim().toLowerCase() === "authorization (full)");
    if (idxTob === -1) {
        throw new Error('Excel has no "TOB" column — cannot locate 327 rows');
    }
    if (idxClaimNo === -1) {
        throw new Error('Excel has no "Claim #" column — cannot match claim numbers');
    }
    if (idx327Reason === -1) {
        log(`  ⚠️  No "327 Reason" column found — cannot distinguish duplicate-date 327s from TCODE 327s; NO claims will be corrected.`);
    }

    // Ensure the two new columns exist (append if missing).
    let idxClaimId = header.findIndex(h => h.trim().toLowerCase() === "claim id");
    let idxClaimUrl = header.findIndex(h => h.trim().toLowerCase() === "claim url");
    if (idxClaimId === -1) { idxClaimId = header.length; header.push("Claim ID"); }
    if (idxClaimUrl === -1) { idxClaimUrl = header.length; header.push("Claim URL"); }
    rows[0] = header;

    // A 327 row is eligible for correction in two cases:
    //  1. DUPLICATE-DATE 327 — reason text contains "duplicate" (e.g. "Duplicate
    //     MRN with overlapping dates - changing TOB..."). correctionType = "duplicate".
    //  2. TCODE 327 for SENIOR WHOLE HEALTH / SENIOR WHOLE HEALTH BID — reason text
    //     contains "tcode" AND the insurance is Senior Whole Health. correctionType =
    //     "tcode" (adds an Insurance-tab Prior Auth fix before the same date/TOB flow).
    // All OTHER 327s (TCODE for other payers, Partnership, etc.) are enriched only.
    const isDuplicateReason = (reason) => /duplicate/i.test(String(reason || ""));
    const isTcodeReason = (reason) => /t\s*code/i.test(String(reason || ""));
    const isSeniorWholeHealth = (ins, insFull) => {
        const hay = `${String(ins || "")} ${String(insFull || "")}`.toLowerCase();
        return /senior\s*whole\s*health/.test(hay) || /\bswhma/.test(hay);
    };
    const isPartnershipIns = (ins, insFull) =>
        /partnership\s*health\s*plan/i.test(`${String(ins || "")} ${String(insFull || "")}`);
    // BOSTON MEDICAL CENTER HEALTH PLAN only — NOT "... PLAN PPS" (a separate, no-changes plan).
    const isBmcIns = (ins, insFull) => [ins, insFull].some(v => {
        const t = String(v || "").toLowerCase().replace(/\s+/g, " ").trim();
        return /^boston medical center health plan\b/.test(t) && !/\bpps\b/.test(t);
    });
    // Same T-code rule the Kinnser step uses to make a claim TOB 327
    // (shouldChangeTOB327ForAuth): starts with "T", or contains "not t" / "not a t".
    const isTcodeAuth = (auth) => {
        const a = String(auth || "").trim();
        if (!a) return false;
        const l = a.toLowerCase();
        return /^t/i.test(a) || /not[\s-]t/.test(l) || l.includes("not a t");
    };
    // MA plans with the common checks only (duplicate range + TOB 322/323/324 + Save Draft).
    const insHay = (ins, insFull) => `${String(ins || "")} ${String(insFull || "")}`.toLowerCase().replace(/\s+/g, " ");
    const isCcaIns = (ins, insFull) => /commonwealth care alliance/.test(insHay(ins, insFull));
    const isTuftsIns = (ins, insFull) => /tufts health plan/.test(insHay(ins, insFull));
    // Fallon Community Health Plan: "... MAV" is a separate plan with its own rules.
    const isFallonIns = (ins, insFull) => /fallon community health plan/.test(insHay(ins, insFull));
    const isFallonMavIns = (ins, insFull) => isFallonIns(ins, insFull) && /\bmav\b/.test(insHay(ins, insFull));
    // "Not T Code" is its own case and never counts as a T-code for Fallon.
    const isNotTcodeAuth = (auth) => /\bnot[\s-]*(a\s+)?t[\s-]*code\b/i.test(String(auth || ""));
    const isFallonTcodeAuth = (auth) => !isNotTcodeAuth(auth) && /\bt[\s-]*code\b/i.test(String(auth || ""));

    let tob327 = 0, matched = 0, eligibleCount = 0, skippedReasonCount = 0;
    let dupCount = 0, tcodeCount = 0, partnershipCount = 0, bmcCount = 0;
    let ccaCount = 0, tuftsCount = 0, fallonCount = 0, fallonMavCount = 0, otherCount = 0;
    const unmatched = [];
    const enriched = []; // { claimNo, claimId, url, reason, eligible, correctionType } for the correction step

    for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        // pad row to header length
        while (row.length < header.length) row.push("");
        const tob = String(row[idxTob] || "").trim();
        if (tob !== "327") continue;
        tob327++;
        const reason327 = idx327Reason !== -1 ? String(row[idx327Reason] || "").trim() : "";
        const insurance = idxInsurance !== -1 ? String(row[idxInsurance] || "").trim() : "";
        const insuranceFull = idxInsuranceFull !== -1 ? String(row[idxInsuranceFull] || "").trim() : "";
        // Decide correction type (and eligibility):
        //   • duplicate-date 327  → correctionType "duplicate"
        //   • TCODE 327 for Senior Whole Health (incl. BID) → correctionType "tcode"
        //   • anything else → not eligible (enriched only)
        const swh = isSeniorWholeHealth(insurance, insuranceFull);
        const authText = [idxAuth, idxAuthFull].filter(i => i !== -1).map(i => String(row[i] || "").trim()).find(Boolean) || "";
        // Boston Medical Center Health Plan (MA) with a T-code authorization: gets the
        // service-line rev/proc changes ON TOP of the normal duplicate-range checks.
        // Every BOSTON MEDICAL CENTER HEALTH PLAN 327 claim at MA is corrected (Kinnser now
        // makes all BMC claims 327). The T-code-only steps (Proc G0299/G0300 → T1502, Rev
        // 0590) still run only when the authorization is a T-code.
        const isBmc = officeState === "MA" && isBmcIns(insurance, insuranceFull);
        const isBmcTcode = isBmc && isTcodeAuth(authText);
        const isMa = officeState === "MA";
        const isFallonMav = isMa && isFallonMavIns(insurance, insuranceFull);
        const isFallon = isMa && !isFallonMav && isFallonIns(insurance, insuranceFull);
        // Fallon (non-MAV) + "T Code" auth: strip T Code from Prior Auth, Rev 0551→0590, Proc G0299/G0300→T1502.
        const isFallonTcode = isFallon && isFallonTcodeAuth(authText);
        // Fallon MAV + "Not T Code" auth: clear Prior Auth, Rev 0590 + Proc T1502 → Rev 0551 + Proc G0299.
        const isFallonMavNotT = isFallonMav && isNotTcodeAuth(authText);
        let correctionType = null;
        if (isDuplicateReason(reason327)) correctionType = "duplicate";
        else if (isTcodeReason(reason327) && swh) correctionType = "tcode";
        // Partnership Health Plan of CA — Yuba City (YC) office only: patient estimate
        // blank + billing/attending taxonomy plus the shared duplicate-range checks (see runTaxonomySteps).
        else if (officeState === "YC" && isPartnershipIns(insurance, insuranceFull)) correctionType = "partnership";
        // BMC T-code claims run the standard correction (Prior Auth, statement dates,
        // TOB/discharge, Save Draft) plus the BMC service-line changes.
        else if (isBmc) correctionType = "bmc";
        // MA: Commonwealth Care Alliance / Tufts Health Plan — common checks only.
        else if (isMa && isCcaIns(insurance, insuranceFull)) correctionType = "cca";
        else if (isMa && isTuftsIns(insurance, insuranceFull)) correctionType = "tufts";
        // MA: Fallon Community Health Plan (non-MAV) and Fallon MAV.
        else if (isFallon) correctionType = "fallon";
        else if (isFallonMav) correctionType = "fallonmav";
        // Every other insurance (any office): common checks only — duplicate date
        // range, TOB 322/323/324, Save Draft. No Prior Auth / service-line changes.
        // Exception: Kinnser writes a "327 Reason" for Community Health Group records
        // ("Community health Group - <severity remark>") although it only adds a remark and
        // does NOT change their TOB to 327 — the Excel then shows TOB 327 for them. Leave
        // those rows alone (enriched only), as before.
        else if (!/^community health group\b/i.test(reason327)) correctionType = "other";
        const eligible = correctionType !== null;
        const claimNo = String(row[idxClaimNo] || "").trim();
        if (!claimNo) {
            unmatched.push({ row: r + 1, claimNo: "(blank)", reason: "no claim # in Excel" });
            continue;
        }
        // Try exact, then trimmed/leading-zero-insensitive match.
        let claimId = byClaimNumber.get(claimNo);
        if (!claimId) {
            // try without leading zeros
            const stripped = claimNo.replace(/^0+/, "");
            for (const [k, v] of byClaimNumber.entries()) {
                if (k === stripped || k.replace(/^0+/, "") === stripped) { claimId = v; break; }
            }
        }
        if (claimId) {
            const url = buildClaimUrl(claimId);
            row[idxClaimId] = claimId;
            row[idxClaimUrl] = url;
            matched++;
            // Enrich (Claim ID + URL) ALL matched 327 rows, but only mark
            // duplicate-date and TCODE/Senior-Whole-Health rows as eligible.
            if (eligible) {
                eligibleCount++;
                if (correctionType === "duplicate") dupCount++;
                else if (correctionType === "tcode") tcodeCount++;
                else if (correctionType === "partnership") partnershipCount++;
                else if (correctionType === "bmc") bmcCount++;
                else if (correctionType === "cca") ccaCount++;
                else if (correctionType === "tufts") tuftsCount++;
                else if (correctionType === "fallon") fallonCount++;
                else if (correctionType === "fallonmav") fallonMavCount++;
                else if (correctionType === "other") otherCount++;
            } else {
                skippedReasonCount++;
            }
            // isSwh: Senior Whole Health / BID (matched from the Excel's Insurance columns).
            // Used to gate the T1502 / rev 0640 / 139×units package for duplicate-MRN claims.
            enriched.push({ claimNo, claimId: String(claimId).trim(), url, reason: reason327, insurance, eligible, correctionType, isSwh: swh, isBmc, isBmcTcode, isFallonTcode, isFallonMavNotT, auth: authText });
        } else {
            unmatched.push({ row: r + 1, claimNo, reason: "claim # not in CSV" });
        }
    }

    // Write back
    const newWs = XLSX.utils.aoa_to_sheet(rows);
    wb.Sheets[sheetName] = newWs;
    XLSX.writeFile(wb, excelPath);

    log(`  ✓ TOB 327 rows: ${tob327}, matched & enriched: ${matched}, unmatched: ${unmatched.length}`);
    log(`  ✓ Eligible for correction: ${eligibleCount} (duplicate-date: ${dupCount}, TCODE/Senior Whole Health: ${tcodeCount}, Partnership (YC): ${partnershipCount}, BMC (MA): ${bmcCount}, CCA (MA): ${ccaCount}, Tufts (MA): ${tuftsCount}, Fallon (MA): ${fallonCount}, Fallon MAV (MA): ${fallonMavCount}, other insurance: ${otherCount}) | not eligible (other 327): ${skippedReasonCount}`);
    if (unmatched.length > 0) {
        unmatched.slice(0, 20).forEach(u =>
            log(`     ⚠️  Row ${u.row}: claim # "${u.claimNo}" — ${u.reason}`));
    }
    log(`  ✓ Saved: ${excelPath}`);
    return { matched, tob327, unmatched, excelPath, enriched, eligibleCount, skippedReasonCount, dupCount, tcodeCount, partnershipCount, bmcCount, ccaCount, tuftsCount, fallonCount, fallonMavCount, otherCount };
}

// ---------------------------------------------------------------------------
// Run report: one row per claim, describing the action taken.
// Built from the per-office results of a Waystar run.
// ---------------------------------------------------------------------------
// Derive a human-readable action/status for one claim result.
function describeClaimAction(c, submitEnabled) {
    if (c.error) return c.verified ? `Error after open: ${c.error}` : `Error: ${c.error}`;
    if (c.skipped && c.confirmDeclined) return "Edited; Save Draft DECLINED by user";
    if (c.skipped && c.verified && submitEnabled === false) return "Edited (dry run — NOT saved)";
    if (c.skipped && !c.verified) return "Skipped (claim id mismatch — not edited)";
    if (c.savedDraft) return "Edited and SAVED AS DRAFT";
    if (c.verified) return "Edited (not saved)";
    return "Not processed";
}

/**
 * Write a consolidated run report (Excel + plain-text summary) describing every
 * claim touched across all offices and the action performed.
 * @param {Array} officeResults  results from processWaystarForAllOffices / single office
 * @returns {{ xlsxPath:string, txtPath:string, totals:object }}
 */
function writeWaystarRunReport(officeResults) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const xlsxPath = path.join(process.cwd(), `waystar-run-report-${ts}.xlsx`);
    const txtPath = path.join(process.cwd(), `waystar-run-report-${ts}.txt`);

    const header = [
        "Office", "State", "Waystar Account", "Insurance", "Claim #", "Claim ID",
        "Service Dates", "HIPPS Applied", "HIPPS From→To",
        "Statement From", "Statement To", "Admission Date",
        "Discharge Before", "Discharge After",
        "TOB Before", "TOB After", "Saved Draft", "Action / Status", "Claim URL"
    ];
    const rows = [header];
    const totals = { offices: 0, insuranceFiles: 0, claims: 0, edited: 0, savedDraft: 0, skipped: 0, errored: 0, unmatched327: 0, notCorrected: 0 };

    const txt = [];
    txt.push(`WAYSTAR RUN REPORT — ${new Date().toLocaleString()}`);
    txt.push("=".repeat(70));

    for (const office of (officeResults || [])) {
        totals.offices++;
        const officeName = (office.account || office.stateCode || "").replace(/\s*\(\d+\)\s*$/, "").trim();
        const submitEnabled = office.submitEnabled === true;
        txt.push("");
        txt.push(`OFFICE: ${office.account || office.stateCode}  [${office.stateCode || ""}]`);

        if (office.skipped) {
            txt.push(`  (skipped: ${office.reason || "no reason"})`);
            rows.push([officeName, office.stateCode || "", office.account || "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", `Office skipped: ${office.reason || ""}`, ""]);
            continue;
        }
        if (office.error && !office.files) {
            txt.push(`  (office error: ${office.error})`);
            rows.push([officeName, office.stateCode || "", office.account || "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", `Office error: ${office.error}`, ""]);
            totals.errored++;
            continue;
        }

        // Each office has one "file" per insurance.
        const files = office.files || [];
        for (const file of files) {
            totals.insuranceFiles++;
            const insurance = file.insurance || "";
            txt.push(`  INSURANCE: ${insurance || "(unknown)"}`);

            // Unmatched 327 rows (had no claim id in the CSV) — report them too.
            for (const u of (file.unmatched || [])) {
                totals.unmatched327++;
                rows.push([officeName, office.stateCode || "", office.account || "", insurance, u.claimNo || "", "", "", "", "", "", "", "", "", "", "327", "", "No", `Not matched in Waystar CSV (${u.reason || ""})`, ""]);
                txt.push(`    • Claim #${u.claimNo}: NOT matched in Waystar CSV (${u.reason || ""})`);
            }

            // 327 claims enriched (Claim ID/URL) but intentionally NOT corrected
            // because the 327 reason is not "duplicate dates" (TCODE/Partnership/etc.).
            for (const n of (file.notCorrected || [])) {
                totals.notCorrected = (totals.notCorrected || 0) + 1;
                rows.push([officeName, office.stateCode || "", office.account || "", insurance, n.claimNo || "", n.claimId || "", "", "", "", "", "", "", "", "", "327", "327", "No", `Enriched only — not a duplicate-date 327 (${n.reason || ""})`, n.url || ""]);
                txt.push(`    • Claim #${n.claimNo} (id ${n.claimId}) — enriched only, NOT corrected (${n.reason || ""})`);
            }

            const results = (file.correction && file.correction.results) || [];
            for (const c of results) {
                totals.claims++;
                if (c.savedDraft) totals.savedDraft++;
                if (c.verified && !c.skipped) totals.edited++;
                if (c.skipped) totals.skipped++;
                if (c.error && !c.skipped) totals.errored++;
                const action = describeClaimAction(c, submitEnabled);
                rows.push([
                    officeName, office.stateCode || "", office.account || "", insurance,
                    c.claimNo || "", c.claimId || "",
                    (c.serviceDates || []).join(", "),
                    c.hipps && c.hipps.applied ? "Yes" : "No",
                    c.hipps && c.hipps.applied ? `${c.hipps.from}→${c.hipps.to}` : "",
                    c.fromDate || "", c.toDate || "", c.admissionDate || "",
                    c.dischargeStatusBefore || "",
                    c.dischargeStatusChanged ? `${c.dischargeStatusAfter || ""} (changed)` : (c.dischargeStatusAfter || c.dischargeStatusBefore || ""),
                    c.tobBefore || "", c.tobAfter || "",
                    c.savedDraft ? "Yes" : "No",
                    action, c.url || ""
                ]);
                txt.push(`    • Claim #${c.claimNo} (id ${c.claimId}) — ${action}${c.correctionType ? ` [${c.correctionType}]` : ""}`);
                txt.push(`        TOB ${c.tobBefore || "?"}→${c.tobAfter || "?"} | statement ${c.fromDate || "?"}–${c.toDate || "?"}`
                    + (c.hipps && c.hipps.applied ? ` | HIPPS ${c.hipps.from}→${c.hipps.to}` : "")
                    + (c.dischargeStatusBefore || c.dischargeStatusChanged ? ` | discharge ${c.dischargeStatusBefore || "?"}${c.dischargeStatusChanged ? `→${c.dischargeStatusAfter}` : ""}` : "")
                    + (c.tobRule ? ` | rule ${c.tobRule}` : ""));
                if (c.correctionType === "tcode" || c.swhPricing) {
                    txt.push(`        ${c.correctionType === "tcode" ? "TCODE" : "Duplicate-MRN (Senior Whole Health)"}: prior auth "${c.priorAuthBefore || ""}"${c.priorAuthChanged ? ` → "${c.priorAuthAfter}"` : " (unchanged)"}`
                        + ((c.procRewrites || []).length ? ` | proc rewrites: ${c.procRewrites.map(x => `${x.fromProc}→T1502 rev${x.revAfter || "0640"} @${x.charge}`).join(", ")}` : " | no G0299/G0300 rows")
                        + (c.patientEstimateSet ? ` | patient estimate = ${c.patientEstimateSet} (total charges)` : ""));
                }
                if ((c.correctionType === "partnership" || c.isBmc) && c.partnership) {
                    const pp = c.partnership;
                    txt.push((c.correctionType === "partnership"
                            ? `        Partnership (YC): patient estimate "${pp.patEstBefore}" → blank | billing taxonomy ${pp.billingTaxAfter || "?"}`
                            : `        BMC (MA): billing taxonomy ${pp.billingTaxAfter || "?"}`)
                        + ` | attending NPI ${pp.npi || "?"} → taxonomy ${pp.attTaxAfter || "not set"}`);
                }
                if (c.isBmcTcode) {
                    txt.push(`        BMC T-code: ${(c.bmcRewrites || []).length ? c.bmcRewrites.map(x => `${x.procBefore}→${x.procAfter} rev ${x.revBefore}→${x.revAfter}`).join(", ") : "no G0299/G0300 or rev 0551 rows"}`);
                }
                if (c.isFallonTcode || c.isFallonMavNotT) {
                    txt.push(`        ${c.isFallonMavNotT ? "Fallon MAV Not T Code" : "Fallon T Code"}: ${(c.fallonRewrites || []).length ? c.fallonRewrites.map(x => `${x.procBefore}→${x.procAfter} rev ${x.revBefore}→${x.revAfter}`).join(", ") : "no service lines changed"}`);
                }
                if (c.correctionType !== "tcode" && !c.swhPricing && c.priorAuthChanged) {
                    txt.push(`        Prior auth "${c.priorAuthBefore || ""}" → "${c.priorAuthAfter}"`);
                }
                // Per-step DONE / NOT DONE trace (helps diagnose a stuck claim).
                for (const s of (c.steps || [])) {
                    const tag = s.status === "done" ? "DONE " : s.status === "fail" ? "NOT DONE" : s.status === "skip" ? "SKIP " : "INFO ";
                    txt.push(`          - [${tag}] ${s.name}${s.detail ? ` — ${s.detail}` : ""}`);
                }
            }
            if ((file.unmatched || []).length === 0 && results.length === 0 && (file.notCorrected || []).length === 0) {
                txt.push(`    (no TOB-327 claims to act on)`);
                rows.push([officeName, office.stateCode || "", office.account || "", insurance, "", "", "", "", "", "", "", "", "", "", "", "", "", "No TOB-327 claims", ""]);
            }
        }
    }

    txt.push("");
    txt.push("=".repeat(70));
    txt.push(`TOTALS: offices=${totals.offices}, insuranceFiles=${totals.insuranceFiles}, claims=${totals.claims}, edited=${totals.edited}, `
        + `savedDraft=${totals.savedDraft}, skipped=${totals.skipped}, errored=${totals.errored}, `
        + `enrichedOnly(TCODE/other 327)=${totals.notCorrected}, unmatched327=${totals.unmatched327}`);

    // Write Excel
    try {
        const ws = XLSX.utils.aoa_to_sheet(rows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Waystar Run Report");
        XLSX.writeFile(wb, xlsxPath);
    } catch (e) { log(`  ⚠️  Could not write report xlsx: ${e.message}`); }
    // Write text summary
    try { fs.writeFileSync(txtPath, txt.join("\n"), "utf8"); }
    catch (e) { log(`  ⚠️  Could not write report txt: ${e.message}`); }

    log(`\n📝 Run report written:`);
    log(`   • ${xlsxPath}`);
    log(`   • ${txtPath}`);
    log(`   TOTALS: ${totals.claims} claims across ${totals.offices} office(s) — `
        + `${totals.edited} edited, ${totals.savedDraft} saved as draft, ${totals.skipped} skipped, ${totals.errored} errored, ${totals.unmatched327} unmatched`);

    return { xlsxPath, txtPath, totals };
}

// ===========================================================================
// CLAIM CORRECTION (editor): fix dates + Type of Bill, then Resubmit.
// Resubmit is IRREVERSIBLE and only happens when submit=true.
// ===========================================================================

// Normalize a MM/DD/YYYY (or similar) date string for comparison/entry.
function normDate(s) {
    return String(s == null ? "" : s).trim();
}

// Ask the user to confirm a resubmit via stdin (when a TTY is attached).
// Returns true to proceed, false to skip. Resolves false if no TTY.
function confirmOnStdin(question) {
    return new Promise((resolve) => {
        if (!process.stdin.isTTY) {
            resolve(false);
            return;
        }
        const readline = require("readline");
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(`${question} [y/N]: `, (answer) => {
            rl.close();
            resolve(/^y(es)?$/i.test((answer || "").trim()));
        });
    });
}

// Out-of-band confirmation for non-TTY runs (e.g. launched as a background
// process). The automation PAUSES and polls for a confirmation file; the user
// creates that file to approve the resubmit. Approve: `touch <APPROVE>`.
// Decline / abort: `touch <DECLINE>`. Times out (declines) after timeoutMs.
const WAYSTAR_APPROVE_FILE = "waystar-confirm-submit";
const WAYSTAR_DECLINE_FILE = "waystar-skip-submit";
function confirmViaFile(question, claimNo, timeoutMs = 180000) {
    return new Promise((resolve) => {
        const approve = path.join(process.cwd(), WAYSTAR_APPROVE_FILE);
        const decline = path.join(process.cwd(), WAYSTAR_DECLINE_FILE);
        // Clear any stale confirmation files from a previous claim.
        try { if (fs.existsSync(approve)) fs.unlinkSync(approve); } catch (_) {}
        try { if (fs.existsSync(decline)) fs.unlinkSync(decline); } catch (_) {}
        log(`\n  ⏸️  CONFIRMATION REQUIRED — ${question}`);
        log(`     To APPROVE resubmit:  touch "${approve}"`);
        log(`     To SKIP this claim:   touch "${decline}"`);
        log(`     (waiting up to ${Math.round(timeoutMs / 1000)}s; no action = SKIP)`);
        const start = Date.now();
        const timer = setInterval(() => {
            if (fs.existsSync(approve)) {
                clearInterval(timer);
                try { fs.unlinkSync(approve); } catch (_) {}
                log(`     ✅ Approval file detected — proceeding with resubmit`);
                resolve(true);
            } else if (fs.existsSync(decline)) {
                clearInterval(timer);
                try { fs.unlinkSync(decline); } catch (_) {}
                log(`     🚫 Skip file detected — NOT resubmitting`);
                resolve(false);
            } else if (Date.now() - start > timeoutMs) {
                clearInterval(timer);
                log(`     ⌛ Confirmation timed out — NOT resubmitting`);
                resolve(false);
            }
        }, 1000);
    });
}

// Parse a MM/DD/YYYY string into a comparable number (YYYYMMDD). Returns NaN if unparseable.
function dateKey(s) {
    const m = normDate(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (!m) return NaN;
    let [, mm, dd, yy] = m;
    if (yy.length === 2) yy = "20" + yy;
    return parseInt(yy, 10) * 10000 + parseInt(mm, 10) * 100 + parseInt(dd, 10);
}

// Read the Service Line grid: for each data row return its Rev Code, Service Date
// (from the row's inputs where present, else cell text), and the DOM id of the
// service-date <input> so it can be updated later (HIPPS rule).
async function readServiceLineRows(page) {
    return await page.evaluate(() => {
        const DATE_RE = /\d{1,2}\/\d{1,2}\/\d{2,4}/;
        // Locate the grid via the first Rev Code input, then walk up to its table.
        const anyRev = document.querySelector("input[id*='revcode' i], input[name*='revcode' i]");
        let table = anyRev ? anyRev.closest("table") : null;
        // Fallback: find a table that has a header containing "Service Date".
        if (!table) {
            const headerRow = Array.from(document.querySelectorAll("tr.gridViewHeader"))[0];
            table = headerRow ? headerRow.closest("table") : null;
        }
        if (!table) return { error: "service line table not found", rows: [] };

        // Determine the "Service Date" column index from the header (for text fallback).
        let svcIdx = -1;
        const headerRow = table.querySelector("tr.gridViewHeader") ||
            Array.from(table.querySelectorAll("tr")).find(r => r.querySelector("th"));
        if (headerRow) {
            const ths = Array.from(headerRow.querySelectorAll("th"));
            ths.forEach((th, i) => {
                const t = (th.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
                if (t.includes("service date")) svcIdx = i;
            });
        }

        const rows = [];
        const trs = Array.from(table.querySelectorAll("tr"));
        for (const tr of trs) {
            if (tr === headerRow) continue;
            if (tr.classList.contains("gridViewHeader")) continue;
            // A data row must contain a Rev Code input (keeps us off spacer/footer rows).
            const revInput = tr.querySelector("input[id*='revcode' i], input[name*='revcode' i]");
            if (!revInput) continue;

            const revCode = (revInput.value || "").trim();

            // Proc Code input for this row (visible field id ends in "_proccode";
            // the hidden "_proccodequal" is excluded).
            const procInput = tr.querySelector("input[id$='_proccode'], input[name$='$proccode']");
            const procCode = procInput ? (procInput.value || "").trim() : "";

            // Find the service-date input in this row: a text input whose value looks
            // like a date, or whose id/name hints at a date field. Prefer a value match.
            let dateInput = null;
            const inputs = Array.from(tr.querySelectorAll("input[type='text'], input:not([type])"));
            for (const inp of inputs) {
                if (inp === revInput) continue;
                const v = (inp.value || "").trim();
                const idn = ((inp.id || "") + " " + (inp.name || "")).toLowerCase();
                if (DATE_RE.test(v) || /date|dos|service/.test(idn)) { dateInput = inp; break; }
            }
            let serviceDate = "";
            let dateInputId = "";
            if (dateInput) {
                const vm = (dateInput.value || "").match(DATE_RE);
                serviceDate = vm ? vm[0] : (dateInput.value || "").trim();
                dateInputId = dateInput.id || "";
            } else if (svcIdx !== -1) {
                // Fall back to cell text in the Service Date column.
                const cells = tr.querySelectorAll("td");
                if (cells.length > svcIdx) {
                    const cm = (cells[svcIdx].textContent || "").match(DATE_RE);
                    if (cm) serviceDate = cm[0];
                }
            }
            rows.push({ revCode, procCode, serviceDate, dateInputId });
        }
        return { error: rows.length ? null : "no service line rows", rows };
    });
}

// Set a text input's value and fire input/change/blur so ASP.NET registers it.
async function setInputValue(page, selector, value) {
    const ok = await page.evaluate(({ sel, val }) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        el.focus();
        el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("keyup", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new Event("blur", { bubbles: true }));
        return true;
    }, { sel: selector, val: value });
    return ok;
}

// ---------------------------------------------------------------------------
// Patient Discharge Status (UB-04 FL 17) — read & write.
// CONFIRMED from the Waystar Institutional claim editor DOM: the field is
//   #clt_tc_genTP_gen_FV_patstatus  (value "01"/"30", maxlength 2)
// under the "Admission / Discharge" section.
// IMPORTANT: this is NOT the Type-of-Bill field. The TOB LAST DIGIT (2/3/4)
// lives in #clt_tc_genTP_gen_FV_frequency, next to #..._factype ("32"), under
// the "Type of Bill (Facility & Frequency Code)" label.
// Extra candidates + a label/id heuristic remain as a safety net in case the
// id ever changes.
// ---------------------------------------------------------------------------
async function findDischargeStatusFieldId(page) {
    return await page.evaluate(() => {
        const candidates = [
            "clt_tc_genTP_gen_FV_patstatus",
            "clt_tc_genTP_gen_FV_patientstatus",
            "clt_tc_genTP_gen_FV_patientdischargestatus",
            "clt_tc_genTP_gen_FV_dischargestatus",
            "clt_tc_genTP_gen_FV_patientstat"
        ];
        for (const id of candidates) {
            const el = document.getElementById(id);
            if (el) return id;
        }
        // Heuristic scan: look for a labelled field about patient/discharge status.
        const wanted = /(patient\s*(discharge\s*)?status|discharge\s*status|patient\s*stat)/i;
        // 1) by input/select id or name
        const fields = Array.from(document.querySelectorAll("input, select"));
        for (const f of fields) {
            const idn = ((f.id || "") + " " + (f.name || "")).toLowerCase();
            if (wanted.test(idn) && f.id) return f.id;
        }
        // 2) by associated <label for=...> text
        const labels = Array.from(document.querySelectorAll("label"));
        for (const lab of labels) {
            const txt = (lab.textContent || "").replace(/\s+/g, " ").trim();
            if (wanted.test(txt)) {
                const forId = lab.getAttribute("for");
                if (forId && document.getElementById(forId)) return forId;
                // label wrapping the control
                const inner = lab.querySelector("input, select");
                if (inner && inner.id) return inner.id;
            }
        }
        return "";
    });
}

// Read the current patient-discharge-status value given its field id.
// Returns the raw 2-digit code (e.g. "01", "30") trimmed, or "" if unreadable.
async function readDischargeStatus(page, fieldId) {
    if (!fieldId) return "";
    return await page.evaluate((id) => {
        const el = document.getElementById(id);
        if (!el) return "";
        // For a <select>, the UB code is usually the option value (e.g. "01");
        // if the value is non-numeric, try to parse a leading 2-digit code from
        // the selected option's text ("01 - Discharged to home...").
        let v = (el.value || "").trim();
        if (el.tagName === "SELECT") {
            const opt = el.options[el.selectedIndex];
            const txt = opt ? (opt.textContent || "").trim() : "";
            const codeFromText = (txt.match(/^(\d{1,2})\b/) || [])[1];
            if (!/^\d{1,2}$/.test(v) && codeFromText) v = codeFromText;
        }
        const m = v.match(/^(\d{1,2})/);
        return m ? m[1].padStart(2, "0") : v;
    }, fieldId);
}

// Set the patient-discharge-status value. Handles both <select> (match by option
// value or by the leading code in the option text) and text inputs.
async function setDischargeStatus(page, fieldId, code) {
    if (!fieldId) return false;
    return await page.evaluate(({ id, code }) => {
        const el = document.getElementById(id);
        if (!el) return false;
        const fire = (node) => {
            node.dispatchEvent(new Event("input", { bubbles: true }));
            node.dispatchEvent(new Event("change", { bubbles: true }));
            node.dispatchEvent(new Event("blur", { bubbles: true }));
        };
        if (el.tagName === "SELECT") {
            const want = String(code).replace(/^0+(?=\d)/, ""); // "01" -> "1" tolerance
            const opts = Array.from(el.options);
            // Prefer exact value match, then value without leading zeros, then
            // an option whose text starts with the code.
            let target =
                opts.find(o => o.value.trim() === String(code)) ||
                opts.find(o => o.value.trim().replace(/^0+(?=\d)/, "") === want) ||
                opts.find(o => new RegExp("^0*" + want + "\\b").test((o.textContent || "").trim()));
            if (!target) return false;
            el.value = target.value;
            el.selectedIndex = target.index;
            fire(el);
            return true;
        }
        // text input
        el.focus();
        el.value = String(code);
        fire(el);
        return true;
    }, { id: fieldId, code });
}

// ---------------------------------------------------------------------------
// TCODE / Senior Whole Health helpers
// ---------------------------------------------------------------------------
// On the Insurance tab, strip the "TCODE"/"T CODE" token from the Prior Auth
// value, keeping the rest (e.g. "TCODE PUM2625 NA" -> "PUM2625 NA").
// Returns { found, before, after, changed }.
async function stripTcodeFromPriorAuth(page) {
    return await page.evaluate(() => {
        const el = document.getElementById("ins_FV2_priorauth");
        if (!el) return { found: false };
        const before = (el.value || "");
        // Remove a leading/standalone "TCODE" or "T CODE" token (case-insensitive),
        // then collapse the whitespace left behind.
        const after = before
            .replace(/\bT\s*CODE\b/ig, " ")
            .replace(/\s{2,}/g, " ")
            .trim();
        if (after === before.trim()) return { found: true, before, after: before.trim(), changed: false };
        el.focus();
        el.value = after;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new Event("blur", { bubbles: true }));
        return { found: true, before, after, changed: true };
    });
}

// On the Service Line tab, for every row whose Proc Code is G0299 or G0300:
//   • change the Proc Code to T1502
//   • change the Rev Code to 0640
//   • set Covered Charges = 139 * Units (formatted to 2 decimals)
// Only these matching rows are touched; other rows are left unchanged.
// Returns { rewrites: [{ rowPrefix, fromProc, units, charge, revBefore, revAfter }], count }.
// NOTE: Total Charges (#FV_totalCharges) auto-recalculates from the line charges.
async function rewriteSeniorWholeHealthProcCodes(page) {
    return await page.evaluate(() => {
        const RATE = 139;
        const table = document.getElementById("slv_FV_GV");
        if (!table) return { rewrites: [], count: 0, error: "service line grid not found" };
        const fire = (node) => {
            node.dispatchEvent(new Event("input", { bubbles: true }));
            node.dispatchEvent(new Event("keyup", { bubbles: true }));
            node.dispatchEvent(new Event("change", { bubbles: true }));
            node.dispatchEvent(new Event("blur", { bubbles: true }));
        };
        const setVal = (el, v) => {
            // Set a value the way the grid expects: focus, assign, fire events.
            el.focus();
            el.value = v;
            fire(el);
        };
        const rewrites = [];
        const scan = []; // per-row diagnostics: { prefix, proc, matched, written, reason }
        // Find every service-line Proc Code input. The visible proc field id ends
        // in "_proccode"; the hidden qualifier ends in "_proccodequal" (excluded).
        const procInputs = Array.from(table.querySelectorAll("input[id$='_proccode'], input[name$='$proccode']"));
        for (const proc of procInputs) {
            const rawVal = (proc.value || "").trim();
            const val = rawVal.toUpperCase();
            // Derive the row prefix (e.g. "slv_FV_GV_ctl02_") from the proc input id.
            const m = (proc.id || "").match(/^(.*_)proccode$/i);
            const prefix = m ? m[1] : null;
            if (val !== "G0299" && val !== "G0300") {
                scan.push({ prefix, proc: rawVal, matched: false, written: false, reason: "proc not G0299/G0300" });
                continue;
            }
            if (!prefix) {
                scan.push({ prefix: proc.id || "", proc: rawVal, matched: true, written: false, reason: "could not derive row prefix" });
                continue;
            }
            const qtyEl = document.getElementById(prefix + "qty");
            const chgEl = document.getElementById(prefix + "chg");
            const revEl = document.getElementById(prefix + "revcode");
            const unitsRaw = qtyEl ? (qtyEl.value || "") : "";
            const units = parseFloat(String(unitsRaw).replace(/[^0-9.]/g, ""));
            if (!chgEl) { scan.push({ prefix, proc: rawVal, matched: true, written: false, reason: "charge input not found" }); continue; }
            if (isNaN(units)) { scan.push({ prefix, proc: rawVal, matched: true, written: false, reason: `units unreadable (qty="${unitsRaw}")` }); continue; }
            // Change proc code → T1502, Rev Code → 0640, charge → 139 * units.
            setVal(proc, "T1502");
            let revBefore = "";
            if (revEl) { revBefore = (revEl.value || "").trim(); setVal(revEl, "0640"); }
            const charge = (RATE * units).toFixed(2);
            setVal(chgEl, charge);
            // VERIFY the writes stuck (ASP.NET grids sometimes revert).
            const procOk = (proc.value || "").trim().toUpperCase() === "T1502";
            const revOk = !revEl || (revEl.value || "").trim() === "0640";
            const chgOk = (chgEl.value || "").trim() === charge;
            rewrites.push({ rowPrefix: prefix, fromProc: val, units, charge, revBefore, revAfter: revEl ? "0640" : "(rev field not found)" });
            scan.push({ prefix, proc: rawVal, matched: true, written: procOk && revOk && chgOk,
                reason: (procOk && revOk && chgOk) ? "ok" : `write did not stick (proc:${procOk} rev:${revOk} chg:${chgOk})` });
        }
        return { rewrites, count: rewrites.length, scan, totalProcInputs: procInputs.length };
    });
}

// ---------------------------------------------------------------------------
// TCODE: merge duplicate-date Service Line rows
// ---------------------------------------------------------------------------
// Snapshot of the Service Line grid (#slv_FV_GV), in DOM order. `prefix` is the
// row's id prefix (e.g. "slv_FV_GV_ctl02_") used to reach its qty/chg/etc inputs.
async function scanServiceLineGrid(page) {
    return await page.evaluate(() => {
        const table = document.getElementById("slv_FV_GV");
        if (!table) return { error: "service line grid not found", rows: [] };
        const rows = [];
        for (const proc of Array.from(table.querySelectorAll("input[id$='_proccode']"))) {
            const m = (proc.id || "").match(/^(.*_)proccode$/i);
            if (!m) continue;
            const prefix = m[1];
            const val = (suffix) => {
                const el = document.getElementById(prefix + suffix);
                return el ? (el.value || "").trim() : "";
            };
            rows.push({
                prefix,
                proc: (proc.value || "").trim().toUpperCase(),
                rev: val("revcode"),
                date: val("servicefromdate"),
                qty: val("qty"),
                chg: val("chg")
            });
        }
        return { rows };
    });
}

// Delete one Service Line row: open the "• • •" menu in the row's left-most (#)
// cell, then click its Delete item (<a id="<prefix>DeleteButton">). Delete is an
// ASP.NET postback, so wait for the page to settle and make sure we are still on
// the Service Line tab afterwards. Returns true if the Delete was clicked.
async function deleteServiceLineRow(page, prefix) {
    const delSel = `#${prefix}DeleteButton`;
    // Open the popover (it opens on hover; the anchor is hidden until then).
    try {
        const ellipsis = page.locator(`tr:has(${delSel}) .moreEllipsis`).first();
        await ellipsis.scrollIntoViewIfNeeded().catch(() => {});
        await ellipsis.hover({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(400);
    } catch (_) { /* fall through to the direct click below */ }

    const nav = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
    let clicked = false;
    try {
        await page.locator(delSel).click({ timeout: 4000 });
        clicked = true;
    } catch (_) {
        // Popover not interactable — click the anchor programmatically.
        clicked = await page.evaluate((s) => {
            const a = document.querySelector(s);
            if (!a) return false;
            a.click();
            return true;
        }, delSel).catch(() => false);
    }
    if (!clicked) return false;
    await nav;
    await page.waitForTimeout(2500);
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    // The postback may drop us off the Service Line tab; get back to it.
    const gridThere = await page.evaluate(() => !!document.getElementById("slv_FV_GV")).catch(() => false);
    if (!gridThere) await clickMenuTab(page, "slv", "Service Line");
    return true;
}

// Rows that share the SAME service date + proc code + rev code are one visit
// entered several times. Merge them: add up their units, write the total into
// the FIRST such row, set its Covered Charges = new units × unit price (the first
// row's charge ÷ its units), then delete the other rows (bottom-up).
// Returns { merges: [...], deleted, failures: [...], error }.
async function mergeDuplicateDateServiceLines(page) {
    const out = { merges: [], deleted: 0, failures: [], error: null };
    const num = (s) => parseFloat(String(s == null ? "" : s).replace(/[^0-9.]/g, ""));
    const keyOf = (x) => `${x.date}|${x.proc}|${x.rev}`;

    let scan = await scanServiceLineGrid(page);
    if (scan.error) { out.error = scan.error; return out; }

    // Group by date + proc + rev (rows with no date are ignored).
    const groups = new Map();
    for (const x of scan.rows) {
        if (!x.date) continue;
        const k = keyOf(x);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(x);
    }
    const dupGroups = Array.from(groups.entries()).filter(([, rs]) => rs.length > 1);
    if (dupGroups.length === 0) return out;

    // 1) Write the combined units + charge into the first row of each group.
    const planned = [];
    for (const [key, rs] of dupGroups) {
        const first = rs[0];
        const units = rs.map(x => num(x.qty));
        const firstChg = num(first.chg);
        if (units.some(isNaN) || isNaN(firstChg) || !(units[0] > 0)) {
            out.failures.push({ key, reason: `units/charge unreadable (qty=${rs.map(x => x.qty).join("+")}, first chg=${first.chg})` });
            continue;
        }
        const total = units.reduce((a, b) => a + b, 0);
        const unitPrice = firstChg / units[0];
        const newCharge = (unitPrice * total).toFixed(2);
        const okQty = await setInputValue(page, `#${first.prefix}qty`, String(total));
        const okChg = await setInputValue(page, `#${first.prefix}chg`, newCharge);
        if (!okQty || !okChg) {
            out.failures.push({ key, reason: `could not write first row (qty:${okQty ? "ok" : "FAIL"} chg:${okChg ? "ok" : "FAIL"})` });
            continue;
        }
        planned.push({
            key, date: first.date, proc: first.proc, rev: first.rev,
            rowsMerged: rs.length, unitsBefore: units, totalUnits: total,
            unitPrice: unitPrice.toFixed(2), newCharge, verified: false
        });
    }
    if (planned.length === 0) return out;

    // 2) Delete the extra rows, last one first. Re-scan after every delete because
    //    each delete is a postback and the ctlNN row ids shift.
    const mergedKeys = new Set(planned.map(p => p.key));
    for (let guard = 0; guard < 80; guard++) {
        scan = await scanServiceLineGrid(page);
        if (scan.error) { out.failures.push({ key: "(grid)", reason: scan.error }); break; }
        const seen = new Set();
        let victim = null;
        for (const x of scan.rows) {
            const k = keyOf(x);
            if (!mergedKeys.has(k)) continue;
            if (seen.has(k)) victim = x; else seen.add(k);   // ends as the LAST duplicate
        }
        if (!victim) break;
        const ok = await deleteServiceLineRow(page, victim.prefix);
        if (!ok) {
            out.failures.push({ key: keyOf(victim), reason: `Delete not clickable for row ${victim.prefix}` });
            break;
        }
        out.deleted++;
    }

    // 3) Verify the merged first rows kept their combined units + charge across the
    //    delete postbacks; re-apply once if a postback reverted them.
    scan = await scanServiceLineGrid(page);
    for (const p of planned) {
        let row = (scan.rows || []).find(x => keyOf(x) === p.key);
        if (!row) {
            out.failures.push({ key: p.key, reason: "merged row not found after deletes (proc/rev may have reverted)" });
            continue;
        }
        const good = () => num(row.qty) === p.totalUnits && num(row.chg).toFixed(2) === p.newCharge;
        if (!good()) {
            await setInputValue(page, `#${row.prefix}qty`, String(p.totalUnits));
            await setInputValue(page, `#${row.prefix}chg`, p.newCharge);
            scan = await scanServiceLineGrid(page);
            row = (scan.rows || []).find(x => keyOf(x) === p.key) || row;
        }
        p.verified = good();
        if (!p.verified) out.failures.push({ key: p.key, reason: `merged row shows qty=${row.qty} chg=${row.chg}, expected ${p.totalUnits} / ${p.newCharge}` });
        out.merges.push(p);
    }
    return out;
}

// Boston Medical Center Health Plan (T-code auth) — Service Line tab, every row:
//   • Proc G0299 / G0300 → T1502, and that row's Rev Code → 0590
//   • any other row with Rev Code 0551 → 0590
// Charges and units are NOT touched. Returns { rewrites, scan, count, error }.
async function rewriteBmcServiceLines(page) {
    return await page.evaluate(() => {
        const table = document.getElementById("slv_FV_GV");
        if (!table) return { rewrites: [], scan: [], count: 0, error: "service line grid not found" };
        const fire = (n) => ["input", "keyup", "change", "blur"].forEach(t => n.dispatchEvent(new Event(t, { bubbles: true })));
        const setVal = (el, v) => { el.focus(); el.value = v; fire(el); };
        const rewrites = [], scan = [];
        for (const proc of Array.from(table.querySelectorAll("input[id$='_proccode']"))) {
            const m = (proc.id || "").match(/^(.*_)proccode$/i);
            if (!m) continue;
            const prefix = m[1];
            const revEl = document.getElementById(prefix + "revcode");
            const procBefore = (proc.value || "").trim();
            const revBefore = revEl ? (revEl.value || "").trim() : "";
            const P = procBefore.toUpperCase();
            const isG = P === "G0299" || P === "G0300";
            const rev551 = revBefore === "0551";
            if (!isG && !rev551) { scan.push({ prefix, proc: procBefore, rev: revBefore, changed: false, reason: "no BMC rule applies" }); continue; }
            if (isG) setVal(proc, "T1502");
            if (revEl && (isG || rev551)) setVal(revEl, "0590");
            const procAfter = (proc.value || "").trim(), revAfter = revEl ? (revEl.value || "").trim() : "";
            const ok = (!isG || procAfter.toUpperCase() === "T1502") && (!revEl || revAfter === "0590");
            rewrites.push({ prefix, procBefore, procAfter, revBefore, revAfter, ok, revMissing: !revEl });
            scan.push({ prefix, proc: procBefore, rev: revBefore, changed: true, reason: ok ? "ok" : "write did not stick" });
        }
        return { rewrites, scan, count: rewrites.length };
    });
}

// Fallon Community Health Plan MAV with a "Not T Code" authorization: on every row
// where Rev is 0590 (or 590) AND Proc is T1502, set Rev → 0551 and Proc → G0299.
// Other rows and charges/units are NOT touched. Returns { rewrites, scan, count, error }.
async function rewriteFallonMavServiceLines(page) {
    return await page.evaluate(() => {
        const table = document.getElementById("slv_FV_GV");
        if (!table) return { rewrites: [], scan: [], count: 0, error: "service line grid not found" };
        const fire = (n) => ["input", "keyup", "change", "blur"].forEach(t => n.dispatchEvent(new Event(t, { bubbles: true })));
        const setVal = (el, v) => { el.focus(); el.value = v; fire(el); };
        const rewrites = [], scan = [];
        for (const proc of Array.from(table.querySelectorAll("input[id$='_proccode']"))) {
            const m = (proc.id || "").match(/^(.*_)proccode$/i);
            if (!m) continue;
            const prefix = m[1];
            const revEl = document.getElementById(prefix + "revcode");
            const procBefore = (proc.value || "").trim();
            const revBefore = revEl ? (revEl.value || "").trim() : "";
            const match = !!revEl && /^0?590$/.test(revBefore) && procBefore.toUpperCase() === "T1502";
            if (!match) { scan.push({ prefix, proc: procBefore, rev: revBefore, changed: false, reason: "not Rev 0590 + Proc T1502" }); continue; }
            setVal(proc, "G0299");
            setVal(revEl, "0551");
            const procAfter = (proc.value || "").trim(), revAfter = (revEl.value || "").trim();
            const ok = procAfter.toUpperCase() === "G0299" && revAfter === "0551";
            rewrites.push({ prefix, procBefore, procAfter, revBefore, revAfter, ok });
            scan.push({ prefix, proc: procBefore, rev: revBefore, changed: true, reason: ok ? "ok" : "write did not stick" });
        }
        return { rewrites, scan, count: rewrites.length };
    });
}

// Insurance tab (Fallon MAV "Not T Code"): remove ONLY the "NOT T CODE" phrase from
// Prior Auth and keep the rest (e.g. "NOT T CODE PUM2625" -> "PUM2625"). Also matches
// "NOT T-CODE", "NOT TCODE", "NOT-T CODE", "NOT A T CODE" (case-insensitive). If the
// phrase is not in the field, the field is left untouched.
// Returns { found, before, after, changed, stuck }.
async function stripNotTcodeFromPriorAuth(page) {
    return await page.evaluate(() => {
        const el = document.getElementById("ins_FV2_priorauth");
        if (!el) return { found: false };
        const before = (el.value || "");
        const after = before
            .replace(/\bNOT[\s-]*(?:A\s+)?T[\s-]*CODE\b/ig, " ")
            .replace(/\s{2,}/g, " ")
            .trim()
            .replace(/^[\s\-,;:\/]+|[\s\-,;:\/]+$/g, "")
            .trim();
        if (after === before.trim()) return { found: true, before, after: before.trim(), changed: false, stuck: true };
        el.focus();
        el.value = after;
        ["input", "change", "blur"].forEach(t => el.dispatchEvent(new Event(t, { bubbles: true })));
        return { found: true, before, after: el.value, changed: true, stuck: el.value === after };
    });
}

// Read the recalculated Total Charges (#FV_totalCharges span, e.g. "$373.00").
// Returns a plain numeric string without "$"/commas (e.g. "373.00"), or "".
async function readTotalCharges(page) {
    return await page.evaluate(() => {
        const el = document.getElementById("FV_totalCharges");
        if (!el) return "";
        const raw = (el.textContent || "").trim();
        const cleaned = raw.replace(/[^0-9.]/g, "");
        return cleaned;
    });
}

// Click a Menu1 tab via its __doPostBack argument ('slv' = Service Line, 'clt' = Claim)
// and wait for the ASP.NET postback to settle.
async function clickMenuTab(page, arg, label) {
    log(`  🧭 Opening "${label}" tab...`);
    // Locate the Menu1 postback anchor by its href argument.
    const linkSel = `a[href*="'${arg}'"]`;
    let handle = await page.$(linkSel);
    // Fallback: some encodings use &#39; — scan anchors for the arg.
    if (!handle) {
        handle = await page.evaluateHandle((a) => {
            const links = Array.from(document.querySelectorAll("a"));
            return links.find(x => (x.getAttribute("href") || "").includes(`'${a}'`)) || null;
        }, arg);
        if (handle && !handle.asElement()) handle = null;
    }

    // Clicking a Menu1 tab triggers a full-page ASP.NET postback (a navigation).
    // Click and wait for the navigation TOGETHER so the execution context isn't
    // torn down mid-evaluate. If no navigation fires (SPA-style), fall through.
    if (handle && handle.asElement && handle.asElement()) {
        const el = handle.asElement();
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await Promise.all([
            page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {}),
            el.click().catch(() => {})
        ]);
    } else {
        // Last resort: invoke __doPostBack and wait for navigation.
        await Promise.all([
            page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {}),
            page.evaluate((a) => {
                if (typeof window.__doPostBack === "function") window.__doPostBack("Menu1", a);
            }, arg).catch(() => {})
        ]);
    }

    await page.waitForTimeout(2500);
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
}

/**
 * Correct a single claim: compute From/To from Service Line dates, set the
 * Statement Covers Period, set Type of Bill frequency (2 if admission date is
 * among the service-line dates, else 3), and optionally Resubmit.
 *
 * @returns {Promise<Object>} per-claim result
 */
async function correctClaim(page, claim, submit, confirmFn) {
    const r = {
        claimNo: claim.claimNo, claimId: claim.claimId, url: claim.url,
        opened: false, verified: false,
        serviceDates: [], fromDate: "", toDate: "",
        hipps: { applied: false, revCode: "", from: "", to: "" },
        admissionDate: "", frequencyBefore: "", frequencyAfter: "",
        factype: "", tobBefore: "", tobAfter: "",
        dischargeStatusBefore: "", dischargeStatusAfter: "", dischargeStatusChanged: false,
        lastServiceDate: "", tobRule: "",
        correctionType: claim.correctionType || "duplicate", insurance: claim.insurance || "",
        priorAuthBefore: "", priorAuthAfter: "", priorAuthChanged: false,
        procRewrites: [], lineMerges: [], bmcRewrites: [], isBmc: !!claim.isBmc, isBmcTcode: !!claim.isBmcTcode,
        isFallonTcode: !!claim.isFallonTcode, isFallonMavNotT: !!claim.isFallonMavNotT, fallonRewrites: [], totalCharges: "", patientEstimateSet: "",
        submitted: false, savedDraft: false, skipped: false, error: null,
        steps: []
    };
    const isTcode = r.correctionType === "tcode";
    // The G0299/G0300 → T1502 + rev 0640 + 139×units rewrite, the duplicate-row merge
    // and the Patient Estimate update apply ONLY to Senior Whole Health / BID:
    //   • TCODE claims (always Senior Whole Health by eligibility), and
    //   • duplicate-MRN claims whose insurance is Senior Whole Health / BID.
    // Duplicate-MRN claims for any other insurance do NOT get these changes.
    const useSwhPricing = isTcode || (r.correctionType === "duplicate" && claim.isSwh === true);
    r.swhPricing = useSwhPricing;
    // Record a step outcome for the per-claim "what was done / not done" summary.
    // status: "done" | "skip" | "fail" | "info"
    const step = (status, name, detail) => {
        r.steps.push({ status, name, detail: detail || "" });
        const icon = status === "done" ? "✅" : status === "fail" ? "❌" : status === "skip" ? "⏭️ " : "ℹ️ ";
        log(`     ${icon} [${name}] ${detail || ""}`);
    };
    try {
        log(`\n  ── Claim #${claim.claimNo} (id ${claim.claimId}) — type: ${r.correctionType}${r.insurance ? ` | insurance: ${r.insurance}` : ""} ──`);
        // Navigating away from a previously-edited claim can raise a beforeunload
        // prompt. Playwright auto-handles it, but guard with a single retry.
        try {
            await page.goto(claim.url, { waitUntil: "domcontentloaded", timeout: 60000 });
        } catch (navErr) {
            log(`     ⚠️  First navigation attempt failed (${navErr.message}); retrying...`);
            await page.waitForTimeout(1500);
            await page.goto(claim.url, { waitUntil: "domcontentloaded", timeout: 60000 });
        }
        await page.waitForTimeout(3000);
        await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
        r.opened = true;

        // VERIFY: the editclaimid in the current URL must match the expected id.
        const curUrl = page.url();
        const m = curUrl.match(/editclaimid=(\d+)/i);
        const onPageId = m ? m[1] : "";
        if (onPageId && onPageId === String(claim.claimId)) {
            r.verified = true;
            step("done", "Open/verify claim", `claim id ${onPageId} open`);
        } else {
            r.skipped = true;
            r.error = `Open claim id "${onPageId}" != expected "${claim.claimId}" — skipping (no edits made)`;
            step("fail", "Open/verify claim", r.error);
            await screenshot(page, `SKIP_verify_${claim.claimNo}`);
            logClaimSummary(r);
            return r;
        }

        // STEP 0 (every flow except Partnership) — Insurance tab → if Prior Auth
        // contains "TCODE"/"T CODE", remove that token and keep the rest; if it does
        // not contain it, leave the field untouched.
        // MA Commonwealth Care Alliance / Tufts / Fallon / Fallon MAV: common checks only,
        // except Fallon (non-MAV) T-code claims (strip T Code) and Fallon MAV "Not T Code"
        // claims ("NOT T CODE" removed from Prior Auth, rest kept). Any failure in these Fallon steps blocks Save Draft.
        const maCommonOnly = ["cca", "tufts", "fallon", "fallonmav", "other"].includes(r.correctionType);
        const fallonProblems = [];
        if (claim.isFallonMavNotT) {
            try {
                await clickMenuTab(page, "ins", "Insurance");
            } catch (e) {
                step("fail", "Insurance tab", `could not open Insurance tab: ${e.message}`);
            }
            const pa = await stripNotTcodeFromPriorAuth(page);
            if (!pa.found) {
                fallonProblems.push("Prior Auth field not found");
                step("fail", "Prior Auth (Fallon MAV)", "field #ins_FV2_priorauth NOT found on Insurance tab — Prior Auth NOT edited");
            } else {
                r.priorAuthBefore = pa.before;
                r.priorAuthAfter = pa.after;
                r.priorAuthChanged = !!pa.changed;
                if (pa.changed && pa.stuck) step("done", "Prior Auth (Fallon MAV)", `"${pa.before}" → "${pa.after}" (NOT T CODE removed)`);
                else if (pa.changed) { fallonProblems.push("Prior Auth change did not stick"); step("fail", "Prior Auth (Fallon MAV)", `field shows "${pa.after}" after removing NOT T CODE from "${pa.before}"`); }
                else step("info", "Prior Auth (Fallon MAV)", `"${pa.before}" — no NOT T CODE phrase found, left unchanged`);
            }
            await screenshot(page, `PRIORAUTH_${claim.claimNo}`);
        } else if (r.correctionType !== "partnership" && (!maCommonOnly || claim.isFallonTcode)) {
            try {
                await clickMenuTab(page, "ins", "Insurance");
            } catch (e) {
                step("fail", "Insurance tab", `could not open Insurance tab: ${e.message}`);
            }
            const pa = await stripTcodeFromPriorAuth(page);
            if (!pa.found) {
                step("fail", "Prior Auth", "field #ins_FV2_priorauth NOT found on Insurance tab — Prior Auth NOT edited");
            } else {
                r.priorAuthBefore = pa.before;
                r.priorAuthAfter = pa.after;
                r.priorAuthChanged = !!pa.changed;
                if (pa.changed) step("done", "Prior Auth", `"${pa.before}" → "${pa.after}"`);
                else step("info", "Prior Auth", `"${pa.before}" — no TCODE/T CODE token found, left unchanged`);
            }
            await screenshot(page, `PRIORAUTH_${claim.claimNo}`);
        }

        // STEP: Service Line — read rows (rev code + service date per row).
        await clickMenuTab(page, "slv", "Service Line");
        let svc = await readServiceLineRows(page);
        if (svc.error || svc.rows.length === 0) {
            r.error = `Could not read Service Line rows (${svc.error || "0 rows"})`;
            r.skipped = true;
            step("fail", "Service Line read", r.error);
            await screenshot(page, `SKIP_nosvc_${claim.claimNo}`);
            logClaimSummary(r);
            return r;
        }
        step("done", "Service Line read",
            `${svc.rows.length} row(s): ` + svc.rows.map((x, i) => `#${i + 1} rev=${x.revCode || "-"} proc=${x.procCode || "-"} date=${x.serviceDate || "-"}`).join(" | "));

        // Boston Medical Center Health Plan with a T-code authorization:
        // Proc G0299/G0300 → T1502 (+ Rev → 0590); Rev 0551 → 0590. No charge changes.
        if (claim.isBmcTcode) {
            const bw = await rewriteBmcServiceLines(page);
            r.bmcRewrites = bw.rewrites || [];
            const bad = r.bmcRewrites.filter(x => !x.ok);
            if (bw.error) step("fail", "BMC service lines", `could not apply — ${bw.error}`);
            else if (bw.count === 0) step("info", "BMC service lines", "no G0299/G0300 proc or 0551 rev on any row — nothing to change");
            else if (bad.length) step("fail", "BMC service lines", `${bad.length} row(s) did not keep the change: ` + bad.map(x => `proc "${x.procAfter}" rev "${x.revAfter}"`).join(", "));
            else step("done", "BMC service lines", r.bmcRewrites.map(x =>
                (x.procBefore !== x.procAfter ? `${x.procBefore}→${x.procAfter}` : x.procBefore) + ` rev ${x.revBefore}→${x.revAfter}`).join(", "));
            await screenshot(page, `BMC_serviceline_${claim.claimNo}`);
            await page.waitForTimeout(500);
            svc = await readServiceLineRows(page);
        }
        // Fallon Community Health Plan (non-MAV) with a T Code authorization:
        // Rev 0551 → 0590, Proc G0299/G0300 → T1502 (same rewrite as BMC).
        if (claim.isFallonTcode) {
            const fw = await rewriteBmcServiceLines(page);
            r.fallonRewrites = fw.rewrites || [];
            const bad = r.fallonRewrites.filter(x => !x.ok);
            if (fw.error) { fallonProblems.push("service lines: " + fw.error); step("fail", "Fallon service lines", `could not apply — ${fw.error}`); }
            else if (fw.count === 0) step("info", "Fallon service lines", "no G0299/G0300 proc or 0551 rev on any row — nothing to change");
            else if (bad.length) { fallonProblems.push(`${bad.length} service line(s) did not keep the change`); step("fail", "Fallon service lines", `${bad.length} row(s) did not keep the change: ` + bad.map(x => `proc "${x.procAfter}" rev "${x.revAfter}"`).join(", ")); }
            else step("done", "Fallon service lines", r.fallonRewrites.map(x =>
                (x.procBefore !== x.procAfter ? `${x.procBefore}→${x.procAfter}` : x.procBefore) + ` rev ${x.revBefore}→${x.revAfter}`).join(", "));
            await screenshot(page, `FALLON_serviceline_${claim.claimNo}`);
            await page.waitForTimeout(500);
            svc = await readServiceLineRows(page);
        }
        // Fallon Community Health Plan MAV with a "Not T Code" authorization:
        // Rev 0590 + Proc T1502 → Rev 0551 + Proc G0299.
        if (claim.isFallonMavNotT) {
            const fw = await rewriteFallonMavServiceLines(page);
            r.fallonRewrites = fw.rewrites || [];
            const bad = r.fallonRewrites.filter(x => !x.ok);
            if (fw.error) { fallonProblems.push("service lines: " + fw.error); step("fail", "Fallon MAV service lines", `could not apply — ${fw.error}`); }
            else if (fw.count === 0) step("info", "Fallon MAV service lines", "no row with Rev 0590 + Proc T1502 — nothing to change");
            else if (bad.length) { fallonProblems.push(`${bad.length} service line(s) did not keep the change`); step("fail", "Fallon MAV service lines", `${bad.length} row(s) did not keep the change: ` + bad.map(x => `proc "${x.procAfter}" rev "${x.revAfter}"`).join(", ")); }
            else step("done", "Fallon MAV service lines", r.fallonRewrites.map(x => `${x.procBefore}→${x.procAfter} rev ${x.revBefore}→${x.revAfter}`).join(", "));
            await screenshot(page, `FALLONMAV_serviceline_${claim.claimNo}`);
            await page.waitForTimeout(500);
            svc = await readServiceLineRows(page);
        }
        // Senior Whole Health / BID only (TCODE or duplicate-MRN): rewrite
        // G0299/G0300 → T1502, Rev → 0640, Covered Charges = 139 * Units for those
        // rows. Total Charges auto-recalculates from lines.
        if (useSwhPricing) {
            const rw = await rewriteSeniorWholeHealthProcCodes(page);
            r.procRewrites = rw.rewrites || [];
            // Full per-row scan — shows EXACTLY which rows matched, were written, or skipped.
            if (Array.isArray(rw.scan)) {
                log(`     ── Proc scan (${rw.totalProcInputs} proc input(s)) ──`);
                rw.scan.forEach((s, i) => log(`        row ${i + 1}: proc="${s.proc}" matched=${s.matched} written=${s.written} — ${s.reason}`));
            }
            const notStuck = (rw.scan || []).filter(s => s.matched && !s.written);
            if (rw.error) {
                step("fail", "Proc rewrite", `could not rewrite proc codes — ${rw.error}`);
            } else if (rw.count > 0 && notStuck.length === 0) {
                step("done", "Proc rewrite",
                    rw.rewrites.map(x => `${x.fromProc}→T1502, rev ${x.revBefore || "?"}→${x.revAfter} (139 × ${x.units} = ${x.charge})`).join(", "));
            } else if (rw.count > 0 && notStuck.length > 0) {
                step("fail", "Proc rewrite",
                    `${rw.count} row(s) changed but ${notStuck.length} matched row(s) did NOT stick: ` +
                    notStuck.map(s => `proc="${s.proc}" (${s.reason})`).join(", "));
            } else {
                // count === 0: either no matching rows, or matched rows all skipped.
                const matchedButSkipped = (rw.scan || []).filter(s => s.matched && !s.written);
                if (matchedButSkipped.length > 0) {
                    step("fail", "Proc rewrite",
                        `G0299/G0300 row(s) present but NONE changed: ` +
                        matchedButSkipped.map(s => `proc="${s.proc}" (${s.reason})`).join(", "));
                } else {
                    step("info", "Proc rewrite", "no G0299/G0300 proc codes present — nothing to rewrite");
                }
            }
            // Merge rows that repeat the same service date + proc code + rev code:
            // sum units into the first row, recompute its charge, delete the rest.
            // Runs AFTER the T1502/0640 rewrite so merged rows price at 139 × units.
            try {
                const mg = await mergeDuplicateDateServiceLines(page);
                r.lineMerges = mg.merges || [];
                if (mg.error) {
                    step("fail", "Merge duplicate rows", `could not scan the grid — ${mg.error}`);
                } else if (mg.failures.length > 0) {
                    step("fail", "Merge duplicate rows",
                        `${mg.merges.length} group(s) merged, ${mg.failures.length} problem(s): ` +
                        mg.failures.map(f => `[${f.key}] ${f.reason}`).join("; "));
                } else if (mg.merges.length > 0) {
                    step("done", "Merge duplicate rows",
                        mg.merges.map(m => `${m.date} ${m.proc}/rev ${m.rev}: ${m.rowsMerged} rows (units ${m.unitsBefore.join("+")}) → 1 row, units ${m.totalUnits} × ${m.unitPrice} = ${m.newCharge}`).join(" | ") +
                        ` — ${mg.deleted} row(s) deleted`);
                } else {
                    step("info", "Merge duplicate rows", "no rows share the same date + proc code + rev code — nothing to merge");
                }
            } catch (e) {
                step("fail", "Merge duplicate rows", `unexpected error: ${e.message}`);
            }
            await screenshot(page, `TCODE_serviceline_${claim.claimNo}`);
            await page.waitForTimeout(500);
            // Re-read rows so the date logic reflects any grid changes.
            svc = await readServiceLineRows(page);
        }

        // HIPPS rule: ONLY when row 1's Rev Code contains 0023. If row 1's service
        // (from) date is EARLIER than row 2's service (from) date, copy row 2's
        // date into row 1. (Per spec: use the SECOND row's date, not the last row.)
        r.hipps = { applied: false, revCode: svc.rows[0].revCode, from: svc.rows[0].serviceDate, to: "" };
        if (svc.rows.length >= 2 && String(svc.rows[0].revCode || "").includes("0023")) {
            const first = svc.rows[0];
            const second = svc.rows[1];
            const k1 = dateKey(first.serviceDate), k2 = dateKey(second.serviceDate);
            const row1EarlierThanRow2 = !isNaN(k1) && !isNaN(k2) && k1 < k2;
            if (second.serviceDate && row1EarlierThanRow2) {
                if (!first.dateInputId) {
                    step("fail", "HIPPS", "row 1 date input not locatable — top line date NOT updated");
                } else {
                    // ASP.NET ids are [A-Za-z0-9_] only, so an attribute selector is safe.
                    const okFinal = await setInputValue(page, `input[id='${first.dateInputId}']`, second.serviceDate);
                    if (okFinal) {
                        r.hipps.applied = true;
                        r.hipps.to = second.serviceDate;
                        step("done", "HIPPS", `Rev 0023: row 1 date ${first.serviceDate} → ${second.serviceDate} (row 2)`);
                        await page.waitForTimeout(500);
                        // Re-read rows so From/To reflects the corrected top-line date.
                        svc = await readServiceLineRows(page);
                    } else {
                        step("fail", "HIPPS", `failed to set row 1 date input (#${first.dateInputId})`);
                    }
                }
            } else {
                step("info", "HIPPS", `row 1 Rev 0023 but row 1 date (${first.serviceDate}) not earlier than row 2 (${second.serviceDate}) — no change`);
            }
        } else {
            step("info", "HIPPS", `not applicable (row 1 Rev = ${svc.rows[0].revCode || "-"}, rows = ${svc.rows.length})`);
        }

        const dates = svc.rows.map(x => x.serviceDate).filter(Boolean);
        if (dates.length === 0) {
            r.error = "No usable service dates after reading rows";
            r.skipped = true;
            step("fail", "Service dates", r.error);
            await screenshot(page, `SKIP_nodates_${claim.claimNo}`);
            logClaimSummary(r);
            return r;
        }
        r.serviceDates = dates;
        // Statement Covers Period = earliest service date (From) through latest (To).
        // Single row: From = To = that date.
        const sorted = dates.slice().sort((a, b) => {
            const ka = dateKey(a), kb = dateKey(b);
            if (isNaN(ka) || isNaN(kb)) return 0;
            return ka - kb;
        });
        r.fromDate = sorted[0];
        r.toDate = sorted[sorted.length - 1];
        step("info", "Statement dates", `From = ${r.fromDate} (earliest), To = ${r.toDate} (latest)${dates.length === 1 ? " [single service row]" : ""}`);

        // STEP: Claim — set statement period + read admission date + set TOB.
        await clickMenuTab(page, "clt", "Claim");

        // Read current values first.
        const before = await page.evaluate(() => {
            const g = (id) => { const el = document.getElementById(id); return el ? el.value : null; };
            return {
                admission: g("clt_tc_genTP_gen_FV_admissiondate"),
                factype: g("clt_tc_genTP_gen_FV_factype"),
                frequency: g("clt_tc_genTP_gen_FV_frequency"),
                stmtFrom: g("clt_tc_genTP_gen_FV_statementfromdate"),
                stmtTo: g("clt_tc_genTP_gen_FV_statementtodate")
            };
        });
        if (before.frequency == null || before.factype == null) {
            r.error = "Claim tab fields not found (factype/frequency)";
            r.skipped = true;
            step("fail", "Claim tab read", r.error);
            await screenshot(page, `SKIP_noclaimfields_${claim.claimNo}`);
            logClaimSummary(r);
            return r;
        }
        r.admissionDate = normDate(before.admission);
        r.factype = before.factype;
        r.frequencyBefore = before.frequency;
        r.tobBefore = `${before.factype}${before.frequency}`;
        step("done", "Claim tab read", `TOB before = ${r.tobBefore}, admission = ${r.admissionDate || "(blank)"}`);

        // Read Patient Discharge Status (UB-04 FL 17). Drives the 324/323 rule below.
        const dischargeFieldId = await findDischargeStatusFieldId(page);
        r.dischargeStatusBefore = await readDischargeStatus(page, dischargeFieldId);
        r.dischargeStatusAfter = r.dischargeStatusBefore;
        if (!dischargeFieldId) {
            step("fail", "Discharge read", "Patient Discharge Status field not found — discharge rule cannot apply; using admission-date rule");
        } else {
            step("done", "Discharge read", `status = ${r.dischargeStatusBefore || "(blank)"} (field #${dischargeFieldId})`);
        }

        // Set Statement Covers Period From/Through.
        const okFrom = await setInputValue(page, "#clt_tc_genTP_gen_FV_statementfromdate", r.fromDate);
        const okTo = await setInputValue(page, "#clt_tc_genTP_gen_FV_statementtodate", r.toDate);
        if (okFrom && okTo) step("done", "Statement period set", `${r.fromDate} – ${r.toDate}`);
        else step("fail", "Statement period set", `from:${okFrom ? "ok" : "FAIL"} to:${okTo ? "ok" : "FAIL"} (field missing?)`);

        // The ACTUAL last Service Line row's date (grid order, after any HIPPS edit),
        // compared against the Statement Covers "To" date for the discharge-01 rule.
        const lastRowDate = (svc.rows[svc.rows.length - 1] || {}).serviceDate || "";
        r.lastServiceDate = lastRowDate;
        const lastRowEqualsTo = !!lastRowDate && dateKey(lastRowDate) === dateKey(r.toDate);

        // Type of Bill (Facility & Frequency) decision:
        //   • Discharge Status == 01 (duplicate-date 327):
        //       - last Service Line date == Statement "To" date → TOB 324 (leave discharge 01)
        //       - last Service Line date != Statement "To" date → TOB 323 AND set Discharge Status = 30
        //   • Otherwise (discharge != 01 / unreadable): admission-date rule —
        //       322 (frequency 2) if admission matches a service-line date, else 323.
        const admKey = dateKey(r.admissionDate);
        const admissionInServiceDates = !isNaN(admKey) &&
            dates.some(d => dateKey(d) === admKey);

        if (r.dischargeStatusBefore === "01") {
            if (lastRowEqualsTo) {
                r.tobRule = "discharge01-lastEqualsTo→324";
                r.frequencyAfter = "4";
                log(`     Discharge 01 + last service date ${lastRowDate} == To ${r.toDate} → TOB ${before.factype}24`);
            } else {
                r.tobRule = "discharge01-lastNotEqualsTo→323+disch30";
                r.frequencyAfter = "3";
                // Change Patient Discharge Status 01 → 30.
                const setOk = await setDischargeStatus(page, dischargeFieldId, "30");
                if (setOk) {
                    r.dischargeStatusAfter = "30";
                    r.dischargeStatusChanged = true;
                    step("done", "Discharge set", `01 → 30 (last date ${lastRowDate || "(none)"} != To ${r.toDate})`);
                } else {
                    step("fail", "Discharge set", `wanted 01 → 30 but FAILED to write (field #${dischargeFieldId || "?"})`);
                }
            }
        } else {
            r.tobRule = admissionInServiceDates ? "admissionMatches→322" : "admissionNoMatch→323";
            r.frequencyAfter = admissionInServiceDates ? "2" : "3";
            step("info", "TOB rule", `discharge=${r.dischargeStatusBefore || "n/a"} → admission ${admissionInServiceDates ? "matches a service date → 322" : "no match → 323"}`);
        }

        const okFreq = await setInputValue(page, "#clt_tc_genTP_gen_FV_frequency", r.frequencyAfter);
        r.tobAfter = `${before.factype}${r.frequencyAfter}`;
        if (okFreq) step("done", "TOB set", `${r.tobBefore} → ${r.tobAfter}${r.dischargeStatusChanged ? ` | discharge ${r.dischargeStatusBefore}→${r.dischargeStatusAfter}` : ""} (rule ${r.tobRule})`);
        else step("fail", "TOB set", `could not write frequency (#clt_tc_genTP_gen_FV_frequency) — target ${r.tobAfter}`);

        // TCODE flow only: if any proc code was rewritten to T1502, the line
        // charges changed and Total Charges auto-recalculated. Copy the new Total
        // Charges into Patient Estimated Amount Due (#clt_tc_genTP_gen_FV_patestamt).
        if (useSwhPricing && ((r.procRewrites || []).length > 0 || (r.lineMerges || []).length > 0)) {
            r.totalCharges = await readTotalCharges(page);
            if (r.totalCharges) {
                const ok = await setInputValue(page, "#clt_tc_genTP_gen_FV_patestamt", r.totalCharges);
                if (ok) {
                    r.patientEstimateSet = r.totalCharges;
                    step("done", "Patient estimate set", `= Total Charges ${r.totalCharges}`);
                } else {
                    step("fail", "Patient estimate set", "field #clt_tc_genTP_gen_FV_patestamt not writable");
                }
            } else {
                step("fail", "Patient estimate set", "Total Charges (#FV_totalCharges) unreadable — estimate left unchanged");
            }
        } else if (useSwhPricing) {
            step("info", "Patient estimate set", "skipped (no proc code rewritten or rows merged, so charges unchanged)");
        } else if (r.correctionType === "duplicate") {
            step("info", "Senior Whole Health pricing", `not applied — insurance "${r.insurance || "?"}" is not Senior Whole Health / BID`);
        }

        // Partnership Health Plan of CA (Yuba City) and Boston Medical Center Health Plan
        // (MA): after the duplicate-range checks above (HIPPS, statement dates,
        // TOB/discharge), set the billing/attending taxonomies. Partnership also clears the
        // patient estimate. Never save a half-done claim.
        if (r.correctionType === "partnership" || claim.isBmc) {
            const label = r.correctionType === "partnership" ? "Partnership" : "BMC";
            const problems = await runTaxonomySteps(page, claim, r, step, { clearPatientEstimate: r.correctionType === "partnership" });
            if (problems.length > 0) {
                r.error = label + ": not saved — " + problems.join("; ");
                step("fail", "Save Draft", "NOT saved because: " + problems.join("; "));
                logClaimSummary(r);
                return r;
            }
        }
        if (fallonProblems.length > 0) {
            r.error = "Fallon: not saved — " + fallonProblems.join("; ");
            step("fail", "Save Draft", "NOT saved because: " + fallonProblems.join("; "));
            logClaimSummary(r);
            return r;
        }
        await screenshot(page, `EDITED_${claim.claimNo}`);

        // SAVE DRAFT (NOT Resubmit) — saves the edits so a human can review the
        // claim before it is submitted. This is non-destructive. We save when the
        // run is not a pure dry run (submit=true); submit=false leaves edits
        // un-saved so you can eyeball the form without persisting anything.
        if (!submit) {
            r.skipped = true;
            step("skip", "Save Draft", "DRY RUN — edits made in the form but NOT saved");
            logClaimSummary(r);
            return r;
        }
        // Optional per-claim confirmation (same gating as before). Save Draft is
        // reversible, so this will usually be auto-confirmed.
        let proceed = true;
        if (typeof confirmFn === "function") {
            log(`     ❓ Confirm Save Draft: claim #${claim.claimNo} | ${r.tobBefore} → ${r.tobAfter} | statement ${r.fromDate}–${r.toDate}${r.dischargeStatusChanged ? ` | discharge ${r.dischargeStatusBefore}→${r.dischargeStatusAfter}` : ""}`);
            proceed = await confirmFn(r);
        }
        if (!proceed) {
            r.skipped = true;
            r.confirmDeclined = true;
            step("skip", "Save Draft", "declined by user — claim left edited but NOT saved");
            logClaimSummary(r);
            return r;
        }
        const savedDraft = await page.evaluate(() => {
            const btn = document.querySelector("#SaveDraftButton");
            if (!btn) return false;
            btn.click();
            return true;
        });
        if (!savedDraft) {
            r.error = "Save Draft button (#SaveDraftButton) not found";
            step("fail", "Save Draft", r.error);
            await screenshot(page, `NOSAVEDRAFT_${claim.claimNo}`);
            logClaimSummary(r);
            return r;
        }
        // Save Draft triggers an ASP.NET postback; wait for it to settle.
        await page.waitForTimeout(4000);
        await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
        r.savedDraft = true;
        step("done", "Save Draft", `claim #${claim.claimNo} saved as draft for review`);
        await screenshot(page, `SAVEDDRAFT_${claim.claimNo}`);
        logClaimSummary(r);
        return r;
    } catch (e) {
        r.error = e.message;
        step("fail", "Unhandled error", e.message);
        try { await screenshot(page, `ERROR_${claim.claimNo}`); } catch (_) {}
        logClaimSummary(r);
        return r;
    }
}

// ===========================================================================
// PARTNERSHIP HEALTH PLAN OF CA — Yuba City (YC)
//   1. Claim tab: clear Patient Estimated Amount Due (completely empty).
//   2. Provider tab → Billing sub-tab: Taxonomy = 251E00000X.
//   3. Provider tab → Attending sub-tab: read the NPI.
//   4. pverify NPI lookup (npilookup.pverify.com, separate browser tab): read the Primary taxonomy.
//   5. Attending sub-tab: Taxonomy = the looked-up code.
//   (Runs AFTER the shared duplicate-range checks — HIPPS, statement dates, TOB /
//    discharge rule. Save Draft happens in correctClaim, only if no step failed.)
// ===========================================================================
const PARTNERSHIP_BILLING_TAXONOMY = "251E00000X";
// The NPI search tool that pverify.com/npi-lookup/ embeds in a (lazy-loaded) frame;
// opening it directly is the same lookup and is far more reliable to automate.
const NPI_LOOKUP_URL = "https://npilookup.pverify.com/";
const TAXONOMY_RE = /\b(\d{3}[0-9A-Z]{6}X)\b/i;          // NUCC taxonomy code, e.g. 363A00000X

// Select an AjaxControlToolkit sub-tab (header span id "__tab_<panelId>"). The Provider
// sub-tabs load their fields by AJAX (switching removes the previous panel's fields), so
// pass readySel = a field inside the panel and we wait until it is rendered and visible.
async function selectAjaxSubTab(page, panelId, readySel) {
    const headerSel = `#__tab_${panelId}`;
    let clicked = false;
    try { await page.locator(headerSel).click({ timeout: 5000 }); clicked = true; }
    catch (e) {
        clicked = await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            el.click();
            return true;
        }, headerSel).catch(() => false);
    }
    let ready = true;
    if (readySel) {
        ready = await page.waitForSelector(readySel, { state: "visible", timeout: 15000 }).then(() => true).catch(() => false);
    }
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(500);
    const visible = await page.evaluate((id) => {
        const el = document.getElementById(id);
        return !!el && el.offsetParent !== null;
    }, panelId).catch(() => false);
    return { clicked, visible, ready };
}

// Set a taxonomy input. Its onchange runs TaxonomySearch(), so after setting it we
// wait, close any popup that search opened, and read the field back. If the code was
// already there it is left alone.
async function setTaxonomyField(page, inputId, code) {
    const sel = `#${inputId}`;
    await page.waitForSelector(sel, { state: "visible", timeout: 15000 }).catch(() => {});
    const before = await page.$eval(sel, (e) => e.value).catch(() => null);
    if (before === null) return { found: false };
    const norm = (v) => String(v || "").trim().toUpperCase();
    if (norm(before) === code) return { found: true, before, after: before, ok: true, unchanged: true };
    const context = page.context();
    const pagesBefore = new Set(context.pages());
    let after = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        await setInputValue(page, sel, code);
        await page.waitForTimeout(2000);
        // TaxonomySearch() opens a small lookup popup (taxonomy_search.aspx) — close it.
        for (const pg of context.pages()) {
            if (!pagesBefore.has(pg)) { try { await pg.close(); } catch (e) { /* ignore */ } }
        }
        await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
        after = await page.$eval(sel, (e) => e.value).catch(() => "");
        if (norm(after) === code) return { found: true, before, after, ok: true, unchanged: false, attempts: attempt };
    }
    return { found: true, before, after, ok: false, unchanged: false, attempts: 2 };
}

// Look the NPI up on pverify.com in a NEW tab (the claim editor stays untouched) and
// return the Primary taxonomy code from the result row for that exact NPI.
async function lookupTaxonomyByNpi(context, npi) {
    const out = { ok: false, taxonomy: "", text: "", name: "", error: "" };
    const p = await context.newPage();
    try {
        await p.goto(NPI_LOOKUP_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
        // Cookie banner (only if it shows).
        try {
            const accept = p.locator("#pv-cookie-banner button.pv-accept");
            await accept.waitFor({ state: "visible", timeout: 5000 });
            await accept.click();
            await p.waitForTimeout(500);
        } catch (e) { /* no banner */ }
        // The tool opens on the "First & last name" tab; switch to the "NPI #" tab.
        try { await p.locator('a[href="#npi"]').first().click({ timeout: 10000 }); }
        catch (e) { /* tab may already be active */ }
        await p.locator("#Number").waitFor({ state: "visible", timeout: 30000 });
        await p.fill("#Number", "");
        await p.fill("#Number", npi);
        let submitted = false;
        // Three "NPI Lookup" arrows exist (one per tab) — use the one in the NPI tab.
        try { await p.locator("#npi span.glyphicon-chevron-right").first().click({ timeout: 5000 }); submitted = true; }
        catch (e) { /* fall back to Enter */ }
        if (!submitted) await p.press("#Number", "Enter");
        try {
            await p.waitForSelector(`table a[href*="/NPIDetails/${npi}"]`, { timeout: 30000 });
        } catch (e) {
            out.error = `no lookup result for NPI ${npi}`;
            return out;
        }
        const res = await p.evaluate((npi) => {
            const clean = (t) => String(t || "").replace(/\s+/g, " ").trim();
            const table = Array.from(document.querySelectorAll("table")).find((t) => {
                const h = t.querySelector("thead");
                return h && /taxonomy/i.test(h.textContent || "");
            });
            if (!table) return { error: "results table not found" };
            const heads = Array.from(table.querySelectorAll("thead th")).map((th) => clean(th.textContent).toLowerCase());
            const ti = heads.indexOf("taxonomy"), ni = heads.indexOf("name");
            const row = Array.from(table.querySelectorAll("tbody tr")).find((tr) => {
                const first = tr.querySelector("td");
                return first && clean(first.textContent).replace(/\D/g, "") === npi;
            });
            if (!row) return { error: `no result row for NPI ${npi}` };
            const cells = row.querySelectorAll("td");
            const cell = cells[ti >= 0 ? ti : cells.length - 1];
            if (!cell) return { error: "taxonomy cell not found" };
            let lines = Array.from(cell.querySelectorAll("div")).map((d) => clean(d.textContent)).filter(Boolean);
            if (lines.length === 0 && clean(cell.textContent)) lines = [clean(cell.textContent)];
            return { lines, name: ni >= 0 && cells[ni] ? clean(cells[ni].textContent) : "" };
        }, npi);
        if (res.error) { out.error = res.error; return out; }
        out.name = res.name;
        // Use the line marked "Primary"; if there is no such line, accept only a single taxonomy.
        const primary = res.lines.find((l) => /^primary\b/i.test(l));
        const pick = primary || (res.lines.length === 1 ? res.lines[0] : "");
        if (!pick) {
            out.error = `${res.lines.length} taxonomies listed and none marked Primary: ${res.lines.join(" | ")}`;
            return out;
        }
        const m = pick.match(TAXONOMY_RE);
        if (!m) { out.error = `no taxonomy code in "${pick}"`; return out; }
        out.taxonomy = m[1].toUpperCase();
        out.text = pick;
        out.ok = true;
        return out;
    } catch (e) {
        out.error = e.message || String(e);
        return out;
    } finally {
        try { await p.close(); } catch (e) { /* ignore */ }
    }
}

// Provider-tab taxonomy steps shared by Partnership (YC) and BMC (MA):
//   billing taxonomy 251E00000X; attending NPI → pverify lookup → attending taxonomy.
// opts.clearPatientEstimate: Partnership only — clear Patient Estimated Amount Due first.
// Returns the list of problems (any problem blocks Save Draft).
async function runTaxonomySteps(page, claim, r, step, opts) {
    const clearPE = !!(opts && opts.clearPatientEstimate);
    const p = r.partnership = r.taxonomy = {
        patEstBefore: "", billingTaxBefore: "", billingTaxAfter: "",
        npi: "", lookupName: "", lookupText: "", attTaxBefore: "", attTaxAfter: ""
    };
    const problems = [];   // anything here blocks Save Draft

    // 1) Claim tab → Patient Estimated Amount Due = blank (Partnership only)
    if (clearPE) {
    await clickMenuTab(page, "clt", "Claim");
    const PE = "#clt_tc_genTP_gen_FV_patestamt";
    const peBefore = await page.$eval(PE, (e) => e.value).catch(() => null);
    if (peBefore === null) {
        problems.push("Patient estimate field not found");
        step("fail", "Patient estimate cleared", "field #clt_tc_genTP_gen_FV_patestamt not found");
    } else {
        p.patEstBefore = peBefore;
        if (peBefore !== "") await setInputValue(page, PE, "");
        const peAfter = await page.$eval(PE, (e) => e.value).catch(() => null);
        if (peAfter === "") step("done", "Patient estimate cleared", peBefore === "" ? "already blank" : `"${peBefore}" → blank`);
        else { problems.push("Patient estimate not cleared"); step("fail", "Patient estimate cleared", `still "${peAfter}" after clearing`); }
    }
    }

    // 2) Provider tab → Billing sub-tab → Taxonomy = 251E00000X
    await clickMenuTab(page, "prt", "Provider");
    const bil = await selectAjaxSubTab(page, "prt_tc_bilTP", "#prt_tc_bilTP_bil_FV_taxonomy");
    if (!bil.clicked) step("info", "Billing sub-tab", "tab header not clickable — trying the field anyway");
    const bt = await setTaxonomyField(page, "prt_tc_bilTP_bil_FV_taxonomy", PARTNERSHIP_BILLING_TAXONOMY);
    if (!bt.found) {
        problems.push("Billing taxonomy field not found");
        step("fail", "Billing taxonomy", "field #prt_tc_bilTP_bil_FV_taxonomy not found");
    } else {
        p.billingTaxBefore = bt.before; p.billingTaxAfter = bt.after;
        if (bt.ok) step("done", "Billing taxonomy", bt.unchanged ? `already ${PARTNERSHIP_BILLING_TAXONOMY}` : `"${bt.before}" → ${PARTNERSHIP_BILLING_TAXONOMY}`);
        else { problems.push("Billing taxonomy did not stick"); step("fail", "Billing taxonomy", `field shows "${bt.after}" after setting ${PARTNERSHIP_BILLING_TAXONOMY}`); }
    }
    await screenshot(page, `PSHIP_billing_${claim.claimNo}`);

    // 3) Attending sub-tab → read NPI
    const att = await selectAjaxSubTab(page, "prt_tc_attTP", "#prt_tc_attTP_att_FV_npi");
    if (!att.clicked) step("info", "Attending sub-tab", "tab header not clickable — trying the fields anyway");
    const npiRaw = await page.$eval("#prt_tc_attTP_att_FV_npi", (e) => e.value).catch(() => null);
    const npi = String(npiRaw || "").replace(/\D/g, "");
    p.npi = npi;
    let lookedUp = "";
    if (npiRaw === null) {
        problems.push("Attending NPI field not found");
        step("fail", "Attending NPI", "field #prt_tc_attTP_att_FV_npi not found");
    } else if (npi.length !== 10) {
        problems.push("Attending NPI missing/invalid");
        step("fail", "Attending NPI", `"${npiRaw}" is not a 10-digit NPI`);
    } else {
        step("done", "Attending NPI", npi);
        // 4) pverify lookup
        const lk = await lookupTaxonomyByNpi(page.context(), npi);
        try { await page.bringToFront(); } catch (e) { /* ignore */ }
        if (lk.ok) {
            lookedUp = lk.taxonomy;
            p.lookupName = lk.name; p.lookupText = lk.text;
            step("done", "NPI lookup", `${npi}${lk.name ? " (" + lk.name + ")" : ""} → ${lk.text}`);
        } else {
            problems.push("NPI lookup failed");
            step("fail", "NPI lookup", `pverify: ${lk.error}`);
        }
    }

    // 5) Attending taxonomy = looked-up code
    if (lookedUp) {
        const at = await setTaxonomyField(page, "prt_tc_attTP_att_FV_taxonomy", lookedUp);
        if (!at.found) {
            problems.push("Attending taxonomy field not found");
            step("fail", "Attending taxonomy", "field #prt_tc_attTP_att_FV_taxonomy not found");
        } else {
            p.attTaxBefore = at.before; p.attTaxAfter = at.after;
            if (at.ok) step("done", "Attending taxonomy", at.unchanged ? `already ${lookedUp}` : `"${at.before}" → ${lookedUp}`);
            else { problems.push("Attending taxonomy did not stick"); step("fail", "Attending taxonomy", `field shows "${at.after}" after setting ${lookedUp}`); }
        }
    } else {
        step("skip", "Attending taxonomy", "not set — no taxonomy from the NPI lookup");
    }
    await screenshot(page, `EDITED_${claim.claimNo}`);

    // Re-check Billing: switching sub-tabs reloads panel content, so confirm the billing
    // taxonomy survived before we save.
    if (problems.length === 0) {
        await selectAjaxSubTab(page, "prt_tc_bilTP", "#prt_tc_bilTP_bil_FV_taxonomy");
        const bNow = await page.$eval("#prt_tc_bilTP_bil_FV_taxonomy", (e) => e.value).catch(() => null);
        if (String(bNow || "").trim().toUpperCase() === PARTNERSHIP_BILLING_TAXONOMY) {
            step("done", "Billing taxonomy re-check", `still ${PARTNERSHIP_BILLING_TAXONOMY} after switching sub-tabs`);
        } else {
            problems.push("Billing taxonomy lost after switching sub-tabs");
            step("fail", "Billing taxonomy re-check", `shows "${bNow}" after switching back from Attending`);
        }
    }

    return problems;
}

// Print a compact "what was done / not done" summary for one claim result.
function logClaimSummary(r) {
    log(`\n     ┌─ Claim #${r.claimNo} (${r.correctionType}) — step summary ─`);
    for (const s of (r.steps || [])) {
        const icon = s.status === "done" ? "✅ DONE " : s.status === "fail" ? "❌ NOT DONE" : s.status === "skip" ? "⏭️  SKIP " : "ℹ️  INFO ";
        log(`     │ ${icon} ${s.name}${s.detail ? ` — ${s.detail}` : ""}`);
    }
    const fails = (r.steps || []).filter(s => s.status === "fail");
    const outcome = r.savedDraft ? "SAVED AS DRAFT"
        : r.confirmDeclined ? "edited, Save Draft declined"
        : r.skipped && !r.verified ? "SKIPPED (not edited)"
        : r.skipped ? "edited (dry run / not saved)"
        : r.error ? "ERROR" : "edited";
    log(`     └─ Outcome: ${outcome}${fails.length ? ` | ${fails.length} step(s) NOT DONE: ${fails.map(f => f.name).join(", ")}` : ""}${r.error ? ` | error: ${r.error}` : ""}\n`);
}

/**
 * Iterate the enriched TOB-327 claims and correct each one.
 * @param page         logged-in Playwright page (already on the correct account)
 * @param enriched     [{ claimNo, claimId, url }]
 * @param submit       when true, actually clicks Resubmit (irreversible)
 */
async function correctAllClaims(page, enriched, submit, confirmFn) {
    log(`\n${"=".repeat(70)}`);
    log(`CLAIM CORRECTION — ${enriched.length} TOB-327 claim(s) ${submit ? "(RESUBMIT ENABLED — will confirm each)" : "(DRY RUN — no resubmit)"}`);
    log(`${"=".repeat(70)}`);
    const results = [];
    for (let i = 0; i < enriched.length; i++) {
        log(`\n[${i + 1}/${enriched.length}]`);
        let res;
        try {
            res = await correctClaim(page, enriched[i], submit, confirmFn);
        } catch (e) {
            res = { ...enriched[i], error: e.message, opened: false, verified: false, submitted: false, skipped: false };
            log(`     ❌ Unhandled error on claim #${enriched[i].claimNo}: ${e.message}`);
        }
        results.push(res);
        // Guard the inter-claim pause so a dead context doesn't abort the batch.
        try { await page.waitForTimeout(1200); } catch (_) {}
    }
    const savedDraft = results.filter(x => x.savedDraft).length;
    const edited = results.filter(x => x.verified && !x.skipped).length;
    const skipped = results.filter(x => x.skipped).length;
    const errored = results.filter(x => x.error && !x.skipped).length;
    log(`\n=== Correction summary: ${edited} edited, ${savedDraft} saved as draft, ${skipped} skipped, ${errored} errored ===`);
    return { results, savedDraft, submitted: savedDraft, edited, skipped, errored };
}

// ---------------------------------------------------------------------------
// Orchestrator: full Waystar step for one office/state
// ---------------------------------------------------------------------------
/**
 * Runs the Waystar post-processing step for a single office.
 * @param {Object} opts
 * @param {string} opts.stateCode  Office stateCode (e.g. "NV")
 * @param {string} [opts.officeName]
 * @param {import('playwright').Page} [opts.page]   Reuse an existing logged-in page (optional)
 * @returns {Promise<Object>} summary
 */
// Build the per-claim Resubmit confirmation function from the run options.
//  - A caller-supplied opts.confirmFn takes precedence.
//  - opts.autoConfirm === true → resubmit without pausing.
//  - TTY attached (local CLI) → stdin y/N prompt.
//  - Otherwise (server/background) → file-based approve/skip.
function buildConfirmFn(opts) {
    if (opts && typeof opts.confirmFn === "function") return opts.confirmFn;
    // Auto-confirm (no per-claim pause) when explicitly requested OR when the
    // env flag WAYSTAR_AUTO_CONFIRM=true is set (used on the server for an
    // unattended run alongside WAYSTAR_SUBMIT=true).
    if ((opts && opts.autoConfirm === true) || process.env.WAYSTAR_AUTO_CONFIRM === "true") {
        return (r) => { log(`     ✅ Auto-confirm enabled — resubmitting claim #${r.claimNo}`); return Promise.resolve(true); };
    }
    if (process.stdin.isTTY) {
        return (r) => confirmOnStdin(`Resubmit claim #${r.claimNo} (${r.tobBefore}→${r.tobAfter}, ${r.fromDate}–${r.toDate})?`);
    }
    return (r) => confirmViaFile(`Resubmit claim #${r.claimNo} (${r.tobBefore}→${r.tobAfter}, statement ${r.fromDate}–${r.toDate})?`, r.claimNo);
}

// Open a PERSISTENT browser context so the "Trust this device" cookie survives
// between runs — this way the security question is asked once per profile, not
// every run. Returns { context, page }. Caller closes the context.
async function openWaystarContext() {
    const profileDir = path.join(process.cwd(), ".waystar-browser-profile");
    try { if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true }); } catch (_) {}
    const context = await playwright_1.chromium.launchPersistentContext(profileDir, {
        headless: process.env.HEADLESS !== "false",
        acceptDownloads: true
    });
    // Persistent context opens with one about:blank page; reuse it.
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(30000);
    return { context, page };
}

// Attach the standard dialog handler (beforeunload left to Playwright; others accepted).
function attachDialogHandler(page) {
    page.on("dialog", async (dialog) => {
        if (dialog.type() === "beforeunload") {
            log(`  💬 beforeunload dialog — leaving default handling to Playwright`);
            return;
        }
        log(`  💬 Dialog (${dialog.type()}): "${dialog.message()}" → accepting`);
        try { await dialog.accept(); } catch (_) {}
    });
}

// Core per-office work on an ALREADY-LOGGED-IN page: switch account, navigate,
// filter, download CSV, enrich the office's Excel, and correct 327 claims.
// Assumes the caller handled login. Does NOT close the browser.
async function runWaystarOnPage(page, account, opts) {
    const stateCode = account.stateCode;
    const doCorrect = opts && opts.correct === false ? false : true;
    const doSubmit = (opts && opts.submit === true) || process.env.WAYSTAR_SUBMIT === "true";

    log(`\n${"=".repeat(70)}`);
    log(`WAYSTAR PROCESSING: ${account.officeName} (${stateCode}) → ${account.displayText}`);
    log(`${"=".repeat(70)}`);

    // A state can have MANY selected-records files — one per insurance (e.g. MA/
    // Taunton processes each insurance separately). Process ALL of them against
    // the single rejected CSV for this account.
    // opts.excelFiles (optional): an explicit list of Excel paths to process
    // instead of auto-discovering them on disk. Used by the "upload an Excel"
    // endpoint so a user can test the Waystar step with a specific file.
    const excelFiles = (opts && Array.isArray(opts.excelFiles) && opts.excelFiles.length > 0)
        ? opts.excelFiles
        : findAllSelectedRecordsFiles(stateCode, opts && opts.onlyDates);
    if (excelFiles.length === 0) {
        const msg = `No selected-records-${stateCode}-*.xlsx found in ${process.cwd()}${opts && Array.isArray(opts.onlyDates) && opts.onlyDates.length ? ` for ${opts.onlyDates.join(" / ")}` : ""}. Run the Kinnser step first (or upload an Excel).`;
        log(`⚠️  ${msg}`);
        return { success: false, skipped: true, reason: msg, stateCode, account: account.displayText };
    }
    if (opts && Array.isArray(opts.excelFiles) && opts.excelFiles.length > 0) {
        log(`📎 Using ${excelFiles.length} UPLOADED Excel file(s) instead of on-disk auto-discovery.`);
    }
    log(`📄 ${excelFiles.length} selected-records file(s) for ${stateCode}:`);
    excelFiles.forEach(f => log(`     • ${path.basename(f)}  [${readInsuranceFromExcel(f) || "?"}]`));

    // One CSV download per account covers all insurances for the office.
    await switchAccount(page, account);
    await navigateToClaims(page);
    await setAllRejectedFilter(page);
    const csvPath = await downloadRejectedCsv(page, account);

    const { byClaimNumber, rowCount, screenType } = parseClaimsCsv(csvPath);
    if (screenType === "Professional") {
        log(`  ⚠️  Downloaded a PROFESSIONAL claims CSV — expected INSTITUTIONAL.`);
    }

    const submitEnabled = doSubmit;
    const confirmFn = buildConfirmFn(opts);
    const files = []; // per-insurance (per-file) results

    // Aggregate office-level counters for the summary.
    let totMatched = 0, totTob327 = 0, allUnmatched = [];
    // A claim can appear in more than one Excel for the same day (e.g. a manual Kinnser
    // run plus the scheduled run). Correct each Waystar claim id only once per office run.
    const correctedIds = new Set();

    for (const excelPath of excelFiles) {
        const insurance = readInsuranceFromExcel(excelPath) || "";
        log(`\n${"-".repeat(70)}`);
        log(`INSURANCE FILE: ${path.basename(excelPath)}  [${insurance || "unknown insurance"}]`);
        log(`${"-".repeat(70)}`);

        if (rowCount === 0) {
            log(`  ⚠️  CSV produced 0 claim-number→id mappings. Nothing to enrich.`);
            files.push({ excelPath, insurance, matched: 0, tob327: 0, unmatched: [], correction: null });
            continue;
        }

        const result = enrichSelectedRecordsExcel(excelPath, byClaimNumber, { stateCode });
        totMatched += result.matched; totTob327 += result.tob327;
        (result.unmatched || []).forEach(u => allUnmatched.push({ ...u, insurance }));

        // Correct eligible 327 claims: duplicate-date 327s AND TCODE 327s for
        // Senior Whole Health (incl. BID). Other 327s (TCODE for other payers,
        // Partnership, etc.) are enriched with Claim ID/URL but NOT corrected.
        const correctable = (result.enriched || []).filter(e => e.eligible).map(e => ({ ...e, insurance: e.insurance || insurance }))
            .filter(e => {
                if (correctedIds.has(e.claimId)) { log(`  ⏭️  Claim #${e.claimNo} (id ${e.claimId}) already corrected in an earlier file this run — skipping`); return false; }
                correctedIds.add(e.claimId);
                return true;
            });
        const skippedByReason = (result.enriched || []).filter(e => !e.eligible).map(e => ({ ...e, insurance: e.insurance || insurance }));

        let correction = null;
        if (doCorrect && correctable.length > 0) {
            correction = await correctAllClaims(page, correctable, doSubmit, confirmFn);
        } else if (doCorrect) {
            log(`\n  ℹ️  No eligible (duplicate-date, TCODE/Senior Whole Health or Partnership/YC) TOB-327 claims to correct in this file` +
                (skippedByReason.length ? ` (${skippedByReason.length} other 327 enriched but not corrected).` : `.`));
        } else {
            log(`\n  ⏭️  Claim correction disabled (correct=false).`);
        }

        files.push({
            excelPath, insurance,
            matched: result.matched, tob327: result.tob327,
            eligibleCount: result.eligibleCount || 0,
            skippedReasonCount: result.skippedReasonCount || 0,
            // 327s enriched (Claim ID/URL) but NOT corrected because the 327 reason
            // is not "duplicate dates" (TCODE/Partnership/etc.).
            notCorrected: skippedByReason.map(e => ({ claimNo: e.claimNo, claimId: e.claimId, url: e.url, reason: e.reason, insurance })),
            unmatched: (result.unmatched || []).map(u => ({ ...u, insurance })),
            correction: correction ? {
                edited: correction.edited, savedDraft: correction.savedDraft, submitted: correction.submitted,
                skipped: correction.skipped, errored: correction.errored, results: correction.results
            } : null
        });
    }

    log(`\n✅ Waystar step complete for ${account.officeName} (${excelFiles.length} insurance file(s))`);
    return {
        success: true, stateCode, account: account.displayText, csvPath,
        csvMappings: rowCount, matched: totMatched, tob327: totTob327,
        unmatched: allUnmatched, submitEnabled, files
    };
}

// Single-office entry point: launches its own browser, logs in, runs one office.
async function processWaystarForOffice(opts) {
    const { stateCode, officeName } = opts || {};
    const account = waystar_config_1.getWaystarAccountForState(stateCode) ||
        (officeName ? waystar_config_1.getWaystarAccountForOffice(officeName) : null);

    if (!account) {
        const msg = `No Waystar account mapped for state "${stateCode}"${officeName ? ` / office "${officeName}"` : ""} — skipping Waystar step.`;
        log(`⚠️  ${msg}`);
        return { success: false, skipped: true, reason: msg, stateCode };
    }

    let context = null;
    try {
        const opened = await openWaystarContext();
        context = opened.context;
        const page = opened.page;
        attachDialogHandler(page);

        await waystarLogin(page);
        const officeResult = await runWaystarOnPage(page, account, opts || {});
        // Single-office run report (per-claim actions).
        try { officeResult.report = writeWaystarRunReport([officeResult]); } catch (e) { log(`⚠️  Report generation failed: ${e.message}`); }
        return officeResult;
    } catch (error) {
        log(`❌ Waystar step failed for ${account.officeName}: ${error.message}`);
        throw error;
    } finally {
        if (context) {
            await context.close().catch(() => {});
            log(`🔒 Waystar browser closed`);
        }
    }
}

/**
 * All-offices entry point: ONE browser + ONE login, processes each office in the
 * given order (switching Waystar account per office). Offices without a Waystar
 * account mapping (e.g. CT) are skipped.
 *
 * @param {Array} officesInOrder  [{ stateCode, name }] in the order to process.
 * @param {Object} opts           { submit, correct, autoConfirm, confirmFn }
 * @returns {Promise<Object>}     { success, offices: [perOfficeResult] }
 */
async function processWaystarForAllOffices(officesInOrder, opts = {}) {
    // Resolve each requested office to a Waystar account; skip unmapped ones.
    const planned = [];
    for (const o of (officesInOrder || [])) {
        const acct = waystar_config_1.getWaystarAccountForState(o.stateCode) ||
            (o.name ? waystar_config_1.getWaystarAccountForOffice(o.name) : null);
        if (acct) planned.push(acct);
        else log(`⚠️  Skipping "${o.name || o.stateCode}" — no Waystar account mapped.`);
    }
    if (planned.length === 0) {
        return { success: false, skipped: true, reason: "No Waystar-mapped offices to process.", offices: [] };
    }

    log(`\n${"#".repeat(70)}`);
    log(`WAYSTAR — ALL OFFICES (${planned.length}) in order: ${planned.map(a => `${a.officeName} (${a.stateCode})`).join(" → ")}`);
    log(`${"#".repeat(70)}`);

    let context = null;
    const offices = [];
    try {
        const opened = await openWaystarContext();
        context = opened.context;
        const page = opened.page;
        attachDialogHandler(page);

        await waystarLogin(page);

        for (let i = 0; i < planned.length; i++) {
            const account = planned[i];
            log(`\n>>> [${i + 1}/${planned.length}] ${account.officeName} (${account.stateCode})`);
            try {
                const res = await runWaystarOnPage(page, account, opts);
                offices.push(res);
            } catch (e) {
                log(`❌ Office ${account.officeName} failed: ${e.message}`);
                offices.push({ success: false, stateCode: account.stateCode, account: account.displayText, error: e.message });
                // Continue with the next office rather than aborting the whole batch.
            }
            try { await page.waitForTimeout(2000); } catch (_) {}
        }

        const okCount = offices.filter(o => o.success).length;
        log(`\n${"#".repeat(70)}`);
        log(`WAYSTAR ALL-OFFICES DONE — ${okCount}/${planned.length} succeeded`);
        log(`${"#".repeat(70)}`);
        // Consolidated run report (per-claim actions across all offices).
        let report = null;
        try { report = writeWaystarRunReport(offices); } catch (e) { log(`⚠️  Report generation failed: ${e.message}`); }
        return { success: true, offices, report };
    } catch (error) {
        log(`❌ Waystar all-offices run failed: ${error.message}`);
        // Still try to emit a report for whatever completed before the failure.
        let report = null;
        try { report = writeWaystarRunReport(offices); } catch (e) {}
        return { success: false, error: error.message, offices, report };
    } finally {
        if (context) {
            await context.close().catch(() => {});
            log(`🔒 Waystar browser closed`);
        }
    }
}

// Allow running standalone:
//   node dist/waystar-processor.js <stateCode> [--submit] [--no-correct]
// By default runs a DRY RUN (edits made, no Resubmit). Pass --submit to resubmit.
if (require.main === module) {
    const arg = process.argv[2];
    if (!arg) {
        console.error("Usage: node dist/waystar-processor.js <stateCode|ALL> [--submit] [--no-correct] [--auto-confirm]");
        process.exit(1);
    }
    const submit = process.argv.includes("--submit");
    const correct = !process.argv.includes("--no-correct");
    // --auto-confirm (alias --yes): resubmit without the per-claim confirmation pause.
    const autoConfirm = process.argv.includes("--auto-confirm") || process.argv.includes("--yes");

    const run = arg.toUpperCase() === "ALL"
        // ALL: process every Waystar-mapped office in office-config order.
        ? processWaystarForAllOffices(
            waystar_config_1.WAYSTAR_ACCOUNTS.map(a => ({ stateCode: a.stateCode, name: a.officeName })),
            { submit, correct, autoConfirm })
        : processWaystarForOffice({ stateCode: arg, submit, correct, autoConfirm });

    run.then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
       .catch((e) => { console.error(e); process.exit(1); });
}
