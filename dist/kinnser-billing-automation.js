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
exports.setLogBroadcaster = setLogBroadcaster;
exports.setStopCheckFunction = setStopCheckFunction;
exports.setTwoFactorCodeProvider = setTwoFactorCodeProvider;
exports.kinnserLoginCheck = kinnserLoginCheck;
exports.getKinnserLoginStatus = getKinnserLoginStatus;
exports.loginAndProcessOffices = loginAndProcessOffices;
exports.recordEmailManifest = recordEmailManifest;
exports.updateEmailManifest = updateEmailManifest;
require("dotenv/config");
const playwright_1 = require("playwright");
const insurance_helper_1 = require("./insurance-helper");
const office_config_1 = require("./office-config");
const email_helper_1 = require("./email-helper");
const XLSX = __importStar(require("xlsx"));
const date_fns_1 = require("date-fns");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
// ---------------------------------------------------------------------------
// Email attachment manifest: downloads/email-manifest.json
// One entry per Kinnser run email: { id, at, offices, files:[absolute paths],
// emailSent, error }. Written BEFORE sending so the files stay downloadable from
// /files/today when email is down. Best effort — never throws into a run.
// ---------------------------------------------------------------------------
function emailManifestPath() {
    return path.join(process.cwd(), 'downloads', 'email-manifest.json');
}
function readEmailManifest() {
    try {
        const p = emailManifestPath();
        if (!fs.existsSync(p)) return [];
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        return Array.isArray(data) ? data : [];
    } catch (e) { return []; }
}
function writeEmailManifest(entries) {
    const p = emailManifestPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(entries.slice(-500), null, 2));
}
function recordEmailManifest({ offices, files }) {
    try {
        const entries = readEmailManifest();
        const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const abs = (files || []).filter(Boolean).map(f => path.isAbsolute(f) ? f : path.join(process.cwd(), f));
        entries.push({ id, at: new Date().toISOString(), offices: offices || [], files: abs, emailSent: false, error: null });
        writeEmailManifest(entries);
        return id;
    } catch (e) {
        console.log(`⚠️  Could not write email manifest: ${e.message}`);
        return null;
    }
}
function updateEmailManifest(id, patch) {
    if (!id) return;
    try {
        const entries = readEmailManifest();
        const hit = entries.find(e => e.id === id);
        if (hit) { Object.assign(hit, patch); writeEmailManifest(entries); }
    } catch (e) { /* best effort */ }
}
// Version tracking
const APP_VERSION = "2.3.0"; // Headless + 327 tracking + Partnership Health Plan + Detailed 327 reporting
const BUILD_DATE = "2026-04-10";
// Log broadcaster for live console
let logBroadcaster = null;
function setLogBroadcaster(broadcaster) {
    logBroadcaster = broadcaster;
}
// Stop check function (will be set by server)
let stopCheckFunction = null;
function setStopCheckFunction(checkFn) {
    stopCheckFunction = checkFn;
}
function isStopRequested() {
    return stopCheckFunction ? stopCheckFunction() : false;
}
// Two-factor code provider (set by the server): async ({ attempt, prompt, error, url }) => code | null.
// The server shows a code box on the Billing page and resolves with what the user types.
let twoFactorCodeProvider = null;
function setTwoFactorCodeProvider(fn) {
    twoFactorCodeProvider = typeof fn === "function" ? fn : null;
}
// Saved browser session (cookies incl. any "remember this device" cookie) so Kinnser does
// not ask for the authenticator code on every run. Contains session cookies — gitignored, 0600.
// Turn off with KINNSER_REMEMBER_SESSION=false.
function kinnserStatePath() {
    return path.join(process.cwd(), '.kinnser-browser-state.json');
}
function kinnserRememberSession() {
    return process.env.KINNSER_REMEMBER_SESSION !== 'false';
}
// When the device was last verified with a code and how long Kinnser trusts it
// ("Remember this device for 12 hours"). Shown on the Billing page.
function kinnserStatusPath() {
    return path.join(process.cwd(), '.kinnser-2fa-status.json');
}
function getKinnserLoginStatus() {
    try { return JSON.parse(fs.readFileSync(kinnserStatusPath(), 'utf8')) || {}; }
    catch (e) { return {}; }
}
function recordKinnserLogin(tf) {
    try {
        const st = getKinnserLoginStatus();
        const now = Date.now();
        st.lastLoginOkAt = now;
        if (tf && tf.codeUsed) {
            st.lastVerifiedAt = now;
            const hours = parseFloat(process.env.KINNSER_TRUST_HOURS) > 0 ? parseFloat(process.env.KINNSER_TRUST_HOURS) : 12;
            st.trustedUntil = (tf.remembered && kinnserRememberSession()) ? now + hours * 3600 * 1000 : null;
        }
        fs.writeFileSync(kinnserStatusPath(), JSON.stringify(st, null, 2));
    }
    catch (e) { }
}
// Log in only (no claims): used by the website's "Verify Kinnser login" button and by the
// scheduler before the daily chain, so the code is asked once and the rest of the day's
// steps reuse the trusted session.
async function kinnserLoginCheck() {
    let browser = null;
    try {
        browser = await playwright_1.chromium.launch({ headless: process.env.HEADLESS !== 'false' });
        let context;
        const statePath = kinnserStatePath();
        if (kinnserRememberSession() && fs.existsSync(statePath)) {
            try { context = await browser.newContext({ storageState: statePath }); }
            catch (e) { console.log(`⚠  Saved Kinnser session could not be loaded (${e.message})`); }
        }
        if (!context) context = await browser.newContext();
        const page = await context.newPage();
        page.on('dialog', d => d.accept().catch(() => { }));
        const tf = await performLogin(page);
        return { ok: true, codeUsed: !!(tf && tf.codeUsed), remembered: !!(tf && tf.remembered) };
    }
    finally {
        if (browser) await browser.close().catch(() => { });
    }
}
// Helper: Extract PDF from claim print view
// Strategy: Extract Angular scope keys from the row, call the PDF generation API directly
async function extractPdfFromPrintIcon(page, printIconId, retryCount = 0) {
    try {
        await page.waitForSelector(`#${printIconId}`, { timeout: 15000 });
        await page.evaluate((id) => {
            const el = document.querySelector('#' + id);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, printIconId);
        await page.waitForTimeout(500);

        // Strategy 1: Override window.open + listen for response simultaneously
        await page.evaluate(() => {
            window.__capturedOpenUrl = null;
            window.__originalOpen = window.open;
            window.open = function(url) {
                window.__capturedOpenUrl = url;
                return { document: { write: function(){}, close: function(){} }, close: function(){}, focus: function(){} };
            };
        });

        // Listen for PDF response on the network
        let responseBuffer = null;
        const responsePromise = new Promise((resolve) => {
            const handler = async (response) => {
                try {
                    const url = response.url();
                    const contentType = response.headers()['content-type'] || '';
                    if (contentType.includes('pdf') || url.includes('.pdf') || url.includes('SharedTemp')) {
                        const body = await response.body();
                        if (body && body.length > 1000) {
                            page.context().off('response', handler);
                            resolve(body);
                        }
                    }
                } catch (e) {}
            };
            page.context().on('response', handler);
            setTimeout(() => { page.context().off('response', handler); resolve(null); }, 25000);
        });

        // Listen for popup
        const newPagePromise = page.context().waitForEvent('page', { timeout: 25000 }).catch(() => null);

        // Click print icon
        await page.click(`#${printIconId}`);
        console.log(`  ✓ Clicked print icon: ${printIconId}`);

        // Race: wait for either window.open capture OR network response OR new tab
        // Poll window.open capture every 1s (reduced from 50 to 20 iterations)
        let pdfUrl = null;
        for (let i = 0; i < 20; i++) {
            await page.waitForTimeout(1000);
            try {
                const captured = await page.evaluate(() => window.__capturedOpenUrl);
                if (captured) { pdfUrl = captured; break; }
            } catch (e) { break; } // page navigated away
        }

        // Restore window.open
        try {
            await page.evaluate(() => {
                if (window.__originalOpen) { window.open = window.__originalOpen; delete window.__originalOpen; }
                delete window.__capturedOpenUrl;
            });
        } catch (e) {}

        // Try captured URL first
        if (pdfUrl && pdfUrl.length > 5) {
            console.log(`  Captured PDF URL: ${pdfUrl}`);
            if (!pdfUrl.startsWith('http')) {
                const baseUrl = page.url().split('/EHR/')[0];
                pdfUrl = baseUrl + (pdfUrl.startsWith('/') ? '' : '/') + pdfUrl;
            }
            try {
                const resp = await page.context().request.fetch(pdfUrl);
                const pdfBuffer = await resp.body();
                if (pdfBuffer && pdfBuffer.length > 500) {
                    console.log(`  ✓ Downloaded PDF (${pdfBuffer.length} bytes)`);
                    const pdfPage = await newPagePromise;
                    if (pdfPage) try { await pdfPage.close(); } catch(e) {}
                    return pdfBuffer;
                }
            } catch (e) {
                console.log(`  ⚠️  Fetch failed: ${e.message}`);
            }
        } else {
            console.log(`  Captured PDF URL: none`);
        }

        // Try network response
        responseBuffer = await responsePromise;
        if (responseBuffer && responseBuffer.length > 500) {
            console.log(`  ✓ Got PDF from response interception (${responseBuffer.length} bytes)`);
            const pdfPage = await newPagePromise;
            if (pdfPage) try { await pdfPage.close(); } catch(e) {}
            return responseBuffer;
        }

        // Try new tab
        const pdfPage = await newPagePromise;
        if (pdfPage) {
            try {
                await pdfPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
                await pdfPage.waitForTimeout(3000);
                const tabUrl = pdfPage.url();
                console.log(`  New tab URL: ${tabUrl}`);
                if (tabUrl && tabUrl.length > 10 && tabUrl !== 'about:blank' && tabUrl !== ':') {
                    const resp = await pdfPage.context().request.fetch(tabUrl);
                    const pdfBuffer = await resp.body();
                    await pdfPage.close();
                    if (pdfBuffer && pdfBuffer.length > 500) {
                        console.log(`  ✓ Downloaded PDF from tab (${pdfBuffer.length} bytes)`);
                        return pdfBuffer;
                    }
                }
                await pdfPage.close();
            } catch (e) {
                console.log(`  ⚠️  Tab failed: ${e.message}`);
                try { await pdfPage.close(); } catch(e2) {}
            }
        }

        // Retry once
        if (retryCount === 0) {
            console.log(`  ⚠️  All strategies failed, retrying...`);
            await page.waitForTimeout(3000);
            return extractPdfFromPrintIcon(page, printIconId, 1);
        }

        console.log(`  ✗ PDF EXTRACTION FAILED after retry`);
        return null;
    } catch (error) {
        console.log(`  ✗ PDF extraction error: ${error.message}`);
        try { await page.evaluate(() => { if (window.__originalOpen) { window.open = window.__originalOpen; } }); } catch(e) {}
        if (retryCount === 0) {
            console.log(`  ⚠️  Retrying after error...`);
            await page.waitForTimeout(3000);
            return extractPdfFromPrintIcon(page, printIconId, 1);
        }
        return null;
    }
}
// Override console.log to broadcast to web interface AND write to log file
const originalConsoleLog = console.log;
console.log = function (...args) {
    const message = args.map(arg => typeof arg === 'object' ? JSON.stringify(arg) : String(arg)).join(' ');
    originalConsoleLog.apply(console, args);
    if (logBroadcaster) {
        logBroadcaster(message);
    }
};
// Shared helper: Extract patient ZIP code from claim worksheet
async function extractPatientZip(page) {
    return await page.evaluate(() => {
        // Strategy 1: Find the "Zip" label in the Patient Address table and get adjacent value
        const allTds = document.querySelectorAll('td.two-column-label');
        for (const td of allTds) {
            if (td.textContent.trim().toLowerCase() === 'zip') {
                const valueTd = td.nextElementSibling;
                if (valueTd) {
                    // Get just the first text node (ZIP without the +4 span)
                    let zip = '';
                    for (const node of valueTd.childNodes) {
                        if (node.nodeType === 3) { // TEXT_NODE
                            const text = node.textContent.trim();
                            if (/^\d{5}/.test(text)) {
                                zip = text.substring(0, 5);
                                break;
                            }
                        }
                    }
                    if (zip) return zip;
                    // Fallback: get full text and extract 5-digit ZIP
                    const fullText = valueTd.textContent.trim();
                    const match = fullText.match(/(\d{5})/);
                    if (match) return match[1];
                }
            }
        }
        // Strategy 2: Look for inputs with zip-related ng-model or name
        const zipSelectors = [
            'input[ng-model*="zip" i]', 'input[ng-model*="Zip"]',
            '#patientZip', '#patZip', '#zip', '#zipCode',
            'input[id*="zip" i]'
        ];
        for (const sel of zipSelectors) {
            try {
                const el = document.querySelector(sel);
                if (el && el.value && el.value.trim().length >= 5) return el.value.trim();
            } catch(e) {}
        }
        // Strategy 3: Look for ng-binding elements near "zip" text
        const rows = document.querySelectorAll('tr');
        for (const row of rows) {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 2 && cells[0].textContent.trim().toLowerCase().includes('zip')) {
                const val = cells[1].textContent.trim();
                const match = val.match(/(\d{5})/);
                if (match) return match[1];
            }
        }
        // Strategy 4: Scan all ng-binding tds for ZIP pattern
        const ngBindings = document.querySelectorAll('td.ng-binding, td.table-value');
        for (const el of ngBindings) {
            const text = el.textContent.trim();
            if (/^\d{5}(-\d{4})?(\s|$)/.test(text)) {
                return text.substring(0, 5);
            }
        }
        return null;
    });
}
// Shared helper: Expand the Visits accordion section on a claim worksheet
// The accordion uses ng-click="isOpen = !isOpen" on an <a class="accordion-toggle">
// We use Playwright's native click to simulate real user interaction
// Includes retry logic and row-verification to ensure table rows are actually rendered
async function expandVisitsSection(page) {
    const MAX_RETRIES = 3;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        if (attempt > 1) {
            console.log(`  ⟳ Retry attempt ${attempt}/${MAX_RETRIES} for Visits expansion...`);
            await page.waitForTimeout(2000);
        }
        // First check if Visits is already expanded (table rows visible inside it)
        const alreadyExpanded = await page.evaluate(() => {
            const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
            const visitsLink = links.find(a => a.textContent.trim() === 'Visits') ||
                               links.find(a => a.textContent.trim().includes('Visits'));
            if (!visitsLink) return { found: false };
            // Check if the accordion body has height (is visible/expanded)
            const heading = visitsLink.closest('.accordion-heading');
            if (heading) {
                const group = heading.parentElement;
                if (group) {
                    const body = group.querySelector('.accordion-body');
                    if (body && body.offsetHeight > 50) {
                        return { found: true, expanded: true };
                    }
                }
            }
            return { found: true, expanded: false };
        });
        if (!alreadyExpanded.found) {
            console.log(`  ⚠️  Visits accordion not found on page`);
            if (attempt < MAX_RETRIES) continue;
            return false;
        }
        if (!alreadyExpanded.expanded) {
            // Not expanded — click it using Playwright's native click (real mouse events)
            let expanded = false;
            try {
                // Get the element handle for precise clicking
                const visitsHandle = await page.evaluateHandle(() => {
                    const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                    return links.find(a => a.textContent.trim() === 'Visits') ||
                           links.find(a => a.textContent.trim().includes('Visits')) || null;
                });
                if (visitsHandle && visitsHandle.asElement()) {
                    // Scroll into view first
                    await visitsHandle.asElement().scrollIntoViewIfNeeded();
                    await page.waitForTimeout(500);
                    // Native Playwright click — generates real mousedown/mouseup/click events
                    await visitsHandle.asElement().click();
                    console.log(`  ✓ Expanded Visits (native click)`);
                    expanded = true;
                }
            } catch (e) {
                console.log(`  ⚠️  Native click failed: ${e.message}`);
            }
            if (!expanded) {
                // Fallback: try Angular scope approach
                try {
                    await page.evaluate(() => {
                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsLink = links.find(a => a.textContent.trim() === 'Visits') ||
                                           links.find(a => a.textContent.trim().includes('Visits'));
                        if (visitsLink && window.angular) {
                            const scope = window.angular.element(visitsLink).scope();
                            if (scope) {
                                scope.$apply(() => { scope.isOpen = true; });
                            }
                        }
                    });
                    console.log(`  ✓ Expanded Visits (angular scope fallback)`);
                    expanded = true;
                } catch (e) {}
            }
            if (!expanded) {
                // Last resort: direct DOM click with all event types
                try {
                    await page.evaluate(() => {
                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsLink = links.find(a => a.textContent.trim() === 'Visits') ||
                                           links.find(a => a.textContent.trim().includes('Visits'));
                        if (visitsLink) {
                            visitsLink.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                            visitsLink.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                            visitsLink.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                        }
                    });
                    console.log(`  ✓ Expanded Visits (mousedown/up/click fallback)`);
                    expanded = true;
                } catch (e) {}
            }
            if (!expanded) {
                console.log(`  ⚠️  All Visits expand methods failed on attempt ${attempt}`);
                if (attempt < MAX_RETRIES) continue;
                return false;
            }
        } else {
            console.log(`  ✓ Visits section already expanded`);
        }
        // VERIFICATION: Wait for table rows to actually render after expansion
        // This is critical — Angular needs time to render the visit rows after accordion opens
        await page.waitForTimeout(3000);
        // Verify rows are actually visible
        const rowCount = await page.evaluate(() => {
            let rows = [];
            const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
            const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
            if (visitsToggle) {
                const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                if (accordionGroup) {
                    rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                }
            }
            if (rows.length === 0) {
                const allTables = document.querySelectorAll('table.table-striped');
                if (allTables.length > 0) {
                    const lastTable = allTables[allTables.length - 1];
                    rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                }
            }
            return rows.length;
        });
        if (rowCount > 0) {
            console.log(`  ✓ Visits table verified: ${rowCount} rows visible`);
            return true;
        }
        console.log(`  ⚠️  Visits expanded but 0 rows found (attempt ${attempt}/${MAX_RETRIES})`);
        if (attempt < MAX_RETRIES) {
            // Wait longer before retry — Angular may need more time
            await page.waitForTimeout(3000);
        }
    }
    console.log(`  ⚠️  Visits section: could not verify rows after ${MAX_RETRIES} attempts`);
    return false;
}
// Shared helper: Ensure we are on the Pending Approval page with records visible
// Call this before each insurance-specific processing block to recover from navigation failures
async function ensureOnPendingApproval(page) {
    try {
        const currentUrl = page.url();
        if (currentUrl.includes('approve-claims')) {
            // Already on Pending Approval - check if table is visible
            const hasTable = await page.evaluate(() => {
                return document.querySelectorAll('table tbody tr').length > 0;
            }).catch(() => false);
            if (hasTable) return true;
            // Table not visible, wait for it
            try {
                await page.waitForSelector('table tbody tr', { timeout: 10000 });
                return true;
            } catch (e) {}
        }
        // Not on Pending Approval - navigate there
        console.log(`  ⚠️  Not on Pending Approval page, navigating...`);
        // Method 1: Click the Pending Approval tab
        try {
            await page.click('#pendingClaimsApproval', { timeout: 5000 });
            await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
            await page.waitForTimeout(3000);
            const newUrl = page.url();
            if (newUrl.includes('approve-claims')) {
                console.log(`  ✓ Navigated to Pending Approval via tab click`);
                // Wait for table to load
                try { await page.waitForSelector('table tbody tr', { timeout: 15000 }); } catch (e) {}
                return true;
            }
        } catch (e) {}
        // Method 2: Direct URL navigation
        try {
            await page.goto('https://kinnser.net/EHR/#/AM/billing/claims-manager/managed-care/approve-claims', { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForTimeout(5000);
            // Wait for table
            try { await page.waitForSelector('table tbody tr', { timeout: 15000 }); } catch (e) {}
            console.log(`  ✓ Navigated to Pending Approval via direct URL`);
            return true;
        } catch (e) {}
        // Method 3: Navigate to billing first, then click Pending Approval
        try {
            await page.goto('https://kinnser.net/EHR/#/AM/billing', { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForTimeout(3000);
            await page.click('#pendingClaimsApproval', { timeout: 10000 });
            await page.waitForTimeout(5000);
            console.log(`  ✓ Navigated to Pending Approval via billing page`);
            return true;
        } catch (e) {}
        console.log(`  ⚠️  Could not navigate to Pending Approval`);
        return false;
    } catch (e) {
        console.log(`  ⚠️  ensureOnPendingApproval error: ${e.message}`);
        return false;
    }
}
// Shared helper: Dismiss the "Helpful Suggestion" modal that appears on claim edit screens
// Waits up to 10 seconds for modal to appear, then clicks OK
async function dismissModal(page) {
    try {
        // Wait for the modal OK button to become visible (up to 10 seconds)
        await page.waitForSelector('#modal_go', { state: 'visible', timeout: 10000 });
        await page.waitForTimeout(500); // Brief pause to ensure button is clickable
        await page.click('#modal_go');
        console.log(`  ✓ Clicked OK on "Helpful Suggestion" modal`);
        await page.waitForTimeout(1000); // Wait for modal to dismiss
    } catch (e) {
        // Modal might not appear (already dismissed or not present)
        // Try fallback: direct DOM click in case visibility detection failed
        try {
            const clicked = await page.evaluate(() => {
                const btn = document.querySelector('#modal_go');
                if (btn && btn.offsetParent !== null) { btn.click(); return true; }
                return false;
            });
            if (clicked) {
                console.log(`  ✓ Clicked OK on modal (fallback)`);
                await page.waitForTimeout(1000);
            }
        } catch (e2) {}
    }
}
// Shared helper: Set Value Code on claim worksheet
// codeNumber: 61 or 85
// value: the CBSA or FIPS value to enter
// startSlot: which slot to start looking from
async function setValueCode(page, codeNumber, codeText, value, startSlot = 1) {
    return await page.evaluate((args) => {
        const { codeNum, val } = args;
        const results = { success: false, slot: 0, method: '', debug: '' };
        // Fixed slot mapping:
        // Value Code 61 → slot 1 (#valueCode1, #valueCodeAmount1)
        // Value Code 85 → slot 5 (#valueCode5, #valueCodeAmount5)
        const targetSlot = codeNum === 61 ? 1 : codeNum === 85 ? 5 : 0;
        if (!targetSlot) { results.method = 'unknown-code'; return results; }
        results.slot = targetSlot;
        const codeSelect = document.querySelector(`#valueCode${targetSlot}`);
        const amountInput = document.querySelector(`#valueCodeAmount${targetSlot}`);
        if (!codeSelect) { results.method = 'code-select-not-found(#valueCode' + targetSlot + ')'; return results; }
        if (!amountInput) { results.method = 'amount-input-not-found(#valueCodeAmount' + targetSlot + ')'; return results; }
        // Dropdown options:
        // <option value="0">61 - Location Where Service is Furnished</option>
        // <option value="1">85 - County FIPS Code</option>
        // ng-options: "claimValueCode.value as claimValueCode.text" means model stores "61" or "85"
        const domOptionValue = codeNum === 61 ? '0' : '1'; // DOM option value attribute
        const modelValue = String(codeNum); // "61" or "85" - what Angular model stores
        // Set the dropdown DOM value
        codeSelect.value = domOptionValue;
        codeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        results.method = 'dom-set+';
        // Set Angular model directly (this is what persists on save)
        if (window.angular) {
            try {
                const scope = window.angular.element(codeSelect).scope();
                if (scope && scope.claim) {
                    scope.$apply(() => {
                        scope.claim[`valueCode${targetSlot}`] = modelValue;
                    });
                    results.method += 'angular-code+';
                }
            } catch(e) { results.method += 'angular-code-err+'; }
        }
        // Set the amount value in DOM
        amountInput.value = val;
        amountInput.dispatchEvent(new Event('input', { bubbles: true }));
        amountInput.dispatchEvent(new Event('change', { bubbles: true }));
        amountInput.dispatchEvent(new Event('blur', { bubbles: true }));
        // Set Angular model for amount
        if (window.angular) {
            try {
                const scope = window.angular.element(amountInput).scope();
                if (scope && scope.claim) {
                    scope.$apply(() => {
                        scope.claim[`valueCodeAmount${targetSlot}`] = val;
                    });
                    results.method += 'angular-amount+';
                }
            } catch (e) { results.method += 'angular-amount-err+'; }
        }
        // Verify via Angular model
        let verifiedCode = '';
        let verifiedAmount = '';
        if (window.angular) {
            try {
                const scope = window.angular.element(codeSelect).scope();
                if (scope && scope.claim) {
                    verifiedCode = String(scope.claim[`valueCode${targetSlot}`] || '');
                    verifiedAmount = String(scope.claim[`valueCodeAmount${targetSlot}`] || '');
                }
            } catch(e) {}
        }
        if (!verifiedAmount) verifiedAmount = amountInput.value;
        if (!verifiedCode) verifiedCode = codeSelect.value === domOptionValue ? modelValue : '';
        results.success = (verifiedCode === modelValue && verifiedAmount === val);
        results.method += `verified(code=${verifiedCode},amount=${verifiedAmount})`;
        results.debug = `slot=${targetSlot}, domOpt=${domOptionValue}, model=${modelValue}`;
        return results;
    }, { codeNum: codeNumber, val: value });
}
// Shared: Check if authorization code triggers TOB 327 change
// Rule: starts with T/t OR contains "not t" (case-insensitive)
function shouldChangeTOB327ForAuth(authorizationCode) {
    if (!authorizationCode) return false;
    const auth = authorizationCode.trim();
    const authLower = auth.toLowerCase();
    if (/^[Tt]/.test(auth)) return true;
    if (/not[\s-]t/.test(authLower) || authLower.includes('not a t')) return true;
    return false;
}
async function selectOffice(page, office) {
    console.log(`\n=== Selecting Office: ${office.name} ===`);
    try {
        // Make sure we're on a page where the office selector exists
        // If we're deep in billing manager, go back to home first
        const currentUrl = page.url();
        if (currentUrl.includes('/billing')) {
            console.log("Navigating back to home page...");
            await page.goto(currentUrl.split('/EHR/')[0] + '/AM/Message/inbox.cfm', { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(2000);
        }
        // Wait for the office selector dropdown
        try {
            await page.waitForSelector('#swapUser', { timeout: 20000 });
        }
        catch (error) {
            console.error("✗ Office selector dropdown not found");
            await page.screenshot({ path: 'debug-no-office-selector.png' });
            throw new Error("Office selector dropdown (#swapUser) not found on page");
        }
        // Verify the office exists in the dropdown
        const officeExists = await page.evaluate((officeValue) => {
            const select = document.querySelector('#swapUser');
            if (!select)
                return false;
            const options = Array.from(select.options);
            return options.some(opt => opt.value === officeValue);
        }, office.value);
        if (!officeExists) {
            console.error(`✗ Office "${office.name}" (value: ${office.value}) not found in dropdown`);
            const availableOffices = await page.evaluate(() => {
                const select = document.querySelector('#swapUser');
                if (!select)
                    return [];
                return Array.from(select.options).map(opt => ({ value: opt.value, text: opt.text }));
            });
            console.log("Available offices:", availableOffices);
            throw new Error(`Office "${office.name}" not available in dropdown`);
        }
        // Select the office
        await page.selectOption('#swapUser', office.value);
        console.log(`✓ Selected office: ${office.name}`);
        // Wait for page to reload after office change
        await page.waitForLoadState("domcontentloaded", { timeout: 30000 });
        await page.waitForTimeout(3000);
        // Wait for any loading to complete
        await waitForLoadingToComplete(page);
        // Verify office was actually switched
        try {
            const selectedOffice = await page.$eval('#swapUser', (select) => select.value);
            if (selectedOffice !== office.value) {
                console.error(`✗ Office switch failed. Expected: ${office.value}, Got: ${selectedOffice}`);
                throw new Error(`Failed to switch to office ${office.name}`);
            }
            console.log(`✓ Office switched to ${office.name}`);
        }
        catch (verifyError) {
            console.log(`⚠️  Could not verify office switch (element not found), but continuing...`);
            console.log(`✓ Assuming office switched to ${office.name}`);
        }
    }
    catch (error) {
        console.error(`✗ Error selecting office ${office.name}:`, error);
        throw error;
    }
}
async function processOffice(page, office, insuranceHelper, selectedInsurances = null) {
    console.log(`\n${'='.repeat(80)}`);
    console.log(`PROCESSING OFFICE: ${office.name} (${office.stateCode})`);
    console.log(`${'='.repeat(80)}`);
    try {
        // 1. Navigate to Billing Manager
        await navigateToBillingManager(page);
        // 2. Click Primary Payer dropdown and select Ready
        await applyFilters(page);
        // 3. Select All Insurances from dropdown (or specific insurances if provided)
        await selectAllInsurances(page, selectedInsurances);
        // 4. Wait for results table to load
        const hasRecords = await waitForResultsTable(page);
        if (!hasRecords) {
            console.log(`No records in Ready tab for ${office.name}`);
            console.log(`Will still process Pending Approval and Ready To Send tabs...`);
            // Skip directly to Pending Approval and Ready To Send
            let readyToSendFiles = [];
            let changedTo327 = [];
            let snFailures = [];
            let manualReviewFromPA = [];
            let failedTo327FromPA = [];
            try {
                const result = await processPendingApproval(page, insuranceHelper, selectedInsurances, [], { stateCode: office.stateCode, name: office.name });
                readyToSendFiles = result.files;
                changedTo327 = result.changedTo327;
                snFailures = result.snFailures || [];
                failedTo327FromPA = result.failedTo327 || [];
 manualReviewFromPA = result.manualReview || [];
                console.log(`✓ Pending Approval and Ready To Send workflow completed for ${office.name}`);
            }
            catch (error) {
                console.error(`⚠️  Error in Pending Approval/Ready To Send for ${office.name}:`, error.message || error);
            }
            return { records: [], filename: null, readyToSendFiles, readyToSendCount: readyToSendFiles.length > 0 ? readyToSendFiles.filter(f => f.includes('electronic') || f.includes('paper-claim')).length : 0, pendingApprovalCount: 0, changedTo327, snFailures, manualReview: manualReviewFromPA || [], failedTo327: failedTo327FromPA };
        }
        // 5. Process records ONE BY ONE: select valid record → click create → repeat
        const { selectedCount, selectedRecords, failedRecords } = await processRecordsOneByOne(page, insuranceHelper, selectedInsurances);
        // 6. Selected-records Excel is saved AFTER Pending Approval (below), so the
        //    "327 Reason" column can be populated from the TOB-327 changes.
        let filename = null;
        // 6b. Save failed records to separate Excel file
        if (failedRecords.length > 0) {
            const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd_HH-mm-ss');
            const failedFilename = `FAILED-records-${office.stateCode}-${office.name.replace(/[^a-zA-Z0-9]/g, '_')}-${timestamp}.xlsx`;
            saveFailedRecordsToExcel(failedRecords, failedFilename);
        }
        // 7. All records have been processed one by one (no need to click Create again)
        if (selectedCount > 0) {
            console.log(`✓ All ${selectedCount} claims created for ${office.name}`);
        }
        else {
            console.log(`No records selected in Ready tab for ${office.name}`);
            console.log(`Will still process Pending Approval and Ready To Send tabs...`);
        }
        // 8. ALWAYS process Pending Approval and Ready To Send (even if no records were selected in Ready)
        let readyToSendFiles = [];
        let changedTo327 = [];
        let manualReviewFromPA = [];
        let failedTo327PA = [];
        let snFailures = [];
        let pendingApprovalCount = 0;
        let recordDetailsPA = [];
        try {
            // Browser health check before Pending Approval
            console.log(`\n=== BROWSER HEALTH CHECK ===`);
            try {
                const healthUrl = page.url();
                console.log(`  Current URL: ${healthUrl}`);
                if (!healthUrl || healthUrl === 'about:blank' || healthUrl === ':') {
                    console.log(`  ⚠️  Browser appears disconnected! Attempting recovery...`);
                    // Try to navigate to billing manager
                    await page.goto('https://kinnser.net/EHR/#/AM/billing/claims-manager/managed-care/approve-claims', { waitUntil: 'domcontentloaded', timeout: 30000 });
                    console.log(`  ✓ Recovered - navigated to Pending Approval`);
                } else {
                    console.log(`  ✓ Browser is alive`);
                }
            } catch (healthError) {
                console.error(`  ⚠️  Browser health check failed: ${healthError.message}`);
                console.error(`  ⚠️  CRITICAL: Browser context may be dead. Pending Approval processing may fail.`);
            }
            const result = await processPendingApproval(page, insuranceHelper, selectedInsurances, selectedRecords, { stateCode: office.stateCode, name: office.name });
            readyToSendFiles = result.files;
            changedTo327 = result.changedTo327;
            snFailures = result.snFailures || [];
            failedTo327PA = result.failedTo327 || [];
 manualReviewFromPA = result.manualReview || [];
            recordDetailsPA = result.recordDetails || [];
            console.log(`✓ Pending Approval and Ready To Send workflow completed for ${office.name}`);
        }
        catch (error) {
            console.error(`⚠️  Error in Pending Approval/Ready To Send for ${office.name}:`, error);
            console.log(`Continuing without Ready To Send files...`);
        }
        // 6. Save selected records to Excel for audit trail (now that 327 reasons are known).
        //    Includes a "327 Reason" column populated from changedTo327 (matched by MRN + Billing Period).
        if (selectedRecords.length > 0) {
            const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd_HH-mm-ss');
            filename = `selected-records-${office.stateCode}-${office.name.replace(/[^a-zA-Z0-9]/g, '_')}-${timestamp}.xlsx`;
            saveSelectedRecordsToExcel(selectedRecords, filename, changedTo327 || [], recordDetailsPA || []);
        }
        console.log(`✓ Successfully processed ${office.name}`);
        const readyToSendCount = readyToSendFiles.length > 0 ? readyToSendFiles.filter(f => f.includes('electronic') || f.includes('paper-claim')).length : 0;
        return { records: selectedRecords, filename, readyToSendFiles, readyToSendCount, pendingApprovalCount, changedTo327, snFailures, manualReview: manualReviewFromPA || [], failedTo327: failedTo327PA, recordDetails: recordDetailsPA || [] };
    }
    catch (error) {
        console.error(`✗ Error processing office ${office.name}:`, error);
        throw error;
    }
}
function saveSelectedRecordsToExcel(records, filename, changes327 = [], recordDetails = []) {
    if (records.length === 0) {
        console.log("⚠️  No records to save");
        return;
    }
    console.log(`\n=== Saving Excel File ===`);
    console.log(`Records to save: ${records.length}`);
    console.log(`Filename: ${filename}`);
    // Build lookups keyed by MRN + Billing Period (normalized).
    const makeKey = (mrn, billingPeriod) => `${String(mrn || '').trim()}|${String(billingPeriod || '').trim()}`;
    // 327 change reasons
    const reasonByKey = {};
    const changesArr = Array.isArray(changes327) ? changes327 : [];
    changesArr.forEach(c => {
        if (!c) return;
        const key = makeKey(c.mrn, c.billingPeriod);
        // If multiple reasons exist for the same key, join them.
        reasonByKey[key] = reasonByKey[key] ? `${reasonByKey[key]}; ${c.reason || ''}` : (c.reason || '');
    });
    // Claim # and TOB from Pending Approval records.
    // Store a QUEUE (array) per MRN+Billing Period key so that duplicate claims (which share the same
    // MRN and billing period) each get their OWN claim number instead of all showing the last one.
    // Rows for the same key consume these in order (first row -> first claim, etc.).
    const detailsQueueByKey = {};
    const detailsArr = Array.isArray(recordDetails) ? recordDetails : [];
    detailsArr.forEach(d => {
        if (!d) return;
        const k = makeKey(d.mrn, d.billingPeriod);
        if (!detailsQueueByKey[k]) detailsQueueByKey[k] = [];
        detailsQueueByKey[k].push({ claimNumber: d.claimNumber || '', tob: d.tob || '' });
    });
    // Track how many rows we've already matched per key, to pick the next claim in the queue.
    const consumedByKey = {};
    // Create worksheet data
    const wsData = [
        ['Timestamp', 'Record ID', 'Insurance', 'Authorization', 'Patient Name', 'MRN', 'Branch', 'Insurance (Full)', 'SOC Date', 'Billing Period', 'Authorization (Full)', 'Claim #', 'TOB', '327 Reason'],
        ...records.map(r => {
            const cols = r.allColumns || [];
            const mrn = cols[3] || '';
            const billingPeriod = cols[7] || '';
            const key = makeKey(mrn, billingPeriod);
            const reason327 = reasonByKey[key] || '';
            // Pick the next unconsumed claim detail for this key (handles duplicate claims distinctly).
            const queue = detailsQueueByKey[key] || [];
            const idx = consumedByKey[key] || 0;
            const details = queue[idx] || queue[queue.length - 1] || { claimNumber: '', tob: '' };
            consumedByKey[key] = idx + 1;
            // If the record was changed to 327, reflect the final TOB as 327.
            const tob = reason327 ? '327' : (details.tob || '');
            return [
                r.timestamp,
                r.id,
                r.insurance,
                r.authorization,
                cols[2] || '',       // Patient Name
                mrn,                 // MRN
                cols[4] || '',       // Branch
                cols[5] || '',       // Insurance (Full)
                cols[6] || '',       // SOC Date
                billingPeriod,       // Billing Period
                cols[8] || '',       // Authorization (Full)
                details.claimNumber, // Claim #
                tob,                 // TOB (final; 327 if changed)
                reason327            // 327 Reason (blank if not changed)
            ];
        })
    ];
    const ws = XLSX.utils.aoa_to_sheet(wsData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Selected Records');
    // Save to file
    try {
        XLSX.writeFile(wb, filename);
        console.log(`✓ Successfully saved ${records.length} selected records to ${filename}`);
        // Verify file was created
        if (fs.existsSync(filename)) {
            const stats = fs.statSync(filename);
            console.log(`✓ File verified: ${filename} (${stats.size} bytes)`);
        }
        else {
            console.error(`✗ File was not created: ${filename}`);
        }
    }
    catch (error) {
        console.error(`✗ Failed to save Excel file:`, error);
        throw error;
    }
}
function saveFailedRecordsToExcel(records, filename) {
    if (records.length === 0) {
        console.log("⚠️  No failed records to save");
        return;
    }
    console.log(`\n=== Saving FAILED Records Excel File ===`);
    console.log(`Failed records to save: ${records.length}`);
    console.log(`Filename: ${filename}`);
    // Create worksheet data with failure reason
    const wsData = [
        ['Timestamp', 'Record ID', 'Insurance', 'Authorization', 'Failure Reason', 'Patient Name', 'MRN', 'Branch', 'Insurance (Full)', 'SOC Date', 'Billing Period', 'Authorization (Full)'],
        ...records.map(r => {
            const cols = r.allColumns || [];
            return [
                r.timestamp,
                r.id,
                r.insurance,
                r.authorization,
                r.failureReason || 'Unknown error',
                cols[2] || '',  // Patient Name
                cols[3] || '',  // MRN
                cols[4] || '',  // Branch
                cols[5] || '',  // Insurance (Full)
                cols[6] || '',  // SOC Date
                cols[7] || '',  // Billing Period
                cols[8] || ''   // Authorization (Full)
            ];
        })
    ];
    const ws = XLSX.utils.aoa_to_sheet(wsData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Failed Records');
    // Save to file
    try {
        XLSX.writeFile(wb, filename);
        console.log(`✓ Successfully saved ${records.length} FAILED records to ${filename}`);
        // Verify file was created
        if (fs.existsSync(filename)) {
            const stats = fs.statSync(filename);
            console.log(`✓ File verified: ${filename} (${stats.size} bytes)`);
        }
        else {
            console.error(`✗ File was not created: ${filename}`);
        }
    }
    catch (error) {
        console.error(`✗ Failed to save FAILED records Excel file:`, error);
        throw error;
    }
}
/**
 * Automates login and processing of Ready billing records for selected office(s)
 * @param officeValue - Office value to process, or 'all' for all offices
 */
async function loginAndProcessOffices(officeValue = 'all', selectedInsurances = null) {
    let browser = null;
    try {
        // Log version information
        console.log('='.repeat(60));
        console.log(`🚀 Kinnser Billing Automation v${APP_VERSION}`);
        console.log(`📅 Build Date: ${BUILD_DATE}`);
        console.log(`⏰ Started: ${(0, date_fns_1.format)(new Date(), 'yyyy-MM-dd HH:mm:ss')}`);
        console.log('='.repeat(60));
        // Create downloads directory
        const downloadsPath = path.join(process.cwd(), 'downloads');
        if (!fs.existsSync(downloadsPath)) {
            fs.mkdirSync(downloadsPath, { recursive: true });
        }
        browser = await playwright_1.chromium.launch({
            headless: process.env.HEADLESS !== 'false' // headless unless explicitly set to 'false'
        });
        // Reuse the saved Kinnser session (if any) so the two-factor code is not asked every run.
        let context;
        const statePath = kinnserStatePath();
        if (kinnserRememberSession() && fs.existsSync(statePath)) {
            try {
                context = await browser.newContext({ acceptDownloads: true, storageState: statePath });
                console.log("✓ Loaded saved Kinnser session");
            }
            catch (e) {
                console.log(`⚠  Saved Kinnser session could not be loaded (${e.message}) — starting a fresh session`);
            }
        }
        if (!context) {
            context = await browser.newContext({
                acceptDownloads: true
            });
        }
        const page = await context.newPage();
        // Set up selective dialog handler
        // Auto-accept login confirmation, but allow approval confirmations to be handled by code
        page.on('dialog', async (dialog) => {
            const message = dialog.message();
            console.log(`Dialog detected: ${dialog.type()} - "${message}"`);
            // Auto-accept login/system confirmation dialogs
            if (message.includes('This system is intended for business use only') ||
                message.includes('Unauthorized access')) {
                await dialog.accept();
                console.log('Dialog accepted (system confirmation)');
            }
            // For approval confirmation, we want to handle it in code, but the dialog
            // event fires before page.evaluate can return, so we need to accept it here
            // and track the user's choice separately
            else if (message.includes('PENDING APPROVAL - CONFIRMATION REQUIRED')) {
                // This should not auto-accept - but we can't prevent the dialog from appearing
                // We need to use a different approach for confirmation
                await dialog.accept();
                console.log('Dialog accepted (approval confirmation)');
            }
            else {
                // Accept other dialogs by default
                await dialog.accept();
                console.log('Dialog accepted');
            }
        });
        // Load insurance instructions
        const insuranceHelper = new insurance_helper_1.InsuranceHelper("Insurance Instructions.xlsx");
        // 1. Login
        await performLogin(page);
        // Determine which offices to process
        const officesToProcess = officeValue === 'all'
            ? office_config_1.OFFICES
            : office_config_1.OFFICES.filter(o => o.value === officeValue);
        if (officesToProcess.length === 0) {
            throw new Error(`Office not found: ${officeValue}`);
        }
        console.log(`\n${'='.repeat(80)}`);
        console.log(`STARTING PROCESSING`);
        console.log(`Offices to process: ${officesToProcess.length}`);
        officesToProcess.forEach(o => console.log(`  - ${o.name} (${o.stateCode})`));
        // Auto-cleanup: delete old ready-to-send and paper-claim files from previous days
        const today = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd');
        try {
            const cwd = process.cwd();
            const allFiles = fs.readdirSync(cwd);
            const oldRtsFiles = allFiles.filter(f => f.startsWith('ready-to-send-') && !f.includes(today));
            if (oldRtsFiles.length > 0) {
                oldRtsFiles.forEach(f => { try { fs.unlinkSync(path.join(cwd, f)); } catch(e) {} });
                console.log(`🗑️  Cleaned up ${oldRtsFiles.length} old ready-to-send file(s) from previous days`);
            }
            const downloadsPath = path.join(cwd, 'downloads');
            if (fs.existsSync(downloadsPath)) {
                const dlFiles = fs.readdirSync(downloadsPath);
                const oldPdfs = dlFiles.filter(f => f.startsWith('paper-claim-') && !f.includes(today));
                if (oldPdfs.length > 0) {
                    oldPdfs.forEach(f => { try { fs.unlinkSync(path.join(downloadsPath, f)); } catch(e) {} });
                    console.log(`🗑️  Cleaned up ${oldPdfs.length} old paper-claim PDF(s) from previous days`);
                }
            }
        } catch (cleanupError) {
            // Non-critical - don't fail the run
        }
        console.log(`${'='.repeat(80)}`);
        const allSelectedRecords = [];
        const summary = [];
        const excelFiles = [];
        const allReadyToSendFiles = [];
        const all327Changes = [];
        const allRecordDetails = [];
        const all327Failures = [];
        const allSNFailures = [];
        const allManualReview = [];
        // 2. Process each office
        for (let i = 0; i < officesToProcess.length; i++) {
            const office = officesToProcess[i];
            console.log(`\n[${i + 1}/${officesToProcess.length}] Processing ${office.name}...`);
            // Select the office
            await selectOffice(page, office);
            // Process this office
            const { records: officeRecords, filename, readyToSendFiles, readyToSendCount, pendingApprovalCount, changedTo327, snFailures, manualReview, failedTo327, recordDetails } = await processOffice(page, office, insuranceHelper, selectedInsurances);
            allSelectedRecords.push(...officeRecords);
            const totalCount = officeRecords.length + (readyToSendCount || 0);
            summary.push({ office: office.name, count: officeRecords.length, readyToSendCount: readyToSendCount || 0, pendingApprovalCount: pendingApprovalCount || 0, changedTo327Count: changedTo327.length });
            // Collect all 327 changes with office name
            changedTo327.forEach(change => {
                all327Changes.push({
                    office: office.name,
                    mrn: change.mrn,
                    billingPeriod: change.billingPeriod,
                    reason: change.reason
                });
            });
            // Collect Claim # / TOB details for the summary Excel
            if (Array.isArray(recordDetails)) {
                recordDetails.forEach(d => { if (d) allRecordDetails.push(d); });
            }
            // Collect 327 failures
            if (failedTo327 && failedTo327.length > 0) {
                failedTo327.forEach(failure => {
                    all327Failures.push({
                        office: office.name,
                        mrn: failure.mrn,
                        billingPeriod: failure.billingPeriod,
                        error: failure.error
                    });
                });
            }
            // Collect SN visit failures
            if (snFailures && snFailures.length > 0) {
                snFailures.forEach(failure => {
                    allSNFailures.push({
                        office: office.name,
                        mrn: failure.mrn,
                        billingPeriod: failure.billingPeriod,
                        insurance: failure.insurance
                    });
                });
            }
            // Collect manual review records
            if (manualReview && manualReview.length > 0) {
                manualReview.forEach(item => {
                    allManualReview.push({
                        office: office.name,
                        mrn: item.mrn,
                        insurance: item.insurance,
                        billingPeriod: item.billingPeriod,
                        reason: item.reason
                    });
                });
            }
            if (filename) {
                excelFiles.push(filename);
            }
            allReadyToSendFiles.push(...readyToSendFiles);
            // Track 327 changes for this office
            if (changedTo327.length > 0) {
                console.log(`\n=== TYPE OF BILL 327 CHANGES FOR ${office.name} ===`);
                changedTo327.forEach(change => {
                    console.log(`  MRN: ${change.mrn}, Billing Period: ${change.billingPeriod}`);
                });
            }
            console.log(`✓ Completed ${office.name}: ${officeRecords.length} records from Ready tab, ${readyToSendCount || 0} records from Ready To Send tab`);
            // Small delay between offices
            await page.waitForTimeout(2000);
        }
        // 3. Print final summary
        console.log(`\n${'='.repeat(80)}`);
        console.log(`FINAL SUMMARY`);
        console.log(`${'='.repeat(80)}`);
        summary.forEach(s => {
            console.log(`${s.office}: ${s.count} records`);
        });
        console.log(`\nTotal records selected: ${allSelectedRecords.length}`);
        console.log(`${'='.repeat(80)}`);
        // 4. Save combined summary if processing multiple offices
        const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd_HH-mm-ss');
        if (officesToProcess.length > 1 && allSelectedRecords.length > 0) {
            const summaryFilename = `SUMMARY-${officesToProcess.length}-offices-${timestamp}.xlsx`;
            saveSelectedRecordsToExcel(allSelectedRecords, summaryFilename, all327Changes, allRecordDetails);
            excelFiles.push(summaryFilename);
        }
        // 5. Send email with all Excel files and PDFs
        let emailSent = false;
        const allAttachments = [...excelFiles, ...allReadyToSendFiles];
        // Record exactly which files this email carries BEFORE sending, so they can be
        // downloaded from /files/today even when the email fails (or is never sent).
        const manifestId = recordEmailManifest({
            offices: officesToProcess.map(o => o.name),
            files: allAttachments
        });
        // ALWAYS send email, even if no records processed
        console.log(`\n=== Sending Email ===`);
        try {
            const officeNames = officesToProcess.map(o => o.name).join(', ');
            // Count different file types
            const readyTabExcelCount = excelFiles.length;
            const readyToSendExcelCount = allReadyToSendFiles.filter(f => f.endsWith('.xlsx')).length;
            const pdfCount = allReadyToSendFiles.filter(f => f.endsWith('.pdf')).length;
            // Collect all 327 changes across offices
            const total327Changes = summary.reduce((sum, s) => sum + (s.changedTo327Count || 0), 0);
            const emailBody = `
Kinnser Billing Automation Report
Version: ${APP_VERSION} (Build: ${BUILD_DATE})
Generated: ${(0, date_fns_1.format)(new Date(), 'yyyy-MM-dd HH:mm:ss')}

OFFICES PROCESSED: ${officeNames}

READY TAB SUMMARY:
${summary.map(s => `${s.office}: ${s.count} records selected`).join('\n')}

Total records selected from Ready tab: ${allSelectedRecords.length}
Total offices processed: ${officesToProcess.length}

TYPE OF BILL CHANGES (327 - Adjustment Claim):
${total327Changes > 0 ? `Total records needing TOB 327: ${total327Changes}

${summary.filter(s => s.changedTo327Count && s.changedTo327Count > 0).map(s => `${s.office}: ${s.changedTo327Count} record(s) need TOB 327`).join('\n')}

DETAILED LIST:
${all327Changes.map(change => `  Office: ${change.office}
    - MRN: ${change.mrn}, Billing Period: ${change.billingPeriod}
      Reason: ${change.reason}`).join('\n')}

✓ These records have been AUTOMATICALLY changed to Type of Bill 327 (Adjustment Claim)
  No manual action required - records were processed and approved.` : 'No duplicate records found - no Type of Bill changes needed'}

${all327Failures.length > 0 ? `
⚠️  TOB 327 FAILURES - ${all327Failures.length} record(s) FAILED to change:
${all327Failures.map(f => `  - Office: ${f.office}, MRN: ${f.mrn}, Period: ${f.billingPeriod}
    Error: ${f.error}`).join('\n')}

These records remain in Pending Approval with TOB 323 and require MANUAL correction.` : ''}

${officesToProcess.some(o => o.stateCode === 'MA') && allSNFailures.length > 0 ? `
SENIOR WHOLE HEALTH (BID) - SN VISIT VALIDATION:
⚠️  ${allSNFailures.length} record(s) NOT approved due to > 2 Skilled Nursing visits per day:
${allSNFailures.map(f => `  - MRN: ${f.mrn}, Billing Period: ${f.billingPeriod}, Office: ${f.office}`).join('\n')}

These records remain in Pending Approval for manual review.
Please verify Skilled Nursing visit counts before billing.` : ''}

${allManualReview.length > 0 ? `
RECORDS REQUIRING MANUAL REVIEW AND SUBMISSION:
⚠️  ${allManualReview.length} record(s) were skipped and need manual processing:
${allManualReview.map(r => `  - MRN: ${r.mrn}, Insurance: ${r.insurance}, Billing Period: ${r.billingPeriod}
    Office: ${r.office}
    Reason: ${r.reason}`).join('\n')}

These records remain in Pending Approval and must be reviewed and submitted manually.` : ''}

${(allSelectedRecords.length > 0 || allReadyToSendFiles.length > 0) ? `
WORKFLOW STATUS:
✓ Ready tab: ${allSelectedRecords.length} records selected and Create button clicked
✓ Pending Approval tab: ${summary.reduce((sum, s) => sum + (s.pendingApprovalCount || 0), 0)} records processed (duplicates fixed if found)
${allReadyToSendFiles.length > 0 ? `✓ Ready To Send tab: ${summary.reduce((sum, s) => sum + (s.readyToSendCount || 0), 0)} records processed and submitted` : '⚠️  Ready To Send tab: No records found (may still be in Pending Approval)'}

ATTACHED FILES (${allAttachments.length} total):

1. Ready Tab Excel Files (${readyTabExcelCount}):
${excelFiles.length > 0 ? excelFiles.map(f => `   - ${f}`).join('\n') : '   - None'}

2. Ready To Send Files (${allReadyToSendFiles.length}):
${allReadyToSendFiles.length > 0 ? `   - Summary Excel: ${readyToSendExcelCount} file(s)
   - Electronic Claims Excel: Included if applicable
   - Paper Claims PDFs: ${pdfCount} file(s)
${allReadyToSendFiles.map(f => `   - ${f}`).join('\n')}` : `   ⚠️  No files from Ready To Send
   
   POSSIBLE REASONS:
   - Records are still in Pending Approval (need manual approval)
   - Records don't match insurance criteria for Ready To Send
   - Timing issue - records may appear in next run`}

${allReadyToSendFiles.length > 0 ? `
ACTIONS TAKEN:
✓ Electronic claims sent automatically
✓ Paper claims downloaded as PDFs
✓ All files attached to this email` : `
NEXT STEPS:
1. Check Pending Approval tab in Kinnser for records awaiting approval
2. Verify records were created successfully in Ready tab
3. Run automation again if records are now in Ready To Send`}
` : `
NO RECORDS PROCESSED:
- All records in Ready tab were skipped (insurances not in approved list or invalid authorization)
- No claims were created
- Pending Approval and Ready To Send tabs were checked but had no matching records

WORKFLOW COMPLETED:
✓ Ready tab checked - 0 records selected
✓ Pending Approval checked
✓ Ready To Send checked

No action was taken as no records met the processing criteria.
`}
      `;
            await (0, email_helper_1.sendEmail)({
                to: process.env.EMAIL_RECIPIENTS || "nvenu@solifetec.com",
                subject: `Kinnser Billing Report - ${officeNames} - ${timestamp}${(allSelectedRecords.length === 0 && allReadyToSendFiles.length === 0) ? ' [NO RECORDS PROCESSED]' : ''}`,
                body: emailBody,
                attachments: allAttachments
            });
            emailSent = true;
            updateEmailManifest(manifestId, { emailSent: true });
            console.log(`✓ Email sent successfully to ${process.env.EMAIL_RECIPIENTS || "nvenu@solifetec.com"}`);
            if (allAttachments.length > 0) {
                console.log(`  Total attachments: ${allAttachments.length}`);
                console.log(`  - Ready Tab Excel: ${readyTabExcelCount}`);
                console.log(`  - Ready To Send Excel: ${readyToSendExcelCount}`);
                console.log(`  - PDFs: ${pdfCount}`);
            }
            else {
                console.log(`  No attachments (0 records processed)`);
            }
        }
        catch (emailError) {
            console.error(`✗ Failed to send email:`, emailError);
            updateEmailManifest(manifestId, { emailSent: false, error: String((emailError && emailError.message) || emailError).slice(0, 300) });
            if (allAttachments.length > 0) {
                console.log(`Files saved locally: ${allAttachments.join(', ')}`);
            }
        }
        // Close browser after email is sent
        console.log("\n✓ Automation completed. Closing browser...");
        if (browser) {
            await browser.close();
            browser = null;
            console.log("✓ Browser closed");
        }
        return {
            totalRecords: allSelectedRecords.length,
            filesCreated: excelFiles.length,
            emailSent,
            summary
        };
    }
    catch (error) {
        console.error("Error in billing automation:", error);
        throw error;
    }
    finally {
        // Ensure browser is closed even if there's an error
        if (browser) {
            console.log("Cleaning up browser...");
            await browser.close();
            browser = null;
        }
    }
}
async function waitForLoadingToComplete(page) {
    console.log("Waiting for loading to complete...");
    // Brief moment to let any loading start
    await page.waitForTimeout(300);
    // Check if loading spinner exists and is visible
    const loaderExists = await page.locator('#globalAjaxLoader').count() > 0;
    if (!loaderExists) {
        console.log("No loading spinner element found on page");
        await page.waitForTimeout(300);
        console.log("✓ Loading complete");
        return;
    }
    // Check if spinner is currently visible
    const isVisible = await page.evaluate(() => {
        const loader = document.querySelector('#globalAjaxLoader');
        if (!loader)
            return false;
        return loader.offsetParent !== null && window.getComputedStyle(loader).display !== 'none';
    });
    if (!isVisible) {
        console.log("Loading spinner is already hidden - page is ready");
        await page.waitForTimeout(300);
        console.log("✓ Loading complete");
        return;
    }
    // Spinner is visible, wait for it to hide
    console.log("Loading spinner is visible, waiting for it to hide...");
    await page.waitForFunction(() => {
        const loader = document.querySelector('#globalAjaxLoader');
        if (!loader)
            return true;
        return loader.offsetParent === null || window.getComputedStyle(loader).display === 'none';
    }, { timeout: 30000 });
    console.log("✓ Loading spinner is now hidden");
    // Brief wait for content to render
    await page.waitForTimeout(500);
    console.log("✓ Loading complete");
}
// ---------------------------------------------------------------------------
// Kinnser two-factor authentication (authenticator code)
// ---------------------------------------------------------------------------
// Words that identify a verification-code page. Kept specific so a normal Kinnser page
// (inbox, billing) is never mistaken for it.
const KINNSER_2FA_TEXT = "(verification code|authenticator|one[- ]?time (pass)?code|one[- ]?time password|security code|passcode|2-step|two[- ]step|two[- ]factor|multi[- ]factor|\\bmfa\\b|enter (the|your) code|\\d[- ]digit code)";
// Inspect the current page: is it asking for a verification code?
async function detectKinnserTwoFactor(page) {
    return await page.evaluate((reSrc) => {
        const re = new RegExp(reSrc, "i");
        const text = ((document.body && document.body.innerText) || "").replace(/\s+/g, " ").trim();
        const visible = (el) => {
            const r = el.getBoundingClientRect();
            const cs = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
        };
        const inputs = Array.from(document.querySelectorAll("input")).filter(i =>
            !/^(hidden|password|checkbox|radio|submit|button|image|file|reset)$/i.test(i.type || "text") &&
            visible(i) && !/user|email|login/i.test(`${i.name || ""} ${i.id || ""}`));
        const hasMainMenu = !!document.querySelector("a.menuButton");
        // Kinnser's MFA page: https://kinnser.net/mfaChallenge.cfm with form #mfaChallengeForm / input #code.
        const kinnserMfa = !!document.querySelector("#mfaChallengeForm input#code") || /mfaChallenge\.cfm/i.test(location.pathname);
        const m = text.match(re);
        const err = text.match(/[^.]*(invalid|incorrect|expired|not valid|try again|did not match|failed)[^.]*\.?/i);
        return {
            present: (kinnserMfa || !!m) && inputs.length > 0 && !hasMainMenu,
            prompt: m ? text.slice(Math.max(0, m.index - 80), m.index + 160) : "",
            error: err ? err[0].trim().slice(0, 200) : "",
            inputs: inputs.map(i => `${i.type || "text"}#${i.id || ""}[name=${i.name || ""}][maxlength=${i.maxLength}]`),
            url: location.href
        };
    }, KINNSER_2FA_TEXT);
}
// Ask for the code: the server's code box on the Billing page, or the terminal for a CLI run.
async function requestKinnserTwoFactorCode(info) {
    if (twoFactorCodeProvider) return await twoFactorCodeProvider(info);
    if (process.stdin.isTTY) {
        const rl = require("readline").createInterface({ input: process.stdin, output: process.stdout });
        const answer = await new Promise(res => rl.question("Kinnser authenticator code: ", res));
        rl.close();
        return answer;
    }
    throw new Error("Kinnser asked for an authenticator code but no code entry is available (run from the server UI)");
}
// Type the code into the verification page, tick "remember this device" if offered, and submit.
async function enterKinnserTwoFactorCode(page, code) {
    const how = await page.evaluate((digits) => {
        const visible = (el) => {
            const r = el.getBoundingClientRect();
            const cs = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
        };
        document.querySelectorAll("[data-solt-otp],[data-solt-otp-submit]").forEach(el => {
            el.removeAttribute("data-solt-otp"); el.removeAttribute("data-solt-otp-submit");
        });
        const inputs = Array.from(document.querySelectorAll("input")).filter(i =>
            !/^(hidden|password|checkbox|radio|submit|button|image|file|reset)$/i.test(i.type || "text") &&
            visible(i) && !/user|email|login/i.test(`${i.name || ""} ${i.id || ""}`));
        // One box per digit (e.g. 6 boxes with maxlength 1).
        const boxes = inputs.filter(i => i.maxLength === 1);
        let mode = "";
        if (boxes.length >= 4 && boxes.length >= digits.length) {
            boxes.slice(0, digits.length).forEach((b, k) => b.setAttribute("data-solt-otp", String(k)));
            mode = `split:${boxes.length}`;
        } else {
            const pick = inputs.find(i => i.id === "code" && i.closest("#mfaChallengeForm"))
                || inputs.find(i => (i.autocomplete || "") === "one-time-code")
                || inputs.find(i => /code|otp|token|mfa|2fa|verif|passcode/i.test(`${i.name || ""} ${i.id || ""} ${i.placeholder || ""}`))
                || inputs.find(i => /^(tel|number)$/i.test(i.type || ""))
                || inputs[0];
            if (!pick) return { mode: "", remember: false, submit: false };
            pick.setAttribute("data-solt-otp", "all");
            mode = `input:${pick.id || pick.name || pick.type}`;
        }
        // "Remember this device" / "Trust this browser" checkbox, if present.
        let remember = false;
        const rememberCb = document.getElementById("rememberDevice");
        const checkboxes = rememberCb ? [rememberCb] : Array.from(document.querySelectorAll("input[type=checkbox]"));
        for (const cb of checkboxes) {
            const label = (cb.closest("label") || document.querySelector(`label[for="${cb.id}"]`) || cb.parentElement || {}).textContent || "";
            if (/remember|trust|don.?t ask/i.test(label)) {
                if (!cb.checked) cb.click();
                remember = cb.checked;
                break;
            }
        }
        // Submit / Verify button.
        const verifyBtn = document.getElementById("mfa_verify_btn");
        const btn = (verifyBtn && visible(verifyBtn)) ? verifyBtn : Array.from(document.querySelectorAll("button, input[type=submit], input[type=button], a.btn"))
            .filter(visible)
            .filter(b => !/resend/i.test(`${b.id || ""} ${b.textContent || ""} ${b.value || ""}`))
            .find(b => /verify|submit|continue|sign ?in|log ?in|next|confirm/i.test(`${b.textContent || ""} ${b.value || ""}`));
        if (btn) btn.setAttribute("data-solt-otp-submit", "1");
        return { mode, remember, submit: !!btn };
    }, code);
    if (!how.mode) throw new Error("Kinnser verification page: no code input field found");
    if (how.mode.startsWith("split:")) {
        for (let k = 0; k < code.length; k++) await page.fill(`[data-solt-otp="${k}"]`, code[k]);
    } else {
        await page.fill('[data-solt-otp="all"]', code);
    }
    console.log(`  ✓ Code typed (${how.mode})${how.remember ? ", 'remember this device' ticked" : ""}`);
    if (how.submit) await page.click('[data-solt-otp-submit="1"]');
    else await page.press('[data-solt-otp="all"], [data-solt-otp="0"]', 'Enter');
    console.log(`  ✓ Code submitted`);
    await page.waitForLoadState("domcontentloaded", { timeout: 60000 }).catch(() => { });
    await page.waitForTimeout(3000);
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => { });
    return !!how.remember;
}
// If Kinnser shows a verification-code page, ask for the code and enter it (up to 3 tries).
// No-op when there is no such page.
async function handleKinnserTwoFactor(page) {
    const MAX_TRIES = 3;
    let lastError = "";
    let remembered = false;
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
        const info = await detectKinnserTwoFactor(page).catch(() => ({ present: false }));
        if (!info.present) {
            if (attempt > 1) console.log("✓ Kinnser two-factor verification passed");
            return { codeUsed: attempt > 1, remembered };
        }
        if (attempt > 1) lastError = info.error || "code not accepted";
        console.log(`\n🔐 KINNSER 2FA: verification code requested (try ${attempt}/${MAX_TRIES})`);
        console.log(`  Page: ${info.url}`);
        console.log(`  Prompt: "${info.prompt}"`);
        console.log(`  Inputs: ${info.inputs.join(", ")}`);
        if (lastError) console.log(`  Previous code rejected: ${lastError}`);
        try {
            const shot = path.join(process.cwd(), "downloads", `kinnser-2fa-${Date.now()}.png`);
            await page.screenshot({ path: shot });
            console.log(`  📸 Screenshot: ${shot}`);
        } catch (e) { }
        const raw = await requestKinnserTwoFactorCode({ attempt, prompt: info.prompt, error: lastError, url: info.url });
        const code = String(raw || "").replace(/[\s-]/g, "");
        if (!code) throw new Error("Kinnser verification code was not entered in time — login stopped");
        if (!/^[A-Za-z0-9]{4,20}$/.test(code)) throw new Error("Kinnser verification code must be 4–20 letters/digits (6-digit code or backup code)");
        remembered = await enterKinnserTwoFactorCode(page, code);
    }
    const after = await detectKinnserTwoFactor(page).catch(() => ({ present: false }));
    if (after.present) throw new Error(`Kinnser rejected the verification code ${MAX_TRIES} times${after.error ? ` (${after.error})` : ""} — login stopped`);
    console.log("✓ Kinnser two-factor verification passed");
    return { codeUsed: true, remembered };
}
async function performLogin(page) {
    const username = process.env.KINNSER_USER;
    const password = process.env.KINNSER_PASS;
    if (!username || !password) {
        throw new Error("KINNSER_USER and KINNSER_PASS environment variables must be set");
    }
    console.log("Navigating to Kinnser login page...");
    try {
        await page.goto("https://kinnser.net/login.cfm", {
            waitUntil: "domcontentloaded",
            timeout: 60000 // Increased timeout to 60 seconds
        });
        console.log("✓ Login page loaded");
    }
    catch (error) {
        console.error("Failed to load login page:", error);
        console.log("Retrying with networkidle...");
        await page.goto("https://kinnser.net/login.cfm", {
            waitUntil: "networkidle",
            timeout: 60000
        });
    }
    // Saved session still valid? Kinnser then shows no login form — skip the credential step.
    const hasLoginForm = await page.$('input[name="username"], input#username').catch(() => null);
    if (!hasLoginForm) {
        await page.waitForTimeout(2000);
        const tf0 = await handleKinnserTwoFactor(page);
        if (!page.url().includes("login.cfm")) {
            console.log("✓ Already logged in (saved Kinnser session), current URL:", page.url());
            await saveKinnserSession(page);
            recordKinnserLogin(tf0);
            return tf0;
        }
    }
    console.log("Filling in credentials...");
    try {
        await page.fill('input[name="username"], input#username', username);
        await page.fill('input[name="password"], input#password', password);
        console.log("✓ Credentials filled");
    }
    catch (error) {
        console.error("✗ Failed to fill credentials:", error);
        await page.screenshot({ path: 'debug-login-form-error.png' });
        throw new Error("Could not find username/password fields on login page");
    }
    // Click login and wait for any page to load (might be inbox or main page)
    console.log("Clicking login button...");
    try {
        await page.click('#login_btn');
    }
    catch (error) {
        console.error("✗ Failed to click login button:", error);
        await page.screenshot({ path: 'debug-login-button-error.png' });
        throw new Error("Could not find or click login button");
    }
    // Wait for navigation to complete (could go to inbox or main page)
    console.log("Waiting for login to complete...");
    try {
        await page.waitForLoadState("domcontentloaded", { timeout: 60000 });
    }
    catch (error) {
        console.error("✗ Page did not load after login:", error);
        throw new Error("Login page did not respond within 60 seconds");
    }
    // Wait a bit for any redirects
    await page.waitForTimeout(3000);
    // Two-factor authentication: if Kinnser asks for an authenticator code, get it from the
    // Billing page (or terminal) and enter it. Does nothing when no code is asked for.
    const tf = await handleKinnserTwoFactor(page);
    // Verify login success - should not be on login page
    const currentUrl = page.url();
    if (currentUrl.includes("login.cfm")) {
        console.error("✗ Login failed - still on login page");
        await page.screenshot({ path: 'debug-login-failed.png' });
        // Check for error messages
        const errorMessage = await page.textContent('.error, .alert-danger, [class*="error"]').catch(() => null);
        if (errorMessage) {
            throw new Error(`Login failed: ${errorMessage}`);
        }
        throw new Error("Login failed - check credentials or MFA requirements");
    }
    console.log("✓ Logged in successfully, current URL:", currentUrl);
    await saveKinnserSession(page);
    recordKinnserLogin(tf);
    return tf;
}
// Save cookies (incl. a "remember this device" cookie) for the next run. Best effort.
async function saveKinnserSession(page) {
    if (!kinnserRememberSession()) return;
    try {
        const p = kinnserStatePath();
        await page.context().storageState({ path: p });
        try { fs.chmodSync(p, 0o600); } catch (e) { }
    }
    catch (e) {
        console.log(`⚠  Could not save Kinnser session: ${e.message}`);
    }
}
async function navigateToBillingManager(page) {
    console.log("=== Navigating to Billing Manager ===");
    try {
        await page.waitForSelector('a.menuButton[onclick*="gotoMenu"]', { timeout: 30000 });
    }
    catch (error) {
        console.log("⚠️  Go To menu not found, trying alternative selector...");
        await page.waitForSelector('a.menuButton', { timeout: 10000 });
    }
    // Use JavaScript click to avoid element interception issues
    console.log("Clicking Go To menu...");
    await page.evaluate(() => {
        const button = document.querySelector('a.menuButton[onclick*="gotoMenu"]');
        if (button) {
            button.click();
            return true;
        }
        // Try alternative selector
        const buttons = Array.from(document.querySelectorAll('a.menuButton'));
        const gotoButton = buttons.find(b => { var _a; return (_a = b.textContent) === null || _a === void 0 ? void 0 : _a.includes('Go To'); });
        if (gotoButton) {
            gotoButton.click();
            return true;
        }
        return false;
    });
    // Wait for menu to expand and show items
    await page.waitForTimeout(3000);
    // Wait for Billing Manager to be visible (not just present)
    console.log("Waiting for Billing Manager menu item to be visible...");
    try {
        await page.waitForSelector('a.menuitem:has-text("Billing Manager")', { state: 'visible', timeout: 45000 });
    }
    catch (error) {
        console.log("⚠️  Billing Manager not visible with :has-text, trying alternative...");
        // Take screenshot for debugging
        await page.screenshot({ path: 'debug-menu-timeout.png' });
        console.log("📸 Screenshot saved: debug-menu-timeout.png");
        // Try to find it with JavaScript
        const found = await page.evaluate(() => {
            const items = Array.from(document.querySelectorAll('a.menuitem'));
            const billingManager = items.find(item => { var _a; return (_a = item.textContent) === null || _a === void 0 ? void 0 : _a.includes('Billing Manager'); });
            return billingManager ? true : false;
        });
        if (!found) {
            throw new Error("Billing Manager menu item not found after 45 seconds");
        }
        console.log("✓ Found Billing Manager with JavaScript");
    }
    // Click Billing Manager using JavaScript to avoid interception
    console.log("Clicking Billing Manager...");
    // Set up navigation promise before clicking
    const navigationPromise = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 60000 });
    await page.evaluate(() => {
        const items = Array.from(document.querySelectorAll('a.menuitem'));
        const billingManager = items.find(item => { var _a; return (_a = item.textContent) === null || _a === void 0 ? void 0 : _a.includes('Billing Manager'); });
        if (billingManager)
            billingManager.click();
    });
    // Wait for navigation to complete
    await navigationPromise;
    console.log("✓ Navigation completed, URL:", page.url());
    // Wait for the loading to complete
    console.log("Waiting for Billing Manager page to fully load...");
    await waitForLoadingToComplete(page);
    // Give Angular time to render
    await page.waitForTimeout(3000);
    // Verify the Primary Payer button is now visible
    console.log("Checking for Primary Payer button...");
    // Wait for the button to be visible with a longer timeout
    try {
        await page.waitForSelector('#ManagedCareClaims', { state: 'visible', timeout: 30000 });
        console.log("✓ Primary Payer button is visible");
    }
    catch (error) {
        console.error("✗ Primary Payer button not visible after 30 seconds");
        await page.screenshot({ path: 'debug-no-button.png' });
        // Try to check what's on the page
        const pageTitle = await page.title();
        console.log("Page title:", pageTitle);
        // Check if we're actually on the billing page
        const url = page.url();
        if (!url.includes('/billing')) {
            console.error("✗ Not on billing page. Current URL:", url);
            throw new Error("Failed to navigate to Billing Manager");
        }
        throw new Error("Primary Payer button not found after page load");
    }
    console.log("✓ Billing Manager page fully loaded and ready");
}
async function applyFilters(page) {
    console.log("=== Starting applyFilters ===");
    console.log("Current URL:", page.url());
    // Wait for Primary Payer dropdown button to be visible
    console.log("Waiting for Primary Payer dropdown (#ManagedCareClaims)...");
    try {
        await page.waitForSelector('#ManagedCareClaims', { timeout: 60000 });
        console.log("✓ Found Primary Payer dropdown");
    }
    catch (error) {
        console.error("✗ Could not find Primary Payer dropdown");
        // Take a screenshot for debugging
        await page.screenshot({ path: 'debug-no-dropdown.png' });
        throw error;
    }
    // Click the Primary Payer dropdown button
    console.log("Clicking Primary Payer dropdown...");
    await page.click('#ManagedCareClaims');
    await page.waitForTimeout(1000); // Wait for dropdown to open
    // Wait for dropdown to open and Ready link to be visible
    console.log("Waiting for Ready link in dropdown (#managedCare-ready)...");
    try {
        await page.waitForSelector('#managedCare-ready', { timeout: 20000 });
        console.log("✓ Found Ready link");
    }
    catch (error) {
        console.error("✗ Could not find Ready link");
        await page.screenshot({ path: 'debug-no-ready-link.png' });
        throw error;
    }
    // Click Ready link
    console.log("Clicking Ready link...");
    await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 60000 }),
        page.click('#managedCare-ready')
    ]);
    // Wait for Claims Manager page to load
    console.log("Waiting for Claims Manager page to load...");
    await waitForLoadingToComplete(page);
    // Verify we're on the Ready tab (Claims Manager page)
    const readyUrl = page.url();
    if (!readyUrl.includes('/ready') && !readyUrl.includes('claims-manager')) {
        console.error(`✗ Navigation to Ready tab failed! Current URL: ${readyUrl}`);
        throw new Error("Failed to navigate to Ready tab");
    }
    const pageTitle = await page.textContent('h1, h2, .page-title, [class*="title"]').catch(() => '');
    console.log("✓ Page loaded:", pageTitle);
    console.log("✓ Ready tab URL verified:", readyUrl);
    console.log("=== applyFilters completed ===");
}
async function selectAllInsurances(page, selectedInsurances = null) {
    // Wait for the insurance dropdown to be visible
    console.log("Waiting for insurance dropdown...");
    await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 30000 });
    // Get all available insurance options from dropdown
    const options = await page.$$eval('select[ng-model="insuranceKey"] option', (opts) => opts.map(opt => { var _a; return ({ value: opt.value, text: ((_a = opt.textContent) === null || _a === void 0 ? void 0 : _a.trim()) || '' }); }));
    // Filter out empty options and "All Insurances" option
    const availableInsurances = options.filter(opt => opt.value && opt.value !== '1' && opt.text);
    console.log(`Found ${availableInsurances.length} available insurances in dropdown`);
    if (selectedInsurances && selectedInsurances.length > 0) {
        console.log(`User selected ${selectedInsurances.length} insurance(s)`);
        // Check if all available insurances are selected
        // If user selected all or most insurances, just use "All Insurances" option
        if (selectedInsurances.length >= availableInsurances.length * 0.9) {
            console.log("All or most insurances selected - using 'All Insurances' option");
            await page.selectOption('select[ng-model="insuranceKey"]', '1');
        }
        else {
            // Select specific insurances
            console.log(`Selecting specific insurance(s): ${selectedInsurances.slice(0, 3).join(', ')}${selectedInsurances.length > 3 ? '...' : ''}`);
            // Find matching options for selected insurances (exact match)
            const matchedValues = [];
            for (const insurance of selectedInsurances) {
                const match = availableInsurances.find(opt => opt.text.toLowerCase().trim() === insurance.toLowerCase().trim());
                if (match && match.value) {
                    matchedValues.push(match.value);
                }
                else {
                    console.log(`⚠️  Could not find dropdown option for insurance: ${insurance}`);
                }
            }
            if (matchedValues.length === 0) {
                console.log("⚠️  No matching insurances found, falling back to 'All Insurances'");
                await page.selectOption('select[ng-model="insuranceKey"]', '1');
            }
            else if (matchedValues.length === 1) {
                // Select the single matched insurance
                console.log(`Selecting insurance with value: ${matchedValues[0]}`);
                await page.selectOption('select[ng-model="insuranceKey"]', matchedValues[0]);
            }
            else {
                // Multiple insurances selected - Kinnser dropdown may not support multi-select
                // Use "All Insurances" and filter in processing logic
                console.log(`Multiple insurances selected (${matchedValues.length}) - using 'All Insurances' and will filter during processing`);
                await page.selectOption('select[ng-model="insuranceKey"]', '1');
            }
        }
    }
    else {
        // No specific selection - Select "All Insurances" (value="1")
        console.log("No specific insurances selected - using 'All Insurances'");
        await page.selectOption('select[ng-model="insuranceKey"]', '1');
    }
    // Wait for loading to complete after selection
    console.log("Waiting for records to load...");
    await waitForLoadingToComplete(page);
    // ADDITIONAL: Wait for Angular to render the data
    console.log("Waiting for Angular to render table data...");
    await page.waitForTimeout(5000); // Give Angular more time to render
    // Wait for table rows with actual data OR "no records" message
    console.log("Waiting for Angular to render table data...");
    try {
        await page.waitForFunction(() => {
            // Check for "no records" message
            const bodyText = document.body.textContent || '';
            if (bodyText.includes('There are currently no records to display') ||
                bodyText.includes('No records found')) {
                console.log('No records message found');
                return true;
            }
            // Check for table with data
            const tables = Array.from(document.querySelectorAll('table'));
            for (let i = 0; i < tables.length; i++) {
                const tbody = tables[i].querySelector('tbody');
                if (tbody) {
                    const rows = tbody.querySelectorAll('tr');
                    if (rows.length > 0) {
                        // Check if first row has a checkbox
                        const firstRow = rows[0];
                        const checkbox = firstRow.querySelector('input[type="checkbox"]');
                        if (checkbox) {
                            console.log('Found table with checkbox in first row');
                            return true;
                        }
                    }
                }
            }
            return false;
        }, { timeout: 30000 });
    }
    catch (error) {
        console.log("⚠️  Timeout waiting for table - checking if there are no records...");
        const noRecords = await page.evaluate(() => {
            const bodyText = document.body.textContent || '';
            return bodyText.includes('There are currently no records to display') ||
                bodyText.includes('No records found');
        });
        if (noRecords) {
            console.log("✓ Confirmed: No records to display");
        }
        else {
            console.log("⚠️  Table structure might be different than expected");
            throw error;
        }
    }
    console.log("Insurance selection completed successfully");
}
async function waitForResultsTable(page) {
    console.log("Waiting for results table with data...");
    // Wait for table to exist
    await page.waitForSelector('table', { timeout: 30000 });
    // Wait for loading spinner to disappear
    console.log("Waiting for loading spinner to disappear...");
    await waitForLoadingToComplete(page);
    // Give Angular MORE time to render after loading completes
    console.log("Waiting for Angular to render table data...");
    await page.waitForTimeout(8000);
    // Additional wait for data to populate
    console.log("Waiting for data to populate...");
    await page.waitForTimeout(5000);
    // Take screenshot for debugging
    await page.screenshot({ path: 'debug-table-check.png' });
    console.log("📸 Screenshot saved: debug-table-check.png");
    // Check if there's a "no records" message
    const noRecordsMessage = await page.evaluate(() => {
        const bodyText = document.body.textContent || '';
        return bodyText.includes('There are currently no records to display') ||
            bodyText.includes('No records found') ||
            bodyText.includes('no records to display');
    });
    if (noRecordsMessage) {
        console.log("⚠️ No records found in tab - will skip to next tab");
        return false; // Return false to indicate no records
    }
    // Check if table has data rows - look for tbody tr specifically
    const hasData = await page.evaluate(() => {
        var _a;
        const tables = Array.from(document.querySelectorAll("table"));
        console.log(`Found ${tables.length} tables`);
        for (let i = 0; i < tables.length; i++) {
            const t = tables[i];
            const tbodyRows = t.querySelectorAll("tbody tr");
            console.log(`Table ${i}: ${tbodyRows.length} tbody rows`);
            if (tbodyRows.length > 0) {
                // Check if first row has cells with content
                const firstRow = tbodyRows[0];
                const cells = firstRow.querySelectorAll('td');
                console.log(`First row has ${cells.length} cells`);
                if (cells.length > 0) {
                    // Check if at least one cell has text content
                    for (let j = 0; j < cells.length; j++) {
                        const cell = cells[j];
                        const text = ((_a = cell.textContent) === null || _a === void 0 ? void 0 : _a.trim()) || '';
                        if (text.length > 0) {
                            console.log(`Found data in cell ${j}: "${text.substring(0, 50)}"`);
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    });
    if (hasData) {
        console.log("✓ Results table with data is ready");
        return true;
    }
    else {
        console.log("⚠️ No records found in tab - will skip to next tab");
        return false;
    }
}
async function processAllPagesAndSelectValid(page, insuranceHelper) {
    console.log("\n=== PROCESSING ALL PAGES ===");
    let allSelectedRecords = [];
    let totalSelectedCount = 0;
    let currentPage = 1;
    while (true) {
        console.log(`\n--- Processing Page ${currentPage} ---`);
        // Process records on current page
        const { selectedCount, selectedRecords } = await processRecordsAndSelectValid(page, insuranceHelper);
        totalSelectedCount += selectedCount;
        allSelectedRecords.push(...selectedRecords);
        console.log(`✓ Page ${currentPage}: ${selectedCount} records selected`);
        // Check if there's a next page
        console.log("Checking for next page button...");
        const nextButtonInfo = await page.evaluate(() => {
            var _a;
            const nextButton = document.querySelector('#nextGridPage');
            if (!nextButton) {
                return { exists: false, disabled: null, visible: null };
            }
            const style = window.getComputedStyle(nextButton);
            return {
                exists: true,
                disabled: nextButton.disabled,
                visible: style.display !== 'none' && style.visibility !== 'hidden',
                text: (_a = nextButton.textContent) === null || _a === void 0 ? void 0 : _a.trim()
            };
        });
        console.log(`Next button info:`, nextButtonInfo);
        if (!nextButtonInfo.exists) {
            console.log(`✓ No next page button found - single page only`);
            break;
        }
        if (nextButtonInfo.disabled) {
            console.log(`✓ Next page button is disabled - reached last page (page ${currentPage})`);
            break;
        }
        if (!nextButtonInfo.visible) {
            console.log(`✓ Next page button is hidden - reached last page (page ${currentPage})`);
            break;
        }
        // Click next page
        console.log(`➡️  Navigating to page ${currentPage + 1}...`);
        try {
            await page.click('#nextGridPage');
            console.log(`✓ Clicked next page button`);
        }
        catch (error) {
            console.log(`⚠️  Failed to click next page button:`, error);
            break;
        }
        // Wait for page to load
        console.log("Waiting for next page to load...");
        await page.waitForTimeout(3000);
        // Wait for table to update
        console.log("Waiting for table to update...");
        try {
            await page.waitForFunction(() => {
                const tables = Array.from(document.querySelectorAll('table'));
                for (let i = 0; i < tables.length; i++) {
                    const tbody = tables[i].querySelector('tbody');
                    if (tbody) {
                        const rows = tbody.querySelectorAll('tr');
                        if (rows.length > 0) {
                            const firstRow = rows[0];
                            const checkbox = firstRow.querySelector('input[type="checkbox"]');
                            if (checkbox) {
                                return true;
                            }
                        }
                    }
                }
                return false;
            }, { timeout: 30000 });
            console.log("✓ Table updated with new records");
        }
        catch (error) {
            console.log("⚠️  Timeout waiting for table to update");
            break;
        }
        currentPage++;
        // Safety limit to prevent infinite loops
        if (currentPage > 50) {
            console.log('⚠️  Reached safety limit of 50 pages');
            break;
        }
    }
    console.log(`\n=== ALL PAGES PROCESSED ===`);
    console.log(`Total pages: ${currentPage}`);
    console.log(`Total records selected: ${totalSelectedCount}`);
    return { selectedCount: totalSelectedCount, selectedRecords: allSelectedRecords };
}
// NEW FUNCTION: Process records one by one - select valid record, click create, repeat
async function processRecordsOneByOne(page, insuranceHelper, selectedInsurances = null) {
    console.log("\n=== PROCESSING RECORDS ONE BY ONE ===");
    console.log("Flow: Find valid record → Select → Scroll → Click Create → Check for errors → Repeat (stays on Ready tab)");
    let allSelectedRecords = [];
    let failedRecords = [];
    let failedRecordIds = new Set(); // Track failed record IDs to skip them
    let processedRecordIds = new Set(); // Track successfully-created record IDs to skip them (prevents the same record being selected/created/logged more than once if its row lingers in the Ready table)
    let totalProcessed = 0;
    let totalFailed = 0;
    let maxIterations = 500; // Safety limit
    let iteration = 0;
    while (iteration < maxIterations) {
        iteration++;
        console.log(`\n--- Iteration ${iteration} ---`);
        // Wait for page to be ready
        await page.waitForTimeout(2000);
        // Wait for loading to complete
        await waitForLoadingToComplete(page);
        // Get all records on current page and identify the FIRST valid one (excluding failed ones)
        const validRecords = await identifyValidRecordsOnPage(page, insuranceHelper, selectedInsurances);
        // Filter out records that have already failed OR already been successfully processed.
        // A created record normally disappears from the Ready table, but if its row lingers
        // (Angular re-render lag, or the "no message -> assume success" path), it would otherwise
        // be picked again and selected/created/logged a second time. Tracking processed ids
        // prevents duplicate claim creation and duplicate audit rows.
        const availableRecords = validRecords.filter(r => !failedRecordIds.has(r.id) && !processedRecordIds.has(r.id));
        if (availableRecords.length === 0) {
            console.log(`✓ No more valid records found - completed`);
            break;
        }
        // Process ONLY the first available valid record
        const record = availableRecords[0];
        const _vc = record.allColumns || [];
        console.log(`\n[Record ${totalProcessed + totalFailed + 1}] Processing: ${record.insurance} | VALIDATED → Patient="${_vc[2] || '?'}" MRN=${_vc[3] || '?'} Period="${_vc[7] || '?'}" Auth="${record.authorization}" checkbox=${record.id}`);
        try {
            // DIAGNOSTIC (logging ONLY — does NOT change behavior):
            // Re-read the LIVE row that owns this checkbox id, immediately before
            // selecting it, and compare against the validated values. If the live
            // MRN/period differs (row/id reuse "swap") or the live authorization now
            // reads pending/invalid, log it loudly so the question "was a pending/wrong
            // record processed?" has a definitive answer in the logs. No record is
            // skipped or blocked here — selection proceeds exactly as before.
            const live = await page.evaluate((checkboxId) => {
                const cb = document.getElementById(checkboxId);
                if (!cb) return { found: false };
                const tr = cb.closest('tr');
                if (!tr) return { found: true, noRow: true };
                const cells = Array.from(tr.querySelectorAll('td')).map(td => {
                    const d = td.querySelector('div.ng-binding');
                    return (d ? d.textContent : td.innerText || '').replace(/\s+/g, ' ').trim();
                });
                return { found: true, patient: cells[2] || '', mrn: cells[3] || '', period: cells[7] || '', auth: cells[10] || '', checked: cb.checked };
            }, record.id).catch(() => ({ found: false }));

            if (!live.found) {
                console.log(`  ⚠️  DIAGNOSTIC: checkbox ${record.id} not found in live DOM at selection time (row may have re-rendered)`);
            } else {
                console.log(`  🔎 LIVE row for checkbox=${record.id} → Patient="${live.patient}" MRN=${live.mrn} Period="${live.period}" Auth="${live.auth}"`);
                const mrnMismatch = live.mrn && _vc[3] && live.mrn !== _vc[3];
                const periodMismatch = live.period && _vc[7] && live.period !== _vc[7];
                if (mrnMismatch || periodMismatch) {
                    console.log(`  🚨 SWAP DETECTED (logging only): validated (MRN=${_vc[3]}, Period="${_vc[7]}", Auth="${record.authorization}") != live (MRN=${live.mrn}, Period="${live.period}", Auth="${live.auth}") — this is the record that WILL be created`);
                }
                if (live.auth && !insuranceHelper.isValidAuthorization(live.auth)) {
                    console.log(`  🚨 LIVE AUTH NOW PENDING/INVALID (logging only): "${live.auth}" for checkbox=${record.id} at click time — this record WILL still be created (behavior unchanged)`);
                }
            }

            // Select this record
            await page.evaluate((checkboxId) => {
                const checkbox = document.getElementById(checkboxId);
                if (checkbox && !checkbox.checked) {
                    checkbox.click();
                }
            }, record.id);
            console.log(`  ✓ Selected checkbox (id=${record.id}, MRN=${_vc[3] || '?'}, Period="${_vc[7] || '?'}")`);
            await page.waitForTimeout(500);
            // Scroll to Create button
            console.log(`  ⟳ Scrolling to Create button...`);
            await page.evaluate(() => {
                const createButton = document.querySelector('button[ng-click*="createClaims"]');
                if (createButton) {
                    createButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
            });
            await page.waitForTimeout(1000);
            // Click Create button for this record (WITHOUT navigating away)
            console.log(`  ⟳ Clicking Create button...`);
            await page.evaluate(() => {
                const button = document.querySelector('button#claimsCreation');
                if (button) {
                    button.click();
                }
            });
            console.log(`  ✓ Create button clicked`);
            // Wait for claim creation animation to complete
            console.log(`  ⏳ Waiting for claim creation...`);
            await page.waitForTimeout(3000);
            // Wait for loading spinner
            await waitForLoadingToComplete(page);
            // Additional wait for success/error message to appear
            await page.waitForTimeout(2000);
            // Check for success or error message in the alert div
            const resultMessage = await page.evaluate(() => {
                var _a, _b;
                // Look for the alert div with id="alert"
                const alertDiv = document.querySelector('div#alert');
                if (alertDiv) {
                    // Check if it's a success or error alert
                    const isSuccess = alertDiv.classList.contains('alert-success');
                    const isError = alertDiv.classList.contains('alert-danger') || alertDiv.classList.contains('alert-error');
                    // Get the message from the span with ng-bind-html-unsafe
                    const messageSpan = alertDiv.querySelector('span[ng-bind-html-unsafe="alert.message"]');
                    const message = ((_a = messageSpan === null || messageSpan === void 0 ? void 0 : messageSpan.textContent) === null || _a === void 0 ? void 0 : _a.trim()) || '';
                    if (message) {
                        if (isSuccess || message.includes('Claim(s) have been created successfully')) {
                            return { success: true, message };
                        }
                        else if (isError || message.includes('Some of the claims were not created successfully')) {
                            return { success: false, message };
                        }
                    }
                }
                // Fallback: check for messages in other elements
                const elements = Array.from(document.querySelectorAll('span.ng-binding, div.alert'));
                for (const element of elements) {
                    const text = ((_b = element.textContent) === null || _b === void 0 ? void 0 : _b.trim()) || '';
                    if (text.includes('Claim(s) have been created successfully')) {
                        return { success: true, message: text };
                    }
                    if (text.includes('Some of the claims were not created successfully')) {
                        return { success: false, message: text };
                    }
                }
                return null;
            });
            if (resultMessage) {
                if (resultMessage.success) {
                    // Record SUCCEEDED
                    console.log(`  ✅ SUCCESS: ${resultMessage.message}`);
                    // DIAGNOSTIC (logging only): tie the created claim to the exact record.
                    console.log(`  🧾 CREATED claim for → Patient="${_vc[2] || '?'}" MRN=${_vc[3] || '?'} Period="${_vc[7] || '?'}" Auth="${record.authorization}" checkbox=${record.id}`);
                    processedRecordIds.add(record.id);
                    allSelectedRecords.push(record);
                    totalProcessed++;
                    console.log(`  ✓ Processed successfully (Total: ${totalProcessed})`);
                }
                else {
                    // Record FAILED - mark it and skip
                    console.log(`  ❌ FAILED: ${resultMessage.message}`);
                    console.log(`  ⊘ Marking record as failed and skipping to next record`);
                    failedRecordIds.add(record.id);
                    failedRecords.push({
                        ...record,
                        failureReason: resultMessage.message
                    });
                    totalFailed++;
                    // Uncheck the failed record so it doesn't stay selected
                    await page.evaluate((checkboxId) => {
                        const checkbox = document.getElementById(checkboxId);
                        if (checkbox && checkbox.checked) {
                            checkbox.click();
                        }
                    }, record.id);
                    console.log(`  ✓ Unchecked failed record`);
                }
            }
            else {
                // No message found - assume success (record should have disappeared)
                console.log(`  ⚠️  No success/error message found - assuming success`);
                console.log(`  🧾 CREATED (assumed) claim for → Patient="${_vc[2] || '?'}" MRN=${_vc[3] || '?'} Period="${_vc[7] || '?'}" Auth="${record.authorization}" checkbox=${record.id}`);
                processedRecordIds.add(record.id);
                allSelectedRecords.push(record);
                totalProcessed++;
                console.log(`  ✓ Processed (Total: ${totalProcessed})`);
            }
            // Check if stop was requested
            if (isStopRequested()) {
                console.log(`\n⚠️  ═══════════════════════════════════════════════════════`);
                console.log(`⚠️  STOP REQUESTED BY USER`);
                console.log(`⚠️  ═══════════════════════════════════════════════════════`);
                console.log(`✓ Current record completed successfully`);
                console.log(`✓ Stopping gracefully...`);
                console.log(`✓ Records processed: ${totalProcessed}`);
                console.log(`✓ Records failed: ${totalFailed}`);
                console.log(`⚠️  ═══════════════════════════════════════════════════════\n`);
                break; // Exit the while loop
            }
        }
        catch (error) {
            console.error(`  ✗ Error processing record:`, error);
            // Mark as failed to avoid retrying
            failedRecordIds.add(record.id);
            failedRecords.push({
                ...record,
                failureReason: `Exception: ${error}`
            });
            totalFailed++;
            // Check if stop was requested even after error
            if (isStopRequested()) {
                console.log(`\n⚠️  STOP REQUESTED BY USER - Stopping after error...`);
                break;
            }
        }
    }
    if (iteration >= maxIterations) {
        console.log(`⚠️  Reached safety limit of ${maxIterations} iterations`);
    }
    console.log(`\n=== COMPLETED ===`);
    console.log(`Total records processed successfully: ${totalProcessed}`);
    console.log(`Total records failed: ${totalFailed}`);
    if (failedRecords.length > 0) {
        console.log(`\n=== FAILED RECORDS ===`);
        failedRecords.forEach((record, index) => {
            console.log(`${index + 1}. ${record.insurance} - ${record.failureReason}`);
        });
    }
    return { selectedCount: totalProcessed, selectedRecords: allSelectedRecords, failedRecords };
}
// Helper function to identify valid records without selecting them
async function identifyValidRecordsOnPage(page, insuranceHelper, selectedInsurances = null) {
    const records = await page.evaluate(() => {
        const tables = Array.from(document.querySelectorAll('table'));
        for (const table of tables) {
            const tbody = table.querySelector('tbody');
            if (!tbody)
                continue;
            const rows = tbody.querySelectorAll('tr');
            if (rows.length === 0)
                continue;
            const headerCells = Array.from(table.querySelectorAll('thead th'));
            const headers = headerCells.map(cell => {
                var _a, _b, _c;
                const link = cell.querySelector('a');
                const span = cell.querySelector('span');
                return (((_a = link === null || link === void 0 ? void 0 : link.textContent) === null || _a === void 0 ? void 0 : _a.trim()) || ((_b = span === null || span === void 0 ? void 0 : span.textContent) === null || _b === void 0 ? void 0 : _b.trim()) || ((_c = cell.textContent) === null || _c === void 0 ? void 0 : _c.trim()) || '').toLowerCase();
            });
            const insuranceIndex = headers.findIndex(h => h.includes('insurance'));
            const authIndex = headers.findIndex(h => h.includes('authorization'));
            if (insuranceIndex === -1)
                continue;
            const extractedRecords = [];
            rows.forEach((row) => {
                var _a, _b, _c, _d, _e, _f;
                const cells = row.querySelectorAll('td');
                if (cells.length < 5)
                    return;
                const checkbox = row.querySelector('input[type="checkbox"]');
                if (!checkbox || !checkbox.id)
                    return;
                let insurance = '';
                if (insuranceIndex < cells.length) {
                    const cell = cells[insuranceIndex];
                    const ngBindingDiv = cell.querySelector('div.ng-binding');
                    insurance = ((_a = ngBindingDiv === null || ngBindingDiv === void 0 ? void 0 : ngBindingDiv.textContent) === null || _a === void 0 ? void 0 : _a.trim()) ||
                        ((_c = (_b = cell.querySelector('a')) === null || _b === void 0 ? void 0 : _b.textContent) === null || _c === void 0 ? void 0 : _c.trim()) ||
                        ((_d = cell.innerText) === null || _d === void 0 ? void 0 : _d.trim()) || '';
                }
                let authorization = '';
                if (authIndex >= 0 && authIndex < cells.length) {
                    const cell = cells[authIndex];
                    const ngBindingDiv = cell.querySelector('div.ng-binding');
                    authorization = ((_e = ngBindingDiv === null || ngBindingDiv === void 0 ? void 0 : ngBindingDiv.textContent) === null || _e === void 0 ? void 0 : _e.trim()) ||
                        ((_f = cell.innerText) === null || _f === void 0 ? void 0 : _f.trim()) || '';
                }
                const allColumns = Array.from(cells).map(cell => {
                    var _a, _b;
                    const ngBindingDiv = cell.querySelector('div.ng-binding');
                    return ((_a = ngBindingDiv === null || ngBindingDiv === void 0 ? void 0 : ngBindingDiv.textContent) === null || _a === void 0 ? void 0 : _a.trim()) || ((_b = cell.innerText) === null || _b === void 0 ? void 0 : _b.trim()) || '';
                });
                extractedRecords.push({
                    id: checkbox.id,
                    insurance,
                    authorization,
                    allColumns
                });
            });
            if (extractedRecords.length > 0)
                return extractedRecords;
        }
        return [];
    });
    // Filter for valid records
    const validRecords = [];
    const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd HH:mm:ss');
    console.log(`\n  Filtering ${records.length} records based on insurance criteria...`);
    for (const record of records) {
        if (!record.insurance) {
            console.log(`  ⊘ Skipped: No insurance name`);
            continue;
        }
        // If user selected specific insurances, ONLY process those
        if (selectedInsurances && selectedInsurances.length > 0) {
            const normalizedSelected = selectedInsurances.map(s => s.toLowerCase().trim());
            const recordInsLower = record.insurance.toLowerCase().trim();
            if (!normalizedSelected.includes(recordInsLower)) {
                // Not in user's selection - skip silently (don't log each one to reduce noise)
                continue;
            }
        }
        // Check if insurance should be processed (has "no changes" or "paper" remark)
        const shouldProcess = insuranceHelper.shouldProcessInsurance(record.insurance);
        if (!shouldProcess) {
            console.log(`  ⊘ Skipped: ${record.insurance} (not in approved list)`);
            continue;
        }
        // Check authorization validity.
        // AUDIT REQUIREMENT: a record whose authorization is "pending" (or dummy/non-billing/
        // denied/no auth) must NEVER be selected or have Create clicked.
        if (record.authorization && !insuranceHelper.isValidAuthorization(record.authorization)) {
            // DIAGNOSTIC (logging only): include MRN + period so a skipped pending
            // claim can be proven skipped by MRN/period, not just insurance name.
            const _c = record.allColumns || [];
            console.log(`  ❌ Skipped: ${record.insurance} - Invalid auth: "${record.authorization}" | Patient="${_c[2] || '?'}" | MRN=${_c[3] || '?'} | Period="${_c[7] || '?'}" | checkbox=${record.id}`);
            continue;
        }
        // Fallback discard scan: if the Authorization cell came through blank (column not
        // located, or value rendered in an element the extractor missed), a pending/dummy/
        // denied/non-billing/no-auth value anywhere else in the row must still block the
        // record. This only runs when the extracted auth is empty, so valid auth codes and
        // legitimate T-code auths are never affected.
        if (!record.authorization || record.authorization.trim() === '') {
            const discardHit = (record.allColumns || []).find(col => insuranceHelper.shouldDiscardAuthorization(col));
            if (discardHit) {
                console.log(`  ❌ Skipped: ${record.insurance} - Pending/invalid authorization "${discardHit}" found in row (auth cell was blank) - NOT selected, NOT created`);
                continue;
            }
        }
        // DIAGNOSTIC (logging only): capture MRN + billing period + auth + checkbox id
        // together so a later selection can be cross-checked for a row/auth swap.
        const _cols = record.allColumns || [];
        const _patient = _cols[2] || '?';
        const _mrn = _cols[3] || '?';
        const _period = _cols[7] || '?';
        console.log(`  ✓ Valid: ${record.insurance} | Patient="${_patient}" | MRN=${_mrn} | Period="${_period}" | Auth="${record.authorization}" | checkbox=${record.id}`);
        validRecords.push({
            id: record.id,
            insurance: record.insurance,
            authorization: record.authorization,
            timestamp: timestamp,
            allColumns: record.allColumns
        });
    }
    console.log(`  Result: ${validRecords.length} valid records out of ${records.length} total`);
    return validRecords;
}
async function processRecordsAndSelectValid(page, insuranceHelper) {
    console.log("\n=== PROCESSING RECORDS ===");
    // DIAGNOSTIC: Dump table HTML structure
    const tableDebug = await page.evaluate(() => {
        const tables = Array.from(document.querySelectorAll('table'));
        return {
            tableCount: tables.length,
            tableInfo: tables.map((t, idx) => {
                const rows = t.querySelectorAll('tr');
                const firstRow = rows[0];
                const secondRow = rows[1];
                return {
                    index: idx,
                    rowCount: rows.length,
                    firstRowHTML: firstRow ? firstRow.outerHTML.substring(0, 500) : 'none',
                    secondRowHTML: secondRow ? secondRow.outerHTML.substring(0, 500) : 'none',
                    hasCheckboxes: t.querySelectorAll('input[type="checkbox"]').length
                };
            })
        };
    });
    console.log("\n=== TABLE DIAGNOSTIC ===");
    console.log(`Found ${tableDebug.tableCount} tables`);
    tableDebug.tableInfo.forEach(info => {
        console.log(`\nTable ${info.index}:`);
        console.log(`  Rows: ${info.rowCount}`);
        console.log(`  Checkboxes: ${info.hasCheckboxes}`);
    });
    // First, identify which columns contain Insurance and Authorization
    const columnIndices = await page.evaluate(() => {
        const table = document.querySelector('table');
        if (!table)
            return null;
        const headerRow = table.querySelector('tr');
        if (!headerRow)
            return null;
        const headers = Array.from(headerRow.querySelectorAll('th, td')).map(h => { var _a; return ((_a = h.textContent) === null || _a === void 0 ? void 0 : _a.trim().toLowerCase()) || ''; });
        const insuranceIndex = headers.findIndex(h => h.includes('insurance') || h.includes('payer'));
        const authorizationIndex = headers.findIndex(h => h.includes('authorization') || h.includes('auth'));
        return { insuranceIndex, authorizationIndex, headers };
    });
    if (!columnIndices) {
        throw new Error("Could not find table headers");
    }
    console.log(`\nColumn mapping:`);
    console.log(`  Headers: ${columnIndices.headers.join(', ')}`);
    console.log(`  Insurance column index: ${columnIndices.insuranceIndex}`);
    console.log(`  Authorization column index: ${columnIndices.authorizationIndex}`);
    // Get all rows with their data
    const records = await page.evaluate(({ insuranceIdx, authIdx }) => {
        const rows = [];
        // Find the table
        const tables = Array.from(document.querySelectorAll('table'));
        console.log(`Found ${tables.length} tables`);
        // Find the table with the most rows (likely the data table)
        let table = null;
        let maxRows = 0;
        for (let i = 0; i < tables.length; i++) {
            const t = tables[i];
            const rowCount = t.querySelectorAll('tr').length;
            console.log(`Table ${i}: ${rowCount} rows`);
            if (rowCount > maxRows) {
                maxRows = rowCount;
                table = t;
            }
        }
        if (!table) {
            console.log('No table found');
            return rows;
        }
        console.log(`Using table with ${maxRows} rows`);
        // Try to find tbody, but if not present, use the table directly
        const tbody = table.querySelector('tbody');
        const tableRows = tbody
            ? Array.from(tbody.querySelectorAll('tr'))
            : Array.from(table.querySelectorAll('tr')).slice(1); // Skip header if no tbody
        console.log(`Found ${tableRows.length} data rows`);
        for (let rowIndex = 0; rowIndex < tableRows.length; rowIndex++) {
            const row = tableRows[rowIndex];
            // Find checkbox in this row
            const checkbox = row.querySelector('input[type="checkbox"]');
            if (checkbox) {
                const checkboxId = checkbox.id || checkbox.name || `row_${rowIndex}`;
                console.log(`Row ${rowIndex}: Found checkbox with ID: ${checkboxId}`);
                // Get all cells in this row
                const cells = Array.from(row.querySelectorAll('td'));
                console.log(`  Row has ${cells.length} cells`);
                // Extract text from cells - use innerText for Angular nested divs
                const allColumns = [];
                for (let idx = 0; idx < cells.length; idx++) {
                    const td = cells[idx];
                    // Try innerText first (better for Angular), fallback to textContent
                    const text = (td.innerText || td.textContent || '').trim();
                    allColumns.push(text);
                    if (text && idx <= 15) { // Log first 15 columns
                        const preview = text.length > 50 ? text.substring(0, 50) + '...' : text;
                        console.log(`    Cell ${idx}: "${preview}"`);
                    }
                }
                // Extract insurance and authorization
                let insurance = '';
                let authorization = '';
                if (insuranceIdx >= 0 && insuranceIdx < cells.length) {
                    const cell = cells[insuranceIdx];
                    insurance = (cell.innerText || cell.textContent || '').trim();
                }
                if (authIdx >= 0 && authIdx < cells.length) {
                    const cell = cells[authIdx];
                    authorization = (cell.innerText || cell.textContent || '').trim();
                }
                console.log(`  Insurance (col ${insuranceIdx}): "${insurance}"`);
                console.log(`  Authorization (col ${authIdx}): "${authorization}"`);
                if (checkboxId) {
                    rows.push({
                        id: checkboxId,
                        insurance: insurance,
                        authorization: authorization,
                        allColumns: allColumns
                    });
                }
            }
            else {
                console.log(`Row ${rowIndex}: No checkbox found`);
            }
        }
        console.log(`Extracted ${rows.length} records with checkboxes`);
        return rows;
    }, {
        insuranceIdx: columnIndices.insuranceIndex,
        authIdx: columnIndices.authorizationIndex
    });
    console.log(`\nFound ${records.length} total records`);
    if (records.length === 0) {
        console.log("⚠️  WARNING: No records found in table!");
        console.log("   This could mean:");
        console.log("   - The table is empty");
        console.log("   - The page didn't load correctly");
        console.log("   - The table structure is different than expected");
        // Take screenshot for debugging
        await page.screenshot({ path: `debug-no-records-${Date.now()}.png` });
        return { selectedCount: 0, selectedRecords: [] };
    }
    // Take screenshot of the records table
    await page.screenshot({ path: `debug-records-table-${Date.now()}.png` });
    console.log("\n=== VALIDATION REPORT ===");
    console.log("First 3 records for debugging:");
    records.slice(0, 3).forEach((r, i) => {
        console.log(`\nRecord ${i + 1}:`);
        console.log(`  ID: ${r.id}`);
        console.log(`  Insurance: "${r.insurance}"`);
        console.log(`  Authorization: "${r.authorization}"`);
        console.log(`  All columns: ${r.allColumns.join(' | ')}`);
    });
    console.log("\n=== PROCESSING ALL RECORDS ===");
    // First pass: analyze all records without taking action
    const toSelect = [];
    const toSkip = [];
    for (const record of records) {
        let shouldSelect = true;
        let skipReason = '';
        console.log(`\n--- Record ID: ${record.id} ---`);
        console.log(`Insurance: "${record.insurance}"`);
        console.log(`Authorization: "${record.authorization}"`);
        // Check authorization
        if (insuranceHelper.shouldDiscardAuthorization(record.authorization)) {
            shouldSelect = false;
            skipReason = `Authorization is "${record.authorization}" (pending/dummy/non-billing)`;
            console.log(`❌ ${skipReason}`);
        }
        else if (!insuranceHelper.isValidAuthorization(record.authorization)) {
            shouldSelect = false;
            skipReason = `Invalid authorization format`;
            console.log(`❌ ${skipReason}`);
        }
        else if (!insuranceHelper.shouldProcessInsurance(record.insurance)) {
            shouldSelect = false;
            skipReason = `Insurance "${record.insurance}" not in approved list`;
            console.log(`❌ ${skipReason}`);
        }
        else {
            console.log(`✅ Insurance "${record.insurance}" IS in approved list - will be selected`);
        }
        if (shouldSelect) {
            toSelect.push({
                id: record.id,
                insurance: record.insurance,
                auth: record.authorization,
                allColumns: record.allColumns
            });
            console.log(`✅ WILL SELECT`);
        }
        else {
            toSkip.push({ id: record.id, reason: skipReason, insurance: record.insurance, auth: record.authorization });
        }
    }
    console.log(`\n--- Summary ---`);
    console.log(`Records to SELECT: ${toSelect.length}`);
    console.log(`Records to SKIP: ${toSkip.length}`);
    console.log(`\n=== TAKING ACTION ===`);
    // Second pass: actually click the checkboxes
    let selectedCount = 0;
    const selectedRecords = [];
    const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd HH:mm:ss');
    for (const record of toSelect) {
        try {
            // For IDs that start with numbers, use attribute selector instead of # selector
            const selector = /^\d/.test(record.id)
                ? `input[type="checkbox"][id="${record.id}"]`
                : `#${record.id}`;
            await page.click(selector);
            selectedCount++;
            selectedRecords.push({
                id: record.id,
                insurance: record.insurance,
                authorization: record.auth,
                timestamp: timestamp,
                allColumns: record.allColumns
            });
            console.log(`✓ Checked: ${record.id}`);
        }
        catch (error) {
            console.error(`✗ Failed to check ${record.id}:`, error);
        }
    }
    console.log(`\n=== FINAL RESULT ===`);
    console.log(`Successfully selected ${selectedCount} out of ${toSelect.length} intended records`);
    console.log(`Total records processed: ${records.length}`);
    return { selectedCount, selectedRecords };
}
async function clickCreateButton(page) {
    console.log("\n=== Clicking Create Button ===");
    try {
        // Wait for the Create button to be present
        await page.waitForSelector('button#claimsCreation', { timeout: 10000 });
        console.log("✓ Create button found");
        // Check if button is disabled
        const isDisabled = await page.$eval('button#claimsCreation', (btn) => {
            return btn.disabled;
        });
        if (isDisabled) {
            console.log("⚠️  Create button is disabled - this may mean no records are selected or there's a validation issue");
            console.log("   Attempting to click anyway in case Angular enables it...");
        }
        // Click the button using Angular's ng-click
        await page.evaluate(() => {
            const button = document.querySelector('button#claimsCreation');
            if (button) {
                // Try to trigger Angular's ng-click
                button.click();
            }
        });
        console.log("✓ Create button clicked");
        // Wait for any confirmation dialog or processing
        await page.waitForTimeout(5000);
        // Check for success message or confirmation
        const pageContent = await page.content();
        if (pageContent.includes('success') || pageContent.includes('created')) {
            console.log("✓ Claims creation appears successful");
        }
        else {
            console.log("⚠️  No clear success message detected - proceeding to Pending Approval");
        }
        // Navigate to Pending Approval page
        console.log("\n=== Navigating to Pending Approval ===");
        await page.waitForSelector('#pendingClaimsApproval', { timeout: 10000 });
        console.log("✓ Pending Approval link found");
        await page.click('#pendingClaimsApproval');
        console.log("✓ Clicked Pending Approval link");
        // Wait for the page to load
        await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
        await page.waitForTimeout(3000);
        console.log("✓ Pending Approval page loaded");
        console.log("Current URL:", page.url());
    }
    catch (error) {
        console.error("✗ Error in Create button workflow:", error);
        console.log("   Current URL:", page.url());
        throw error;
    }
}
async function processPendingApproval(page, insuranceHelper, selectedInsurances = null, readyTabRecords = [], officeInfo = {}) {
    console.log("\n=== PROCESSING PENDING APPROVAL ===");
    // Check if stop was requested before starting
    if (isStopRequested()) {
        console.log(`⚠️  STOP REQUESTED - Skipping Pending Approval tab`);
        return { files: [], changedTo327: [], snFailures: [], manualReview: [], failedTo327: [] };
    }
    // Declared at function scope so the catch block's return can reference them
    // even if an error is thrown mid-run. (Fixes: 'changedTo327 is not defined')
    let changedTo327 = [];
    let snFailures = [];
    let manualReview = [];
    let failedTo327 = [];
    let pendingApprovalCount = 0;
    let recordDetails = [];
    try {
        // Navigate to Pending Approval tab
        console.log("Navigating to Pending Approval tab...");
        const currentUrl = page.url();
        // Check if we're already on Pending Approval page
        if (!currentUrl.includes('approve-claims') && !currentUrl.includes('pendingClaimsApproval')) {
            console.log("Not on Pending Approval page, clicking the tab...");
            try {
                await page.waitForSelector('#pendingClaimsApproval', { timeout: 10000 });
                await page.click('#pendingClaimsApproval');
                console.log("✓ Clicked Pending Approval tab");
                // Wait for the page to load and URL to change
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                // CRITICAL: Verify we actually navigated to Pending Approval BEFORE doing anything else
                const newUrl = page.url();
                console.log(`Verifying navigation... Current URL: ${newUrl}`);
                if (!newUrl.includes('approve-claims') && !newUrl.includes('pendingClaimsApproval')) {
                    console.error(`✗ Navigation failed! Still on: ${newUrl}`);
                    console.error("✗ Expected URL to contain 'approve-claims' or 'pendingClaimsApproval'");
                    await page.screenshot({ path: 'debug-pending-approval-nav-failed.png' });
                    throw new Error("Failed to navigate to Pending Approval tab - URL did not change");
                }
                console.log("✓ Pending Approval page loaded");
                console.log(`✓ URL verified: ${newUrl}`);
            }
            catch (navError) {
                console.error("✗ Could not navigate to Pending Approval tab");
                console.error(`   Current URL: ${page.url()}`);
                throw navError;
            }
        }
        else {
            console.log("✓ Already on Pending Approval page");
        }
        // Wait for initial loading message to disappear
        console.log("Waiting for initial page load...");
        await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 60000 });
        await page.waitForTimeout(2000);
        console.log("✓ Initial loading complete");
        // Select insurance(s) from dropdown - maintain user's selection
        if (selectedInsurances && selectedInsurances.length > 0) {
            console.log(`\nSelecting user-specified insurance(s) from dropdown...`);
            console.log(`Insurances to select: ${selectedInsurances.join(', ')}`);
            // Use the same insurance selection logic as Ready tab
            await selectAllInsurances(page, selectedInsurances);
            console.log("✓ Insurance selection completed");
        }
        else {
            // Select "All Insurances" from dropdown
            console.log("\nSelecting 'All Insurances' from dropdown...");
            await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 10000 });
            // First, check what's currently selected
            const currentValuePA = await page.$eval('select[ng-model="insuranceKey"]', (select) => select.value);
            console.log(`Current dropdown value: ${currentValuePA}`);
            // If already on "All Insurances", select something else first to trigger change event
            if (currentValuePA === '1') {
                console.log("Already on 'All Insurances', selecting different option first to trigger change...");
                const optionsPA = await page.$$eval('select[ng-model="insuranceKey"] option', (opts) => opts.map(opt => opt.value).filter(v => v && v !== '1'));
                if (optionsPA.length > 0) {
                    await page.selectOption('select[ng-model="insuranceKey"]', optionsPA[0]);
                    await page.waitForTimeout(1000);
                    console.log(`  Selected temporary option: ${optionsPA[0]}`);
                }
            }
            // Now select "All Insurances"
            await page.selectOption('select[ng-model="insuranceKey"]', '1'); // value="1" is "All Insurances"
            console.log("✓ Selected 'All Insurances'");
        }
        // Wait for loading message to appear and then disappear
        console.log("Waiting for records to load...");
        await page.waitForTimeout(2000); // Give time for loading to start
        await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 60000 });
        await page.waitForTimeout(3000); // Extra time for records to render
        console.log("✓ Records loaded");
        // 327 changes tracked via function-scope vars declared above (changedTo327, snFailures, manualReview, failedTo327)
        // Check if there are no records to display
        const noRecordsMessage = await page.textContent('body');
        if (noRecordsMessage && noRecordsMessage.includes('There are currently no records to display.')) {
            console.log("\n✓ No records found in Pending Approval - nothing to approve");
            console.log("   This is normal if no claims were created or all were already processed");
            console.log("   Continuing to Ready To Send tab...");
            // Don't return - continue to Ready To Send
        }
        else {
            // Process Pending Approval records and capture 327 changes
            try {
                const pendingResult = await processPendingApprovalRecords(page, insuranceHelper, selectedInsurances, readyTabRecords);
                changedTo327 = pendingResult.changedRecords || pendingResult;
                snFailures = pendingResult.snFailures || [];
                manualReview = pendingResult.manualReviewRecords || [];
                recordDetails = pendingResult.recordDetails || [];
                failedTo327 = pendingResult.tob327Failed || [];
                pendingApprovalCount = pendingResult.totalRecords || 0;
                console.log(`✓ Pending Approval: ${pendingApprovalCount} records processed`);
                console.log(`✓ Type of Bill changes: ${changedTo327.length} records changed to 327`);
                if (failedTo327.length > 0) {
                    console.log(`❌ TOB 327 FAILURES: ${failedTo327.length} records could NOT be changed`);
                }
                if (manualReview.length > 0) {
                    console.log(`⚠️  Manual Review: ${manualReview.length} records skipped`);
                }
                if (snFailures.length > 0) {
                    console.log(`✓ SN Visit failures: ${snFailures.length} records not approved (> 2 SN/day)`);
                }
            } catch (paError) {
                console.error(`⚠️  Error in Pending Approval record processing: ${paError.message}`);
                console.log(`⚠️  Continuing to Ready To Send despite error...`);
            }
        }
        // ALWAYS navigate to Ready To Send tab
        console.log("\n=== Navigating to Ready To Send ===");
        try {
            // First ensure we're on the billing claims manager page
            const currentUrlBeforeRTS = page.url();
            if (!currentUrlBeforeRTS.includes('claims-manager') && !currentUrlBeforeRTS.includes('billing')) {
                console.log(`  ⚠️  Not on billing page (${currentUrlBeforeRTS}), navigating...`);
                await page.goto('https://kinnser.net/EHR/#/AM/billing/claims-manager/managed-care/approve-claims', { waitUntil: 'domcontentloaded', timeout: 30000 });
                await page.waitForTimeout(3000);
            }
            await page.waitForSelector('#readyToSendClaims', { timeout: 10000 });
            await page.click('#readyToSendClaims');
            console.log("✓ Clicked Ready To Send tab");
            // Wait for page to load
            await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
            await page.waitForTimeout(3000);
            // Verify we actually navigated to Ready To Send
            const readyToSendUrl = page.url();
            if (!readyToSendUrl.includes('ready-to-send') && !readyToSendUrl.includes('readyToSend') && !readyToSendUrl.includes('send-claims')) {
                console.log(`✗ Navigation to Ready To Send failed! Current URL: ${readyToSendUrl}`);
                throw new Error("Failed to navigate to Ready To Send tab");
            }
            console.log("✓ Ready To Send page loaded");
            console.log(`   URL: ${readyToSendUrl}`);
        }
        catch (error) {
            console.error("✗ Error navigating to Ready To Send:", error);
            throw error;
        }
        // Process Ready To Send workflow
        const readyToSendFiles = await processReadyToSend(page, insuranceHelper, selectedInsurances, officeInfo);
        console.log(`✓ Ready To Send completed with ${readyToSendFiles.length} files`);
        // Return files and 327 changes and SN failures for email
        return { files: readyToSendFiles, changedTo327, snFailures: snFailures || [], manualReview: manualReview || [], failedTo327: failedTo327 || [], recordDetails: recordDetails || [] };
    }
    catch (error) {
        console.error("✗ Error in Pending Approval workflow:", error);
        return { files: [], changedTo327: changedTo327 || [], snFailures: snFailures || [], manualReview: manualReview || [], failedTo327: failedTo327 || [], recordDetails: recordDetails || [] };
    }
}
async function processPendingApprovalRecords(page, insuranceHelper, selectedInsurances = null, readyTabRecords = []) {
    // Get all records with MRN and billing period
    console.log("\n════════════════════════════════════════════════════════");
    console.log("ENTERING processPendingApprovalRecords");
    console.log("════════════════════════════════════════════════════════");
    console.log("\nExtracting record details from table...");
    const changedRecords = [];
    const manualReviewRecords = [];
    // Declared at function scope so they are in scope for every insurance block and return below.
    // (Fixes runtime errors: 'Cannot access recordsMultipleSNStayInPA before initialization' and 'tob327Failed is not defined')
    let tob327Failed = [];
    const recordsMultipleSNStayInPA = [];
    const records = await page.evaluate(() => {
        // First, find the column indices by reading the header
        const headerCells = Array.from(document.querySelectorAll('table thead th, table thead td'));
        const headers = headerCells.map(cell => { var _a; return ((_a = cell.textContent) === null || _a === void 0 ? void 0 : _a.trim().toLowerCase()) || ''; });
        // Find column indices
        const mrnIndex = headers.findIndex(h => h.includes('mrn'));
        const billingPeriodIndex = headers.findIndex(h => h.includes('billing period'));
        const insuranceIndex = headers.findIndex(h => h.includes('insurance') || h.includes('payer'));
        const typeOfBillIndex = headers.findIndex(h => h.includes('type of bill') || h.includes('tob'));
        const authorizationIndex = headers.findIndex(h => h.includes('authorization') || h.includes('auth'));
        console.log('Header columns:', headers);
        console.log('MRN column index:', mrnIndex);
        console.log('Billing Period column index:', billingPeriodIndex);
        console.log('Insurance column index:', insuranceIndex);
        console.log('Type of Bill column index:', typeOfBillIndex);
        console.log('Authorization column index:', authorizationIndex);
        const rows = Array.from(document.querySelectorAll('table tbody tr'));
        console.log(`Found ${rows.length} rows in Pending Approval table`);
        // Debug: Check first row for button structure
        if (rows.length > 0) {
            const firstRow = rows[0];
            const buttons = firstRow.querySelectorAll('button');
            const links = firstRow.querySelectorAll('a');
            console.log(`First row has ${buttons.length} buttons and ${links.length} links`);
            buttons.forEach((btn, i) => {
                console.log(`  Button ${i}: id="${btn.id}" class="${btn.className}" onclick="${btn.getAttribute('onclick')}" ng-click="${btn.getAttribute('ng-click')}"`);
            });
        }
        return rows.map((row, index) => {
            var _a, _b, _c, _d, _e, _f;
            const cells = row.querySelectorAll('td');
            const allCells = Array.from(cells).map(cell => { var _a; return ((_a = cell.textContent) === null || _a === void 0 ? void 0 : _a.trim()) || ''; });
            // Extract MRN
            const mrn = mrnIndex >= 0 && mrnIndex < cells.length
                ? ((_a = cells[mrnIndex].textContent) === null || _a === void 0 ? void 0 : _a.trim()) || ''
                : '';
            // Extract Billing Period (format: "MM/DD/YYYY - MM/DD/YYYY")
            const billingPeriodText = billingPeriodIndex >= 0 && billingPeriodIndex < cells.length
                ? ((_b = cells[billingPeriodIndex].textContent) === null || _b === void 0 ? void 0 : _b.trim()) || ''
                : '';
            // Extract Insurance name
            const insurance = insuranceIndex >= 0 && insuranceIndex < cells.length
                ? ((_c = cells[insuranceIndex].textContent) === null || _c === void 0 ? void 0 : _c.trim()) || ''
                : '';
            // Extract Type of Bill
            const typeOfBill = typeOfBillIndex >= 0 && typeOfBillIndex < cells.length
                ? ((_d = cells[typeOfBillIndex].textContent) === null || _d === void 0 ? void 0 : _d.trim()) || ''
                : '';
            // Parse the date range
            let billingPeriodStart = '';
            let billingPeriodEnd = '';
            if (billingPeriodText && billingPeriodText.includes(' - ')) {
                const parts = billingPeriodText.split(' - ');
                billingPeriodStart = ((_e = parts[0]) === null || _e === void 0 ? void 0 : _e.trim()) || '';
                billingPeriodEnd = ((_f = parts[1]) === null || _f === void 0 ? void 0 : _f.trim()) || '';
            }
            // Find Edit button - it's actually a link with class "ui-kinnser-edit"
            let editButton = row.querySelector('a.ui-kinnser-edit');
            if (!editButton) {
                editButton = row.querySelector('a[id*="openWorksheet"]');
            }
            if (!editButton) {
                editButton = row.querySelector('button[id*="edit"]');
            }
            if (!editButton) {
                editButton = row.querySelector('button[ng-click*="edit"]');
            }
            if (!editButton) {
                editButton = row.querySelector('button[onclick*="edit"]');
            }
            if (!editButton) {
                // Try finding any button in the row
                editButton = row.querySelector('button');
            }
            if (!editButton) {
                // Try finding input buttons
                editButton = row.querySelector('input[type="button"]');
            }
            if (!editButton) {
                // Try finding any link
                editButton = row.querySelector('a[href*="claim"]');
            }
            const editButtonId = (editButton === null || editButton === void 0 ? void 0 : editButton.id) || '';
            // Debug: Log what we found for first few rows
            if (index < 3) {
                const allButtons = row.querySelectorAll('button, input[type="button"], a');
                console.log(`Row ${index} elements: ${allButtons.length} clickable elements`);
                allButtons.forEach((el, i) => {
                    console.log(`  [${i}] ${el.tagName} id="${el.id}" class="${el.className}"`);
                });
            }
            // Find Worksheet link (for Community health Group)
            const worksheetLink = row.querySelector('a[id*="openWorksheet"]');
            const worksheetLinkId = (worksheetLink === null || worksheetLink === void 0 ? void 0 : worksheetLink.id) || '';
            // Find Billing Period link (for episode navigation - used by Commonwealth Care Alliance)
            const billingPeriodLink = row.querySelector('a[id*="billingPeriod"]');
            const billingPeriodHref = (billingPeriodLink === null || billingPeriodLink === void 0 ? void 0 : billingPeriodLink.href) || '';
            return {
                index,
                mrn,
                insurance,
                billingPeriodText,
                billingPeriodStart,
                billingPeriodEnd,
                typeOfBill,
                authorization: authorizationIndex >= 0 && authorizationIndex < cells.length
                    ? (cells[authorizationIndex].textContent || '').trim() : '',
                editButtonId,
                worksheetLinkId,
                billingPeriodHref,
                allCells
            };
        });
    });
    console.log(`\nFound ${records.length} records in Pending Approval`);
    // Filter out empty records
    const validRecords = records.filter(r => r.mrn && r.mrn.trim() !== '');
    console.log(`Valid records (with MRN): ${validRecords.length}`);
    // Capture Claim # and TOB for every record (for the audit Excel), keyed later by MRN + billing period.
    // Claim # is derived from the edit button id (openWorksheet<claimNumber>). TOB is the table value.
    const recordDetails = validRecords.map(r => ({
        mrn: r.mrn,
        billingPeriod: r.billingPeriodText,
        claimNumber: (r.editButtonId || '').replace('openWorksheet', ''),
        tob: r.typeOfBill || ''
    }));
    if (validRecords.length === 0) {
        console.log("\n✓ No valid records to process in Pending Approval");
        return [];
    }
    // Log first few records for debugging
    console.log("\n=== SAMPLE RECORDS (first 3) ===");
    validRecords.slice(0, 3).forEach((record, idx) => {
        console.log(`\nRecord ${idx + 1}:`);
        console.log(`  MRN: "${record.mrn}"`);
        console.log(`  Insurance: "${record.insurance}"`);
        console.log(`  Billing Period: "${record.billingPeriodText}"`);
        console.log(`  Billing Period Start: "${record.billingPeriodStart}"`);
        console.log(`  Billing Period End: "${record.billingPeriodEnd}"`);
        console.log(`  Type of Bill: "${record.typeOfBill}"`);
        console.log(`  Edit Button ID: "${record.editButtonId}"`);
        console.log(`  All Cells: [${record.allCells.join(' | ')}]`);
    });
    // IMPORTANT: Identify duplicates and records that need Type of Bill 327
    // Use validRecords instead of records
    // If user selected specific insurances, create a normalized set for quick lookup
    const normalizedSelectedInsurances = (selectedInsurances && selectedInsurances.length > 0)
        ? selectedInsurances.map(s => s.toLowerCase().trim())
        : null;
    // Helper to check if an insurance matches the user's selection
    function isInsuranceSelected(insuranceName) {
        if (!normalizedSelectedInsurances) return true; // no filter = process all
        return normalizedSelectedInsurances.includes(insuranceName.toLowerCase().trim());
    }
    if (normalizedSelectedInsurances) {
        console.log(`\n=== FILTERING: Only processing selected insurances: ${selectedInsurances.join(', ')} ===`);
    }
    console.log("\n=== IDENTIFYING RECORDS THAT NEED TYPE OF BILL 327 ===");
    const recordsNeedingTOB327 = [];
    // DEBUG: Show extracted records (limit to first 10 for large sets)
    console.log("\n=== EXTRACTED RECORDS SUMMARY ===");
    console.log(`Total records extracted: ${validRecords.length}`);
    if (validRecords.length <= 20) {
        validRecords.forEach((record, index) => {
            console.log(`\n[${index}] Record Details:`);
            console.log(`  MRN: "${record.mrn}"`);
            console.log(`  Insurance: "${record.insurance}"`);
            console.log(`  Billing Period Text: "${record.billingPeriodText}"`);
            console.log(`  Billing Period Start: "${record.billingPeriodStart}"`);
            console.log(`  Billing Period End: "${record.billingPeriodEnd}"`);
            console.log(`  Type of Bill: "${record.typeOfBill}"`);
            const startDate = new Date(record.billingPeriodStart);
            const endDate = new Date(record.billingPeriodEnd);
            console.log(`  Parsed Start Date: ${startDate.toISOString()} (Valid: ${!isNaN(startDate.getTime())})`);
            console.log(`  Parsed End Date: ${endDate.toISOString()} (Valid: ${!isNaN(endDate.getTime())})`);
        });
    } else {
        console.log(`  (Skipping per-record debug for ${validRecords.length} records — showing insurance breakdown)`);
        const insuranceCounts = {};
        validRecords.forEach(r => {
            const ins = r.insurance || 'UNKNOWN';
            insuranceCounts[ins] = (insuranceCounts[ins] || 0) + 1;
        });
        Object.entries(insuranceCounts).sort((a, b) => b[1] - a[1]).forEach(([ins, count]) => {
            console.log(`    ${ins}: ${count} records`);
        });
    }
    // Check for duplicates with overlapping dates
    console.log("\n=== CHECKING FOR DUPLICATE MRNs WITH OVERLAPPING DATES ===");
    const duplicates = findDuplicatesWithOverlap(validRecords);
    // DEBUG: Show duplicate detection details
    // Duplicate detection analysis (condensed for large sets)
    console.log("\n=== DUPLICATE DETECTION ANALYSIS ===");
    const mrnGroups = {};
    validRecords.forEach((record, index) => {
        if (!mrnGroups[record.mrn]) {
            mrnGroups[record.mrn] = [];
        }
        mrnGroups[record.mrn].push({ ...record, index });
    });
    const uniqueMRNs = Object.keys(mrnGroups);
    const duplicateMRNs = uniqueMRNs.filter(mrn => mrnGroups[mrn].length > 1);
    console.log(`Total unique MRNs: ${uniqueMRNs.length}`);
    console.log(`MRNs with multiple records: ${duplicateMRNs.length}`);
    // Only show detailed per-pair analysis for small sets
    if (validRecords.length <= 50) {
        duplicateMRNs.forEach(mrn => {
            const group = mrnGroups[mrn];
            console.log(`\n⚠️  MRN "${mrn}" has ${group.length} records:`);
            group.forEach(record => {
                console.log(`    [${record.index}] ${record.billingPeriodText} - ${record.insurance} - TOB: ${record.typeOfBill}`);
            });
        });
    } else {
        // For large sets, just show summary
        duplicateMRNs.slice(0, 10).forEach(mrn => {
            const group = mrnGroups[mrn];
            console.log(`  MRN "${mrn}": ${group.length} records (${group[0].insurance})`);
        });
        if (duplicateMRNs.length > 10) {
            console.log(`  ... and ${duplicateMRNs.length - 10} more duplicate MRNs`);
        }
    }
    // Determine up front whether any record has a T-code authorization. The T-code → TOB 327
    // detection and the TOB-change execution loop below used to live ONLY inside the
    // `if (duplicates.length > 0)` branch, so when a batch had no duplicate MRNs, T-code records
    // were never changed to 327 and stayed at 323 (audit finding). We now enter the block when
    // there are duplicates OR when any T-code record exists. The duplicate-specific inner loop is
    // a natural no-op when `duplicates` is empty.
    const hasTcodeRecords = Array.isArray(readyTabRecords) && readyTabRecords.length > 0 &&
        validRecords.some(record => {
            if (record.typeOfBill && record.typeOfBill.includes('327')) return false;
            const matchingReady = readyTabRecords.find(r => {
                if (r.allColumns && r.allColumns.some(col => col && col.includes(record.mrn))) return true;
                if (r.mrn === record.mrn) return true;
                return false;
            });
            if (!matchingReady || !matchingReady.authorization) return false;
            const auth = matchingReady.authorization.trim();
            return /^[Tt]/.test(auth) || auth.toLowerCase().includes('not t') || auth.toLowerCase().includes('not a t');
        });
    if (hasTcodeRecords && duplicates.length === 0) {
        console.log(`\nℹ️  No duplicate MRN groups, but T-code authorization record(s) present — running TOB 327 processing for T-code records.`);
    }
    if (duplicates.length > 0 || hasTcodeRecords) {
        console.log(`\n⚠️  DUPLICATE DETECTION RESULTS: Found ${duplicates.length} duplicate MRN group(s) with overlapping billing periods`);
        for (const dup of duplicates) {
            console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
            console.log(`Duplicate Group - MRN: ${dup.mrn}`);
            console.log(`  Total records in group: ${dup.indices.length}`);
            console.log(`  Record indices: [${dup.indices.join(', ')}]`);
            console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
            // Show details for each record in the duplicate group
            dup.indices.forEach((idx) => {
                const record = validRecords[idx];
                console.log(`\n  Record [${idx}]:`);
                console.log(`    MRN: ${record.mrn}`);
                console.log(`    Insurance: ${record.insurance}`);
                console.log(`    Billing Period: ${record.billingPeriodText}`);
                console.log(`    Type of Bill: ${record.typeOfBill}`);
                console.log(`    Has TOB 327: ${record.typeOfBill.includes('327') ? 'YES ✓' : 'NO ✗'}`);
            });
            console.log(`\n  Processing duplicate records:`);
            // Add all duplicate record indices to the list
            dup.indices.forEach((idx) => {
                const record = validRecords[idx];
                // Only add if Type of Bill is NOT already 327 (needs to be changed to 327)
                if (!record.typeOfBill.includes('327')) {
                    recordsNeedingTOB327.push(idx);
                    console.log(`    ❌ Record [${idx}] has TOB ${record.typeOfBill} → Will be changed to TOB 327`);
                    console.log(`       MRN: ${record.mrn}, Period: ${record.billingPeriodText}`);
                    // Track this for reporting
                    changedRecords.push({
                        mrn: record.mrn,
                        billingPeriod: record.billingPeriodText,
                        reason: 'Duplicate MRN with overlapping dates - changing TOB from 323 to 327'
                    });
                }
                else if (record.typeOfBill.includes('327')) {
                    console.log(`    ✅ Record [${idx}] ALREADY HAS TOB 327 → Will be APPROVED`);
                    console.log(`       MRN: ${record.mrn}, Period: ${record.billingPeriodText}`);
                }
                else {
                    console.log(`    ℹ️  Record [${idx}] has TOB ${record.typeOfBill} → Will be left as is`);
                    console.log(`       MRN: ${record.mrn}, Period: ${record.billingPeriodText}`);
                }
            });
        }
        console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`SUMMARY: ${recordsNeedingTOB327.length} record(s) need to be changed to TOB 327 (duplicates)`);
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        // CHECK FOR TCODE AUTH RECORDS - these also need TOB 327 (all insurances)
        console.log("\n=== CHECKING FOR TCODE AUTHORIZATION RECORDS ===");
        let tcodeRecordsCount = 0;
        if (readyTabRecords && readyTabRecords.length > 0) {
            validRecords.forEach((record, idx) => {
                // Skip if already marked for 327 (from duplicate detection)
                if (recordsNeedingTOB327.includes(idx)) return;
                // Skip if already TOB 327
                if (record.typeOfBill && record.typeOfBill.includes('327')) return;
                // Find matching Ready tab record to get auth code
                const matchingReady = readyTabRecords.find(r => {
                    if (r.allColumns && r.allColumns.some(col => col && col.includes(record.mrn))) return true;
                    if (r.mrn === record.mrn) return true;
                    return false;
                });
                if (matchingReady && matchingReady.authorization) {
                    const auth = matchingReady.authorization.trim();
                    if (/^[Tt]/.test(auth) || auth.toLowerCase().includes('not t') || auth.toLowerCase().includes('not a t')) {
                        recordsNeedingTOB327.push(idx);
                        tcodeRecordsCount++;
                        console.log(`  ❌ Record [${idx}] has TCODE auth "${auth}" → Will be changed to TOB 327`);
                        console.log(`     MRN: ${record.mrn}, Insurance: ${record.insurance}, Period: ${record.billingPeriodText}`);
                        changedRecords.push({
                            mrn: record.mrn,
                            billingPeriod: record.billingPeriodText,
                            reason: `TCODE authorization "${auth}" - changing TOB to 327`
                        });
                    }
                }
            });
        }
        if (tcodeRecordsCount > 0) {
            console.log(`\n  TCODE SUMMARY: ${tcodeRecordsCount} record(s) with TCODE auth need TOB 327`);
        } else {
            console.log("  ✓ No TCODE authorization records found");
        }
        console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`TOTAL: ${recordsNeedingTOB327.length} record(s) need TOB 327 (duplicates: ${recordsNeedingTOB327.length - tcodeRecordsCount}, TCODE: ${tcodeRecordsCount})`);
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        // AUTOMATICALLY CHANGE TYPE OF BILL FROM 323 TO 327 for duplicate records
        tob327Failed = [];
        if (recordsNeedingTOB327.length > 0) {
            console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
            console.log(`  AUTOMATICALLY CHANGING ${recordsNeedingTOB327.length} RECORDS FROM TOB 323 TO TOB 327`);
            console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
            const tob327Success = [];
            tob327Failed = [];
            for (const recordIndex of recordsNeedingTOB327) {
                const record = validRecords[recordIndex];
                console.log(`\n┌─────────────────────────────────────────────────────────┐`);
                console.log(`│ Changing Record [${recordIndex}] to TOB 327`);
                console.log(`├─────────────────────────────────────────────────────────┤`);
                console.log(`│ MRN: ${record.mrn}`);
                console.log(`│ Insurance: ${record.insurance}`);
                console.log(`│ Billing Period: ${record.billingPeriodText}`);
                console.log(`│ Current TOB: ${record.typeOfBill}`);
                console.log(`└─────────────────────────────────────────────────────────┘`);
                try {
                    // Step 1: Click the edit button
                    console.log(`  Step 1: Clicking edit button...`);
                    const editButtonId = record.editButtonId;
                    if (!editButtonId) {
                        console.log(`  ⚠️  No edit button ID found, trying to click by row index...`);
                        // Try to click the link directly by finding it in the row
                        const linkClicked = await page.evaluate((rowIndex) => {
                            const rows = Array.from(document.querySelectorAll('table tbody tr'));
                            if (rowIndex < rows.length) {
                                const row = rows[rowIndex];
                                // Try different element types - prioritize the edit link
                                let clickable = row.querySelector('a.ui-kinnser-edit');
                                if (!clickable) {
                                    clickable = row.querySelector('a[id*="openWorksheet"]');
                                }
                                if (!clickable) {
                                    clickable = row.querySelector('a[href*="claim"]');
                                }
                                if (!clickable) {
                                    clickable = row.querySelector('button');
                                }
                                if (!clickable) {
                                    clickable = row.querySelector('input[type="button"]');
                                }
                                if (!clickable) {
                                    // Try any link
                                    clickable = row.querySelector('a');
                                }
                                if (clickable) {
                                    console.log(`Found clickable element: ${clickable.tagName} id="${clickable.id}" class="${clickable.className}"`);
                                    clickable.click();
                                    return true;
                                }
                                else {
                                    console.log(`No clickable element found in row ${rowIndex}`);
                                    // Log what's in the row
                                    const cells = row.querySelectorAll('td');
                                    console.log(`Row has ${cells.length} cells`);
                                    cells.forEach((cell, i) => {
                                        const elements = cell.querySelectorAll('*');
                                        console.log(`  Cell ${i}: ${elements.length} elements - ${cell.innerHTML.substring(0, 100)}`);
                                    });
                                }
                            }
                            return false;
                        }, recordIndex);
                        if (!linkClicked) {
                            console.log(`  ✗ Could not find or click edit link for row ${recordIndex}`);
                            continue;
                        }
                        console.log(`  ✓ Clicked edit link by row index`);
                    }
                    else {
                        await page.click(`#${editButtonId}`);
                        console.log(`  ✓ Clicked edit button: ${editButtonId}`);
                    }
                    // Step 2: Wait for worksheet page to load FIRST
                    console.log(`  Step 2: Waiting for worksheet page to load...`);
                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                    await page.waitForTimeout(3000);
                    console.log(`  ✓ Worksheet page loaded`);
                    // Step 3: NOW wait for and handle "Helpful Suggestion" modal (appears AFTER page loads)
                    console.log(`  Step 3: Waiting for "Helpful Suggestion" modal...`);
                    await dismissModal(page);
                    // Step 4: Change Type of Bill to 327
                    console.log(`  Step 4: Changing Type of Bill to 327...`);
                    const tobChanged = await page.evaluate(() => {
                        var _a;
                        const select = document.querySelector('#typeOfBill');
                        if (!select) {
                            console.log('    ✗ Type of Bill dropdown not found');
                            return false;
                        }
                        console.log('    ✓ Found Type of Bill dropdown');
                        console.log(`    Current value: ${select.value} (${(_a = select.options[select.selectedIndex]) === null || _a === void 0 ? void 0 : _a.text})`);
                        // Find option with text "327 - Adjustment Claim" (value should be "6")
                        const option327 = Array.from(select.options).find(opt => opt.text.trim() === '327 - Adjustment Claim');
                        if (option327) {
                            console.log(`    ✓ Found option: value="${option327.value}" text="${option327.text}"`);
                            select.value = option327.value;
                            // Trigger change event for Angular
                            const changeEvent = new Event('change', { bubbles: true });
                            select.dispatchEvent(changeEvent);
                            // Also trigger input event
                            const inputEvent = new Event('input', { bubbles: true });
                            select.dispatchEvent(inputEvent);
                            console.log(`    ✓ Set dropdown to value: ${option327.value}`);
                            return true;
                        }
                        else {
                            console.log('    ✗ Could not find option "327 - Adjustment Claim" in dropdown');
                            console.log('    Available options:');
                            Array.from(select.options).forEach(opt => {
                                if (opt.text.includes('327') || opt.text.includes('323')) {
                                    console.log(`      - value="${opt.value}" text="${opt.text}"`);
                                }
                            });
                            return false;
                        }
                    });
                    if (tobChanged) {
                        console.log(`  ✓ Changed Type of Bill to 327 - Adjustment Claim`);
                    }
                    else {
                        console.log(`  ✗ Could not change Type of Bill - dropdown not found or option not available`);
                        // Navigate back to Pending Approval
                        await page.click('#pendingClaimsApproval');
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    await page.waitForTimeout(1000);
                    // Step 5: Scroll to and click Save and Close
                    console.log(`  Step 5: Scrolling to Save and Close button...`);
                    await page.evaluate(() => {
                        const saveButton = document.querySelector('#submitBtn');
                        if (saveButton) {
                            saveButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        }
                    });
                    await page.waitForTimeout(1000);
                    console.log(`  Step 6: Clicking Save and Close...`);
                    await page.click('#submitBtn');
                    console.log(`  ✓ Clicked Save and Close`);
                    // Step 6: Wait for Pending Approval page to reload
                    console.log(`  Step 7: Waiting for Pending Approval page to reload...`);
                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                    await page.waitForTimeout(3000);
                    console.log(`  ✓ Returned to Pending Approval page`);
                    console.log(`  ✅ Successfully changed record [${recordIndex}] to TOB 327`);
                    tob327Success.push({ index: recordIndex, mrn: record.mrn, billingPeriod: record.billingPeriodText });
                    // Check if stop was requested
                    if (isStopRequested()) {
                        console.log(`\n⚠️  STOP REQUESTED - Stopping TOB 327 changes...`);
                        break;
                    }
                }
                catch (error) {
                    console.error(`  ✗ Error changing TOB 327 for record [${recordIndex}]:`, error);
                    tob327Failed.push({ index: recordIndex, mrn: record.mrn, billingPeriod: record.billingPeriodText, error: error.message || String(error) });
                    // Try to navigate back to Pending Approval
                    try {
                        await page.click('#pendingClaimsApproval');
                        await page.waitForTimeout(3000);
                    }
                    catch (navError) {
                        console.error(`  ✗ Could not navigate back to Pending Approval`);
                    }
                }
            }
            console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
            console.log(`  TOB 323 → 327 CHANGES COMPLETE`);
            console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
            console.log(`✓ SUCCESSFUL: ${tob327Success.length}/${recordsNeedingTOB327.length} record(s) changed to TOB 327`);
            if (tob327Success.length > 0) {
                tob327Success.forEach(r => console.log(`  ✓ MRN: ${r.mrn}, Period: ${r.billingPeriod}`));
            }
            if (tob327Failed.length > 0) {
                console.log(`❌ FAILED: ${tob327Failed.length} record(s) could NOT be changed to TOB 327`);
                tob327Failed.forEach(r => console.log(`  ✗ MRN: ${r.mrn}, Period: ${r.billingPeriod}, Error: ${r.error}`));
            }
            console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
            // Navigate back to Pending Approval with fresh data (DO NOT reload - it kills the browser)
            console.log(`\nNavigating back to Pending Approval for fresh data...`);
            try {
                // Click Ready To Send first (to force Angular to re-fetch when we go back to PA)
                const rtsTab = await page.$('#readyToSendClaims');
                if (rtsTab) {
                    await page.click('#readyToSendClaims');
                    await page.waitForTimeout(2000);
                }
                // Now click Pending Approval tab
                await page.click('#pendingClaimsApproval');
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                console.log(`✓ Navigated to Pending Approval tab`);
                // Re-select insurances
                try {
                    await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 10000 });
                    await page.selectOption('select[ng-model="insuranceKey"]', '1');
                    console.log(`✓ Re-selected 'All Insurances'`);
                    await page.waitForTimeout(3000);
                } catch (e) {
                    console.log(`⚠️  Could not re-select insurances`);
                }
            } catch (navError) {
                console.log(`⚠️  Navigation error: ${navError.message}`);
                // Try direct URL as last resort
                try {
                    await page.goto('https://kinnser.net/EHR/#/AM/billing/claims-manager/managed-care/approve-claims', { waitUntil: 'domcontentloaded', timeout: 30000 });
                    await page.waitForTimeout(5000);
                    console.log(`✓ Navigated via direct URL`);
                } catch (e) {
                    console.log(`⚠️  Direct URL also failed`);
                }
            }
            console.log(`✓ Page refreshed with updated data`);
        }
    }
    else {
        console.log("✓ No duplicate MRNs with overlapping billing periods found");
    }
    // PROCESS UNITED HEALTH CARE MA RECORDS (UD modifier + SN visit check)
    // This runs ALWAYS for UHC MA records, regardless of whether duplicates exist
    await ensureOnPendingApproval(page);
    const uhcMARecords = isInsuranceSelected('united health care ma')
        ? validRecords.filter(r => r.insurance.toLowerCase().trim() === 'united health care ma')
        : [];
    const recordsNeedingTOB327ForUHC = [];
    const uhcMAFailedUDRecords = []; // Track records where UD was expected but could not be added
    if (uhcMARecords.length > 0) {
        console.log(`\n=== PROCESSING UNITED HEALTH CARE MA RECORDS ===`);
        console.log(`Found ${uhcMARecords.length} United health care MA record(s)`);
        console.log("  Requires: admission date check, UD modifier for >30 days, multiple SN check");
        for (const record of uhcMARecords) {
            const uhcIdx = uhcMARecords.indexOf(record);
            console.log(`\nProcessing UHC MA record [${uhcIdx + 1}/${uhcMARecords.length}]:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Insurance: ${record.insurance}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            if (!record.editButtonId) {
                console.log(`  ⚠️  No edit button found - skipping`);
                continue;
            }
            // Check stop request
            if (isStopRequested()) {
                console.log(`\n⚠️  STOP REQUESTED - Stopping UHC MA processing at record ${uhcIdx + 1}/${uhcMARecords.length}`);
                break;
            }
            // Batch break every 20 records
            if (uhcIdx > 0 && uhcIdx % 20 === 0) {
                console.log(`\n  ⏸️  Batch break at record ${uhcIdx}/${uhcMARecords.length} - pausing 5s...`);
                await page.waitForTimeout(5000);
                try {
                    const alive = page.url();
                    if (!alive || alive === 'about:blank') {
                        console.log(`  ❌ Browser session lost - aborting UHC MA processing`);
                        break;
                    }
                } catch (e) {
                    console.log(`  ❌ Browser session lost - aborting UHC MA processing`);
                    break;
                }
            }
            const recordStart = Date.now();
            const recordTimeoutMs = 120000;
            // Set up a watchdog that logs a warning if this record takes too long
            const watchdog = setTimeout(() => {
                console.log(`  ⚠️  WATCHDOG: UHC MA record ${record.mrn} has been processing for > ${recordTimeoutMs / 1000}s`);
            }, recordTimeoutMs);
            try {
                // Step 1: Click print icon to get admission date from PDF
                console.log(`  Step 1: Getting admission date from PDF...`);
                let admissionDate = null;
                // Find print icon fresh from current page (table reloads after each save)
                let printIconId = null;
                try {
                    printIconId = await page.evaluate((mrn) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            if ((row.textContent || '').includes(mrn)) {
                                const icon = row.querySelector('label[id*="openClaimPrintView"]');
                                if (icon) return icon.id;
                            }
                        }
                        return null;
                    }, record.mrn);
                } catch (e) {}
                if (!printIconId) {
                    const claimNumber = record.editButtonId.replace('openWorksheet', '');
                    printIconId = `openClaimPrintView${claimNumber}`;
                }
                console.log(`  Print icon ID: ${printIconId}`);
                try {
                    const pdfBuffer = await extractPdfFromPrintIcon(page, printIconId);
                    if (pdfBuffer) {
                        const { extractDateOfAdmission } = await Promise.resolve().then(() => __importStar(require('./pdf-helper')));
                        admissionDate = await extractDateOfAdmission(pdfBuffer);
                        if (admissionDate) {
                            console.log(`  \u2713 Admission Date: ${admissionDate}`);
                        } else {
                            console.log(`  \u26a0\ufe0f  Could not extract admission date from PDF`);
                        }
                    } else {
                        console.log(`  \u26a0\ufe0f  Could not get PDF content`);
                    }
                } catch (pdfError) {
                    console.log(`  \u26a0\ufe0f  Error getting PDF: ${pdfError.message}`);
                }
                // Step 2: Click edit button
 // Skip if no admission date (PDF failed)
 if (!admissionDate) {
 console.log(" WARNING: No admission date - skipping record (manual review)");
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "Could not extract admission date from PDF" });
 continue;
 }
                console.log(`  Step 2: Clicking edit button...`);
                await page.click(`#${record.editButtonId}`);
                console.log(`  ✓ Clicked edit button`);
                // Step 3: Wait for worksheet page to load
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                console.log(`  ✓ Worksheet page loaded`);
                // Step 4: Handle modal
                console.log(`  Step 3: Handling modal...`);
                await dismissModal(page);
                // Step 5: Expand Visits section
                console.log(`  Step 4: Expanding Visits section...`);
                // Use Angular scope to expand + Playwright native click for reliability
                await page.evaluate(() => {
                    const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                    const visitsLink = links.find(a => a.textContent.trim() === 'Visits') ||
                                       links.find(a => a.textContent.trim().includes('Visits'));
                    if (visitsLink && window.angular) {
                        try {
                            const scope = window.angular.element(visitsLink).scope();
                            if (scope) { scope.$apply(() => { scope.isOpen = true; }); }
                        } catch(e) {}
                    }
                });
                await page.waitForTimeout(2000);
                try {
                    const visitsHandle = await page.evaluateHandle(() => {
                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        return links.find(a => a.textContent.trim() === 'Visits') ||
                               links.find(a => a.textContent.trim().includes('Visits')) || null;
                    });
                    if (visitsHandle && visitsHandle.asElement()) {
                        await visitsHandle.asElement().scrollIntoViewIfNeeded();
                        await page.waitForTimeout(500);
                        await visitsHandle.asElement().click();
                        await page.waitForTimeout(2000);
                    }
                } catch (e) {}
                console.log(`  ✓ Visits expansion attempted`);
                // Step 6: Process SN visits - add UD modifier and check for multiples
                console.log(`  Step 5: Processing Skilled Nursing visits...`);
                let needsTOB327 = false;
                const visitResult = await page.evaluate((admDateStr) => {
                    // Find the Visits table - multiple strategies
                    let rows = [];
                    // Strategy 1: Find table containing modifier inputs (most reliable)
                    const allTables = document.querySelectorAll('table');
                    for (const table of allTables) {
                        const modInputs = table.querySelectorAll('input[ng-model="lineItem.modifier1"]');
                        if (modInputs.length > 0) {
                            rows = Array.from(table.querySelectorAll('tbody tr'));
                            break;
                        }
                    }
                    // Strategy 2: Accordion group approach
                    if (rows.length === 0) {
                        const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
                        if (visitsToggle) {
                            const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                            if (accordionGroup) {
                                rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                            }
                        }
                    }
                    // Strategy 3: Last table.table-striped
                    if (rows.length === 0) {
                        const stripedTables = document.querySelectorAll('table.table-striped');
                        if (stripedTables.length > 0) {
                            const lastTable = stripedTables[stripedTables.length - 1];
                            rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                        }
                    }
                    const snVisitsByDate = {};
                    let udModifiersAdded = 0;
                    let admDate = null;
                    const debugInfo = [];
                    if (admDateStr && admDateStr.length === 8) {
                        const month = parseInt(admDateStr.substring(0, 2)) - 1;
                        const day = parseInt(admDateStr.substring(2, 4));
                        const year = parseInt(admDateStr.substring(4, 8));
                        admDate = new Date(year, month, day);
                    }
                    rows.forEach((row, idx) => {
                        const cells = row.querySelectorAll('td');
                        if (cells.length >= 2) {
                            const dateStr = cells[0].textContent.trim();
                            const visitType = cells[1].textContent.trim();
                            // Match Skilled Nursing (case-insensitive, partial match)
                            const isSN = visitType.toLowerCase().includes('skilled nursing');
                            if (idx < 3) {
                                debugInfo.push(`Row ${idx}: date="${dateStr}" type="${visitType}" isSN=${isSN}`);
                            }
                            if (isSN) {
                                if (dateStr) {
                                    if (!snVisitsByDate[dateStr]) snVisitsByDate[dateStr] = 0;
                                    snVisitsByDate[dateStr]++;
                                }
                                if (admDate && dateStr) {
                                    const parts = dateStr.split('/');
                                    if (parts.length === 3) {
                                        const visitDate = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
                                        const diffDays = Math.floor((visitDate - admDate) / (1000 * 60 * 60 * 24));
                                        if (diffDays > 30) {
                                            // Try modifier1 first
                                            const modifier1 = row.querySelector('input[ng-model="lineItem.modifier1"]');
                                            if (modifier1) {
                                                const m1Val = modifier1.value.trim();
                                                if (!m1Val || m1Val === '') {
                                                    modifier1.value = 'UD';
                                                    modifier1.dispatchEvent(new Event('input', { bubbles: true }));
                                                    modifier1.dispatchEvent(new Event('change', { bubbles: true }));
                                                    // Angular model update for persistence
                                                    if (window.angular) {
                                                        try {
                                                            const scope = window.angular.element(modifier1).scope();
                                                            if (scope && scope.lineItem) {
                                                                scope.$apply(() => { scope.lineItem.modifier1 = 'UD'; });
                                                            }
                                                        } catch(e) {}
                                                    }
                                                    udModifiersAdded++;
                                                } else if (m1Val !== 'UD') {
                                                    // modifier1 occupied, try modifier2
                                                    const modifier2 = row.querySelector('input[ng-model="lineItem.modifier2"]');
                                                    if (modifier2 && (!modifier2.value.trim() || modifier2.value.trim() === '')) {
                                                        modifier2.value = 'UD';
                                                        modifier2.dispatchEvent(new Event('input', { bubbles: true }));
                                                        modifier2.dispatchEvent(new Event('change', { bubbles: true }));
                                                        if (window.angular) {
                                                            try {
                                                                const scope = window.angular.element(modifier2).scope();
                                                                if (scope && scope.lineItem) {
                                                                    scope.$apply(() => { scope.lineItem.modifier2 = 'UD'; });
                                                                }
                                                            } catch(e) {}
                                                        }
                                                        udModifiersAdded++;
                                                    }
                                                }
                                                // If modifier1 already has UD, skip (already done)
                                            } else {
                                                // Try alternative selectors
                                                const allInputs = row.querySelectorAll('input[type="text"]');
                                                // Typically modifier inputs are after HCPCS/Revenue code inputs
                                                // Look for inputs with short maxlength (modifiers are 2 chars)
                                                for (const inp of allInputs) {
                                                    const maxLen = inp.getAttribute('maxlength');
                                                    if (maxLen && parseInt(maxLen) <= 4 && !inp.value.trim()) {
                                                        inp.value = 'UD';
                                                        inp.dispatchEvent(new Event('input', { bubbles: true }));
                                                        inp.dispatchEvent(new Event('change', { bubbles: true }));
                                                        udModifiersAdded++;
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    });
                    let hasMultipleSNSameDate = false;
                    const multipleDates = [];
                    for (const [date, count] of Object.entries(snVisitsByDate)) {
                        if (count > 1) { hasMultipleSNSameDate = true; multipleDates.push({ date, count }); }
                    }
                    return { udModifiersAdded, hasMultipleSNSameDate, multipleDates, snVisitsByDate, debugInfo, totalRows: rows.length };
                }, admissionDate);
                console.log(`  UD modifiers added: ${visitResult.udModifiersAdded}`);
                console.log(`  SN visits by date: ${JSON.stringify(visitResult.snVisitsByDate)}`);
                if (visitResult.debugInfo && visitResult.debugInfo.length > 0) {
                    visitResult.debugInfo.forEach(d => console.log(`    ${d}`));
                }
                console.log(`  Total rows in visits table: ${visitResult.totalRows}`);
                // VERIFICATION: Check if UD was expected but not added
                // Calculate if admission date means visits SHOULD have UD
                let udExpected = false;
                if (admissionDate) {
                    const admMonth = parseInt(admissionDate.substring(0, 2)) - 1;
                    const admDay = parseInt(admissionDate.substring(2, 4));
                    const admYear = parseInt(admissionDate.substring(4, 8));
                    const admDate = new Date(admYear, admMonth, admDay);
                    const endParts = record.billingPeriodEnd ? record.billingPeriodEnd.split('/') : [];
                    if (endParts.length === 3) {
                        const endDate = new Date(parseInt(endParts[2]), parseInt(endParts[0]) - 1, parseInt(endParts[1]));
                        const diffDays = Math.floor((endDate - admDate) / (1000 * 60 * 60 * 24));
                        if (diffDays > 30) {
                            udExpected = true;
                        }
                    }
                }
                // If UD was expected but 0 modifiers were added AND there are SN visits, this is a failure
                if (udExpected && visitResult.udModifiersAdded === 0 && Object.keys(visitResult.snVisitsByDate).length > 0) {
                    console.log(`  ⚠️  UD MODIFIER EXPECTED but not added! (${Object.keys(visitResult.snVisitsByDate).length} SN visits found)`);
                    console.log(`  ⚠️  Attempting retry: re-reading modifier fields...`);
                    // Wait for Angular digest
                    await page.waitForTimeout(2000);
                    // Retry: try setting UD again with a fresh evaluate
                    const retryResult = await page.evaluate((admDateStr) => {
                        let rows = [];
                        const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
                        if (visitsToggle) {
                            const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                            if (accordionGroup) {
                                rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                            }
                        }
                        if (rows.length === 0) {
                            const allTables = document.querySelectorAll('table.table-striped');
                            if (allTables.length > 0) {
                                const lastTable = allTables[allTables.length - 1];
                                rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                            }
                        }
                        let udAdded = 0;
                        let admDate = null;
                        if (admDateStr && admDateStr.length === 8) {
                            const month = parseInt(admDateStr.substring(0, 2)) - 1;
                            const day = parseInt(admDateStr.substring(2, 4));
                            const year = parseInt(admDateStr.substring(4, 8));
                            admDate = new Date(year, month, day);
                        }
                        rows.forEach((row) => {
                            const cells = row.querySelectorAll('td');
                            if (cells.length >= 2) {
                                const dateStr = cells[0].textContent.trim();
                                const visitType = cells[1].textContent.trim();
                                const isSN = visitType.toLowerCase().includes('skilled nursing');
                                if (isSN && admDate && dateStr) {
                                    const parts = dateStr.split('/');
                                    if (parts.length === 3) {
                                        const visitDate = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
                                        const diffDays = Math.floor((visitDate - admDate) / (1000 * 60 * 60 * 24));
                                        if (diffDays > 30) {
                                            const modifier1 = row.querySelector('input[ng-model="lineItem.modifier1"]');
                                            const modifier2 = row.querySelector('input[ng-model="lineItem.modifier2"]');
                                            // Check if UD already set
                                            if (modifier1 && modifier1.value.trim().toUpperCase() === 'UD') return;
                                            if (modifier2 && modifier2.value.trim().toUpperCase() === 'UD') return;
                                            // Try to set it
                                            if (modifier1 && (!modifier1.value.trim() || modifier1.value.trim() === '')) {
                                                modifier1.value = 'UD';
                                                modifier1.dispatchEvent(new Event('input', { bubbles: true }));
                                                modifier1.dispatchEvent(new Event('change', { bubbles: true }));
                                                if (window.angular) {
                                                    try {
                                                        const scope = window.angular.element(modifier1).scope();
                                                        if (scope && scope.lineItem) {
                                                            scope.$apply(() => { scope.lineItem.modifier1 = 'UD'; });
                                                        }
                                                    } catch(e) {}
                                                }
                                                udAdded++;
                                            } else if (modifier2 && (!modifier2.value.trim() || modifier2.value.trim() === '')) {
                                                modifier2.value = 'UD';
                                                modifier2.dispatchEvent(new Event('input', { bubbles: true }));
                                                modifier2.dispatchEvent(new Event('change', { bubbles: true }));
                                                if (window.angular) {
                                                    try {
                                                        const scope = window.angular.element(modifier2).scope();
                                                        if (scope && scope.lineItem) {
                                                            scope.$apply(() => { scope.lineItem.modifier2 = 'UD'; });
                                                        }
                                                    } catch(e) {}
                                                }
                                                udAdded++;
                                            }
                                        }
                                    }
                                }
                            }
                        });
                        return { udAdded, rowCount: rows.length };
                    }, admissionDate);
                    if (retryResult.udAdded > 0) {
                        console.log(`  ✓ RETRY SUCCESS: Added ${retryResult.udAdded} UD modifier(s) on second attempt`);
                        // Update the count
                        visitResult.udModifiersAdded = retryResult.udAdded;
                    } else {
                        console.log(`  ❌ RETRY FAILED: Still could not add UD modifier (rows: ${retryResult.rowCount})`);
                    }
                }
                // If UD was expected but STILL not added after retry, mark for manual review
                if (udExpected && visitResult.udModifiersAdded === 0 && Object.keys(visitResult.snVisitsByDate).length > 0) {
                    console.log(`  ❌ CRITICAL: UD modifier could not be added - record will NOT be approved`);
                    console.log(`  Adding to manual review list and clicking Return...`);
                    uhcMAFailedUDRecords.push({
                        mrn: record.mrn,
                        insurance: record.insurance,
                        billingPeriod: record.billingPeriodText,
                        reason: "UD modifier expected (>30 days from admission) but could not be set - Visits table rows: " + visitResult.totalRows
                    });
                    // Click Return (don't save without UD)
                    try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                        try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                    }
                    continue; // Skip save, move to next record
                }
                // If UD modifiers were added, VERIFY they persisted in the DOM
                if (visitResult.udModifiersAdded > 0) {
                    // Wait for Angular digest cycle to complete
                    await page.waitForTimeout(2000);
                    // Verify: re-read modifier values from DOM
                    const verifyResult = await page.evaluate(() => {
                        let rows = [];
                        const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
                        if (visitsToggle) {
                            const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                            if (accordionGroup) {
                                rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                            }
                        }
                        if (rows.length === 0) {
                            const allTables = document.querySelectorAll('table.table-striped');
                            if (allTables.length > 0) {
                                const lastTable = allTables[allTables.length - 1];
                                rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                            }
                        }
                        let udFound = 0;
                        let modifierValues = [];
                        rows.forEach((row) => {
                            const modifier1 = row.querySelector('input[ng-model="lineItem.modifier1"]');
                            const modifier2 = row.querySelector('input[ng-model="lineItem.modifier2"]');
                            const m1 = modifier1 ? modifier1.value.trim() : '';
                            const m2 = modifier2 ? modifier2.value.trim() : '';
                            if (m1.toUpperCase() === 'UD' || m2.toUpperCase() === 'UD') {
                                udFound++;
                            }
                            if (m1 || m2) {
                                modifierValues.push({ m1, m2 });
                            }
                        });
                        // Also check Angular model directly
                        let angularConfirmed = 0;
                        rows.forEach((row) => {
                            const modifier1 = row.querySelector('input[ng-model="lineItem.modifier1"]');
                            if (modifier1 && window.angular) {
                                try {
                                    const scope = window.angular.element(modifier1).scope();
                                    if (scope && scope.lineItem && scope.lineItem.modifier1 === 'UD') {
                                        angularConfirmed++;
                                    }
                                } catch(e) {}
                            }
                        });
                        return { udFound, angularConfirmed, modifierValues };
                    });
                    console.log(`  VERIFICATION: UD in DOM: ${verifyResult.udFound}, Angular model confirmed: ${verifyResult.angularConfirmed}`);
                    if (verifyResult.udFound === 0) {
                        console.log(`  ❌ VERIFICATION FAILED: UD not found in DOM after setting!`);
                        console.log(`  Modifier values found: ${JSON.stringify(verifyResult.modifierValues)}`);
                        // Mark for manual review - don't save without UD
                        uhcMAFailedUDRecords.push({
                            mrn: record.mrn,
                            insurance: record.insurance,
                            billingPeriod: record.billingPeriodText,
                            reason: "UD modifier was set but verification failed - not persisted in DOM"
                        });
                        try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                            try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                        }
                        continue; // Skip save
                    }
                }
                // Check if multiple SN visits on same date → TOB 327
                if (visitResult.hasMultipleSNSameDate) {
                    console.log(`  ❌ More than 1 SN visit on same date → TOB 327:`);
                    visitResult.multipleDates.forEach(d => console.log(`    ${d.date}: ${d.count} visits`));
                    needsTOB327 = true;
                    // Track this record to stay in Pending Approval (will be deselected during approval)
                    recordsMultipleSNStayInPA.push({ mrn: record.mrn, billingPeriod: record.billingPeriodText, insurance: record.insurance, reason: '2+ SN visits on same day' });
                }
                // Check if billing period is more than 30 days from admission → TOB 327
                if (!needsTOB327 && admissionDate && record.billingPeriodEnd) {
                    const admMonth = parseInt(admissionDate.substring(0, 2)) - 1;
                    const admDay = parseInt(admissionDate.substring(2, 4));
                    const admYear = parseInt(admissionDate.substring(4, 8));
                    const admDate = new Date(admYear, admMonth, admDay);
                    const endParts = record.billingPeriodEnd.split('/');
                    if (endParts.length === 3) {
                        const endDate = new Date(parseInt(endParts[2]), parseInt(endParts[0]) - 1, parseInt(endParts[1]));
                        const diffDays = Math.floor((endDate - admDate) / (1000 * 60 * 60 * 24));
                        console.log(`  Billing Period End: ${record.billingPeriodEnd}, Admission: ${admissionDate}, Days diff: ${diffDays}`);
                        if (diffDays > 30) {
                            console.log(`  ❌ Claim dates are ${diffDays} days from admission (> 30) → TOB 327`);
                            needsTOB327 = true;
                        }
                    }
                }
                // Step 7: Change TOB to 327 if needed
                if (needsTOB327) {
                    console.log(`  Step 6: Changing TOB to 327...`);
                    await page.evaluate(() => {
                        const select = document.querySelector('#typeOfBill');
                        if (select) {
                            const option327 = Array.from(select.options).find(opt => opt.text.trim() === '327 - Adjustment Claim');
                            if (option327) { select.value = option327.value; select.dispatchEvent(new Event('change', { bubbles: true })); }
                        }
                    });
                    console.log(`  ✓ Changed TOB to 327`);
                    recordsNeedingTOB327ForUHC.push(record.index);
                }
                // Step 8: Wait for Angular to fully digest before saving
                await page.waitForTimeout(2000);
                // Trigger a final Angular digest to ensure all model changes are committed
                await page.evaluate(() => {
                    if (window.angular) {
                        try {
                            const rootScope = window.angular.element(document.body).injector().get('$rootScope');
                            rootScope.$apply();
                        } catch(e) {}
                    }
                });
                await page.waitForTimeout(1000);
                // Step 9: Save and Close
                console.log(`  Step 7: Clicking Save and Close...`);
                await page.evaluate(() => { const btn = document.querySelector('#submitBtn'); if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
                await page.waitForTimeout(1000);
                await page.click('#submitBtn');
                console.log(`  ✓ Clicked Save and Close`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                // Wait for loading spinner to disappear
                try {
                    await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
                } catch (e) {}
                await page.waitForTimeout(3000);
                // Wait for table to be ready
                try {
                    await page.waitForSelector('table tbody tr', { timeout: 15000 });
                } catch (e) {}
                await page.waitForTimeout(2000);
                console.log(`  ✅ Successfully processed UHC MA record (${Math.round((Date.now() - recordStart) / 1000)}s)`);
                clearTimeout(watchdog);
            } catch (error) {
                clearTimeout(watchdog);
                const errMsg = error.message || String(error);
                console.error(`  ✗ Error processing UHC MA record:`, errMsg);
                if (errMsg.includes('Target page') || errMsg.includes('browser has been closed')) {
                    console.log(`  ❌ Browser session lost - aborting UHC MA processing`);
                    break;
                }
                try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                    try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                }
            }
        }
        console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`UHC MA SUMMARY: ${uhcMARecords.length} processed, ${recordsNeedingTOB327ForUHC.length} changed to TOB 327, ${uhcMAFailedUDRecords.length} failed UD modifier`);
        if (uhcMAFailedUDRecords.length > 0) {
            console.log(`  ⚠️  Records that FAILED UD modifier (will NOT be approved):`);
            uhcMAFailedUDRecords.forEach(r => console.log(`    - MRN: ${r.mrn}, Billing: ${r.billingPeriod}, Reason: ${r.reason}`));
        }
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    }
    // Add UHC MA failed UD records to manual review
    if (uhcMAFailedUDRecords.length > 0) {
        manualReviewRecords.push(...uhcMAFailedUDRecords);
    }
    // PROCESS COMMONWEALTH CARE ALLIANCE RECORDS (UD modifier + Occurrence Code 50)
    // This runs ALWAYS for CCA records, regardless of whether duplicates exist
    // Ensure we're on Pending Approval page before processing
    await ensureOnPendingApproval(page);
    const ccaRecords = isInsuranceSelected('commonwealth care alliance')
        ? validRecords.filter(r => r.insurance.toLowerCase().trim() === 'commonwealth care alliance')
        : [];
    if (ccaRecords.length > 0) {
        console.log(`\n=== PROCESSING COMMONWEALTH CARE ALLIANCE RECORDS ===`);
        console.log(`Found ${ccaRecords.length} Commonwealth Care Alliance record(s)`);
        console.log("  Requires: admission date check, UD modifier for >30 days, Occurrence Code 50");
        for (const record of ccaRecords) {
            // Progress logging and batch breaks
            const ccaIdx = ccaRecords.indexOf(record);
            console.log(`\nProcessing CCA record [${ccaIdx + 1}/${ccaRecords.length}]:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Insurance: ${record.insurance}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            if (!record.editButtonId) {
                console.log(`  ⚠️  No edit button found - skipping`);
                continue;
            }
            // Check stop request
            if (isStopRequested()) {
                console.log(`\n⚠️  STOP REQUESTED - Stopping CCA processing at record ${ccaIdx + 1}/${ccaRecords.length}`);
                break;
            }
            // Batch break every 20 records to prevent memory pressure
            if (ccaIdx > 0 && ccaIdx % 20 === 0) {
                console.log(`\n  ⏸️  Batch break at record ${ccaIdx}/${ccaRecords.length} - pausing 5s...`);
                await page.waitForTimeout(5000);
                // Verify page is still alive
                try {
                    const alive = page.url();
                    if (!alive || alive === 'about:blank') {
                        console.log(`  ❌ Browser session lost at batch break - aborting CCA processing`);
                        break;
                    }
                } catch (e) {
                    console.log(`  ❌ Browser session lost at batch break - aborting CCA processing`);
                    break;
                }
            }
            // Per-record timeout: 120 seconds max per CCA record
            const recordTimeoutMs = 120000;
            const recordStart = Date.now();
            const watchdog = setTimeout(() => {
                console.log(`  ⚠️  WATCHDOG: CCA record ${record.mrn} has been processing for > ${recordTimeoutMs / 1000}s`);
            }, recordTimeoutMs);
            try {
                // Step 1: Click print icon to get admission date from PDF
                console.log(`  Step 1: Getting admission date from PDF...`);
                let admissionDate = null;
                // Find print icon fresh from current page (table reloads after each save)
                let printIconId = null;
                try {
                    printIconId = await page.evaluate((mrn) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            if ((row.textContent || '').includes(mrn)) {
                                const icon = row.querySelector('label[id*="openClaimPrintView"]');
                                if (icon) return icon.id;
                            }
                        }
                        return null;
                    }, record.mrn);
                } catch (e) {}
                if (!printIconId) {
                    const claimNumber = record.editButtonId.replace('openWorksheet', '');
                    printIconId = `openClaimPrintView${claimNumber}`;
                }
                console.log(`  Print icon ID: ${printIconId}`);
                try {
                    const pdfBuffer = await extractPdfFromPrintIcon(page, printIconId);
                    if (pdfBuffer) {
                        const { extractDateOfAdmission } = await Promise.resolve().then(() => __importStar(require('./pdf-helper')));
                        admissionDate = await extractDateOfAdmission(pdfBuffer);
                        if (admissionDate) {
                            console.log(`  \u2713 Admission Date: ${admissionDate}`);
                        } else {
                            console.log(`  \u26a0\ufe0f  Could not extract admission date from PDF`);
                        }
                    } else {
                        console.log(`  \u26a0\ufe0f  Could not get PDF content`);
                    }
                } catch (pdfError) {
                    console.log(`  \u26a0\ufe0f  Error getting PDF: ${pdfError.message}`);
                }
 // Skip if no admission date (PDF failed)
 if (!admissionDate) {
 console.log(" WARNING: No admission date - skipping record (manual review)");
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "Could not extract admission date from PDF" });
 continue;
 }
                console.log(`  Step 2: Clicking edit button...`);
                await page.click(`#${record.editButtonId}`);
                console.log(`  ✓ Clicked edit button`);
                // Step 3: Wait for worksheet page to load
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                console.log(`  ✓ Worksheet page loaded`);
                // Step 4: Handle modal
                console.log(`  Step 3: Handling modal...`);
                await dismissModal(page);
                // T-code check: Look up auth from Ready tab and change TOB if needed
                let authorizationCode = null;
                if (readyTabRecords && readyTabRecords.length > 0) {
                    const matchingRecord = readyTabRecords.find(r => r.allColumns && r.allColumns.some(col => col && col.includes(record.mrn)));
                    if (matchingRecord && matchingRecord.authorization) {
                        authorizationCode = matchingRecord.authorization.trim();
                    }
                }
                if (authorizationCode && shouldChangeTOB327ForAuth(authorizationCode)) {
                    console.log(`  T-code: Auth "${authorizationCode}" triggers TOB 327`);
                    await page.evaluate(() => {
                        const select = document.querySelector('#typeOfBill');
                        if (select) {
                            const option327 = Array.from(select.options).find(opt => opt.text.trim() === '327 - Adjustment Claim');
                            if (option327) { select.value = option327.value; select.dispatchEvent(new Event('change', { bubbles: true })); }
                        }
                    });
                    console.log(`  \u2713 Changed TOB to 327`);
                }
                // Step 5: Expand Visits section and add UD modifier
                console.log(`  Step 4: Expanding Visits section...`);
                // Custom expansion for CCA: use Angular scope directly + verify table is visible
                const expandResult = await page.evaluate(() => {
                    const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                    const visitsLink = links.find(a => a.textContent.trim() === 'Visits') ||
                                       links.find(a => a.textContent.trim().includes('Visits'));
                    if (!visitsLink) return { found: false, method: 'none', error: 'No Visits toggle found' };
                    // Method 1: Angular scope - set isOpen = true
                    if (window.angular) {
                        try {
                            const scope = window.angular.element(visitsLink).scope();
                            if (scope) {
                                scope.$apply(() => { scope.isOpen = true; });
                                return { found: true, method: 'angular-scope' };
                            }
                        } catch(e) {}
                    }
                    // Method 2: Direct click with all event types
                    visitsLink.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                    visitsLink.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                    visitsLink.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                    return { found: true, method: 'click-events' };
                });
                console.log(`  Expand result: found=${expandResult.found}, method=${expandResult.method}`);
                if (!expandResult.found) {
                    console.log(`  ⚠️  ${expandResult.error}`);
                }
                // Wait for Angular to render the table rows
                await page.waitForTimeout(3000);
                // Also try Playwright native click as backup
                try {
                    const visitsHandle = await page.evaluateHandle(() => {
                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        return links.find(a => a.textContent.trim() === 'Visits') ||
                               links.find(a => a.textContent.trim().includes('Visits')) || null;
                    });
                    if (visitsHandle && visitsHandle.asElement()) {
                        await visitsHandle.asElement().scrollIntoViewIfNeeded();
                        await page.waitForTimeout(500);
                        await visitsHandle.asElement().click();
                        console.log(`  ✓ Also sent Playwright native click`);
                        await page.waitForTimeout(2000);
                    }
                } catch (e) {
                    console.log(`  Native click skipped: ${e.message}`);
                }
                // Verify: check if modifier inputs are now visible on the page
                const modifierCheck = await page.evaluate(() => {
                    const inputs = document.querySelectorAll('input[ng-model="lineItem.modifier1"]');
                    return { count: inputs.length, visible: inputs.length > 0 && inputs[0].offsetParent !== null };
                });
                console.log(`  Modifier inputs found: ${modifierCheck.count}, visible: ${modifierCheck.visible}`);
                if (modifierCheck.count === 0) {
                    // Last resort: try clicking via Angular's ng-click directly
                    console.log(`  ⚠️  No modifier inputs visible, trying ng-click trigger...`);
                    await page.evaluate(() => {
                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsLink = links.find(a => a.textContent.trim() === 'Visits');
                        if (visitsLink && window.angular) {
                            const scope = window.angular.element(visitsLink).scope();
                            if (scope) {
                                scope.$apply(() => { scope.isOpen = !scope.isOpen; });
                            }
                        }
                    });
                    await page.waitForTimeout(3000);
                }
                // Step 6: Process SN visits - add UD modifier for visits > 30 days from admission
                // Also check: if any date has > 2 SN visits, skip the claim
                console.log(`  Step 5: Processing Skilled Nursing visits for UD modifier...`);
                const visitResult = await page.evaluate((admDateStr) => {
                    // Find the Visits table - multiple strategies
                    let rows = [];
                    const debugInfo = [];
                    // Strategy 1: Find table containing modifier inputs (most reliable)
                    const allTables = document.querySelectorAll('table');
                    for (const table of allTables) {
                        const modInputs = table.querySelectorAll('input[ng-model="lineItem.modifier1"]');
                        if (modInputs.length > 0) {
                            rows = Array.from(table.querySelectorAll('tbody tr'));
                            debugInfo.push(`Strategy 1 (modifier inputs): ${rows.length} rows`);
                            break;
                        }
                    }
                    // Strategy 2: Accordion group approach
                    if (rows.length === 0) {
                        const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
                        if (visitsToggle) {
                            const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                            if (accordionGroup) {
                                rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                                debugInfo.push(`Strategy 2 (accordion-group): ${rows.length} rows`);
                            }
                        }
                    }
                    // Strategy 3: Table with "Visit Type" header
                    if (rows.length === 0) {
                        for (const table of allTables) {
                            const headers = Array.from(table.querySelectorAll('th'));
                            if (headers.some(h => h.textContent.trim() === 'Visit Type') &&
                                headers.some(h => h.textContent.trim() === 'Modifiers')) {
                                rows = Array.from(table.querySelectorAll('tbody tr'));
                                debugInfo.push(`Strategy 3 (header match): ${rows.length} rows`);
                                break;
                            }
                        }
                    }
                    // Strategy 4: Last table.table-striped
                    if (rows.length === 0) {
                        const stripedTables = document.querySelectorAll('table.table-striped');
                        if (stripedTables.length > 0) {
                            const lastTable = stripedTables[stripedTables.length - 1];
                            rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                            debugInfo.push(`Strategy 4 (last striped): ${rows.length} rows`);
                        }
                    }
                    let udModifiersAdded = 0;
                    const snVisitsByDate = {};
                    let admDate = null;
                    if (admDateStr && admDateStr.length === 8) {
                        const month = parseInt(admDateStr.substring(0, 2)) - 1;
                        const day = parseInt(admDateStr.substring(2, 4));
                        const year = parseInt(admDateStr.substring(4, 8));
                        admDate = new Date(year, month, day);
                    }
                    rows.forEach((row, idx) => {
                        const cells = row.querySelectorAll('td');
                        if (cells.length >= 2) {
                            const dateStr = cells[0].textContent.trim();
                            const visitType = cells[1].textContent.trim();
                            // Match Skilled Nursing (case-insensitive)
                            const isSN = visitType.toLowerCase().includes('skilled nursing');
                            if (idx < 3) {
                                debugInfo.push(`Row ${idx}: date="${dateStr}" type="${visitType}" isSN=${isSN}`);
                            }
                            if (isSN) {
                                // Count SN visits by date
                                if (dateStr) {
                                    if (!snVisitsByDate[dateStr]) snVisitsByDate[dateStr] = 0;
                                    snVisitsByDate[dateStr]++;
                                }
                                // Add UD modifier if > 30 days from admission
                                if (admDate && dateStr) {
                                    const parts = dateStr.split('/');
                                    if (parts.length === 3) {
                                        const visitDate = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
                                        const diffDays = Math.floor((visitDate - admDate) / (1000 * 60 * 60 * 24));
                                        if (diffDays > 30) {
                                            const modifier1 = row.querySelector('input[ng-model="lineItem.modifier1"]');
                                            if (modifier1) {
                                                const m1Val = modifier1.value.trim();
                                                if (!m1Val || m1Val === '') {
                                                    modifier1.value = 'UD';
                                                    modifier1.dispatchEvent(new Event('input', { bubbles: true }));
                                                    modifier1.dispatchEvent(new Event('change', { bubbles: true }));
                                                    // Also update Angular model
                                                    if (window.angular) {
                                                        try {
                                                            const scope = window.angular.element(modifier1).scope();
                                                            if (scope && scope.lineItem) {
                                                                scope.$apply(() => { scope.lineItem.modifier1 = 'UD'; });
                                                            }
                                                        } catch(e) {}
                                                    }
                                                    udModifiersAdded++;
                                                } else if (m1Val !== 'UD') {
                                                    const modifier2 = row.querySelector('input[ng-model="lineItem.modifier2"]');
                                                    if (modifier2 && (!modifier2.value.trim() || modifier2.value.trim() === '')) {
                                                        modifier2.value = 'UD';
                                                        modifier2.dispatchEvent(new Event('input', { bubbles: true }));
                                                        modifier2.dispatchEvent(new Event('change', { bubbles: true }));
                                                        if (window.angular) {
                                                            try {
                                                                const scope = window.angular.element(modifier2).scope();
                                                                if (scope && scope.lineItem) {
                                                                    scope.$apply(() => { scope.lineItem.modifier2 = 'UD'; });
                                                                }
                                                            } catch(e) {}
                                                        }
                                                        udModifiersAdded++;
                                                    }
                                                }
                                            } else {
                                                // Fallback: find modifier inputs by maxlength
                                                const allInputs = row.querySelectorAll('input[type="text"]');
                                                for (const inp of allInputs) {
                                                    const maxLen = inp.getAttribute('maxlength');
                                                    if (maxLen && parseInt(maxLen) <= 4 && !inp.value.trim()) {
                                                        inp.value = 'UD';
                                                        inp.dispatchEvent(new Event('input', { bubbles: true }));
                                                        inp.dispatchEvent(new Event('change', { bubbles: true }));
                                                        udModifiersAdded++;
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    });
                    // Check if any date has more than 1 SN visit (2+ SN same day → TOB 327, stay in PA)
                    let hasExcessiveSNVisits = false;
                    const excessiveDates = [];
                    for (const [date, count] of Object.entries(snVisitsByDate)) {
                        if (count > 1) {
                            hasExcessiveSNVisits = true;
                            excessiveDates.push({ date, count });
                        }
                    }
                    return { udModifiersAdded, snVisitsByDate, hasExcessiveSNVisits, excessiveDates, debugInfo, totalRows: rows.length };
                }, admissionDate);
                console.log(`  UD modifiers added: ${visitResult.udModifiersAdded}`);
                console.log(`  SN visits by date: ${JSON.stringify(visitResult.snVisitsByDate)}`);
                if (visitResult.debugInfo && visitResult.debugInfo.length > 0) {
                    visitResult.debugInfo.forEach(d => console.log(`    ${d}`));
                }
                console.log(`  Total rows in visits table: ${visitResult.totalRows}`);
                // Track if this claim has 2+ SN visits on same day → change TOB to 327 and stay in PA
                if (visitResult.hasExcessiveSNVisits) {
                    console.log(`  ❌ 2+ SN visits on same date → TOB 327, will stay in Pending Approval`);
                    visitResult.excessiveDates.forEach(d => console.log(`    ${d.date}: ${d.count} visits`));
                    record.skipApproval = true;
                    // Change TOB to 327 in the worksheet
                    await page.evaluate(() => {
                        const select = document.querySelector('#typeOfBill');
                        if (select) {
                            const option327 = Array.from(select.options).find(opt => opt.text.trim() === '327 - Adjustment Claim');
                            if (option327) { select.value = option327.value; select.dispatchEvent(new Event('change', { bubbles: true })); }
                        }
                    });
                    console.log(`  ✓ Changed TOB to 327`);
                    // Track for deselection during approval
                    recordsMultipleSNStayInPA.push({ mrn: record.mrn, billingPeriod: record.billingPeriodText, insurance: record.insurance, reason: '2+ SN visits on same day' });
                }
                // Step 7: Determine Occurrence Code 50 date
                console.log(`  Step 6: Determining Occurrence Code 50...`);
                let occurrenceCode50Date = null;
                if (admissionDate && record.billingPeriodStart) {
                    // Parse admission date (mmddyyyy format)
                    const admMonth = parseInt(admissionDate.substring(0, 2)) - 1;
                    const admDay = parseInt(admissionDate.substring(2, 4));
                    const admYear = parseInt(admissionDate.substring(4, 8));
                    const admDate = new Date(admYear, admMonth, admDay);
                    // Parse billing period start (MM/DD/YYYY format)
                    const startParts = record.billingPeriodStart.split('/');
                    if (startParts.length === 3) {
                        const billingStartDate = new Date(parseInt(startParts[2]), parseInt(startParts[0]) - 1, parseInt(startParts[1]));
                        const diffDays = Math.floor((billingStartDate - admDate) / (1000 * 60 * 60 * 24));
                        console.log(`  Billing Period Start: ${record.billingPeriodStart}, Admission: ${admissionDate}, Days diff: ${diffDays}`);
                        if (diffDays <= 60) {
                            // Scenario A: Within 60 days - Occurrence Code 50 = Admission Date
                            const admFormatted = `${admissionDate.substring(0, 2)}/${admissionDate.substring(2, 4)}/${admissionDate.substring(4, 8)}`;
                            occurrenceCode50Date = admFormatted;
                            console.log(`  ✓ Scenario A: Within 60 days → Occurrence Code 50 = Admission Date: ${occurrenceCode50Date}`);
                        } else {
                            // Scenario B: More than 60 days - need to find Recertification visit date
                            console.log(`  Scenario B: More than 60 days (${diffDays}) → Need Recertification visit date`);
                            console.log(`  Episode URL from table: ${record.billingPeriodHref || 'NOT FOUND'}`);
                            if (record.billingPeriodHref) {
                                // Step B1: Click Return to go back to Pending Approval
                                console.log(`  Clicking Return to go back to Pending Approval...`);
                                try { await page.click('#returnBtn'); } catch (e) {
                                    try { await page.click('#cancelBtn'); } catch (e2) {}
                                }
                                await page.waitForTimeout(3000);
                                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                await page.waitForTimeout(2000);
                                // Step B2: Navigate to the episode page
                                console.log(`  Navigating to episode: ${record.billingPeriodHref}`);
                                await page.goto(record.billingPeriodHref, { waitUntil: 'domcontentloaded' });
                                await page.waitForTimeout(3000);
                                // Step B3: Click "Previous Episode" link
                                const prevEpisodeExists = await page.isVisible('#previouscert');
                                if (prevEpisodeExists) {
                                    console.log(`  ✓ Clicking Previous Episode link...`);
                                    await page.click('#previouscert');
                                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                    await page.waitForTimeout(3000);
                                    // Step B4: Search for Recertification visit on Nursing tab
                                    let recertDate = await page.evaluate(() => {
                                        const rows = Array.from(document.querySelectorAll('#scheduled-task tr'));
                                        let latestRecertDate = null;
                                        for (const row of rows) {
                                            if (row.style.display === 'none' || row.classList.contains('trred')) continue;
                                            if (row.classList.contains('hRowBgImage')) continue;
                                            const cells = row.querySelectorAll('td');
                                            if (cells.length < 2) continue;
                                            const taskCell = cells[1];
                                            const taskText = taskCell ? taskCell.textContent.trim() : '';
                                            if (taskText.toLowerCase().includes('recertification')) {
                                                const statusDiv = row.querySelector('div[id^="Status"]');
                                                const status = statusDiv ? statusDiv.textContent.trim() : '';
                                                if (status.includes('Missed Visit') || status.includes('(MV)') || status.includes('Deleted')) {
                                                    continue;
                                                }
                                                const visitDateDiv = row.querySelector('div[id^="VisitDate"]');
                                                const visitDate = visitDateDiv ? visitDateDiv.textContent.trim() : '';
                                                if (visitDate && visitDate.includes('/')) {
                                                    latestRecertDate = visitDate;
                                                }
                                            }
                                        }
                                        return latestRecertDate;
                                    });
                                    // Step B5: If not found on Nursing, check Therapy tab
                                    if (!recertDate) {
                                        console.log(`  ⚠️  No Recertification on Nursing tab, checking Therapy...`);
                                        const therapyLink = await page.$('#LinkTherapy');
                                        if (therapyLink) {
                                            await therapyLink.click();
                                            await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                            await page.waitForTimeout(3000);
                                            recertDate = await page.evaluate(() => {
                                                const rows = Array.from(document.querySelectorAll('#scheduled-task tr'));
                                                let latestRecertDate = null;
                                                for (const row of rows) {
                                                    if (row.style.display === 'none' || row.classList.contains('trred')) continue;
                                                    if (row.classList.contains('hRowBgImage')) continue;
                                                    const cells = row.querySelectorAll('td');
                                                    if (cells.length < 2) continue;
                                                    const taskCell = cells[1];
                                                    const taskText = taskCell ? taskCell.textContent.trim() : '';
                                                    if (taskText.toLowerCase().includes('recertification')) {
                                                        const statusDiv = row.querySelector('div[id^="Status"]');
                                                        const status = statusDiv ? statusDiv.textContent.trim() : '';
                                                        if (status.includes('Missed Visit') || status.includes('(MV)') || status.includes('Deleted')) {
                                                            continue;
                                                        }
                                                        const visitDateDiv = row.querySelector('div[id^="VisitDate"]');
                                                        const visitDate = visitDateDiv ? visitDateDiv.textContent.trim() : '';
                                                        if (visitDate && visitDate.includes('/')) {
                                                            latestRecertDate = visitDate;
                                                        }
                                                    }
                                                }
                                                return latestRecertDate;
                                            });
                                        }
                                    }
                                    if (recertDate) {
                                        occurrenceCode50Date = recertDate;
                                        console.log(`  ✓ Scenario B: Found Recertification visit date → Occurrence Code 50 = ${occurrenceCode50Date}`);
                                    } else {
                                        console.log(`  ⚠️  No Recertification visit found in previous episode`);
                                        console.log(`  ⚠️  Record will NOT be processed - staying in Pending Approval`);
                                        record.skipApproval = true;
                                    }
                                } else {
                                    console.log(`  ⚠️  No Previous Episode link found on episode page`);
                                    console.log(`  ⚠️  Record will NOT be processed - staying in Pending Approval`);
                                    record.skipApproval = true;
                                }
                                // Step B6: Navigate back to Pending Approval
                                console.log(`  Navigating back to Pending Approval...`);
                                await page.goto(page.url().split('/AM/Patient')[0] + '/EHR/#/AM/billing/claims-manager/managed-care/approve-claims', { waitUntil: 'domcontentloaded' });
                                await page.waitForTimeout(3000);
                                // Re-select insurance
                                try {
                                    await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 10000 });
                                    await page.selectOption('select[ng-model="insuranceKey"]', '12');
                                    await page.waitForTimeout(3000);
                                } catch (e) { console.log(`  ⚠️  Could not re-select insurance after navigation`); }
                                // Step B7: Re-open claim worksheet to set values
                                console.log(`  Re-opening claim worksheet...`);
                                try {
                                    await page.waitForSelector(`#${record.editButtonId}`, { timeout: 15000 });
                                    await page.click(`#${record.editButtonId}`);
                                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                    await page.waitForTimeout(3000);
                                    // Handle modal
                                    await dismissModal(page);
                                    console.log(`  ✓ Re-opened claim worksheet`);
                                    // CRITICAL: Re-apply UD modifier (was lost when we clicked Return earlier)
                                    console.log(`  Re-expanding Visits and re-applying UD modifier...`);
                                    // Expand visits via Angular scope
                                    await page.evaluate(() => {
                                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                                        const visitsLink = links.find(a => a.textContent.trim() === 'Visits') ||
                                                           links.find(a => a.textContent.trim().includes('Visits'));
                                        if (visitsLink && window.angular) {
                                            try {
                                                const scope = window.angular.element(visitsLink).scope();
                                                if (scope) { scope.$apply(() => { scope.isOpen = true; }); }
                                            } catch(e) {}
                                        }
                                    });
                                    await page.waitForTimeout(2000);
                                    // Native click backup
                                    try {
                                        const vh = await page.evaluateHandle(() => {
                                            const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                                            return links.find(a => a.textContent.trim() === 'Visits') ||
                                                   links.find(a => a.textContent.trim().includes('Visits')) || null;
                                        });
                                        if (vh && vh.asElement()) {
                                            await vh.asElement().scrollIntoViewIfNeeded();
                                            await page.waitForTimeout(500);
                                            await vh.asElement().click();
                                            await page.waitForTimeout(2000);
                                        }
                                    } catch (e) {}
                                    // Re-apply UD modifiers
                                    const reapplyResult = await page.evaluate((admDateStr) => {
                                        let rows = [];
                                        const allTables = document.querySelectorAll('table');
                                        for (const table of allTables) {
                                            if (table.querySelectorAll('input[ng-model="lineItem.modifier1"]').length > 0) {
                                                rows = Array.from(table.querySelectorAll('tbody tr'));
                                                break;
                                            }
                                        }
                                        let udAdded = 0;
                                        let admDate = null;
                                        if (admDateStr && admDateStr.length === 8) {
                                            const month = parseInt(admDateStr.substring(0, 2)) - 1;
                                            const day = parseInt(admDateStr.substring(2, 4));
                                            const year = parseInt(admDateStr.substring(4, 8));
                                            admDate = new Date(year, month, day);
                                        }
                                        rows.forEach((row) => {
                                            const cells = row.querySelectorAll('td');
                                            if (cells.length >= 2) {
                                                const dateStr = cells[0].textContent.trim();
                                                const visitType = cells[1].textContent.trim();
                                                const isSN = visitType.toLowerCase().includes('skilled nursing');
                                                if (isSN && admDate && dateStr) {
                                                    const parts = dateStr.split('/');
                                                    if (parts.length === 3) {
                                                        const visitDate = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
                                                        const diffDays = Math.floor((visitDate - admDate) / (1000 * 60 * 60 * 24));
                                                        if (diffDays > 30) {
                                                            const modifier1 = row.querySelector('input[ng-model="lineItem.modifier1"]');
                                                            const modifier2 = row.querySelector('input[ng-model="lineItem.modifier2"]');
                                                            // Skip if already has UD
                                                            if (modifier1 && modifier1.value.trim().toUpperCase() === 'UD') return;
                                                            if (modifier2 && modifier2.value.trim().toUpperCase() === 'UD') return;
                                                            if (modifier1 && (!modifier1.value.trim())) {
                                                                modifier1.value = 'UD';
                                                                modifier1.dispatchEvent(new Event('input', { bubbles: true }));
                                                                modifier1.dispatchEvent(new Event('change', { bubbles: true }));
                                                                if (window.angular) {
                                                                    try {
                                                                        const scope = window.angular.element(modifier1).scope();
                                                                        if (scope && scope.lineItem) {
                                                                            scope.$apply(() => { scope.lineItem.modifier1 = 'UD'; });
                                                                        }
                                                                    } catch(e) {}
                                                                }
                                                                udAdded++;
                                                            } else if (modifier1 && modifier1.value.trim().toUpperCase() !== 'UD' && modifier2 && (!modifier2.value.trim())) {
                                                                modifier2.value = 'UD';
                                                                modifier2.dispatchEvent(new Event('input', { bubbles: true }));
                                                                modifier2.dispatchEvent(new Event('change', { bubbles: true }));
                                                                if (window.angular) {
                                                                    try {
                                                                        const scope = window.angular.element(modifier2).scope();
                                                                        if (scope && scope.lineItem) {
                                                                            scope.$apply(() => { scope.lineItem.modifier2 = 'UD'; });
                                                                        }
                                                                    } catch(e) {}
                                                                }
                                                                udAdded++;
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        });
                                        return { udAdded, rowCount: rows.length };
                                    }, admissionDate);
                                    console.log(`  UD modifiers re-applied: ${reapplyResult.udAdded} (rows: ${reapplyResult.rowCount})`);
                                } catch (navError) {
                                    console.log(`  ⚠️  Could not re-open claim worksheet: ${navError.message}`);
                                }
                            } else {
                                // No billing period link available - fall back to admission date
                                const admFormatted = `${admissionDate.substring(0, 2)}/${admissionDate.substring(2, 4)}/${admissionDate.substring(4, 8)}`;
                                occurrenceCode50Date = admFormatted;
                                console.log(`  ⚠️  No billing period link available, using Admission Date: ${occurrenceCode50Date}`);
                            }
                        }
                    }
                } else {
                    console.log(`  ⚠️  Missing admission date or billing period start - cannot determine Occurrence Code 50`);
                }
                // Step 8: Set Occurrence Code 50 in the claim worksheet
                if (occurrenceCode50Date) {
                    console.log(`  Step 7: Setting Occurrence Code 50 = ${occurrenceCode50Date}...`);
                    // Directly set the value on the first empty occurrence code slot via Angular model
                    const occResult = await page.evaluate((args) => {
                        const dateVal = args.dateVal;
                        const results = { success: false, slot: 0, methods: [], verifiedCode: '', verifiedDate: '' };
                        // Find first empty slot
                        let targetSlot = 0;
                        for (let i = 1; i <= 8; i++) {
                            const codeInput = document.querySelector(`#occurenceCode${i}`);
                            if (codeInput) {
                                const val = codeInput.value;
                                if (!val || val.trim() === '') {
                                    targetSlot = i;
                                    break;
                                }
                                if (val === '50') {
                                    targetSlot = i;
                                    break;
                                }
                            }
                        }
                        if (!targetSlot) {
                            results.methods.push('no-empty-slot');
                            return results;
                        }
                        results.slot = targetSlot;
                        const codeInput = document.querySelector(`#occurenceCode${targetSlot}`);
                        const dateInput = document.querySelector(`#occurenceDate${targetSlot}`);
                        // Set the code value
                        if (codeInput) {
                            codeInput.value = '50';
                            codeInput.dispatchEvent(new Event('input', { bubbles: true }));
                            codeInput.dispatchEvent(new Event('change', { bubbles: true }));
                            results.methods.push('code-input-direct');
                        }
                        // Set the date value
                        if (dateInput) {
                            dateInput.value = dateVal;
                            dateInput.dispatchEvent(new Event('input', { bubbles: true }));
                            dateInput.dispatchEvent(new Event('change', { bubbles: true }));
                            dateInput.dispatchEvent(new Event('blur', { bubbles: true }));
                            results.methods.push('date-input-direct');
                        }
                        // Update Angular scope/model
                        try {
                            if (window.angular && codeInput) {
                                const scope = window.angular.element(codeInput).scope();
                                if (scope && scope.claim) {
                                    scope.$apply(() => {
                                        // Try setting as Select2 data object
                                        scope.claim[`occurenceCode${targetSlot}Select2`] = { id: '50', text: '50' };
                                    });
                                    results.methods.push('angular-scope-object');
                                }
                            }
                        } catch (e) {
                            results.methods.push('angular-obj-err: ' + e.message);
                            // Try as string
                            try {
                                if (window.angular && codeInput) {
                                    const scope = window.angular.element(codeInput).scope();
                                    if (scope && scope.claim) {
                                        scope.$apply(() => {
                                            scope.claim[`occurenceCode${targetSlot}Select2`] = '50';
                                        });
                                        results.methods.push('angular-scope-string');
                                    }
                                }
                            } catch (e2) { results.methods.push('angular-str-err: ' + e2.message); }
                        }
                        // Also try jQuery Select2 API
                        try {
                            const $ = window.jQuery;
                            if ($ && $.fn.select2) {
                                $(`#occurenceCode${targetSlot}`).select2('data', { id: '50', text: '50' });
                                $(`#occurenceCode${targetSlot}`).trigger('change');
                                results.methods.push('jquery-select2-data');
                            }
                        } catch (e) { results.methods.push('jquery-err: ' + e.message); }
                        // Update Angular scope for date too
                        try {
                            if (window.angular && dateInput) {
                                const scope = window.angular.element(dateInput).scope();
                                if (scope && scope.claim) {
                                    scope.$apply(() => {
                                        scope.claim[`occurenceDate${targetSlot}`] = dateVal;
                                    });
                                    results.methods.push('date-angular-scope');
                                }
                            }
                        } catch (e) { results.methods.push('date-angular-err: ' + e.message); }
                        // Verify
                        results.verifiedCode = codeInput ? codeInput.value : '';
                        results.verifiedDate = dateInput ? dateInput.value : '';
                        const select2Text = document.querySelector(`#s2id_occurenceCode${targetSlot} .select2-chosen`);
                        results.select2Display = select2Text ? select2Text.textContent.trim() : '';
                        results.success = true;
                        return results;
                    }, { dateVal: occurrenceCode50Date });
                    console.log(`  Slot: ${occResult.slot}`);
                    console.log(`  Methods: ${occResult.methods.join(', ')}`);
                    console.log(`  Verified Code: "${occResult.verifiedCode}", Date: "${occResult.verifiedDate}"`);
                    console.log(`  Select2 Display: "${occResult.select2Display}"`);
                    if (occResult.success) {
                        console.log(`  ✓ Occurrence Code 50 = ${occurrenceCode50Date} set in slot ${occResult.slot}`);
                    } else {
                        console.log(`  ⚠️  Could not set Occurrence Code 50`);
                    }
                }
                // Step 9: Save and Close
                console.log(`  Step 8: Clicking Save and Close...`);
                await page.evaluate(() => { const btn = document.querySelector('#submitBtn'); if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
                await page.waitForTimeout(1000);
                await page.click('#submitBtn');
                console.log(`  ✓ Clicked Save and Close`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                // Wait for loading spinner to disappear
                try {
                    await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
                } catch (e) {}
                await page.waitForTimeout(3000);
                // Wait for table to be ready
                try {
                    await page.waitForSelector('table tbody tr', { timeout: 15000 });
                } catch (e) {}
                await page.waitForTimeout(2000);
                console.log(`  ✅ Successfully processed CCA record (${Math.round((Date.now() - recordStart) / 1000)}s)`);
                clearTimeout(watchdog);
            } catch (error) {
                clearTimeout(watchdog);
                const errMsg = error.message || String(error);
                console.error(`  ✗ Error processing CCA record:`, errMsg);
                if (errMsg.includes('Target page') || errMsg.includes('browser has been closed')) {
                    console.log(`  ❌ Browser session lost - aborting CCA processing`);
                    break;
                }
                try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                    try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                }
                // Verify browser is still alive after error
                try {
                    const url = page.url();
                    if (!url || url === 'about:blank') {
                        console.log(`  ❌ Browser session lost - aborting CCA processing`);
                        break;
                    }
                } catch (e) {
                    console.log(`  ❌ Browser session lost - aborting CCA processing`);
                    break;
                }
            }
        }
        console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`CCA SUMMARY: ${ccaRecords.length} processed`);
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    }
    // PROCESS TUFTS HEALTH PLAN RECORDS (2+ SN visits on same day → TOB 327, stay in PA)
    await ensureOnPendingApproval(page);
    const tuftsRecords = isInsuranceSelected('tufts health plan')
        ? validRecords.filter(r => r.insurance.toLowerCase().trim() === 'tufts health plan')
        : [];
    if (tuftsRecords.length > 0) {
        console.log(`\n=== PROCESSING TUFTS HEALTH PLAN RECORDS ===`);
        console.log(`Found ${tuftsRecords.length} Tufts Health Plan record(s)`);
        console.log("  Checking for more than 2 SN visits on same day → TOB 327 (stay in PA)");
        for (const record of tuftsRecords) {
            console.log(`\nChecking Tufts record:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            if (!record.editButtonId) {
                console.log(`  ⚠️  No edit button found - skipping`);
                continue;
            }
            if (isStopRequested()) {
                console.log(`\n⚠️  STOP REQUESTED - Stopping Tufts processing`);
                break;
            }
            try {
                // Open claim worksheet
                await page.click(`#${record.editButtonId}`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                await dismissModal(page);
                // Expand Visits section
                await page.evaluate(() => {
                    const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                    const visitsLink = links.find(a => a.textContent.trim() === 'Visits') ||
                                       links.find(a => a.textContent.trim().includes('Visits'));
                    if (visitsLink && window.angular) {
                        try {
                            const scope = window.angular.element(visitsLink).scope();
                            if (scope) { scope.$apply(() => { scope.isOpen = true; }); }
                        } catch(e) {}
                    }
                });
                await page.waitForTimeout(2000);
                try {
                    const vh = await page.evaluateHandle(() => {
                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        return links.find(a => a.textContent.trim() === 'Visits') ||
                               links.find(a => a.textContent.trim().includes('Visits')) || null;
                    });
                    if (vh && vh.asElement()) {
                        await vh.asElement().scrollIntoViewIfNeeded();
                        await page.waitForTimeout(500);
                        await vh.asElement().click();
                        await page.waitForTimeout(2000);
                    }
                } catch (e) {}
                // Count SN visits by date
                const snCheck = await page.evaluate(() => {
                    let rows = [];
                    const allTables = document.querySelectorAll('table');
                    for (const table of allTables) {
                        if (table.querySelectorAll('input[ng-model="lineItem.modifier1"]').length > 0) {
                            rows = Array.from(table.querySelectorAll('tbody tr'));
                            break;
                        }
                    }
                    const snVisitsByDate = {};
                    rows.forEach((row) => {
                        const cells = row.querySelectorAll('td');
                        if (cells.length >= 2) {
                            const dateStr = cells[0].textContent.trim();
                            const visitType = cells[1].textContent.trim();
                            if (visitType.toLowerCase().includes('skilled nursing') && dateStr) {
                                if (!snVisitsByDate[dateStr]) snVisitsByDate[dateStr] = 0;
                                snVisitsByDate[dateStr]++;
                            }
                        }
                    });
                    let hasMultiple = false;
                    const multipleDates = [];
                    for (const [date, count] of Object.entries(snVisitsByDate)) {
                        if (count > 2) { hasMultiple = true; multipleDates.push({ date, count }); }
                    }
                    return { hasMultiple, multipleDates, snVisitsByDate, totalRows: rows.length };
                });
                if (snCheck.hasMultiple) {
                    console.log(`  ❌ More than 2 SN visits on same date → TOB 327, will stay in PA`);
                    snCheck.multipleDates.forEach(d => console.log(`    ${d.date}: ${d.count} visits`));
                    // Change TOB to 327
                    await page.evaluate(() => {
                        const select = document.querySelector('#typeOfBill');
                        if (select) {
                            const option327 = Array.from(select.options).find(opt => opt.text.trim() === '327 - Adjustment Claim');
                            if (option327) { select.value = option327.value; select.dispatchEvent(new Event('change', { bubbles: true })); }
                        }
                    });
                    console.log(`  ✓ Changed TOB to 327`);
                    // Save and Close
                    await page.evaluate(() => { const btn = document.querySelector('#submitBtn'); if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
                    await page.waitForTimeout(1000);
                    await page.click('#submitBtn');
                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                    await page.waitForTimeout(3000);
                    try { await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 }); } catch (e) {}
                    await page.waitForTimeout(2000);
                    // Track for deselection
                    recordsMultipleSNStayInPA.push({ mrn: record.mrn, billingPeriod: record.billingPeriodText, insurance: record.insurance, reason: '2+ SN visits on same day' });
                    console.log(`  ✅ Saved with TOB 327 - will stay in Pending Approval`);
                } else {
                    console.log(`  ✓ No multiple SN visits on same day - returning without changes`);
                    // Return without saving
                    try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                        try { await page.click('#cancelBtn'); await page.waitForTimeout(3000); } catch (e2) {}
                    }
                }
            } catch (error) {
                console.error(`  ✗ Error checking Tufts record:`, error.message || error);
                try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                    try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                }
            }
        }
        console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`TUFTS SUMMARY: ${tuftsRecords.length} checked, ${recordsMultipleSNStayInPA.filter(r => r.insurance.toLowerCase() === 'tufts health plan').length} have 2+ SN same day (TOB 327, staying in PA)`);
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    }
    // PROCESS UCSD / UCSD COMMERCIAL RECORDS (Occurrence Code 50 + Value Codes 61/85)
    // This runs ALWAYS for UCSD records, regardless of whether duplicates exist
    const ucsdRecords = (isInsuranceSelected('ucsd') || isInsuranceSelected('ucsd commercial'))
        ? validRecords.filter(r => {
            const ins = r.insurance.toLowerCase().trim();
            return ins === 'ucsd' || ins === 'ucsd commercial';
        })
        : [];
    if (ucsdRecords.length > 0) {
        console.log(`\n=== PROCESSING UCSD / UCSD COMMERCIAL RECORDS ===`);
        console.log(`Found ${ucsdRecords.length} UCSD record(s)`);
        console.log("  Requires: Occurrence Code 50, Value Code 61 (CBSA), Value Code 85 (FIPS)");
        // Load Value Codes Information spreadsheet for ZIP lookup
        let valueCodesData = null;
        try {
            const valueCodesPath = path.join(__dirname, '..', 'value-codes-lookup.json');
            const vcJson = JSON.parse(fs.readFileSync(valueCodesPath, 'utf8'));
            valueCodesData = vcJson;
            console.log(`  ✓ Loaded Value Codes: ${Object.keys(vcJson).length} ZIP entries`);
        } catch (vcError) {
            console.log(`  ⚠️  Could not load value-codes-lookup.json: ${vcError.message}`);
            console.log(`  ⚠️  UCSD records cannot be processed without Value Codes data`);
        }
        if (valueCodesData) {
            for (const record of ucsdRecords) {
                console.log(`\nProcessing UCSD record:`);
                console.log(`  MRN: ${record.mrn}`);
                console.log(`  Insurance: ${record.insurance}`);
                console.log(`  Billing Period: ${record.billingPeriodText}`);
                if (!record.editButtonId) {
                    console.log(`  ⚠️  No edit button found - skipping`);
                    continue;
                }
                try {
                    // Step 1: Click print icon to get admission date from PDF
                    console.log(`  Step 1: Getting admission date from PDF...`);
                    let admissionDate = null;
                    // Find print icon fresh from current page
                    let printIconId = null;
                    try {
                        printIconId = await page.evaluate((mrn) => {
                            const rows = Array.from(document.querySelectorAll('table tbody tr'));
                            for (const row of rows) {
                                if ((row.textContent || '').includes(mrn)) {
                                    const icon = row.querySelector('label[id*="openClaimPrintView"]');
                                    if (icon) return icon.id;
                                }
                            }
                            return null;
                        }, record.mrn);
                    } catch (e) {}
                    if (!printIconId) {
                        const claimNumber = record.editButtonId.replace('openWorksheet', '');
                        printIconId = `openClaimPrintView${claimNumber}`;
                    }
                    console.log(`  Print icon ID: ${printIconId}`);
                    try {
                            const pdfBuffer = await extractPdfFromPrintIcon(page, printIconId);
                        if (pdfBuffer) {
                                const { extractDateOfAdmission } = await Promise.resolve().then(() => __importStar(require('./pdf-helper')));
                            admissionDate = await extractDateOfAdmission(pdfBuffer);
                            if (admissionDate) {
                                    console.log(`  \u2713 Admission Date: ${admissionDate}`);
                                } else {
                                    console.log(`  \u26a0\ufe0f  Could not extract admission date from PDF`);
                        }
                        } else {
                                    console.log(`  \u26a0\ufe0f  Could not get PDF content`);
                    }
                    } catch (pdfError) {
                            console.log(`  \u26a0\ufe0f  Error getting PDF: ${pdfError.message}`);
                }
                    console.log(`  Step 2: Determining Occurrence Code 50...`);
                    let occurrenceCode50Date = null;
                    if (admissionDate && record.billingPeriodEnd) {
                        // Parse admission date (mmddyyyy format)
                        const admMonth = parseInt(admissionDate.substring(0, 2)) - 1;
                        const admDay = parseInt(admissionDate.substring(2, 4));
                        const admYear = parseInt(admissionDate.substring(4, 8));
                        const admDate = new Date(admYear, admMonth, admDay);
                        // Parse billing period END date (MM/DD/YYYY format)
                        const endParts = record.billingPeriodEnd.split('/');
                        if (endParts.length === 3) {
                            const billingEndDate = new Date(parseInt(endParts[2]), parseInt(endParts[0]) - 1, parseInt(endParts[1]));
                            const diffDays = Math.floor((billingEndDate - admDate) / (1000 * 60 * 60 * 24));
                            console.log(`  Billing Period End: ${record.billingPeriodEnd}, Admission: ${admissionDate}, Days diff: ${diffDays}`);
                            if (diffDays <= 60) {
                                // SCENARIO A: Within 60 days - OC50 = Admission Date
                                const admFormatted = `${admissionDate.substring(0, 2)}/${admissionDate.substring(2, 4)}/${admissionDate.substring(4, 8)}`;
                                occurrenceCode50Date = admFormatted;
                                console.log(`  ✓ Scenario A: Within 60 days → OC50 = Admission Date: ${occurrenceCode50Date}`);
                            } else {
                                // SCENARIO B: More than 60 days - find Recertification visit date
                                console.log(`  Scenario B: More than 60 days (${diffDays}) → Need Recertification visit date`);
                                console.log(`  Episode URL from table: ${record.billingPeriodHref || 'NOT FOUND'}`);
                                if (record.billingPeriodHref) {
                                    // Navigate to episode page
                                    console.log(`  Navigating to episode: ${record.billingPeriodHref}`);
                                    await page.goto(record.billingPeriodHref, { waitUntil: 'domcontentloaded' });
                                    await page.waitForTimeout(3000);
                                    // Click "Previous Episode" link
                                    const prevEpisodeExists = await page.isVisible('#previouscert');
                                    if (prevEpisodeExists) {
                                        console.log(`  ✓ Clicking Previous Episode link...`);
                                        await page.click('#previouscert');
                                        await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                        await page.waitForTimeout(3000);
                                        // Search for Recertification visit on Nursing tab
                                        let recertDate = await page.evaluate(() => {
                                            const rows = Array.from(document.querySelectorAll('#scheduled-task tr'));
                                            let latestRecertDate = null;
                                            for (const row of rows) {
                                                if (row.style.display === 'none' || row.classList.contains('trred')) continue;
                                                if (row.classList.contains('hRowBgImage')) continue;
                                                const cells = row.querySelectorAll('td');
                                                if (cells.length < 2) continue;
                                                const taskCell = cells[1];
                                                const taskText = taskCell ? taskCell.textContent.trim() : '';
                                                if (taskText.toLowerCase().includes('recertification')) {
                                                    const statusDiv = row.querySelector('div[id^="Status"]');
                                                    const status = statusDiv ? statusDiv.textContent.trim() : '';
                                                    if (status.includes('Missed Visit') || status.includes('(MV)') || status.includes('Deleted')) {
                                                        continue;
                                                    }
                                                    const visitDateDiv = row.querySelector('div[id^="VisitDate"]');
                                                    const visitDate = visitDateDiv ? visitDateDiv.textContent.trim() : '';
                                                    if (visitDate && visitDate.includes('/')) {
                                                        latestRecertDate = visitDate;
                                                    }
                                                }
                                            }
                                            return latestRecertDate;
                                        });
                                        // If not found on Nursing, check Therapy tab
                                        if (!recertDate) {
                                            console.log(`  ⚠️  No Recertification on Nursing tab, checking Therapy...`);
                                            const therapyLink = await page.$('#LinkTherapy');
                                            if (therapyLink) {
                                                await therapyLink.click();
                                                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                                await page.waitForTimeout(3000);
                                                recertDate = await page.evaluate(() => {
                                                    const rows = Array.from(document.querySelectorAll('#scheduled-task tr'));
                                                    let latestRecertDate = null;
                                                    for (const row of rows) {
                                                        if (row.style.display === 'none' || row.classList.contains('trred')) continue;
                                                        if (row.classList.contains('hRowBgImage')) continue;
                                                        const cells = row.querySelectorAll('td');
                                                        if (cells.length < 2) continue;
                                                        const taskCell = cells[1];
                                                        const taskText = taskCell ? taskCell.textContent.trim() : '';
                                                        if (taskText.toLowerCase().includes('recertification')) {
                                                            const statusDiv = row.querySelector('div[id^="Status"]');
                                                            const status = statusDiv ? statusDiv.textContent.trim() : '';
                                                            if (status.includes('Missed Visit') || status.includes('(MV)') || status.includes('Deleted')) {
                                                                continue;
                                                            }
                                                            const visitDateDiv = row.querySelector('div[id^="VisitDate"]');
                                                            const visitDate = visitDateDiv ? visitDateDiv.textContent.trim() : '';
                                                            if (visitDate && visitDate.includes('/')) {
                                                                latestRecertDate = visitDate;
                                                            }
                                                        }
                                                    }
                                                    return latestRecertDate;
                                                });
                                            }
                                        }
                                        if (recertDate) {
                                            occurrenceCode50Date = recertDate;
                                            console.log(`  ✓ Scenario B: Found Recertification visit date → OC50 = ${occurrenceCode50Date}`);
                                        } else {
                                            console.log(`  ⚠️  No Recertification visit found in previous episode`);
                                            console.log(`  ⚠️  Record will NOT be processed - staying in Pending Approval`);
                                            record.skipApproval = true;
                                        }
                                    } else {
                                        console.log(`  ⚠️  No Previous Episode link found`);
                                        console.log(`  ⚠️  Record will NOT be processed - staying in Pending Approval`);
                                        record.skipApproval = true;
                                    }
                                    // Navigate back to Pending Approval
                                    console.log(`  Navigating back to Pending Approval...`);
                                    await page.goto(page.url().split('/AM/Patient')[0] + '/EHR/#/AM/billing/claims-manager/managed-care/approve-claims', { waitUntil: 'domcontentloaded' });
                                    await page.waitForTimeout(3000);
                                    // Re-select insurance
                                    try {
                                        await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 10000 });
                                        await page.selectOption('select[ng-model="insuranceKey"]', '12');
                                        await page.waitForTimeout(3000);
                                    } catch (e) { console.log(`  ⚠️  Could not re-select insurance after navigation`); }
                                } else {
                                    // No billing period link - fall back to admission date
                                    const admFormatted = `${admissionDate.substring(0, 2)}/${admissionDate.substring(2, 4)}/${admissionDate.substring(4, 8)}`;
                                    occurrenceCode50Date = admFormatted;
                                    console.log(`  ⚠️  No billing period link available, using Admission Date: ${occurrenceCode50Date}`);
                                }
                            }
                        }
                    } else {
                        console.log(`  ⚠️  Missing admission date or billing period end - cannot determine OC50`);
                    }
                    // STEP 3: Open claim edit screen
                    console.log(`  Step 3: Opening claim edit screen...`);
                    await page.waitForSelector(`#${record.editButtonId}`, { timeout: 15000 });
                    await page.click(`#${record.editButtonId}`);
                    console.log(`  ✓ Clicked edit button`);
                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                    await page.waitForTimeout(3000);
                    // Handle Helpful Suggestion modal
                    await dismissModal(page);
                    console.log(`  ✓ Worksheet loaded`);
                    // STEP 4: Extract patient ZIP code from the worksheet
                    console.log(`  Step 4: Extracting patient ZIP code...`);
                    const patientZip = await extractPatientZip(page);
                    let zipCode5 = null;
                    if (patientZip) {
                        zipCode5 = patientZip.substring(0, 5);
                        console.log(`  ✓ Patient ZIP: ${patientZip} → Using: ${zipCode5}`);
                    } else {
                        console.log(`  ⚠️  Could not find patient ZIP on worksheet`);
                        console.log(`  ⚠️  Cannot process Value Codes without ZIP - skipping record`);
                        // Click Return/Cancel to go back
                        try { await page.click('#returnBtn'); } catch (e) {
                            try { await page.click('#cancelBtn'); } catch (e2) {}
                        }
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    // STEP 4b: Lookup ZIP in Value Codes spreadsheet
                    console.log(`  Step 4b: Looking up ZIP ${zipCode5} in Value Codes...`);
                    const vcMatch = valueCodesData[zipCode5] || null;
                    let valueCode61 = null;
                    let valueCode85 = null;
                    if (vcMatch) {
                        valueCode61 = String(vcMatch.cbsa || '').trim();
                        valueCode85 = String(vcMatch.fips || '').trim();
                        console.log(`  ✓ Found ZIP ${zipCode5}:`);
                        console.log(`    Value Code 61 (CBSA): ${valueCode61}`);
                        console.log(`    Value Code 85 (FIPS): ${valueCode85}`);
                    } else {
                        console.log(`  ⚠️  ZIP ${zipCode5} NOT FOUND in Value Codes Information`);
                        console.log(`  ⚠️  Cannot process this record - skipping`);
                        // Click Return/Cancel to go back
                        try { await page.click('#returnBtn'); } catch (e) {
                            try { await page.click('#cancelBtn'); } catch (e2) {}
                        }
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    // STEP 5: Set Occurrence Code 50
                    let oc50Success = false;
                    if (occurrenceCode50Date) {
                        console.log(`  Step 5: Setting Occurrence Code 50 = ${occurrenceCode50Date}...`);
                        const occResult = await page.evaluate((args) => {
                            const dateVal = args.dateVal;
                            const results = { success: false, slot: 0, methods: [] };
                            // Find first empty occurrence code slot
                            let targetSlot = 0;
                            for (let i = 1; i <= 8; i++) {
                                const codeInput = document.querySelector(`#occurenceCode${i}`);
                                if (codeInput) {
                                    const val = codeInput.value;
                                    if (!val || val.trim() === '') {
                                        targetSlot = i;
                                        break;
                                    }
                                    if (val === '50') {
                                        targetSlot = i;
                                        break;
                                    }
                                }
                            }
                            if (!targetSlot) { results.methods.push('no-empty-slot'); return results; }
                            results.slot = targetSlot;
                            const codeInput = document.querySelector(`#occurenceCode${targetSlot}`);
                            const dateInput = document.querySelector(`#occurenceDate${targetSlot}`);
                            // Set code value
                            if (codeInput) {
                                codeInput.value = '50';
                                codeInput.dispatchEvent(new Event('input', { bubbles: true }));
                                codeInput.dispatchEvent(new Event('change', { bubbles: true }));
                                results.methods.push('code-input-direct');
                            }
                            // Set date value
                            if (dateInput) {
                                dateInput.value = dateVal;
                                dateInput.dispatchEvent(new Event('input', { bubbles: true }));
                                dateInput.dispatchEvent(new Event('change', { bubbles: true }));
                                dateInput.dispatchEvent(new Event('blur', { bubbles: true }));
                                results.methods.push('date-input-direct');
                            }
                            // Update Angular scope
                            try {
                                if (window.angular && codeInput) {
                                    const scope = window.angular.element(codeInput).scope();
                                    if (scope && scope.claim) {
                                        scope.$apply(() => {
                                            scope.claim[`occurenceCode${targetSlot}Select2`] = { id: '50', text: '50' };
                                        });
                                        results.methods.push('angular-scope');
                                    }
                                }
                            } catch (e) { results.methods.push('angular-err: ' + e.message); }
                            // jQuery Select2 API
                            try {
                                const $ = window.jQuery;
                                if ($ && $.fn.select2) {
                                    $(`#occurenceCode${targetSlot}`).select2('data', { id: '50', text: '50' });
                                    $(`#occurenceCode${targetSlot}`).trigger('change');
                                    results.methods.push('jquery-select2');
                                }
                            } catch (e) { results.methods.push('jquery-err: ' + e.message); }
                            // Angular scope for date
                            try {
                                if (window.angular && dateInput) {
                                    const scope = window.angular.element(dateInput).scope();
                                    if (scope && scope.claim) {
                                        scope.$apply(() => {
                                            scope.claim[`occurenceDate${targetSlot}`] = dateVal;
                                        });
                                        results.methods.push('date-angular-scope');
                                    }
                                }
                            } catch (e) { results.methods.push('date-angular-err: ' + e.message); }
                            results.success = true;
                            return results;
                        }, { dateVal: occurrenceCode50Date });
                        console.log(`  OC50 Slot: ${occResult.slot}, Methods: ${occResult.methods.join(', ')}`);
                        oc50Success = occResult.success;
                        if (occResult.success) {
                            console.log(`  ✓ Occurrence Code 50 = ${occurrenceCode50Date} set in slot ${occResult.slot}`);
                        } else {
                            console.log(`  ⚠️  Could not set Occurrence Code 50`);
                        }
                    } else {
                        console.log(`  ⚠️  No OC50 date determined - skipping OC50`);
                    }
                    // STEP 6: Set Value Code 61 (CBSA)
                    console.log(`  Step 6: Setting Value Code 61 (CBSA) = ${valueCode61}...`);
                    const vc61Result = await page.evaluate((args) => {
                        const vcValue = args.vcValue;
                        const results = { success: false, slot: 1, methods: [] };
                        // Value Code 61 goes in slot 1 (fixed)
                        // The select has option value "0" = 61, "1" = 85
                        const codeSelect = document.querySelector('#valueCode1');
                        const amountInput = document.querySelector('#valueCodeAmount1');
                        if (!codeSelect) { results.methods.push('no-select-found'); return results; }
                        // Set select value to "0" (which is 61)
                        codeSelect.value = '0';
                        codeSelect.dispatchEvent(new Event('change', { bubbles: true }));
                        results.methods.push('select-value-0');
                        // Set amount = CBSA value
                        if (amountInput) {
                            amountInput.value = vcValue;
                            amountInput.dispatchEvent(new Event('input', { bubbles: true }));
                            amountInput.dispatchEvent(new Event('change', { bubbles: true }));
                            amountInput.dispatchEvent(new Event('blur', { bubbles: true }));
                            results.methods.push('amount-set');
                        }
                        // Angular scope update
                        if (window.angular) {
                            try {
                                const scope = window.angular.element(codeSelect).scope();
                                if (scope && scope.claim) {
                                    scope.$apply(() => {
                                        scope.claim.valueCode1 = '61'; // Angular stores the code number
                                        scope.claim.valueCodeAmount1 = vcValue;
                                    });
                                    results.methods.push('angular-scope');
                                }
                            } catch (e) { results.methods.push('angular-err: ' + e.message); }
                        }
                        results.success = true;
                        return results;
                    }, { vcValue: valueCode61 });
                    console.log(`  VC61 Slot: ${vc61Result.slot}, Methods: ${vc61Result.methods.join(', ')}`);
                    if (vc61Result.success) {
                        console.log(`  ✓ Value Code 61 = ${valueCode61} set in slot 1`);
                    } else {
                        console.log(`  ⚠️  Could not set Value Code 61`);
                    }
                    // STEP 7: Set Value Code 85 (FIPS)
                    console.log(`  Step 7: Setting Value Code 85 (FIPS) = ${valueCode85}...`);
                    const vc85Result = await page.evaluate((args) => {
                        const vcValue = args.vcValue;
                        const results = { success: false, slot: 5, methods: [] };
                        // Value Code 85 goes in slot 5 (fixed)
                        // The select has option value "0" = 61, "1" = 85
                        const codeSelect = document.querySelector('#valueCode5');
                        const amountInput = document.querySelector('#valueCodeAmount5');
                        if (!codeSelect) { results.methods.push('no-select-found'); return results; }
                        // Set select value to "1" (which is 85)
                        codeSelect.value = '1';
                        codeSelect.dispatchEvent(new Event('change', { bubbles: true }));
                        results.methods.push('select-value-1');
                        // Set amount = FIPS value
                        if (amountInput) {
                            amountInput.value = vcValue;
                            amountInput.dispatchEvent(new Event('input', { bubbles: true }));
                            amountInput.dispatchEvent(new Event('change', { bubbles: true }));
                            amountInput.dispatchEvent(new Event('blur', { bubbles: true }));
                            results.methods.push('amount-set');
                        }
                        // Angular scope update
                        if (window.angular) {
                            try {
                                const scope = window.angular.element(codeSelect).scope();
                                if (scope && scope.claim) {
                                    scope.$apply(() => {
                                        scope.claim.valueCode5 = '85'; // Angular stores the code number
                                        scope.claim.valueCodeAmount5 = vcValue;
                                    });
                                    results.methods.push('angular-scope');
                                }
                            } catch (e) { results.methods.push('angular-err: ' + e.message); }
                        }
                        results.success = true;
                        return results;
                    }, { vcValue: valueCode85 });
                    console.log(`  VC85 Slot: ${vc85Result.slot}, Methods: ${vc85Result.methods.join(', ')}`);
                    if (vc85Result.success) {
                        console.log(`  ✓ Value Code 85 = ${valueCode85} set in slot 5`);
                    } else {
                        console.log(`  ⚠️  Could not set Value Code 85`);
                    }
                    // STEP 8: Validation before save
                    console.log(`  Step 8: Validating before save...`);
                    const validationPassed = oc50Success && vc61Result.success && vc85Result.success;
                    if (!validationPassed) {
                        console.log(`  ⚠️  VALIDATION FAILED:`);
                        if (!oc50Success) console.log(`    - Occurrence Code 50 NOT set`);
                        if (!vc61Result.success) console.log(`    - Value Code 61 NOT set`);
                        if (!vc85Result.success) console.log(`    - Value Code 85 NOT set`);
                        console.log(`  ⚠️  Will NOT save claim - returning to Pending Approval`);
                        try { await page.click('#returnBtn'); } catch (e) {
                            try { await page.click('#cancelBtn'); } catch (e2) {}
                        }
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    console.log(`  ✓ Validation passed: OC50 ✓, VC61 ✓, VC85 ✓`);
                    // STEP 9: Save and Close
                    console.log(`  Step 9: Clicking Save and Close...`);
                    await page.evaluate(() => {
                        const btn = document.querySelector('#submitBtn');
                        if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    });
                    await page.waitForTimeout(1000);
                    await page.click('#submitBtn');
                    console.log(`  ✓ Clicked Save and Close`);
                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                    await page.waitForTimeout(3000);
                    // Wait for loading spinner to disappear
                    try {
                        await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
                    } catch (e) {}
                    await page.waitForTimeout(3000);
                    // Wait for table to be ready
                    try {
                        await page.waitForSelector('table tbody tr', { timeout: 15000 });
                    } catch (e) {}
                    await page.waitForTimeout(2000);
                    console.log(`  ✅ Successfully processed UCSD record`);
                } catch (error) {
                    console.error(`  ✗ Error processing UCSD record:`, error.message || error);
                    try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                        try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                    }
                }
            }
        }
        console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`UCSD SUMMARY: ${ucsdRecords.length} processed`);
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    }
    // PROCESS FALLON COMMUNITY HEALTH PLAN / FALLON COMMUNITY HEALTH PLAN MAV RECORDS
    // Auth code starting with T → TOB 327, SN visit validation (max 2 per day)
    const fallonRecords = (isInsuranceSelected('fallon community health plan') || isInsuranceSelected('fallon community health plan mav'))
        ? validRecords.filter(r => {
            const ins = r.insurance.toLowerCase().trim();
            return ins === 'fallon community health plan' || ins === 'fallon community health plan mav';
        })
        : [];
    if (fallonRecords.length > 0) {
        console.log(`\n=== PROCESSING FALLON COMMUNITY HEALTH PLAN RECORDS ===`);
        console.log(`Found ${fallonRecords.length} Fallon record(s)`);
        console.log("  Requires: Auth code extraction, TOB 327 for T-codes, SN visit validation (max 2/day)");
        for (const record of fallonRecords) {
            console.log(`\nProcessing Fallon record:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Insurance: ${record.insurance}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            if (!record.editButtonId) {
                console.log(`  \u26a0\ufe0f  No edit button found - skipping`);
                continue;
            }
            try {
                // STEP 1: Get Authorization Code from Ready tab records (matched by MRN)
                console.log(`  Step 1: Getting Authorization Code...`);
                let authorizationCode = null;
                // Look up auth code from Ready tab records by matching MRN
                if (readyTabRecords && readyTabRecords.length > 0) {
                    const matchingRecord = readyTabRecords.find(r => {
                        // Match by checking if allColumns contains the MRN
                        if (r.allColumns) {
                            return r.allColumns.some(col => col && col.includes(record.mrn));
                        }
                        return false;
                    });
                    if (matchingRecord && matchingRecord.authorization) {
                        authorizationCode = matchingRecord.authorization.trim();
                        console.log(`  ✓ Authorization Code (from Ready tab): ${authorizationCode}`);
                    }
                }
                // Fallback: check allCells in Pending Approval table for auth-like pattern
                if (!authorizationCode && record.allCells) {
                    for (const cell of record.allCells) {
                        if (cell && /^[A-Za-z]-?\d{4,}/.test(cell.trim())) {
                            authorizationCode = cell.trim();
                            console.log(`  ✓ Authorization Code (from table cells): ${authorizationCode}`);
                            break;
                        }
                    }
                }
                if (!authorizationCode) {
                    console.log(`  ⚠️  No Authorization Code found`);
                }
                // STEP 2: Open Claim Edit Screen
                console.log(`  Step 2: Opening claim edit screen...`);
                await page.waitForSelector(`#${record.editButtonId}`, { timeout: 15000 });
                await page.click(`#${record.editButtonId}`);
                console.log(`  \u2713 Clicked edit button`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                // Handle Helpful Suggestion modal
                await dismissModal(page);
                await page.waitForTimeout(2000);
                console.log(`  \u2713 Worksheet loaded`);
                // STEP 3: Type of Bill validation - check if auth code starts with T
                let needsTOB327 = false;
                if (authorizationCode && shouldChangeTOB327ForAuth(authorizationCode)) {
                    needsTOB327 = true;
                    console.log(`  Step 3: Auth "${authorizationCode}" triggers TOB 327 (T-code or not-T rule)`);
                    await page.evaluate(() => {
                        const select = document.querySelector('#typeOfBill');
                        if (select) {
                            const option327 = Array.from(select.options).find(opt => opt.text.trim() === '327 - Adjustment Claim');
                            if (option327) {
                                select.value = option327.value;
                                select.dispatchEvent(new Event('change', { bubbles: true }));
                                select.dispatchEvent(new Event('input', { bubbles: true }));
                            }
                        }
                    });
                    console.log(`  \u2713 Changed TOB to 327`);
                } else if (authorizationCode) {
                    console.log(`  Step 3: Auth "${authorizationCode}" does NOT trigger TOB 327`);
                } else {
                    console.log(`  Step 3: No auth code \u2192 TOB unchanged`);
                }
                // STEP 4: Visit Validation - check SN visits per day
                console.log(`  Step 4: Validating Skilled Nursing visits...`);
                // Expand Visits section
                try {
                    await page.evaluate(() => {
                        const links = Array.from(document.querySelectorAll('a.accordion-toggle'));
                        const visitsLink = links.find(a => a.textContent.trim() === 'Visits');
                        if (visitsLink) visitsLink.click();
                    });
                    console.log(`  \u2713 Expanded Visits`);
                    await page.waitForTimeout(2000);
                } catch (e) {
                    console.log(`  \u26a0\ufe0f  Could not expand Visits section`);
                }
                const snCheck = await page.evaluate(() => {
                    // Find the Visits table specifically
                    let rows = [];
                    const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
                    const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
                    if (visitsToggle) {
                        const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                        if (accordionGroup) {
                            rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                        }
                    }
                    if (rows.length === 0) {
                        const allTables = document.querySelectorAll('table.table-striped');
                        if (allTables.length > 0) {
                            const lastTable = allTables[allTables.length - 1];
                            rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                        }
                    }
                    const snVisitsByDate = {};
                    rows.forEach(row => {
                        const cells = row.querySelectorAll('td');
                        if (cells.length >= 2) {
                            const dateStr = cells[0].textContent.trim();
                            const visitType = cells[1].textContent.trim();
                            if (visitType.toLowerCase().includes('skilled nursing')) {
                                if (dateStr) {
                                    if (!snVisitsByDate[dateStr]) snVisitsByDate[dateStr] = 0;
                                    snVisitsByDate[dateStr]++;
                                }
                            }
                        }
                    });
                    let hasExceeded = false;
                    const details = [];
                    for (const [date, count] of Object.entries(snVisitsByDate)) {
                        details.push({ date, count });
                        if (count > 2) { hasExceeded = true; }
                    }
                    return { hasExceeded, details, snVisitsByDate };
                });
                console.log(`  SN visits by date: ${JSON.stringify(snCheck.snVisitsByDate)}`);
                if (snCheck.hasExceeded) {
                    console.log(`  \u274c FAILED: More than 2 SN visits on same date - claim will NOT be billed`);
                    snCheck.details.filter(d => d.count > 2).forEach(d => console.log(`    ${d.date}: ${d.count} visits (exceeds limit of 2)`));
                    console.log(`  Reason: "More than two Skilled Nursing visits found on the same date of service."`);
                    record.skipApproval = true;
                    // Return without saving - click Cancel/Return
                    try { await page.click('#returnBtn'); } catch (e) {
                        try { await page.click('#cancelBtn'); } catch (e2) {}
                    }
                    await page.waitForTimeout(3000);
                    continue;
                } else {
                    snCheck.details.forEach(d => console.log(`    ${d.date}: ${d.count} SN visit(s) \u2713 OK`));
                    console.log(`  \u2713 All dates have \u2264 2 SN visits`);
                }
                // STEP 5: Save Claim
                console.log(`  Step 5: Clicking Save and Close...`);
                await page.evaluate(() => {
                    const btn = document.querySelector('#submitBtn');
                    if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                });
                await page.waitForTimeout(1000);
                await page.click('#submitBtn');
                console.log(`  \u2713 Clicked Save and Close`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                try {
                    await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
                } catch (e) {}
                await page.waitForTimeout(3000);
                try {
                    await page.waitForSelector('table tbody tr', { timeout: 15000 });
                } catch (e) {}
                await page.waitForTimeout(2000);
                console.log(`  \u2705 Successfully processed Fallon record`);
            } catch (error) {
                console.error(`  \u274c Error processing Fallon record:`, error.message || error);
                try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                    try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                }
            }
        }
        console.log(`\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
        console.log(`FALLON SUMMARY: ${fallonRecords.length} processed`);
        console.log(`\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
    }
    // PROCESS BOSTON MEDICAL CENTER HEALTH PLAN RECORDS
    // Every BMC record → TOB 327 (not only T-code auths), UD modifier for SN visits >30 days from admission
    const bmcRecords = isInsuranceSelected('boston medical center health plan')
        ? validRecords.filter(r => r.insurance.toLowerCase().trim() === 'boston medical center health plan')
        : [];
    if (bmcRecords.length > 0) {
        console.log(`\n=== PROCESSING BOSTON MEDICAL CENTER HEALTH PLAN RECORDS ===`);
        console.log(`Found ${bmcRecords.length} BMC Health Plan record(s)`);
        console.log("  Requires: TOB 327 for every record, admission date, UD modifier for SN >30 days");
        for (const record of bmcRecords) {
            console.log(`\nProcessing BMC record:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Insurance: ${record.insurance}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            if (!record.editButtonId) {
                console.log(`  \u26a0\ufe0f  No edit button found - skipping`);
                continue;
            }
            try {
                // STEP 1: Get Authorization Code from Ready tab records
                console.log(`  Step 1: Getting Authorization Code...`);
                let authorizationCode = null;
                if (readyTabRecords && readyTabRecords.length > 0) {
                    const matchingRecord = readyTabRecords.find(r => {
                        if (r.allColumns) {
                            return r.allColumns.some(col => col && col.includes(record.mrn));
                        }
                        return false;
                    });
                    if (matchingRecord && matchingRecord.authorization) {
                        authorizationCode = matchingRecord.authorization.trim();
                        console.log(`  \u2713 Authorization Code (from Ready tab): ${authorizationCode}`);
                    }
                }
                if (!authorizationCode && record.allCells) {
                    for (const cell of record.allCells) {
                        if (cell && /^[A-Za-z]-?\d{4,}/.test(cell.trim())) {
                            authorizationCode = cell.trim();
                            console.log(`  \u2713 Authorization Code (from table cells): ${authorizationCode}`);
                            break;
                        }
                    }
                }
                if (!authorizationCode) {
                    console.log(`  \u26a0\ufe0f  No Authorization Code found`);
                }
                // STEP 2: Get admission date from PDF
                console.log(`  Step 2: Getting admission date from PDF...`);
                let admissionDate = null;
                // Find print icon fresh from current page (table may have reloaded)
                let printIconId = null;
                try {
                    printIconId = await page.evaluate((mrn) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            const text = row.textContent || '';
                            if (text.includes(mrn)) {
                                const printIcon = row.querySelector('label[id*="openClaimPrintView"]');
                                if (printIcon) return printIcon.id;
                            }
                        }
                        return null;
                    }, record.mrn);
                } catch (e) {}
                // Fallback to derived ID if fresh lookup failed
                if (!printIconId) {
                    const claimNumber = record.editButtonId.replace('openWorksheet', '');
                    printIconId = `openClaimPrintView${claimNumber}`;
                    console.log(`  Using derived print icon ID: ${printIconId}`);
                } else {
                    console.log(`  Found fresh print icon ID: ${printIconId}`);
                }
                try {
                    const pdfBuffer = await extractPdfFromPrintIcon(page, printIconId);
                    if (pdfBuffer) {
                        const { extractDateOfAdmission } = await Promise.resolve().then(() => __importStar(require('./pdf-helper')));
                        admissionDate = await extractDateOfAdmission(pdfBuffer);
                        if (admissionDate) {
                            console.log(`  \u2713 Admission Date: ${admissionDate}`);
                        } else {
                            console.log(`  \u26a0\ufe0f  Could not extract admission date from PDF`);
                        }
                    } else {
                        console.log(`  \u26a0\ufe0f  Could not get PDF content`);
                    }
                } catch (pdfError) {
                    console.log(`  \u26a0\ufe0f  Error getting PDF: ${pdfError.message}`);
                }
                // STEP 3: Open Claim Edit Screen
 // Skip if no admission date (PDF failed)
 if (!admissionDate) {
 console.log(" WARNING: No admission date - skipping record (manual review)");
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "Could not extract admission date from PDF" });
 continue;
 }
                console.log(`  Step 3: Opening claim edit screen...`);
                // Re-find edit button fresh from current page (table may have reloaded)
                let editButtonId = record.editButtonId;
                try {
                    const freshEditId = await page.evaluate(({ mrn, billingPeriod }) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            const text = row.textContent || '';
                            if (text.includes(mrn)) {
                                if (billingPeriod && !text.includes(billingPeriod)) continue;
                                const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                if (editBtn) return editBtn.id;
                            }
                        }
                        if (billingPeriod) {
                            for (const row of rows) {
                                if ((row.textContent || '').includes(mrn)) {
                                    const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                    if (editBtn) return editBtn.id;
                                }
                            }
                        }
                        return null;
                    }, { mrn: record.mrn, billingPeriod: record.billingPeriodText });
                    if (freshEditId) {
                        editButtonId = freshEditId;
                        console.log(`  Found fresh edit button: ${editButtonId}`);
                    }
                } catch (e) {}
                await page.waitForSelector(`#${editButtonId}`, { timeout: 15000 });
                await page.click(`#${editButtonId}`);
                console.log(`  \u2713 Clicked edit button`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                // Handle modal
                await dismissModal(page);
                console.log(`  \u2713 Worksheet loaded`);
                // STEP 4: TOB 327 — BOSTON MEDICAL CENTER HEALTH PLAN ONLY: every record is
                // changed to 327, whatever the authorization. (Other insurances still use the
                // T-code rule elsewhere; the PPS plan is not in bmcRecords.)
                const isTcodeAuth = !!(authorizationCode && shouldChangeTOB327ForAuth(authorizationCode));
                let needsTOB327 = true;
                {
                    console.log(`  Step 4: BMC Health Plan → TOB 327 for every record (auth "${authorizationCode || "none"}"${isTcodeAuth ? ", T-code" : ""})`);
                    // Record a 327 reason so the audit Excel shows TOB 327. T-code records already
                    // get a "TCODE authorization" reason from the all-insurance check; duplicates
                    // already have theirs — don't add a second one.
                    const alreadyReasoned = changedRecords.some(c => c.mrn === record.mrn && c.billingPeriod === record.billingPeriodText);
                    const alreadyT327 = !!(record.typeOfBill && record.typeOfBill.includes('327'));
                    if (!isTcodeAuth && !alreadyReasoned && !alreadyT327) {
                        changedRecords.push({
                            mrn: record.mrn,
                            billingPeriod: record.billingPeriodText,
                            reason: 'Boston Medical Center Health Plan - all claims changed to TOB 327'
                        });
                    }
                    await page.evaluate(() => {
                        const select = document.querySelector('#typeOfBill');
                        if (select) {
                            const option327 = Array.from(select.options).find(opt => opt.text.trim() === '327 - Adjustment Claim');
                            if (option327) {
                                select.value = option327.value;
                                select.dispatchEvent(new Event('change', { bubbles: true }));
                                select.dispatchEvent(new Event('input', { bubbles: true }));
                            }
                        }
                    });
                    console.log(`  \u2713 Changed TOB to 327`);
                }
                // STEP 5: Expand Visits and add UD modifier for SN visits >30 days from admission
                console.log(`  Step 5: Expanding Visits section...`);
                await expandVisitsSection(page);
                console.log(`  Processing Skilled Nursing visits for UD modifier...`);
                const visitResult = await page.evaluate((admDateStr) => {
                    // Find the Visits table specifically
                    let rows = [];
                    const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
                    const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
                    if (visitsToggle) {
                        const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                        if (accordionGroup) {
                            rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                        }
                    }
                    if (rows.length === 0) {
                        const allTables = document.querySelectorAll('table.table-striped');
                        if (allTables.length > 0) {
                            const lastTable = allTables[allTables.length - 1];
                            rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                        }
                    }
                    let udModifiersAdded = 0;
                    const snVisitsByDate = {};
                    let admDate = null;
                    const debugInfo = [];
                    if (admDateStr && admDateStr.length === 8) {
                        const month = parseInt(admDateStr.substring(0, 2)) - 1;
                        const day = parseInt(admDateStr.substring(2, 4));
                        const year = parseInt(admDateStr.substring(4, 8));
                        admDate = new Date(year, month, day);
                    }
                    rows.forEach((row, idx) => {
                        const cells = row.querySelectorAll('td');
                        if (cells.length >= 2) {
                            const dateStr = cells[0].textContent.trim();
                            const visitType = cells[1].textContent.trim();
                            const isSN = visitType.toLowerCase().includes('skilled nursing');
                            if (idx < 3) {
                                debugInfo.push(`Row ${idx}: date="${dateStr}" type="${visitType}" isSN=${isSN}`);
                            }
                            if (isSN) {
                                if (dateStr) {
                                    if (!snVisitsByDate[dateStr]) snVisitsByDate[dateStr] = 0;
                                    snVisitsByDate[dateStr]++;
                                }
                                if (admDate && dateStr) {
                                    const parts = dateStr.split('/');
                                    if (parts.length === 3) {
                                        const visitDate = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
                                        const diffDays = Math.floor((visitDate - admDate) / (1000 * 60 * 60 * 24));
                                        if (diffDays > 30) {
                                            const modifier1 = row.querySelector('input[ng-model="lineItem.modifier1"]');
                                            if (modifier1) {
                                                const m1Val = modifier1.value.trim();
                                                if (!m1Val || m1Val === '') {
                                                    modifier1.value = 'UD';
                                                    modifier1.dispatchEvent(new Event('input', { bubbles: true }));
                                                    modifier1.dispatchEvent(new Event('change', { bubbles: true }));
                                                    if (window.angular) {
                                                        try {
                                                            const scope = window.angular.element(modifier1).scope();
                                                            if (scope && scope.lineItem) {
                                                                scope.$apply(() => { scope.lineItem.modifier1 = 'UD'; });
                                                            }
                                                        } catch(e) {}
                                                    }
                                                    udModifiersAdded++;
                                                } else if (m1Val !== 'UD') {
                                                    const modifier2 = row.querySelector('input[ng-model="lineItem.modifier2"]');
                                                    if (modifier2 && (!modifier2.value.trim() || modifier2.value.trim() === '')) {
                                                        modifier2.value = 'UD';
                                                        modifier2.dispatchEvent(new Event('input', { bubbles: true }));
                                                        modifier2.dispatchEvent(new Event('change', { bubbles: true }));
                                                        if (window.angular) {
                                                            try {
                                                                const scope = window.angular.element(modifier2).scope();
                                                                if (scope && scope.lineItem) {
                                                                    scope.$apply(() => { scope.lineItem.modifier2 = 'UD'; });
                                                                }
                                                            } catch(e) {}
                                                        }
                                                        udModifiersAdded++;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    });
                    return { udModifiersAdded, snVisitsByDate, debugInfo, totalRows: rows.length };
                }, admissionDate);
                console.log(`  UD modifiers added: ${visitResult.udModifiersAdded}`);
                console.log(`  SN visits by date: ${JSON.stringify(visitResult.snVisitsByDate)}`);
                if (visitResult.debugInfo && visitResult.debugInfo.length > 0) {
                    visitResult.debugInfo.forEach(d => console.log(`    ${d}`));
                }
                // STEP 6: Save and Close
                console.log(`  Step 6: Clicking Save and Close...`);
                await page.evaluate(() => {
                    const btn = document.querySelector('#submitBtn');
                    if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                });
                await page.waitForTimeout(1000);
                await page.click('#submitBtn');
                console.log(`  \u2713 Clicked Save and Close`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                try {
                    await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
                } catch (e) {}
                await page.waitForTimeout(3000);
                try {
                    await page.waitForSelector('table tbody tr', { timeout: 15000 });
                } catch (e) {}
                await page.waitForTimeout(2000);
                console.log(`  \u2705 Successfully processed BMC record`);
            } catch (error) {
                console.error(`  \u274c Error processing BMC record:`, error.message || error);
                try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                    try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                }
            }
        }
        console.log(`\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
        console.log(`BMC HEALTH PLAN SUMMARY: ${bmcRecords.length} processed`);
        console.log(`\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
    }
    // PROCESS HUMANA RECORDS (Value Code 61 CBSA + Value Code 85 FIPS)
    // Applies to "HUMANA" only (not HUMANA PPS or HUMANA JENCARE), all states
    const humanaSelected = isInsuranceSelected('humana');
    console.log(`\n=== CHECKING FOR HUMANA RECORDS ===`);
    console.log(`  isInsuranceSelected('humana'): ${humanaSelected}`);
    const humanaRecords = humanaSelected
        ? validRecords.filter(r => r.insurance.toLowerCase().trim() === 'humana')
        : [];
    console.log(`  HUMANA records found: ${humanaRecords.length}`);
    if (humanaRecords.length === 0 && humanaSelected) {
        console.log(`  DEBUG: Insurance names in validRecords:`);
        const uniqueInsurances = [...new Set(validRecords.map(r => r.insurance))];
        uniqueInsurances.forEach(ins => console.log(`    - "${ins}"`));
    }
    if (humanaRecords.length > 0) {
        console.log(`\n=== PROCESSING HUMANA RECORDS (Value Codes 61/85) ===`);
        console.log(`Found ${humanaRecords.length} HUMANA record(s)`);
        console.log("  Requires: ZIP lookup, Value Code 61 (CBSA), Value Code 85 (FIPS)");
        // Load Value Codes Information spreadsheet
        let valueCodesData = null;
        try {
            const valueCodesPath = path.join(__dirname, '..', 'value-codes-lookup.json');
            const vcJson = JSON.parse(fs.readFileSync(valueCodesPath, 'utf8'));
            valueCodesData = vcJson;
            console.log(`  \u2713 Loaded Value Codes: ${Object.keys(vcJson).length} ZIP entries`);
        } catch (vcError) {
            console.log(`  \u26a0\ufe0f  Could not load value-codes-lookup.json: ${vcError.message}`);
        }
        if (valueCodesData) {
            for (const record of humanaRecords) {
                console.log(`\nProcessing HUMANA record:`);
                console.log(`  MRN: ${record.mrn}`);
                console.log(`  Insurance: ${record.insurance}`);
                console.log(`  Billing Period: ${record.billingPeriodText}`);
                if (!record.editButtonId) {
                    console.log(`  \u26a0\ufe0f  No edit button found - skipping`);
                    continue;
                }
                try {
                    // STEP 1: Open claim edit screen
                    console.log(`  Step 1: Opening claim edit screen...`);
                    let editButtonId = record.editButtonId;
                    try {
                        const freshEditId = await page.evaluate(({ mrn, billingPeriod }) => {
                            const rows = Array.from(document.querySelectorAll('table tbody tr'));
                            for (const row of rows) {
                                const text = row.textContent || '';
                                if (text.includes(mrn)) {
                                    // If billing period provided, also match on it to disambiguate same-MRN records
                                    if (billingPeriod && !text.includes(billingPeriod)) continue;
                                    const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                    if (editBtn) return editBtn.id;
                                }
                            }
                            // Fallback: match by MRN only if billing period match failed
                            if (billingPeriod) {
                                for (const row of rows) {
                                    if ((row.textContent || '').includes(mrn)) {
                                        const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                        if (editBtn) return editBtn.id;
                                    }
                                }
                            }
                            return null;
                        }, { mrn: record.mrn, billingPeriod: record.billingPeriodText });
                        if (freshEditId) editButtonId = freshEditId;
                    } catch (e) {}
                    await page.waitForSelector(`#${editButtonId}`, { timeout: 15000 });
                    await page.click(`#${editButtonId}`);
                    console.log(`  \u2713 Clicked edit button`);
                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                    await page.waitForTimeout(3000);
                    // Handle modal
                    await dismissModal(page);
                    console.log(`  \u2713 Worksheet loaded`);
                    // CHECK: If Value Codes already set, skip this record
                    const alreadyHasVC = await page.evaluate(() => {
                        const vc1 = document.querySelector('#valueCode1');
                        const vca1 = document.querySelector('#valueCodeAmount1');
                        if (vc1 && vca1) {
                            // Check Angular model
                            if (window.angular) {
                                try {
                                    const scope = window.angular.element(vc1).scope();
                                    if (scope && scope.claim && scope.claim.valueCode1 && scope.claim.valueCodeAmount1) {
                                        return true;
                                    }
                                } catch(e) {}
                            }
                            // Fallback: check DOM
                            if (vc1.value && vc1.value !== '' && vca1.value && vca1.value !== '') return true;
                        }
                        return false;
                    });
                    if (alreadyHasVC) {
                        console.log(`  ✓ Value Codes already set - skipping (no changes needed)`);
                        try { await page.click('#returnBtn'); } catch (e) { try { await page.click('#cancelBtn'); } catch (e2) {} }
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    // STEP 2: Extract patient ZIP code
                    console.log(`  Step 2: Extracting patient ZIP code...`);
                    const patientZip = await extractPatientZip(page);
                    let zipCode5 = null;
                    if (patientZip) {
                        zipCode5 = patientZip.substring(0, 5);
                        console.log(`  \u2713 Patient ZIP: ${patientZip} \u2192 Using: ${zipCode5}`);
                    } else {
                        console.log(`  \u26a0\ufe0f  Could not find patient ZIP - skipping Value Codes`);
                        try { await page.click('#returnBtn'); } catch (e) { try { await page.click('#cancelBtn'); } catch (e2) {} }
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    // STEP 3: Lookup ZIP in Value Codes spreadsheet
                    console.log(`  Step 3: Looking up ZIP ${zipCode5}...`);
                    const vcMatch = valueCodesData[zipCode5] || null;
                    let valueCode61 = null;
                    let valueCode85 = null;
                    if (vcMatch) {
                        valueCode61 = String(vcMatch.cbsa || '').trim();
                        valueCode85 = String(vcMatch.fips || '').trim();
                        console.log(`  \u2713 VC61 (CBSA): ${valueCode61}, VC85 (FIPS): ${valueCode85}`);
                    } else {
                        console.log(`  \u26a0\ufe0f  ZIP ${zipCode5} NOT FOUND - skipping`);
                        try { await page.click('#returnBtn'); } catch (e) { try { await page.click('#cancelBtn'); } catch (e2) {} }
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    // STEP 4: Set Value Code 61 (CBSA) in slot 1
                    console.log(`  Step 4: Setting Value Code 61 (CBSA) = ${valueCode61} in slot 1...`);
                    const vc61Result = await setValueCode(page, 61, '61', valueCode61);
                    console.log(`  VC61: slot=${vc61Result.slot}, success=${vc61Result.success}, method=${vc61Result.method}`);
                    if (vc61Result.debug) console.log(`  VC61 debug: ${vc61Result.debug}`);
                    // STEP 5: Set Value Code 85 (FIPS) in slot 5
                    console.log(`  Step 5: Setting Value Code 85 (FIPS) = ${valueCode85} in slot 5...`);
                    const vc85Result = await setValueCode(page, 85, '85', valueCode85);
                    console.log(`  VC85: slot=${vc85Result.slot}, success=${vc85Result.success}, method=${vc85Result.method}`);
                    if (vc85Result.debug) console.log(`  VC85 debug: ${vc85Result.debug}`);
                    // STEP 6: Validate and Save
                    if (!vc61Result.success || !vc85Result.success) {
                        console.log(`  \u26a0\ufe0f  Validation failed - not saving`);
                        try { await page.click('#returnBtn'); } catch (e) { try { await page.click('#cancelBtn'); } catch (e2) {} }
                        await page.waitForTimeout(3000);
                        continue;
                    }
                    console.log(`  Step 6: Clicking Save and Close...`);
                    await page.evaluate(() => { const btn = document.querySelector('#submitBtn'); if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
                    await page.waitForTimeout(1000);
                    await page.click('#submitBtn');
                    console.log(`  \u2713 Clicked Save and Close`);
                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                    await page.waitForTimeout(3000);
                    try { await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 }); } catch (e) {}
                    await page.waitForTimeout(3000);
                    try { await page.waitForSelector('table tbody tr', { timeout: 15000 }); } catch (e) {}
                    await page.waitForTimeout(2000);
                    console.log(`  \u2705 Successfully processed HUMANA record`);
                } catch (error) {
                    console.error(`  \u274c Error processing HUMANA record:`, error.message || error);
                    try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                        try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                    }
                }
            }
        }
        console.log(`\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
        console.log(`HUMANA SUMMARY: ${humanaRecords.length} processed`);
        console.log(`\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
    }
    // PROCESS NORTHCOAST PPS - ANTHEM / NORTHCOAST - AETNA RECORDS
    // Occurrence Code 50 only, no auto-approve (claims stay in Pending Approval)
    const northcoastRecords = (isInsuranceSelected('northcoast pps - anthem') || isInsuranceSelected('northcoast pps \u2013 anthem') || isInsuranceSelected('northcost pps- anthem') || isInsuranceSelected('northcoast - aetna') || isInsuranceSelected('northcoast \u2013 aetna') || isInsuranceSelected('northcoast -aetna'))
        ? validRecords.filter(r => {
            const ins = r.insurance.toLowerCase().trim();
            return ins.includes('northco') && (ins.includes('anthem') || ins.includes('aetna'));
        })
        : [];
    if (northcoastRecords.length > 0) {
        console.log(`\n=== PROCESSING NORTHCOAST RECORDS ===`);
        console.log(`Found ${northcoastRecords.length} Northcoast record(s)`);
        console.log("  Requires: Admission date, Occurrence Code 50, NO auto-approve");
        for (const record of northcoastRecords) {
            console.log(`\nProcessing Northcoast record:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Insurance: ${record.insurance}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            if (!record.editButtonId) {
                console.log(`  \u26a0\ufe0f  No edit button found - skipping`);
                continue;
            }
            try {
                // STEP 1: Get admission date from PDF
                console.log(`  Step 1: Getting admission date from PDF...`);
                let admissionDate = null;
                let printIconId = null;
                try {
                    printIconId = await page.evaluate((mrn) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            if ((row.textContent || '').includes(mrn)) {
                                const icon = row.querySelector('label[id*="openClaimPrintView"]');
                                if (icon) return icon.id;
                            }
                        }
                        return null;
                    }, record.mrn);
                } catch (e) {}
                if (!printIconId) {
                    const claimNumber = record.editButtonId.replace('openWorksheet', '');
                    printIconId = `openClaimPrintView${claimNumber}`;
                }
                console.log(`  Print icon ID: ${printIconId}`);
                try {
                    const pdfBuffer = await extractPdfFromPrintIcon(page, printIconId);
                    if (pdfBuffer) {
                        const { extractDateOfAdmission } = await Promise.resolve().then(() => __importStar(require('./pdf-helper')));
                        admissionDate = await extractDateOfAdmission(pdfBuffer);
                        if (admissionDate) {
                            console.log(`  \u2713 Admission Date: ${admissionDate}`);
                        } else {
                            console.log(`  \u26a0\ufe0f  Could not extract admission date from PDF`);
                        }
                    } else {
                        console.log(`  \u26a0\ufe0f  Could not get PDF content`);
                    }
                } catch (pdfError) {
                    console.log(`  \u26a0\ufe0f  Error getting PDF: ${pdfError.message}`);
                }
                // If no admission date, skip this record (manual review)
                if (!admissionDate) {
                    console.log(`  \u26a0\ufe0f  Cannot process without admission date - flagging for manual review`);
                    record.skipApproval = true;
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "Could not extract admission date from PDF" });
                    continue;
                }
                // STEP 2: Determine Occurrence Code 50 date
                console.log(`  Step 2: Determining Occurrence Code 50...`);
                let occurrenceCode50Date = null;
                if (record.billingPeriodEnd) {
                    const admMonth = parseInt(admissionDate.substring(0, 2)) - 1;
                    const admDay = parseInt(admissionDate.substring(2, 4));
                    const admYear = parseInt(admissionDate.substring(4, 8));
                    const admDate = new Date(admYear, admMonth, admDay);
                    const endParts = record.billingPeriodEnd.split('/');
                    if (endParts.length === 3) {
                        const billingEndDate = new Date(parseInt(endParts[2]), parseInt(endParts[0]) - 1, parseInt(endParts[1]));
                        const diffDays = Math.floor((billingEndDate - admDate) / (1000 * 60 * 60 * 24));
                        console.log(`  Billing Period End: ${record.billingPeriodEnd}, Admission: ${admissionDate}, Days diff: ${diffDays}`);
                        if (diffDays <= 60) {
                            // Scenario A: OC50 = Admission Date
                            const admFormatted = `${admissionDate.substring(0, 2)}/${admissionDate.substring(2, 4)}/${admissionDate.substring(4, 8)}`;
                            occurrenceCode50Date = admFormatted;
                            console.log(`  \u2713 Scenario A: Within 60 days \u2192 OC50 = ${occurrenceCode50Date}`);
                        } else {
                            // Scenario B: Find Recertification visit date from previous episode
                            console.log(`  Scenario B: More than 60 days (${diffDays}) \u2192 Need Recertification visit date`);
                            if (record.billingPeriodHref) {
                                console.log(`  Navigating to episode: ${record.billingPeriodHref}`);
                                await page.goto(record.billingPeriodHref, { waitUntil: 'domcontentloaded' });
                                await page.waitForTimeout(3000);
                                const prevEpisodeExists = await page.isVisible('#previouscert');
                                if (prevEpisodeExists) {
                                    console.log(`  \u2713 Clicking Previous Episode...`);
                                    await page.click('#previouscert');
                                    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                    await page.waitForTimeout(3000);
                                    // Search for Recertification visit
                                    let recertDate = await page.evaluate(() => {
                                        const rows = Array.from(document.querySelectorAll('#scheduled-task tr'));
                                        let latestRecertDate = null;
                                        for (const row of rows) {
                                            if (row.style.display === 'none' || row.classList.contains('trred')) continue;
                                            if (row.classList.contains('hRowBgImage')) continue;
                                            const cells = row.querySelectorAll('td');
                                            if (cells.length < 2) continue;
                                            const taskText = cells[1] ? cells[1].textContent.trim() : '';
                                            if (taskText.toLowerCase().includes('recertification')) {
                                                const statusDiv = row.querySelector('div[id^="Status"]');
                                                const status = statusDiv ? statusDiv.textContent.trim() : '';
                                                if (status.includes('Missed Visit') || status.includes('(MV)') || status.includes('Deleted')) continue;
                                                const visitDateDiv = row.querySelector('div[id^="VisitDate"]');
                                                const visitDate = visitDateDiv ? visitDateDiv.textContent.trim() : '';
                                                if (visitDate && visitDate.includes('/')) {
                                                    latestRecertDate = visitDate;
                                                }
                                            }
                                        }
                                        return latestRecertDate;
                                    });
                                    // Check Therapy tab if not found on Nursing
                                    if (!recertDate) {
                                        const therapyLink = await page.$('#LinkTherapy');
                                        if (therapyLink) {
                                            await therapyLink.click();
                                            await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                                            await page.waitForTimeout(3000);
                                            recertDate = await page.evaluate(() => {
                                                const rows = Array.from(document.querySelectorAll('#scheduled-task tr'));
                                                let latestRecertDate = null;
                                                for (const row of rows) {
                                                    if (row.style.display === 'none' || row.classList.contains('trred')) continue;
                                                    if (row.classList.contains('hRowBgImage')) continue;
                                                    const cells = row.querySelectorAll('td');
                                                    if (cells.length < 2) continue;
                                                    const taskText = cells[1] ? cells[1].textContent.trim() : '';
                                                    if (taskText.toLowerCase().includes('recertification')) {
                                                        const statusDiv = row.querySelector('div[id^="Status"]');
                                                        const status = statusDiv ? statusDiv.textContent.trim() : '';
                                                        if (status.includes('Missed Visit') || status.includes('(MV)') || status.includes('Deleted')) continue;
                                                        const visitDateDiv = row.querySelector('div[id^="VisitDate"]');
                                                        const visitDate = visitDateDiv ? visitDateDiv.textContent.trim() : '';
                                                        if (visitDate && visitDate.includes('/')) {
                                                            latestRecertDate = visitDate;
                                                        }
                                                    }
                                                }
                                                return latestRecertDate;
                                            });
                                        }
                                    }
                                    if (recertDate) {
                                        occurrenceCode50Date = recertDate;
                                        console.log(`  \u2713 Scenario B: Recertification visit date \u2192 OC50 = ${occurrenceCode50Date}`);
                                    } else {
                                        console.log(`  \u26a0\ufe0f  No Recertification visit found - flagging for manual review`);
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "No Recertification visit found in previous episode" });
                                        record.skipApproval = true;
                                    }
                                } else {
                                    console.log(`  \u26a0\ufe0f  No Previous Episode link - flagging for manual review`);
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "No Previous Episode link found" });
                                    record.skipApproval = true;
                                }
                                // Navigate back to Pending Approval
                                console.log(`  Navigating back to Pending Approval...`);
                                await page.goto(page.url().split('/AM/Patient')[0] + '/EHR/#/AM/billing/claims-manager/managed-care/approve-claims', { waitUntil: 'domcontentloaded' });
                                await page.waitForTimeout(3000);
                                try {
                                    await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 10000 });
                                    await page.selectOption('select[ng-model="insuranceKey"]', '1');
                                    await page.waitForTimeout(3000);
                                } catch (e) {}
                            } else {
                                console.log(`  \u26a0\ufe0f  No billing period link - flagging for manual review`);
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "No billing period link available" });
                                record.skipApproval = true;
                            }
                        }
                    }
                }
                // If flagged for manual review, skip to next record
                if (record.skipApproval) {
                    continue;
                }
                // STEP 3: Open Claim Edit Screen and set OC50
                if (!occurrenceCode50Date) {
                    console.log(`  \u26a0\ufe0f  No OC50 date determined - flagging for manual review`);
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "Could not determine Occurrence Code 50 date" });
                    record.skipApproval = true;
                    continue;
                }
                console.log(`  Step 3: Opening claim edit screen...`);
                let editButtonId = record.editButtonId;
                try {
                    const freshEditId = await page.evaluate(({ mrn, billingPeriod }) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            const text = row.textContent || '';
                            if (text.includes(mrn)) {
                                if (billingPeriod && !text.includes(billingPeriod)) continue;
                                const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                if (editBtn) return editBtn.id;
                            }
                        }
                        if (billingPeriod) {
                            for (const row of rows) {
                                if ((row.textContent || '').includes(mrn)) {
                                    const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                    if (editBtn) return editBtn.id;
                                }
                            }
                        }
                        return null;
                    }, { mrn: record.mrn, billingPeriod: record.billingPeriodText });
                    if (freshEditId) editButtonId = freshEditId;
                } catch (e) {}
                await page.waitForSelector(`#${editButtonId}`, { timeout: 15000 });
                await page.click(`#${editButtonId}`);
                console.log(`  \u2713 Clicked edit button`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                // Handle modal
                await dismissModal(page);
                // STEP 4: Set Occurrence Code 50
                console.log(`  Step 4: Setting Occurrence Code 50 = ${occurrenceCode50Date}...`);
                const occResult = await page.evaluate((args) => {
                    const dateVal = args.dateVal;
                    const results = { success: false, slot: 0, methods: [] };
                    let targetSlot = 0;
                    for (let i = 1; i <= 8; i++) {
                        const codeInput = document.querySelector(`#occurenceCode${i}`);
                        if (codeInput) {
                            const val = codeInput.value;
                            if (!val || val.trim() === '') { targetSlot = i; break; }
                            if (val === '50') { targetSlot = i; break; }
                        }
                    }
                    if (!targetSlot) { results.methods.push('no-empty-slot'); return results; }
                    results.slot = targetSlot;
                    const codeInput = document.querySelector(`#occurenceCode${targetSlot}`);
                    const dateInput = document.querySelector(`#occurenceDate${targetSlot}`);
                    if (codeInput) {
                        codeInput.value = '50';
                        codeInput.dispatchEvent(new Event('input', { bubbles: true }));
                        codeInput.dispatchEvent(new Event('change', { bubbles: true }));
                        results.methods.push('code-input');
                    }
                    if (dateInput) {
                        dateInput.value = dateVal;
                        dateInput.dispatchEvent(new Event('input', { bubbles: true }));
                        dateInput.dispatchEvent(new Event('change', { bubbles: true }));
                        dateInput.dispatchEvent(new Event('blur', { bubbles: true }));
                        results.methods.push('date-input');
                    }
                    // Angular scope update
                    try {
                        if (window.angular && codeInput) {
                            const scope = window.angular.element(codeInput).scope();
                            if (scope && scope.claim) {
                                scope.$apply(() => {
                                    scope.claim[`occurenceCode${targetSlot}Select2`] = { id: '50', text: '50' };
                                });
                                results.methods.push('angular-scope');
                            }
                        }
                    } catch (e) { results.methods.push('angular-err: ' + e.message); }
                    // jQuery Select2
                    try {
                        const $ = window.jQuery;
                        if ($ && $.fn.select2) {
                            $(`#occurenceCode${targetSlot}`).select2('data', { id: '50', text: '50' });
                            $(`#occurenceCode${targetSlot}`).trigger('change');
                            results.methods.push('jquery-select2');
                        }
                    } catch (e) { results.methods.push('jquery-err: ' + e.message); }
                    // Angular date scope
                    try {
                        if (window.angular && dateInput) {
                            const scope = window.angular.element(dateInput).scope();
                            if (scope && scope.claim) {
                                scope.$apply(() => { scope.claim[`occurenceDate${targetSlot}`] = dateVal; });
                                results.methods.push('date-angular');
                            }
                        }
                    } catch (e) {}
                    results.success = true;
                    return results;
                }, { dateVal: occurrenceCode50Date });
                if (occResult.success) {
                    console.log(`  \u2713 OC50 set in slot ${occResult.slot} (${occResult.methods.join(', ')})`);
                } else {
                    console.log(`  \u26a0\ufe0f  Could not set OC50 - flagging for manual review`);
 manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "Could not set Occurrence Code 50" });
                    record.skipApproval = true;
                    try { await page.click('#returnBtn'); } catch (e) { try { await page.click('#cancelBtn'); } catch (e2) {} }
                    await page.waitForTimeout(3000);
                    continue;
                }
                // STEP 5: Save and Close
                console.log(`  Step 5: Clicking Save and Close...`);
                await page.evaluate(() => { const btn = document.querySelector('#submitBtn'); if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
                await page.waitForTimeout(1000);
                await page.click('#submitBtn');
                console.log(`  \u2713 Clicked Save and Close`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                try { await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 }); } catch (e) {}
                await page.waitForTimeout(3000);
                try { await page.waitForSelector('table tbody tr', { timeout: 15000 }); } catch (e) {}
                await page.waitForTimeout(2000);
                // Mark as skip approval (Northcoast stays in Pending Approval)
                record.skipApproval = true;
                console.log(`  \u2705 Successfully processed Northcoast record (stays in Pending Approval)`);
            } catch (error) {
                console.error(`  \u274c Error processing Northcoast record:`, error.message || error);
                record.skipApproval = true;
                try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                    try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                }
            }
        }
        console.log(`\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
        console.log(`NORTHCOAST SUMMARY: ${northcoastRecords.length} processed (all stay in Pending Approval)`);
        console.log(`\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`);
    }
    // Check for PARTNERSHIP HEALTH PLAN OF CA records (always need 327)
    console.log("\n=== CHECKING FOR PARTNERSHIP HEALTH PLAN OF CA RECORDS ===");
    const partnershipRecords = isInsuranceSelected('partnership health plan of ca')
        ? records.filter(r => r.insurance.toUpperCase().includes('PARTNERSHIP HEALTH PLAN'))
        : [];
    if (partnershipRecords.length > 0) {
        console.log(`\n⚠️  Found ${partnershipRecords.length} PARTNERSHIP HEALTH PLAN OF CA record(s)`);
        // Filter to only those that don't already have Type of Bill 327
        const recordsNeedingChange = partnershipRecords.filter(r => !r.typeOfBill.includes('327'));
        if (recordsNeedingChange.length === 0) {
            console.log(`✓ All ${partnershipRecords.length} PARTNERSHIP HEALTH PLAN records already have Type of Bill 327 - will be approved`);
        }
        else {
            console.log(`⚠️  ${recordsNeedingChange.length} record(s) need Type of Bill 327 - will be DESELECTED`);
            console.log(`✓ ${partnershipRecords.length - recordsNeedingChange.length} record(s) already have Type of Bill 327 - will be approved`);
            for (const record of recordsNeedingChange) {
                console.log(`\n  MRN: ${record.mrn}`);
                console.log(`  Insurance: ${record.insurance}`);
                console.log(`  Billing Period: ${record.billingPeriodText}`);
                console.log(`  Current Type of Bill: ${record.typeOfBill}`);
                console.log(`  → Will be DESELECTED (needs manual change to TOB 327)`);
                // Add to list of records needing 327
                recordsNeedingTOB327.push(record.index);
                // Track this for reporting
                changedRecords.push({
                    mrn: record.mrn,
                    billingPeriod: record.billingPeriodText,
                    reason: 'Partnership Health Plan CA - needs Type of Bill 327'
                });
            }
            console.log(`\n✓ Identified ${recordsNeedingChange.length} PARTNERSHIP HEALTH PLAN OF CA records that need TOB 327`);
        }
    }
    else {
        console.log("✓ No PARTNERSHIP HEALTH PLAN OF CA records found");
    }
    // Check for Community health Group records (add severity point to remarks)
    console.log("\n=== CHECKING FOR COMMUNITY HEALTH GROUP RECORDS ===");
    const communityHealthRecords = isInsuranceSelected('community health group')
        ? validRecords.filter(r => r.insurance.toLowerCase().includes('community health group'))
        : [];
    if (communityHealthRecords.length > 0) {
        console.log(`\n⚠️  Found ${communityHealthRecords.length} Community health Group record(s)`);
        console.log("  These records require Severity Point calculation based on Date of Admission");
        // Import PDF helper functions
        const { extractDateOfAdmission, calculateSeverityPoint, formatSeverityPointRemark } = await Promise.resolve().then(() => __importStar(require('./pdf-helper')));
        for (const record of communityHealthRecords) {
            console.log(`\nProcessing Community health Group record:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Insurance: ${record.insurance}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            console.log(`  Billing Period Start: ${record.billingPeriodStart}`);
            console.log(`  Edit Button ID: ${record.editButtonId}`);
            if (!record.editButtonId) {
                console.log(`  ⚠️  No edit button found - skipping`);
                manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "No edit button found" });
                continue;
            }
            try {
                // STEP 1: Get admission date from PDF using the reliable extractPdfFromPrintIcon helper
                console.log(`  Step 1: Getting admission date from PDF...`);
                let admissionDate = null;
                let printIconId = null;
                try {
                    printIconId = await page.evaluate((mrn) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            if ((row.textContent || '').includes(mrn)) {
                                const icon = row.querySelector('label[id*="openClaimPrintView"]');
                                if (icon) return icon.id;
                            }
                        }
                        return null;
                    }, record.mrn);
                } catch (e) {}
                if (!printIconId) {
                    const claimNumber = record.editButtonId.replace('openWorksheet', '');
                    printIconId = `openClaimPrintView${claimNumber}`;
                    console.log(`  Using derived print icon ID: ${printIconId}`);
                } else {
                    console.log(`  Found fresh print icon ID: ${printIconId}`);
                }
                try {
                    const pdfBuffer = await extractPdfFromPrintIcon(page, printIconId);
                    if (pdfBuffer) {
                        admissionDate = await extractDateOfAdmission(pdfBuffer);
                        if (admissionDate) {
                            console.log(`  ✓ Admission Date: ${admissionDate}`);
                        } else {
                            console.log(`  ⚠️  Could not extract admission date from PDF`);
                        }
                    } else {
                        console.log(`  ⚠️  Could not get PDF content`);
                    }
                } catch (pdfError) {
                    console.log(`  ⚠️  Error getting PDF: ${pdfError.message}`);
                }
                if (!admissionDate) {
                    console.log(`  WARNING: No admission date - skipping record (manual review)`);
                    manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: "Could not extract admission date from PDF" });
                    continue;
                }
                // STEP 2: Calculate severity point
                const severityPoint = calculateSeverityPoint(admissionDate);
                const severityRemark = formatSeverityPointRemark(severityPoint);
                console.log(`  ✓ Severity Point: ${severityPoint}, Remark: "${severityRemark}"`);
                // STEP 3: Open Claim Edit Screen (use edit button, not worksheet link)
                console.log(`  Step 3: Opening claim edit screen...`);
                // Re-find edit button fresh from current page (table may have reloaded)
                let editButtonId = record.editButtonId;
                try {
                    const freshEditId = await page.evaluate(({ mrn, billingPeriod }) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            const text = row.textContent || '';
                            if (text.includes(mrn)) {
                                if (billingPeriod && !text.includes(billingPeriod)) continue;
                                const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                if (editBtn) return editBtn.id;
                            }
                        }
                        if (billingPeriod) {
                            for (const row of rows) {
                                if ((row.textContent || '').includes(mrn)) {
                                    const editBtn = row.querySelector('a[id*="openWorksheet"]') || row.querySelector('a.ui-kinnser-edit');
                                    if (editBtn) return editBtn.id;
                                }
                            }
                        }
                        return null;
                    }, { mrn: record.mrn, billingPeriod: record.billingPeriodText });
                    if (freshEditId) {
                        editButtonId = freshEditId;
                        console.log(`  Found fresh edit button: ${editButtonId}`);
                    }
                } catch (e) {}
                await page.click(`#${editButtonId}`);
                console.log(`  ✓ Clicked edit button`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                // STEP 4: Dismiss modal
                await dismissModal(page);
                console.log(`  ✓ Worksheet loaded`);
                // STEP 5: Enter severity point in remarks field
                console.log(`  Step 5: Entering severity point in remarks...`);
                const remarksUpdated = await page.evaluate((remark) => {
                    const remarksField = document.querySelector('#remarks') || document.querySelector('textarea[ng-model*="remark"]');
                    if (!remarksField) return { success: false, error: 'remarks field not found' };
                    const currentValue = remarksField.value || '';
                    // Check if severity point is already there
                    if (currentValue.toLowerCase().includes('severity point')) {
                        return { success: true, alreadyPresent: true, value: currentValue };
                    }
                    const newValue = currentValue ? `${currentValue}\n${remark}` : remark;
                    remarksField.value = newValue;
                    remarksField.dispatchEvent(new Event('input', { bubbles: true }));
                    remarksField.dispatchEvent(new Event('change', { bubbles: true }));
                    // Angular model update
                    if (window.angular) {
                        try {
                            const scope = window.angular.element(remarksField).scope();
                            if (scope) {
                                const modelAttr = remarksField.getAttribute('ng-model');
                                if (modelAttr) {
                                    scope.$apply(() => {
                                        // Navigate the model path (e.g., "claim.remarks" or "remarks")
                                        const parts = modelAttr.split('.');
                                        let target = scope;
                                        for (let i = 0; i < parts.length - 1; i++) {
                                            target = target[parts[i]];
                                        }
                                        if (target) {
                                            target[parts[parts.length - 1]] = newValue;
                                        }
                                    });
                                }
                            }
                        } catch(e) {}
                    }
                    return { success: true, alreadyPresent: false, value: newValue };
                }, severityRemark);
                if (remarksUpdated.success) {
                    if (remarksUpdated.alreadyPresent) {
                        console.log(`  ✓ Severity point already present in remarks`);
                    } else {
                        console.log(`  ✓ Updated remarks: "${remarksUpdated.value}"`);
                    }
                } else {
                    console.log(`  ⚠️  Could not update remarks: ${remarksUpdated.error}`);
                    manualReviewRecords.push({ mrn: record.mrn, insurance: record.insurance, billingPeriod: record.billingPeriodText, reason: `Remarks field not found - severity point: ${severityRemark}` });
                    // Cancel and continue
                    try { await page.click('#returnBtn'); } catch (e) { try { await page.click('#cancelBtn'); } catch (e2) {} }
                    await page.waitForTimeout(3000);
                    continue;
                }
                // STEP 6: Save and Close
                console.log(`  Step 6: Clicking Save and Close...`);
                await page.evaluate(() => {
                    const btn = document.querySelector('#submitBtn');
                    if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                });
                await page.waitForTimeout(1000);
                await page.click('#submitBtn');
                console.log(`  ✓ Clicked Save and Close`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                try { await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 }); } catch (e) {}
                await page.waitForTimeout(3000);
                try { await page.waitForSelector('table tbody tr', { timeout: 15000 }); } catch (e) {}
                await page.waitForTimeout(2000);
                // Track change
                changedRecords.push({
                    mrn: record.mrn,
                    billingPeriod: record.billingPeriodText,
                    reason: `Community health Group - ${severityRemark}`
                });
                console.log(`  ✅ Successfully processed Community health Group record`);
            } catch (error) {
                console.error(`  ✗ Error processing Community health Group record:`, error.message || error);
                try { await page.click('#returnBtn'); await page.waitForTimeout(3000); } catch (e) {
                    try { await page.click('#pendingClaimsApproval'); await page.waitForTimeout(3000); } catch (e2) {}
                }
            }
        }
        console.log(`\n✓ Completed processing ${communityHealthRecords.length} Community health Group records`);
    }
    else {
        console.log("✓ No Community health Group records found");
    }
    // Check for SENIOR WHOLE HEALTH (BID) records - need SN visit validation.
    // Gate: run the validation whenever there is no insurance filter OR the filter
    // includes a Senior Whole Health (BID) label. We match the SELECTED labels by
    // substring (not exact equality) so a slightly different label — e.g. missing
    // the parentheses or extra spacing — still enables the check. Then the records
    // themselves are matched by substring on insurance text.
    console.log("\n=== CHECKING FOR SENIOR WHOLE HEALTH (BID) RECORDS ===");
    const bidSelected = !normalizedSelectedInsurances ||
        normalizedSelectedInsurances.some(s => s.includes('senior whole health') && s.includes('bid'));
    const seniorWholeHealthRecords = bidSelected
        ? records.filter(r => r.insurance.toLowerCase().includes('senior whole health') && r.insurance.toLowerCase().includes('bid'))
        : [];
    const recordsFailingSNCheck = []; // Track records that have > 2 SN visits/day (now objects: { index, mrn, billingPeriod, insurance })
    // Note: recordsMultipleSNStayInPA is declared at the top of this function (function scope).
    // It tracks UHC MA / CCA / Tufts records with 2+ SN visits on same day (stay in PA after TOB 327 change).
    // Map the SN-failure entries to the reported shape. Entries are objects since the
    // MRN-based fix; the bare-index fallback is kept for safety.
    const snFailuresReport = () => recordsFailingSNCheck.map(rec => {
        if (rec && typeof rec === 'object') {
            return { mrn: rec.mrn || 'Unknown', billingPeriod: rec.billingPeriod || 'Unknown', insurance: rec.insurance || 'Senior whole Health (BID)' };
        }
        const record = validRecords[rec] || records[rec];
        return { mrn: record ? record.mrn : 'Unknown', billingPeriod: record ? record.billingPeriodText : 'Unknown', insurance: record ? record.insurance : 'Senior whole Health (BID)' };
    });
    if (seniorWholeHealthRecords.length > 0) {
        console.log(`\n⚠️  Found ${seniorWholeHealthRecords.length} Senior whole Health (BID) record(s)`);
        console.log("  These records require Skilled Nursing visit validation (max 2 per day)");
        for (const record of seniorWholeHealthRecords) {
            console.log(`\nValidating Senior whole Health (BID) record:`);
            console.log(`  MRN: ${record.mrn}`);
            console.log(`  Insurance: ${record.insurance}`);
            console.log(`  Billing Period: ${record.billingPeriodText}`);
            console.log(`  Edit Button ID: ${record.editButtonId}`);
            if (!record.editButtonId) {
                console.log(`  ⚠️  No edit button found - skipping validation`);
                continue;
            }
            try {
                // Step 1: Click edit button
                console.log(`  Step 1: Clicking edit button...`);
                await page.click(`#${record.editButtonId}`);
                console.log(`  ✓ Clicked edit button`);
                // Step 2: Wait for worksheet page to load
                console.log(`  Step 2: Waiting for worksheet page to load...`);
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                console.log(`  ✓ Worksheet page loaded`);
                // Step 3: Handle "Helpful Suggestion" modal
                console.log(`  Step 3: Waiting for modal...`);
                await dismissModal(page);
                // Step 4: Click "+ Visits" accordion to expand
                console.log(`  Step 4: Expanding Visits section...`);
                await expandVisitsSection(page);
                // Step 5: Extract Skilled Nursing visits and count per day
                console.log(`  Step 5: Checking Skilled Nursing visits...`);
                const snVisitCheck = await page.evaluate(() => {
                    // Find the Visits table specifically
                    let rows = [];
                    const accordionToggles = Array.from(document.querySelectorAll('a.accordion-toggle'));
                    const visitsToggle = accordionToggles.find(a => a.textContent.trim() === 'Visits');
                    if (visitsToggle) {
                        const accordionGroup = visitsToggle.closest('.accordion-group') || visitsToggle.closest('[class*="accordion"]');
                        if (accordionGroup) {
                            rows = Array.from(accordionGroup.querySelectorAll('table tbody tr'));
                        }
                    }
                    if (rows.length === 0) {
                        const allTables = document.querySelectorAll('table.table-striped');
                        if (allTables.length > 0) {
                            const lastTable = allTables[allTables.length - 1];
                            rows = Array.from(lastTable.querySelectorAll('tbody tr'));
                        }
                    }
                    const snVisitsByDate = {};
                    rows.forEach(row => {
                        const cells = row.querySelectorAll('td');
                        if (cells.length >= 2) {
                            const date = cells[0].textContent.trim();
                            const visitType = cells[1].textContent.trim();
                            // Case-insensitive match for Skilled Nursing
                            if (visitType.toLowerCase().includes('skilled nursing')) {
                                if (!snVisitsByDate[date]) {
                                    snVisitsByDate[date] = 0;
                                }
                                snVisitsByDate[date]++;
                            }
                        }
                    });
                    // Check if any date has more than 2 SN visits
                    let hasExceeded = false;
                    const details = [];
                    for (const [date, count] of Object.entries(snVisitsByDate)) {
                        details.push({ date, count });
                        if (count > 2) {
                            hasExceeded = true;
                        }
                    }
                    return { hasExceeded, details, totalSNVisits: Object.values(snVisitsByDate).reduce((a, b) => a + b, 0) };
                });
                console.log(`  SN Visit Summary:`);
                snVisitCheck.details.forEach(d => {
                    const status = d.count > 2 ? '❌ EXCEEDS LIMIT' : '✓ OK';
                    console.log(`    ${d.date}: ${d.count} SN visit(s) ${status}`);
                });
                if (snVisitCheck.hasExceeded) {
                    console.log(`  ❌ FAILED: Record has > 2 SN visits on at least one date`);
                    console.log(`  → This record will NOT be approved (will stay in Pending Approval)`);
                    // Deselect by MRN + billing period (NOT positional index): the Pending
                    // Approval table is reloaded/re-sorted many times after extraction, so a
                    // stale row index would deselect the wrong row (or none). Match on MRN.
                    recordsFailingSNCheck.push({ index: record.index, mrn: record.mrn, billingPeriod: record.billingPeriodText, insurance: record.insurance });
                } else {
                    console.log(`  ✓ PASSED: All dates have ≤ 2 SN visits`);
                    console.log(`  → This record will be approved normally`);
                }
                // Step 6: Click Cancel to go back to Pending Approval
                console.log(`  Step 6: Clicking Cancel to return...`);
                await page.click('#returnBtn');
                console.log(`  ✓ Clicked Cancel`);
                // Wait for Pending Approval page to reload
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                await page.waitForTimeout(3000);
                console.log(`  ✓ Returned to Pending Approval page`);
            } catch (error) {
                console.error(`  ✗ Error validating Senior whole Health (BID) record:`, error.message || error);
                // Try to navigate back
                try {
                    await page.click('#returnBtn');
                    await page.waitForTimeout(3000);
                } catch (navError) {
                    try {
                        await page.click('#pendingClaimsApproval');
                        await page.waitForTimeout(3000);
                    } catch (e) {}
                }
            }
        }
        console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`SENIOR WHOLE HEALTH (BID) VALIDATION SUMMARY:`);
        console.log(`  Total records checked: ${seniorWholeHealthRecords.length}`);
        console.log(`  Records PASSING (≤ 2 SN/day): ${seniorWholeHealthRecords.length - recordsFailingSNCheck.length}`);
        console.log(`  Records FAILING (> 2 SN/day): ${recordsFailingSNCheck.length}`);
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    } else {
        console.log("✓ No Senior whole Health (BID) records found");
    }
    // Also add CCA records that have > 2 SN visits per day to the skip list
    const ccaSkipRecords = validRecords.filter(r => r.skipApproval && r.insurance.toLowerCase().trim() === 'commonwealth care alliance');
    if (ccaSkipRecords.length > 0) {
        console.log(`\n=== CCA RECORDS EXCLUDED FROM APPROVAL (>2 SN visits/day) ===`);
        for (const record of ccaSkipRecords) {
            recordsFailingSNCheck.push({ index: record.index, mrn: record.mrn, billingPeriod: record.billingPeriodText, insurance: record.insurance });
            console.log(`  ⊘ Record [${record.index}] MRN: ${record.mrn}, Period: ${record.billingPeriodText} - will NOT be approved`);
        }
        console.log(`  Total CCA records excluded: ${ccaSkipRecords.length}`);
    }
    // Also add Fallon records that have > 2 SN visits per day to the skip list
    const fallonSkipRecords = validRecords.filter(r => r.skipApproval && 
        (r.insurance.toLowerCase().trim() === 'fallon community health plan' || r.insurance.toLowerCase().trim() === 'fallon community health plan mav'));
    if (fallonSkipRecords.length > 0) {
        console.log(`\n=== FALLON RECORDS EXCLUDED FROM APPROVAL (>2 SN visits/day) ===`);
        for (const record of fallonSkipRecords) {
            recordsFailingSNCheck.push({ index: record.index, mrn: record.mrn, billingPeriod: record.billingPeriodText, insurance: record.insurance });
            console.log(`  ⊘ Record [${record.index}] MRN: ${record.mrn}, Period: ${record.billingPeriodText} - will NOT be approved`);
        }
        console.log(`  Total Fallon records excluded: ${fallonSkipRecords.length}`);
    }
    // Exclude ALL Sharp insurance records from approval (they stay in Pending Approval)
    const sharpInsuranceNames = ['sharp community comm', 'sharp community ma', 'sharp rees-stealy ma', 'sharp rees-stealy comm'];
    const sharpRecords = validRecords.filter(r => sharpInsuranceNames.includes(r.insurance.toLowerCase().trim()));
    if (sharpRecords.length > 0) {
        console.log(`\n=== SHARP RECORDS EXCLUDED FROM APPROVAL (stay in Pending Approval) ===`);
        for (const record of sharpRecords) {
            recordsFailingSNCheck.push({ index: record.index, mrn: record.mrn, billingPeriod: record.billingPeriodText, insurance: record.insurance });
            console.log(`  ⊘ Record [${record.index}] MRN: ${record.mrn}, Insurance: ${record.insurance}, Period: ${record.billingPeriodText} - will NOT be approved`);
        }
        console.log(`  Total Sharp records excluded: ${sharpRecords.length}`);
    }
    console.log("\n=== SELECTING ALL RECORDS FOR APPROVAL ===");
    // Ensure we're on the Pending Approval page with fresh data
    console.log("Verifying we are on Pending Approval page...");
    const currentUrl = page.url();
    if (!currentUrl.includes('approve-claims')) {
        console.log("  Not on Pending Approval page, navigating...");
        try {
            await page.click('#pendingClaimsApproval');
            await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
            await page.waitForTimeout(3000);
        } catch (e) {
            console.log(`  ⚠️  Could not navigate to Pending Approval: ${e.message}`);
        }
    }
    // Wait for page to be fully loaded
    try {
        await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
    } catch (e) {}
    await page.waitForTimeout(2000);
    // Ensure correct insurance selection in dropdown (maintain user's choice)
    try {
        await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 10000 });
        if (!selectedInsurances || selectedInsurances.length === 0) {
            await page.selectOption('select[ng-model="insuranceKey"]', '1');
            console.log("  ✓ Selected 'All Insurances' in dropdown");
        } else {
            console.log(`  ✓ Keeping user-selected insurance(s) in dropdown`);
        }
        await page.waitForTimeout(3000);
        try {
            await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
        } catch (e) {}
        await page.waitForTimeout(2000);
    } catch (e) {
        console.log(`  ⚠️  Could not verify insurance dropdown: ${e.message}`);
    }
    // Count records available for approval
    const totalRecordsInTable = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('table tbody tr'));
        return rows.filter(r => r.querySelector('input[type="checkbox"]')).length;
    });
    console.log(`  Records in Pending Approval table: ${totalRecordsInTable}`);
    if (totalRecordsInTable === 0) {
        console.log("  ✓ No records in Pending Approval - nothing to approve");
        return { changedRecords, manualReviewRecords, recordDetails, tob327Failed: [], totalRecords: validRecords.length, snFailures: snFailuresReport() };
    }
    // Try to find and click the "Select All" checkbox
    console.log("Looking for 'Select All' checkbox...");
    // Try multiple selectors for the Select All checkbox
    const selectAllSelectors = [
        '#page1_rowSelection',
        'input#page1_rowSelection',
        'input[ng-model="templateModel.checkboxState"]',
        'input[type="checkbox"][ng-model*="selectAll"]',
        'input[type="checkbox"][ng-click*="selectAll"]',
        'thead input[type="checkbox"]',
        'th input[type="checkbox"]',
        'table thead tr input[type="checkbox"]:first-of-type'
    ];
    let selectAllFound = false;
    for (const selector of selectAllSelectors) {
        try {
            const selectAllCheckbox = await page.$(selector);
            if (selectAllCheckbox) {
                console.log(`✓ Found 'Select All' checkbox with selector: ${selector}`);
                try {
                    // Use evaluate to click and trigger Angular ng-change
                    await page.evaluate((sel) => {
                        const cb = document.querySelector(sel);
                        if (cb) {
                            cb.checked = true;
                            cb.dispatchEvent(new Event('change', { bubbles: true }));
                            cb.dispatchEvent(new Event('click', { bubbles: true }));
                            // Trigger Angular digest
                            if (window.angular) {
                                const scope = window.angular.element(cb).scope();
                                if (scope) {
                                    scope.$apply(() => {
                                        scope.templateModel.checkboxState = true;
                                        if (scope.templateModel.checkboxEvent) {
                                            scope.templateModel.checkboxEvent(scope.templateModel.location, true);
                                        }
                                    });
                                }
                            }
                        }
                    }, selector);
                    await page.waitForTimeout(3000); // Wait for selection to propagate
                    console.log("✓ Clicked 'Select All' checkbox and triggered Angular change");
                    selectAllFound = true;
                    break;
                }
                catch (clickError) {
                    console.log(`  ⚠️ Click/evaluate failed: ${clickError.message}`);
                    // Try simple click as fallback
                    try {
                        await page.click(selector, { timeout: 5000 });
                        await page.waitForTimeout(3000);
                        console.log("✓ Clicked 'Select All' checkbox via direct click");
                        selectAllFound = true;
                        break;
                    }
                    catch (directClickError) {
                        console.log(`  ⚠️ Direct click also failed: ${directClickError.message}`);
                    }
                }
            }
        }
        catch (error) {
            // Try next selector
        }
    }
    if (!selectAllFound) {
        console.log("⚠️  'Select All' checkbox not found with any selector");
        console.log("⚠️  This is unexpected - Pending Approval should have a Select All checkbox");
        console.log("⚠️  Skipping approval to avoid errors");
        return { changedRecords, manualReviewRecords, recordDetails, tob327Failed: tob327Failed || [], totalRecords: validRecords.length, snFailures: snFailuresReport() };
    }
    // Verify how many checkboxes are actually checked
    const checkedCount = await page.evaluate(() => {
        const checkboxes = Array.from(document.querySelectorAll('table tbody tr input[type="checkbox"]'));
        const checked = checkboxes.filter(cb => cb.checked);
        console.log(`Total row checkboxes: ${checkboxes.length}, Checked: ${checked.length}`);
        return checked.length;
    });
    console.log(`✓ Verified: ${checkedCount} records are selected`);
    // Deselect records that failed the SN visit check (>2 SN/day: Senior Whole
    // Health (BID), CCA, Fallon, and Sharp excludes). Match by MRN + billing
    // period in the LIVE table — NOT a stale positional index. The Pending
    // Approval table is reloaded/re-sorted/paginated between extraction and here,
    // so a row index captured at extraction time no longer maps to the same row.
    if (recordsFailingSNCheck.length > 0) {
        console.log(`\n=== DESELECTING ${recordsFailingSNCheck.length} RECORDS THAT FAILED SN VISIT CHECK ===`);
        console.log(`These records have > 2 Skilled Nursing visits per day (or are hold-only) and will stay in Pending Approval`);
        for (const rec of recordsFailingSNCheck) {
            // Backward-compat: accept either an object { mrn, billingPeriod } or a bare index.
            const mrn = (rec && typeof rec === 'object') ? rec.mrn : null;
            const billingPeriod = (rec && typeof rec === 'object') ? rec.billingPeriod : null;
            try {
                if (mrn) {
                    const deselected = await page.evaluate(({ mrn, billingPeriod }) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        for (const row of rows) {
                            const text = row.textContent || '';
                            // Prefer a row that matches BOTH MRN and billing period (handles the
                            // same patient with multiple periods); fall back to MRN only.
                            const mrnMatch = text.includes(mrn);
                            const periodMatch = !billingPeriod || text.includes(billingPeriod);
                            if (mrnMatch && periodMatch) {
                                const checkbox = row.querySelector('input[type="checkbox"]');
                                if (checkbox && checkbox.checked) { checkbox.click(); return true; }
                                return false; // found the row but it was already unchecked
                            }
                        }
                        return false;
                    }, { mrn, billingPeriod });
                    console.log(deselected
                        ? `  ✓ Deselected MRN ${mrn}${billingPeriod ? ` (${billingPeriod})` : ''} (failed SN visit check)`
                        : `  ⚠️  MRN ${mrn} not found or already unchecked`);
                } else {
                    // Legacy fallback: positional index (shouldn't happen after this fix).
                    await page.evaluate((rowIdx) => {
                        const rows = Array.from(document.querySelectorAll('table tbody tr'));
                        if (rowIdx < rows.length) {
                            const checkbox = rows[rowIdx].querySelector('input[type="checkbox"]');
                            if (checkbox && checkbox.checked) checkbox.click();
                        }
                    }, rec);
                    console.log(`  ✓ Deselected record [${rec}] (failed SN visit check, index fallback)`);
                }
            } catch (error) {
                console.log(`  ⚠️  Could not deselect ${mrn ? `MRN ${mrn}` : `record [${rec}]`}: ${error.message}`);
            }
        }
        await page.waitForTimeout(1000);
        const updatedCheckedCount = await page.evaluate(() => {
            const checkboxes = Array.from(document.querySelectorAll('table tbody tr input[type="checkbox"]'));
            return checkboxes.filter(cb => cb.checked).length;
        });
        console.log(`✓ After deselection: ${updatedCheckedCount} records selected for approval`);
        console.log(`✓ ${recordsFailingSNCheck.length} records staying in Pending Approval (need manual review)`);
    }
    // SAFETY GATE: Only approve records whose insurance IS part of this run's selection.
    // When a filter is active (e.g. the scheduler's "all remaining insurances" step), any record
    // in Pending Approval whose insurance is NOT in the current selection must be deselected so it
    // is not blanket-approved. This keeps leftover records (e.g. a Senior Whole Health (BID) claim
    // from an earlier individual step) in Pending Approval for their proper dedicated run, and
    // ensures they never bypass their required validation (SN visit check, UD modifier, etc.).
    if (normalizedSelectedInsurances) {
        const deselectResult = await page.evaluate((selectedList) => {
            const rows = Array.from(document.querySelectorAll('table tbody tr'));
            const deselected = [];
            rows.forEach(row => {
                const checkbox = row.querySelector('input[type="checkbox"]');
                if (!checkbox || !checkbox.checked) return;
                // Compare each cell's exact value (lowercased) against the selected insurances.
                // The insurance appears as its own <td>; if NONE of the row's cells match a
                // selected insurance, this record's insurance is not part of the run -> deselect.
                const cellValues = Array.from(row.querySelectorAll('td')).map(td => td.textContent.trim().toLowerCase());
                const isSelectedInsurance = cellValues.some(v => selectedList.includes(v));
                if (!isSelectedInsurance) {
                    checkbox.click();
                    const cells = Array.from(row.querySelectorAll('td')).map(td => td.textContent.trim());
                    deselected.push({ cells });
                }
            });
            return deselected;
        }, normalizedSelectedInsurances);
        if (deselectResult.length > 0) {
            console.log(`\n=== SAFETY GATE: DESELECTED ${deselectResult.length} RECORD(S) NOT PART OF THIS RUN ===`);
            console.log(`Only insurances selected for this run are approved. Others stay in Pending Approval.`);
            deselectResult.forEach(d => {
                console.log(`  ⊘ Deselected row: ${d.cells.join(' | ')}`);
            });
            await page.waitForTimeout(1000);
            const afterSafety = await page.evaluate(() => {
                const checkboxes = Array.from(document.querySelectorAll('table tbody tr input[type="checkbox"]'));
                return checkboxes.filter(cb => cb.checked).length;
            });
            console.log(`✓ After safety-gate deselection: ${afterSafety} records selected for approval`);
        }
    }
    // AUTH GATE: Never approve a record whose authorization is pending/dummy/non-billing/denied/no auth.
    // The Ready-tab stage already skips these when creating claims, but a claim that is ALREADY sitting
    // in Pending Approval (e.g. created in a prior run) is not re-validated otherwise. Deselect any such
    // record here so it stays in Pending Approval and is never approved. Matched by reading the
    // Authorization column of each row. Only deselects (never selects); if the column can't be found,
    // it does nothing (safe no-op). T-code auths (e.g. "T CODE ...") are NOT affected - they are valid.
    {
        const authDeselect = await page.evaluate(() => {
            const result = { deselected: [], authColFound: false };
            // Find the table that has the row checkboxes (same table used for approval)
            const tables = Array.from(document.querySelectorAll('table'));
            let targetTable = null;
            for (const t of tables) {
                if (t.querySelector('tbody tr input[type="checkbox"]')) { targetTable = t; break; }
            }
            if (!targetTable) return result;
            // Locate the Authorization column index from the header
            const headerCells = Array.from(targetTable.querySelectorAll('thead th, thead td'));
            const headers = headerCells.map(c => (c.textContent || '').trim().toLowerCase());
            let authIdx = headers.findIndex(h => h.includes('authorization'));
            if (authIdx === -1) authIdx = headers.findIndex(h => h.includes('auth'));
            if (authIdx === -1) return result; // can't find auth column -> safe no-op
            result.authColFound = true;
            // Same discard rules as insuranceHelper.shouldDiscardAuthorization (inlined for the browser context)
            const isDiscardAuth = (authRaw) => {
                const auth = (authRaw || '').toLowerCase().trim();
                if (!auth) return false; // blank is not a discard (valid)
                return auth === 'pending' || auth.includes('dummy') || auth === 'non-billing' || auth === 'denied' || auth === 'no auth';
            };
            const rows = Array.from(targetTable.querySelectorAll('tbody tr'));
            rows.forEach(row => {
                const checkbox = row.querySelector('input[type="checkbox"]');
                if (!checkbox || !checkbox.checked) return;
                const cells = row.querySelectorAll('td');
                if (authIdx >= cells.length) return;
                const authText = (cells[authIdx].textContent || '').trim();
                if (isDiscardAuth(authText)) {
                    checkbox.click();
                    const cellTexts = Array.from(cells).map(td => (td.textContent || '').trim());
                    result.deselected.push({ auth: authText, cells: cellTexts });
                }
            });
            return result;
        });
        if (authDeselect && authDeselect.deselected && authDeselect.deselected.length > 0) {
            console.log(`\n=== AUTH GATE: DESELECTED ${authDeselect.deselected.length} RECORD(S) WITH PENDING/DUMMY AUTHORIZATION ===`);
            console.log(`These records have invalid authorization and will stay in Pending Approval (not approved).`);
            authDeselect.deselected.forEach(d => {
                console.log(`  ⊘ Deselected [auth="${d.auth}"] row: ${d.cells.join(' | ')}`);
            });
            await page.waitForTimeout(1000);
            const afterAuth = await page.evaluate(() => {
                const checkboxes = Array.from(document.querySelectorAll('table tbody tr input[type="checkbox"]'));
                return checkboxes.filter(cb => cb.checked).length;
            });
            console.log(`✓ After auth-gate deselection: ${afterAuth} records selected for approval`);
        }
    }
    // Note: Records needing TOB 327 have already been changed automatically above
    // Deselect records with 2+ SN visits on same day (UHC MA, CCA, Tufts) - they stay in PA
    if (recordsMultipleSNStayInPA.length > 0) {
        console.log(`\n=== DESELECTING ${recordsMultipleSNStayInPA.length} RECORDS WITH 2+ SN VISITS SAME DAY ===`);
        console.log(`These records had TOB changed to 327 and will stay in Pending Approval`);
        for (const rec of recordsMultipleSNStayInPA) {
            try {
                const deselected = await page.evaluate(({ mrn, billingPeriod }) => {
                    const rows = Array.from(document.querySelectorAll('table tbody tr'));
                    for (const row of rows) {
                        const text = row.textContent || '';
                        if (text.includes(mrn)) {
                            const checkbox = row.querySelector('input[type="checkbox"]');
                            if (checkbox && checkbox.checked) {
                                checkbox.click();
                                return true;
                            }
                        }
                    }
                    return false;
                }, { mrn: rec.mrn, billingPeriod: rec.billingPeriod });
                if (deselected) {
                    console.log(`  ✓ Deselected: MRN ${rec.mrn} (${rec.insurance}) - ${rec.reason}`);
                } else {
                    console.log(`  ⚠️  MRN ${rec.mrn} not found or already unchecked`);
                }
            } catch (e) {
                console.log(`  ⚠️  Could not deselect MRN ${rec.mrn}: ${e.message}`);
            }
        }
        await page.waitForTimeout(1000);
    }
    // All records should now have correct Type of Bill, so we can proceed with approval
    // Deselect UHC MA records that failed UD modifier (they were not saved, still in PA)
    if (uhcMAFailedUDRecords.length > 0) {
        console.log(`\n=== DESELECTING ${uhcMAFailedUDRecords.length} UHC MA RECORDS THAT FAILED UD MODIFIER ===`);
        console.log(`These records need manual UD modifier addition and will stay in Pending Approval`);
        for (const failedRecord of uhcMAFailedUDRecords) {
            try {
                const deselected = await page.evaluate((mrn) => {
                    const rows = Array.from(document.querySelectorAll('table tbody tr'));
                    for (const row of rows) {
                        if ((row.textContent || '').includes(mrn)) {
                            const checkbox = row.querySelector('input[type="checkbox"]');
                            if (checkbox && checkbox.checked) {
                                checkbox.click();
                                return true;
                            }
                        }
                    }
                    return false;
                }, failedRecord.mrn);
                if (deselected) {
                    console.log(`  ✓ Deselected MRN: ${failedRecord.mrn} (failed UD modifier)`);
                } else {
                    console.log(`  ⚠️  MRN ${failedRecord.mrn} not found or already unchecked`);
                }
            } catch (error) {
                console.log(`  ⚠️  Could not deselect MRN ${failedRecord.mrn}: ${error.message}`);
            }
        }
        await page.waitForTimeout(1000);
    }
    // Wait for any "checking" state to complete
    console.log("\nWaiting for any 'checking' state to complete...");
    await page.waitForTimeout(3000);
    // Scroll to the Approve button (it's at the bottom of the page)
    console.log("\nScrolling to Approve button...");
    await page.evaluate(() => {
        const approveButton = document.querySelector('#claimsApproval');
        if (approveButton) {
            approveButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    });
    await page.waitForTimeout(1000);
    console.log("✓ Scrolled to Approve button");
    // Check if Approve button is enabled
    const isDisabled = await page.evaluate(() => {
        const button = document.querySelector('#claimsApproval');
        if (button) {
            console.log('Approve button disabled:', button.disabled);
            console.log('Approve button class:', button.className);
            return button.disabled;
        }
        return true;
    });
    console.log(`Approve button disabled: ${isDisabled}`);
    if (isDisabled) {
        console.log("⚠️  Approve button is disabled! Attempting to force enable...");
        await page.evaluate(() => {
            const button = document.querySelector('#claimsApproval');
            if (button) {
                button.disabled = false;
                button.removeAttribute('disabled');
            }
        });
        await page.waitForTimeout(500);
    }
    // Show confirmation dialog to verify selection before approval
    console.log("\n=== CONFIRMATION REQUIRED ===");
    const selectedCount = await page.evaluate(() => {
        const checkboxes = Array.from(document.querySelectorAll('table tbody tr input[type="checkbox"]'));
        return checkboxes.filter(cb => cb.checked).length;
    });
    console.log(`\n📋 SUMMARY:`);
    console.log(`  - Total records in Pending Approval: ${records.length}`);
    console.log(`  - Records SELECTED for approval: ${selectedCount}`);
    console.log(`  - Records DESELECTED (need TOB 327): ${recordsNeedingTOB327.length}`);
    if (recordsNeedingTOB327.length > 0) {
        console.log(`\n⚠️  DESELECTED RECORDS (will stay in Pending Approval):`);
        recordsNeedingTOB327.forEach(idx => {
            const record = records[idx];
            console.log(`  - MRN: ${record.mrn}, Insurance: ${record.insurance}, Billing Period: ${record.billingPeriodText}`);
        });
    }
    console.log(`\n⚠️  IMPORTANT: About to approve ${selectedCount} records`);
    // Only wait for manual verification if running in non-headless mode (for testing)
    const isHeadless = process.env.HEADLESS !== 'false';
    if (!isHeadless) {
        console.log(`⚠️  Running in headless:false mode - waiting 5 seconds for manual verification...`);
        console.log(`⚠️  You can verify the selection in the browser window`);
        console.log(`⚠️  Press Ctrl+C to cancel if needed`);
        await page.waitForTimeout(5000);
    }
    else {
        console.log(`✓ Running in headless mode - proceeding automatically`);
    }
    console.log("\n✓ Proceeding with approval");
    // Click Approve button with multiple fallback methods
    console.log("\nClicking Approve button...");
    let clickSuccess = false;
    // Method 1: Normal click
    try {
        await page.click('#claimsApproval', { timeout: 5000 });
        console.log("✓ Method 1: Normal click succeeded");
        clickSuccess = true;
    }
    catch (error) {
        console.log("⚠️  Method 1 failed, trying Method 2...");
        // Method 2: Force click
        try {
            await page.click('#claimsApproval', { force: true, timeout: 5000 });
            console.log("✓ Method 2: Force click succeeded");
            clickSuccess = true;
        }
        catch (error2) {
            console.log("⚠️  Method 2 failed, trying Method 3...");
            // Method 3: JavaScript click
            try {
                await page.evaluate(() => {
                    const button = document.querySelector('#claimsApproval');
                    if (button)
                        button.click();
                });
                console.log("✓ Method 3: JavaScript click succeeded");
                clickSuccess = true;
            }
            catch (error3) {
                console.log("⚠️  Method 3 failed, trying Method 4...");
                // Method 4: Dispatch click event
                try {
                    await page.evaluate(() => {
                        const button = document.querySelector('#claimsApproval');
                        if (button) {
                            const event = new MouseEvent('click', { bubbles: true, cancelable: true });
                            button.dispatchEvent(event);
                        }
                    });
                    console.log("✓ Method 4: Dispatch click event succeeded");
                    clickSuccess = true;
                }
                catch (error4) {
                    console.log("✗ All click methods failed!");
                }
            }
        }
    }
    if (clickSuccess) {
        console.log("✓ Approve button clicked successfully");
        // Wait for approval to process
        console.log("Waiting for approval to process...");
        await page.waitForTimeout(3000);
        // Wait for loading spinner
        try {
            await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 30000 });
        } catch (e) {}
        await page.waitForTimeout(3000);
        // Verify records were approved by checking remaining count
        const remainingCount = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('table tbody tr'));
            return rows.filter(r => r.querySelector('input[type="checkbox"]')).length;
        });
        console.log(`✓ Approval processing complete`);
        console.log(`  Records remaining in Pending Approval: ${remainingCount}`);
        console.log(`  Records moved to Ready To Send: ${selectedCount - remainingCount >= 0 ? selectedCount - remainingCount : 'unknown'}`);
    }
    else {
        console.log("✗ Failed to click Approve button - skipping approval");
    }
    // Return the list of changed records and SN failures
    return { changedRecords, manualReviewRecords, recordDetails, tob327Failed: tob327Failed || [], totalRecords: validRecords.length, snFailures: snFailuresReport() };
}
async function processReadyToSend(page, insuranceHelper, selectedInsurances = null, officeInfo = {}) {
    console.log("\n=== PROCESSING READY TO SEND ===");
    // Check if stop was requested before starting
    if (isStopRequested()) {
        console.log(`⚠️  STOP REQUESTED - Skipping Ready To Send tab`);
        return [];
    }
    try {
        // Wait for loading to complete
        await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 60000 });
        await page.waitForTimeout(2000);
        // Select insurances from dropdown (use selectedInsurances if provided, otherwise "All Insurances")
        if (selectedInsurances && selectedInsurances.length > 0) {
            console.log(`\nSelecting user-specified insurance(s) from dropdown...`);
            console.log(`Insurances to select: ${selectedInsurances.join(', ')}`);
            await selectAllInsurances(page, selectedInsurances);
        }
        else {
            console.log("\nSelecting 'All Insurances' from dropdown...");
            await page.waitForSelector('select[ng-model="insuranceKey"]', { timeout: 10000 });
            // First, check what's currently selected
            const currentValueRTS = await page.$eval('select[ng-model="insuranceKey"]', (select) => select.value);
            console.log(`Current dropdown value: ${currentValueRTS}`);
            // If already on "All Insurances", select something else first to trigger change event
            if (currentValueRTS === '1') {
                console.log("Already on 'All Insurances', selecting different option first to trigger change...");
                const optionsRTS = await page.$$eval('select[ng-model="insuranceKey"] option', (opts) => opts.map((opt) => opt.value).filter((v) => v && v !== '1'));
                if (optionsRTS.length > 0) {
                    await page.selectOption('select[ng-model="insuranceKey"]', optionsRTS[0]);
                    await page.waitForTimeout(1000);
                    console.log(`  Selected temporary option: ${optionsRTS[0]}`);
                }
            }
            // Now select "All Insurances"
            await page.selectOption('select[ng-model="insuranceKey"]', '1'); // value="1" is "All Insurances"
            console.log("✓ Selected 'All Insurances'");
        }
        await page.waitForTimeout(2000); // Give time for loading to start
        await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 60000 });
        await page.waitForTimeout(3000); // Extra time for records to render
        console.log("✓ Records loaded");
        // Get all records with insurance information
        console.log("\nExtracting records from Ready To Send...");
        const records = await page.evaluate(() => {
            // Find header columns - handle Angular nested structure
            const headerCells = Array.from(document.querySelectorAll('table thead th'));
            const headers = headerCells.map(cell => {
                var _a, _b, _c;
                // Try to get text from nested Angular elements
                const link = cell.querySelector('a');
                const span = cell.querySelector('span');
                const text = ((_a = link === null || link === void 0 ? void 0 : link.textContent) === null || _a === void 0 ? void 0 : _a.trim()) || ((_b = span === null || span === void 0 ? void 0 : span.textContent) === null || _b === void 0 ? void 0 : _b.trim()) || ((_c = cell.textContent) === null || _c === void 0 ? void 0 : _c.trim()) || '';
                return text.toLowerCase();
            });
            console.log('DEBUG: Table headers:', headers);
            // Find insurance column index
            const insuranceIndex = headers.findIndex(h => h.includes('insurance'));
            console.log('DEBUG: Insurance column index:', insuranceIndex);
            const rows = Array.from(document.querySelectorAll('table tbody tr'));
            return rows.map((row, index) => {
                var _a, _b, _c, _d;
                const cells = row.querySelectorAll('td');
                // Skip rows that don't have enough cells (likely comment/follow-up rows)
                if (cells.length < 5) {
                    console.log(`DEBUG: Row ${index + 1} - Skipping (only ${cells.length} cells)`);
                    return null;
                }
                // Get insurance name from the correct column
                let insurance = '';
                if (insuranceIndex >= 0 && insuranceIndex < cells.length) {
                    const cell = cells[insuranceIndex];
                    // Look for div with ng-binding class (Angular rendered content)
                    const ngBindingDiv = cell.querySelector('div.ng-binding');
                    if (ngBindingDiv && ((_a = ngBindingDiv.textContent) === null || _a === void 0 ? void 0 : _a.trim())) {
                        insurance = ngBindingDiv.textContent.trim();
                    }
                    // Fallback methods if ng-binding not found
                    if (!insurance) {
                        const link = cell.querySelector('a');
                        if (link && ((_b = link.textContent) === null || _b === void 0 ? void 0 : _b.trim())) {
                            insurance = link.textContent.trim();
                        }
                    }
                    if (!insurance) {
                        const span = cell.querySelector('span');
                        if (span && ((_c = span.textContent) === null || _c === void 0 ? void 0 : _c.trim())) {
                            insurance = span.textContent.trim();
                        }
                    }
                    if (!insurance) {
                        const div = cell.querySelector('div');
                        if (div && ((_d = div.textContent) === null || _d === void 0 ? void 0 : _d.trim())) {
                            insurance = div.textContent.trim();
                        }
                    }
                    if (!insurance && cell.innerText) {
                        insurance = cell.innerText.trim();
                    }
                }
                // Find checkbox and print icon
                const checkbox = row.querySelector('input[type="checkbox"]');
                const checkboxId = (checkbox === null || checkbox === void 0 ? void 0 : checkbox.id) || '';
                const printIcon = row.querySelector('label[id*="openClaimPrintView"]');
                const printIconId = (printIcon === null || printIcon === void 0 ? void 0 : printIcon.id) || '';
                // Extract all cell data - look for ng-binding divs first
                const allCells = Array.from(cells).map(cell => {
                    var _a, _b, _c, _d, _e, _f;
                    const ngBindingDiv = cell.querySelector('div.ng-binding');
                    if (ngBindingDiv && ((_a = ngBindingDiv.textContent) === null || _a === void 0 ? void 0 : _a.trim())) {
                        return ngBindingDiv.textContent.trim();
                    }
                    const link = cell.querySelector('a');
                    const span = cell.querySelector('span');
                    const div = cell.querySelector('div');
                    return ((_b = link === null || link === void 0 ? void 0 : link.textContent) === null || _b === void 0 ? void 0 : _b.trim()) ||
                        ((_c = span === null || span === void 0 ? void 0 : span.textContent) === null || _c === void 0 ? void 0 : _c.trim()) ||
                        ((_d = div === null || div === void 0 ? void 0 : div.textContent) === null || _d === void 0 ? void 0 : _d.trim()) ||
                        ((_e = cell.innerText) === null || _e === void 0 ? void 0 : _e.trim()) ||
                        ((_f = cell.textContent) === null || _f === void 0 ? void 0 : _f.trim()) ||
                        '';
                });
                console.log(`DEBUG: Row ${index + 1}:`);
                console.log(`  Insurance (extracted): "${insurance}"`);
                console.log(`  Checkbox ID: ${checkboxId}`);
                console.log(`  Print Icon ID: ${printIconId}`);
                console.log(`  All cells:`, allCells);
                return {
                    index,
                    insurance,
                    checkboxId,
                    printIconId,
                    allCells
                };
            }).filter(record => record !== null); // Filter out null records (skipped rows)
        });
        console.log(`Found ${records.length} records in Ready To Send`);
        if (records.length === 0) {
            console.log("✓ No records to process in Ready To Send");
            return [];
        }
        // Filter out records with empty insurance names
        const validRecords = records.filter(r => r.insurance && r.insurance.trim().length > 0);
        const invalidRecords = records.filter(r => !r.insurance || r.insurance.trim().length === 0);
        if (invalidRecords.length > 0) {
            console.log(`\n⚠️ WARNING: Found ${invalidRecords.length} records with empty insurance names`);
            console.log("These records will be skipped. This may indicate:");
            console.log("  - Table structure has changed");
            console.log("  - Records are still loading");
            console.log("  - Data extraction logic needs updating");
            console.log("\nDEBUG: Showing cell data for records with empty insurance:");
            invalidRecords.forEach((rec, idx) => {
                console.log(`  Record ${rec.index + 1}: All cells =`, rec.allCells);
            });
        }
        if (validRecords.length === 0) {
            console.log("✓ No valid records to process in Ready To Send");
            return [];
        }
        console.log(`Processing ${validRecords.length} valid records (${invalidRecords.length} skipped)`);
        // Separate records by insurance type
        const noChangesRecords = [];
        const paperRecords = [];
        console.log("\n=== CATEGORIZING RECORDS ===");
        validRecords.forEach((record, idx) => {
            var _a;
            console.log(`\nRecord ${idx + 1}: ${record.insurance}`);
            // Find the instruction for this insurance (search all locations)
            const instruction = insuranceHelper['instructions'].find((inst) => inst.Name.toLowerCase().trim() === record.insurance.toLowerCase().trim());
            if (instruction) {
                console.log(`  Found instruction: Location=${instruction.Location}, Remarks=${(_a = instruction.Remarks) === null || _a === void 0 ? void 0 : _a.substring(0, 50)}...`);
                if (instruction.Remarks) {
                    const remark = instruction.Remarks.toLowerCase().trim();
                    if (remark.includes('no changes are required except for identical claims')) {
                        console.log(`  ✓ Categorized as: Electronic (No changes)`);
                        noChangesRecords.push(record);
                    }
                    else if (remark === 'paper') {
                        console.log(`  ✓ Categorized as: Paper`);
                        paperRecords.push(record);
                    }
                    else {
                        // Check if this is a special handling insurance
                        const processingType = insuranceHelper.getReadyToSendProcessingType(record.insurance);
                        if (processingType === 'electronic') {
                            console.log(`  ✓ Categorized as: Electronic (Special handling insurance)`);
                            noChangesRecords.push(record);
                        }
                        else if (processingType === 'paper') {
                            console.log(`  ✓ Categorized as: Paper (Special handling insurance)`);
                            paperRecords.push(record);
                        }
                        else {
                            console.log(`  ⚠️  Skipped: Remarks don't match criteria and not a configured special handling insurance`);
                        }
                    }
                }
                else {
                    console.log(`  ⚠️  Skipped: No remarks`);
                }
            }
            else {
                console.log(`  ⚠️  Skipped: Insurance not found in instructions`);
            }
        });
        console.log(`\n"No changes" insurances: ${noChangesRecords.length} records`);
        console.log(`"Paper" insurances: ${paperRecords.length} records`);
        // Create comprehensive summary Excel with all records
        const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd_HH-mm-ss');
        const officeTag = officeInfo.stateCode && officeInfo.name ? `${officeInfo.stateCode}-${officeInfo.name.replace(/[^a-zA-Z0-9]/g, '_')}-` : '';
        const summaryFilename = `ready-to-send-summary-${officeTag}${timestamp}.xlsx`;
        const columnNames = ['#', 'Checkbox', 'Patient Name', 'MRN', 'Branch', 'Insurance', 'Billing Period', 'SOC Date', 'Claim #', 'Status', 'TOB', 'Amount', 'Col 13', 'Col 14', 'Col 15'];
        const allRecordsData = [
            ...noChangesRecords.map((record, idx) => ({
                'Record #': idx + 1,
                'Insurance': record.insurance,
                'Processing Type': 'Electronic',
                'Status': 'Send Electronically',
                ...record.allCells.reduce((acc, cell, cellIdx) => {
                    acc[columnNames[cellIdx] || `Column ${cellIdx + 1}`] = cell;
                    return acc;
                }, {})
            })),
            ...paperRecords.map((record, idx) => ({
                'Record #': noChangesRecords.length + idx + 1,
                'Insurance': record.insurance,
                'Processing Type': 'Paper',
                'Status': 'PDF Downloaded',
                ...record.allCells.reduce((acc, cell, cellIdx) => {
                    acc[columnNames[cellIdx] || `Column ${cellIdx + 1}`] = cell;
                    return acc;
                }, {})
            }))
        ];
        if (allRecordsData.length > 0) {
            const summaryWb = XLSX.utils.book_new();
            const summaryWs = XLSX.utils.json_to_sheet(allRecordsData);
            XLSX.utils.book_append_sheet(summaryWb, summaryWs, "Ready To Send Summary");
            XLSX.writeFile(summaryWb, summaryFilename);
            console.log(`✓ Created comprehensive summary: ${summaryFilename}`);
        }
        // Process "No changes" insurances - Send Electronically
        let electronicExcelFile = null;
        if (noChangesRecords.length > 0) {
            console.log('\n=== PROCESSING "NO CHANGES" INSURANCES (ELECTRONIC) ===');
            console.log(`Found ${noChangesRecords.length} records to send electronically`);
            // Select all "no changes" records
            console.log(`\nAttempting to select ${noChangesRecords.length} checkboxes...`);
            for (let i = 0; i < noChangesRecords.length; i++) {
                const record = noChangesRecords[i];
                console.log(`\nSelecting record ${i + 1}/${noChangesRecords.length}:`);
                console.log(`  Insurance: ${record.insurance}`);
                console.log(`  Checkbox ID: ${record.checkboxId}`);
                if (record.checkboxId) {
                    console.log(`  DEBUG: Entering checkbox processing block`);
                    try {
                        console.log(`  DEBUG: Inside try block, about to evaluate checkbox`);
                        // Check if checkbox exists and get its state
                        let checkboxInfo;
                        try {
                            checkboxInfo = await page.evaluate((id) => {
                                // IDs starting with numbers need to be escaped in querySelector
                                const checkbox = document.getElementById(id);
                                if (!checkbox) {
                                    return { exists: false, error: 'Element not found' };
                                }
                                // Get computed style to check visibility
                                const style = window.getComputedStyle(checkbox);
                                return {
                                    exists: true,
                                    disabled: checkbox.disabled,
                                    checked: checkbox.checked,
                                    visible: checkbox.offsetParent !== null,
                                    display: style.display,
                                    visibility: style.visibility,
                                    opacity: style.opacity,
                                    type: checkbox.type,
                                    className: checkbox.className,
                                    ngClick: checkbox.getAttribute('ng-click'),
                                    ngDisabled: checkbox.getAttribute('ng-disabled')
                                };
                            }, record.checkboxId);
                            console.log(`  DEBUG: Evaluate completed successfully`);
                        }
                        catch (evalError) {
                            console.log(`  ✗ Error during evaluate:`, (evalError === null || evalError === void 0 ? void 0 : evalError.message) || evalError);
                            checkboxInfo = { exists: false, error: (evalError === null || evalError === void 0 ? void 0 : evalError.message) || 'Unknown error' };
                        }
                        console.log(`  Checkbox info:`, JSON.stringify(checkboxInfo, null, 2));
                        if (!checkboxInfo.exists) {
                            console.log(`  ✗ Checkbox not found in DOM`);
                            continue;
                        }
                        if (checkboxInfo.disabled) {
                            console.log(`  ✗ Checkbox is disabled`);
                            continue;
                        }
                        console.log(`  ✓ Attempting to click checkbox...`);
                        // Try Playwright's click with force
                        try {
                            // Use getElementById since IDs starting with numbers can't use # selector
                            await page.evaluate((id) => {
                                const checkbox = document.getElementById(id);
                                if (checkbox) {
                                    checkbox.click();
                                }
                            }, record.checkboxId);
                            console.log(`  ✓ Checkbox click executed`);
                        }
                        catch (clickError) {
                            console.log(`  ✗ Click failed:`, (clickError === null || clickError === void 0 ? void 0 : clickError.message) || clickError);
                        }
                        await page.waitForTimeout(1000); // Wait for Angular to process
                        // Verify the click worked
                        const newState = await page.evaluate((id) => {
                            const checkbox = document.getElementById(id);
                            return {
                                checked: (checkbox === null || checkbox === void 0 ? void 0 : checkbox.checked) || false,
                                hasCheckedAttr: (checkbox === null || checkbox === void 0 ? void 0 : checkbox.hasAttribute('checked')) || false
                            };
                        }, record.checkboxId);
                        console.log(`  Checkbox state after click: checked=${newState.checked}, hasAttr=${newState.hasCheckedAttr}`);
                    }
                    catch (error) {
                        console.error(`  ✗ Error processing checkbox:`, (error === null || error === void 0 ? void 0 : error.message) || error);
                    }
                }
                else {
                    console.log(`  ✗ No checkbox ID found for this record`);
                }
            }
            console.log(`\n✓ Finished selecting ${noChangesRecords.length} records`);
            await page.waitForTimeout(1000); // Give Angular time to update
            // Verify selections
            const selectedCount = await page.evaluate(() => {
                const checkboxes = Array.from(document.querySelectorAll('table tbody tr input[type="checkbox"]'));
                return checkboxes.filter((cb) => cb.checked).length;
            });
            console.log(`✓ Verified: ${selectedCount} checkboxes are checked`);
            // Save to Excel before sending
            console.log("\nSaving 'No changes' records to Excel...");
            const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd_HH-mm-ss');
            const officeTag2 = officeInfo.stateCode && officeInfo.name ? `${officeInfo.stateCode}-${officeInfo.name.replace(/[^a-zA-Z0-9]/g, '_')}-` : '';
            const filename = `ready-to-send-electronic-${officeTag2}${timestamp}.xlsx`;
            // Create workbook with records
            const excelData = noChangesRecords.map((record, idx) => ({
                'Record #': idx + 1,
                'Insurance': record.insurance,
                'Status': 'Send Electronically',
                ...record.allCells.reduce((acc, cell, cellIdx) => {
                    acc[columnNames[cellIdx] || `Column ${cellIdx + 1}`] = cell;
                    return acc;
                }, {})
            }));
            const wb = XLSX.utils.book_new();
            const ws = XLSX.utils.json_to_sheet(excelData);
            XLSX.utils.book_append_sheet(wb, ws, "Electronic Claims");
            XLSX.writeFile(wb, filename);
            electronicExcelFile = filename;
            console.log(`✓ Saved to: ${filename}`);
            // Click Claim Actions dropdown
            console.log("\nClicking Claim Actions dropdown...");
            await page.click('a.btn.dropdown-toggle[data-toggle="dropdown"]');
            await page.waitForTimeout(1000);
            console.log("✓ Dropdown opened");
            // Click Send Electronically
            console.log("Clicking 'Send Electronically'...");
            await page.waitForSelector('#sendAuto', { timeout: 10000 });
            await page.click('#sendAuto');
            console.log("✓ Clicked 'Send Electronically'");
            // Wait for loading to complete
            console.log("Waiting for electronic submission to complete...");
            await page.waitForTimeout(2000);
            await page.waitForSelector('.loading-message', { state: 'hidden', timeout: 60000 });
            await page.waitForTimeout(2000);
            console.log("✓ Electronic submission completed");
            // Deselect all checkboxes
            console.log("\nDeselecting all checkboxes...");
            for (let i = 0; i < noChangesRecords.length; i++) {
                const record = noChangesRecords[i];
                if (record.checkboxId) {
                    try {
                        const isChecked = await page.evaluate((id) => {
                            const checkbox = document.getElementById(id);
                            return (checkbox === null || checkbox === void 0 ? void 0 : checkbox.checked) || false;
                        }, record.checkboxId);
                        if (isChecked) {
                            await page.evaluate((id) => {
                                const checkbox = document.getElementById(id);
                                if (checkbox) {
                                    checkbox.click();
                                }
                            }, record.checkboxId);
                            await page.waitForTimeout(300);
                            console.log(`  ✓ Deselected checkbox for: ${record.insurance}`);
                        }
                    }
                    catch (error) {
                        console.error(`  ✗ Error deselecting checkbox:`, (error === null || error === void 0 ? void 0 : error.message) || error);
                    }
                }
            }
            console.log("✓ All checkboxes deselected");
        }
        // Process "Paper" insurances - Print individually
        const downloadedFiles = [];
        if (paperRecords.length > 0) {
            console.log('\n=== PROCESSING "PAPER" INSURANCES ===');
            console.log(`Found ${paperRecords.length} paper claims to download`);
            const downloadsPath = path.join(process.cwd(), 'downloads');
            // Create downloads folder if it doesn't exist
            if (!fs.existsSync(downloadsPath)) {
                fs.mkdirSync(downloadsPath, { recursive: true });
                console.log(`✓ Created downloads folder: ${downloadsPath}`);
            }
            for (let i = 0; i < paperRecords.length; i++) {
                const record = paperRecords[i];
                console.log(`\nProcessing paper record ${i + 1}/${paperRecords.length}`);
                console.log(`  Insurance: ${record.insurance}`);
                console.log(`  Print Icon ID: ${record.printIconId}`);
                if (record.printIconId) {
                    try {
                        // Set up listener for new page (tab) before clicking
                        const newPagePromise = page.context().waitForEvent('page', { timeout: 30000 });
                        
                        // Also listen for any PDF response on the context
                        let capturedPdfUrl = '';
                        const responseHandler = (response) => {
                            const url = response.url();
                            if (url.includes('.pdf') || url.includes('SharedTemp') || url.includes('ClaimPrintView')) {
                                capturedPdfUrl = url;
                            }
                        };
                        page.context().on('response', responseHandler);
                        
                        // Click print icon
                        console.log(`  Clicking print icon...`);
                        await page.click(`#${record.printIconId}`);
                        console.log(`  ✓ Print icon clicked`);
                        // Wait for new tab to open
                        console.log(`  Waiting for PDF tab to open...`);
                        const newPage = await newPagePromise;
                        console.log(`  ✓ PDF tab opened`);
                        // Wait for PDF to fully load in new tab
                        console.log(`  Waiting for PDF content to fully load...`);
                        
                        // Wait for the page to navigate to the actual PDF URL
                        let pdfUrl = '';
                        try {
                            // Wait for the page to navigate (the PDF tab redirects to the actual PDF)
                            await newPage.waitForURL(/\.pdf|SharedTemp|ClaimPrintView/, { timeout: 30000 });
                            pdfUrl = newPage.url();
                            console.log(`  ✓ PDF URL resolved via navigation: ${pdfUrl}`);
                        } catch (navError) {
                            // If waitForURL fails, try getting the URL directly
                            pdfUrl = newPage.url();
                            console.log(`  ⚠️ waitForURL timed out, current URL: ${pdfUrl}`);
                            
                            // If URL is still empty/invalid, try to get it from the page's frame
                            if (!pdfUrl || pdfUrl === ':' || pdfUrl === 'about:blank') {
                                // Try getting URL from frames
                                const frames = newPage.frames();
                                for (const frame of frames) {
                                    const frameUrl = frame.url();
                                    if (frameUrl.includes('.pdf') || frameUrl.includes('SharedTemp')) {
                                        pdfUrl = frameUrl;
                                        console.log(`  ✓ Found PDF URL in frame: ${pdfUrl}`);
                                        break;
                                    }
                                }
                            }
                            
                            // If still no valid URL, try to get it from response
                            if (!pdfUrl || pdfUrl === ':' || pdfUrl === 'about:blank') {
                                console.log(`  ⚠️ Could not get PDF URL, trying to fetch via page context...`);
                                // Try to get the PDF from the print icon's href directly
                                const printHref = await page.evaluate((iconId) => {
                                    const label = document.querySelector('#' + iconId);
                                    if (label) {
                                        const link = label.closest('a') || label.querySelector('a');
                                        if (link) return link.href;
                                    }
                                    return null;
                                }, record.printIconId);
                                
                                if (printHref) {
                                    pdfUrl = printHref;
                                    console.log(`  ✓ Got PDF URL from print icon href: ${pdfUrl}`);
                                }
                            }
                        }
                        
                        // Final wait for content
                        if (pdfUrl && pdfUrl.includes('.pdf')) {
                            try {
                                await newPage.waitForLoadState('load', { timeout: 15000 });
                                console.log(`  ✓ Load state reached`);
                            }
                            catch (loadError) {
                                console.log(`  ⚠️  Load timeout, continuing anyway...`);
                            }
                        }
                        
                        await newPage.waitForTimeout(2000);
                        console.log(`  ✓ PDF content ready for download`);
                        console.log(`  PDF URL: ${pdfUrl}`);
                        // Generate filename
                        const timestamp = (0, date_fns_1.format)(new Date(), 'yyyy-MM-dd_HH-mm-ss');
                        const sanitizedInsurance = record.insurance.replace(/[^a-zA-Z0-9]/g, '_');
                        const filename = `paper-claim-${sanitizedInsurance}-${timestamp}.pdf`;
                        const filepath = path.join(downloadsPath, filename);
                        // Download the actual PDF file
                        console.log(`  Downloading PDF...`);
                        
                        // Use captured PDF URL if page URL is invalid
                        if ((!pdfUrl || pdfUrl === ':' || pdfUrl === 'about:blank') && capturedPdfUrl) {
                            pdfUrl = capturedPdfUrl;
                            console.log(`  ✓ Using captured PDF URL from response: ${pdfUrl}`);
                        }
                        
                        // Remove response handler
                        page.context().removeListener('response', responseHandler);
                        
                        try {
                            // Wait additional time for PDF to fully render
                            await newPage.waitForTimeout(3000);
                            // Check if the page has an embed or iframe with PDF
                            const embedPdf = await newPage.$('embed[type="application/pdf"]');
                            const iframePdf = await newPage.$('iframe');
                            if (embedPdf || iframePdf || pdfUrl.includes('.pdf') || pdfUrl.includes('ClaimPrintView')) {
                                // It's a PDF viewer page, download the actual PDF file
                                console.log(`  Detected PDF viewer, downloading actual PDF file...`);
                                // Get the PDF source URL from embed or iframe
                                let pdfSrcUrl = pdfUrl;
                                if (embedPdf) {
                                    const src = await embedPdf.getAttribute('src');
                                    if (src)
                                        pdfSrcUrl = src.startsWith('http') ? src : new URL(src, pdfUrl).href;
                                }
                                else if (iframePdf) {
                                    const src = await iframePdf.getAttribute('src');
                                    if (src)
                                        pdfSrcUrl = src.startsWith('http') ? src : new URL(src, pdfUrl).href;
                                }
                                console.log(`  PDF source URL: ${pdfSrcUrl}`);
                                // Wait a bit more for PDF to be ready
                                await newPage.waitForTimeout(2000);
                                // Fetch the actual PDF file using the page's context (includes cookies/auth)
                                const response = await newPage.context().request.fetch(pdfSrcUrl);
                                const pdfBuffer = await response.body();
                                // Verify PDF has content
                                if (pdfBuffer.length < 1000) {
                                    console.log(`  ⚠️  PDF seems too small (${pdfBuffer.length} bytes), trying page.pdf() instead...`);
                                    throw new Error('PDF too small, using fallback');
                                }
                                fs.writeFileSync(filepath, pdfBuffer);
                                downloadedFiles.push(filepath);
                                console.log(`  ✓ Downloaded: ${filename} (${pdfBuffer.length} bytes)`);
                            }
                            else {
                                // Fallback: generate PDF from page content using page.pdf()
                                console.log(`  Generating PDF from page content using page.pdf()...`);
                                // Wait for content to be ready
                                await newPage.waitForTimeout(2000);
                                const pdfBuffer = await newPage.pdf({
                                    format: 'Letter',
                                    printBackground: true,
                                    margin: {
                                        top: '0.5in',
                                        right: '0.5in',
                                        bottom: '0.5in',
                                        left: '0.5in'
                                    }
                                });
                                fs.writeFileSync(filepath, pdfBuffer);
                                downloadedFiles.push(filepath);
                                console.log(`  ✓ Downloaded: ${filename} (${pdfBuffer.length} bytes)`);
                            }
                        }
                        catch (pdfError) {
                            console.error(`  ✗ PDF download failed:`, (pdfError === null || pdfError === void 0 ? void 0 : pdfError.message) || pdfError);
                            // Last resort: try page.pdf() as fallback
                            try {
                                console.log(`  Attempting fallback: page.pdf()...`);
                                await newPage.waitForTimeout(2000);
                                const pdfBuffer = await newPage.pdf({
                                    format: 'Letter',
                                    printBackground: true,
                                    margin: {
                                        top: '0.5in',
                                        right: '0.5in',
                                        bottom: '0.5in',
                                        left: '0.5in'
                                    }
                                });
                                fs.writeFileSync(filepath, pdfBuffer);
                                downloadedFiles.push(filepath);
                                console.log(`  ✓ Fallback successful: ${filename} (${pdfBuffer.length} bytes)`);
                            }
                            catch (fallbackError) {
                                console.error(`  ✗ Fallback also failed:`, fallbackError);
                            }
                        }
                        // Close the PDF tab and navigate back to main tab
                        await newPage.close();
                        console.log(`  ✓ Closed PDF tab, back to main tab`);
                        // Wait a bit before processing next record
                        await page.waitForTimeout(1000);
                    }
                    catch (error) {
                        console.error(`  ✗ Failed to download PDF for record ${i + 1}:`, error);
                    }
                }
                else {
                    console.log(`  ✗ No print icon ID found for this record`);
                }
            }
            console.log(`\n✓ Processed ${paperRecords.length} paper insurance records`);
            console.log(`✓ Downloaded ${downloadedFiles.length} PDF files`);
        }
        // Collect all files for email
        const allFiles = [];
        // Add comprehensive summary first
        if (allRecordsData.length > 0) {
            allFiles.push(summaryFilename);
        }
        // Add electronic claims Excel if created
        if (electronicExcelFile) {
            allFiles.push(electronicExcelFile);
        }
        // Add all downloaded PDFs
        allFiles.push(...downloadedFiles);
        console.log("\n✓ Ready To Send workflow completed");
        console.log(`✓ Total files for email: ${allFiles.length}`);
        console.log(`  - Summary Excel: ${allRecordsData.length > 0 ? '1' : '0'}`);
        console.log(`  - Electronic claims Excel: ${electronicExcelFile ? '1' : '0'}`);
        console.log(`  - PDF files: ${downloadedFiles.length}`);
        return allFiles;
    }
    catch (error) {
        console.error("✗ Error in Ready To Send workflow:", error);
        throw error;
    }
}
function findDuplicatesWithOverlap(records) {
    const mrnInsuranceGroups = {};
    // Group by MRN + Insurance (duplicates only matter within same insurance)
    records.forEach((record, index) => {
        if (record.mrn && record.insurance) {
            const key = `${record.mrn}|||${record.insurance.toLowerCase().trim()}`;
            if (!mrnInsuranceGroups[key]) {
                mrnInsuranceGroups[key] = [];
            }
            mrnInsuranceGroups[key].push({ ...record, originalIndex: index });
        }
    });
    const duplicates = [];
    // Check for overlapping dates within each MRN+Insurance group
    Object.keys(mrnInsuranceGroups).forEach(key => {
        const group = mrnInsuranceGroups[key];
        if (group.length > 1) {
            const mrn = group[0].mrn;
            // Find all records with overlapping dates
            const overlappingIndices = [];
            for (let i = 0; i < group.length; i++) {
                for (let j = i + 1; j < group.length; j++) {
                    const record1 = group[i];
                    const record2 = group[j];
                    // Parse dates
                    const start1 = new Date(record1.billingPeriodStart);
                    const end1 = new Date(record1.billingPeriodEnd);
                    const start2 = new Date(record2.billingPeriodStart);
                    const end2 = new Date(record2.billingPeriodEnd);
                    // Check for overlap
                    if (start1 <= end2 && start2 <= end1) {
                        if (!overlappingIndices.includes(record1.originalIndex)) {
                            overlappingIndices.push(record1.originalIndex);
                        }
                        if (!overlappingIndices.includes(record2.originalIndex)) {
                            overlappingIndices.push(record2.originalIndex);
                        }
                    }
                }
            }
            if (overlappingIndices.length > 1) {
                duplicates.push({
                    mrn,
                    indices: overlappingIndices.sort((a, b) => a - b)
                });
            }
        }
    });
    return duplicates;
}
