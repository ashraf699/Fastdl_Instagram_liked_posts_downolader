// ==UserScript==
// @name         FastDL Batch Instagram Downloader (Pro)
// @namespace    http://tampermonkey.net/
// @version      5.2
// @description  Batch Instagram downloader — sequential, 2m API timeout, unlimited download wait, 30s retry delay, ashraf suffix, responsive full-screen panel, media-file resume detection
// @author       you
// @match        https://fastdl.app/*
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @connect      api-wh.fastdl.app
// @connect      media.fastdl.app
// ==/UserScript==

(async function () {
    'use strict';

    // ─── CONFIG ───────────────────────────────────────────────────────────────
    const KEY_HEX          = '792525efde6d921d6055a5d62dcebd39c8b5364e99fa87c5adf0e89391266d9c';
    const _TS              = '1773148641059';
    const _SV              = '2';
    const RETRY_MAX        = 3;
    const RETRY_DELAY      = 30000;
    const DOWNLOAD_TIMEOUT = null;
    const API_TIMEOUT      = 120000;
    const REQ_DELAY        = 1500;
    const FILENAME_SUFFIX  = 'ashraf';
    // ─────────────────────────────────────────────────────────────────────────

    let stopRequested  = false;
    // Holds all parsed entries from the currently loaded links file so the
    // media-file-resume feature can search through them without a second load.
    let loadedEntries  = [];

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    function extractShortcode(url) {
        const m = url.match(/\/(?:p|reel|tv|stories\/[^/]+)\/([A-Za-z0-9_\-]+)/);
        return m ? m[1] : '';
    }

    /**
     * Extract the shortcode that is embedded inside a previously-saved filename.
     * Expected pattern (built by buildFilename):
     *   date_username_SHORTCODE[_carouselN]_RAND6_ashraf.ext
     *
     * We look for the last segment that looks like an Instagram shortcode
     * (11 chars of [A-Za-z0-9_-]) immediately before the random-digit block
     * and the suffix.  As a fallback we try every underscore-delimited token
     * that is exactly 11 alphanumeric+dash+underscore chars.
     */
    function extractShortcodeFromFilename(filename) {
        // Strip directory path if any
        const base = filename.split(/[\\/]/).pop();
        // Remove extension
        const noExt = base.replace(/\.[^.]+$/, '');
        const parts = noExt.split('_');

        // The suffix token is always 'ashraf' (last part)
        // Before that is a 6-digit random number
        // Before that is optionally a carousel index digit(s)
        // Before that is the shortcode
        // Walk backwards: skip suffix, skip rand, skip optional carousel, take shortcode
        let idx = parts.length - 1;
        // skip 'ashraf'
        if (parts[idx] && parts[idx].toLowerCase() === FILENAME_SUFFIX) idx--;
        // skip 6-digit rand
        if (parts[idx] && /^\d{6}$/.test(parts[idx])) idx--;
        // skip optional carousel index (pure digit(s))
        if (parts[idx] && /^\d+$/.test(parts[idx])) idx--;
        // what remains at idx should be the shortcode
        if (idx >= 0 && /^[A-Za-z0-9_\-]{5,}$/.test(parts[idx])) {
            return parts[idx];
        }

        // Fallback: scan all tokens for typical Instagram shortcode length (11)
        for (let i = parts.length - 1; i >= 0; i--) {
            if (/^[A-Za-z0-9_\-]{10,13}$/.test(parts[i]) && !/^\d+$/.test(parts[i])) {
                return parts[i];
            }
        }
        return '';
    }

    function randDigits(len) {
        let out = '';
        for (let i = 0; i < len; i++) out += Math.floor(Math.random() * 10);
        return out;
    }

    function buildFilename(entry, shortcode, carouselIdx, totalCarousel, ext) {
        const datePart     = (entry.date || 'nodate').replace(/[^0-9]/g, c => c === ' ' ? '_' : '-').slice(0, 19);
        const userPart     = (entry.username || 'unknown').replace(/[^a-z0-9_]/gi, '_').slice(0, 30);
        const scPart       = shortcode || 'noshortcode';
        const carouselPart = totalCarousel > 1 ? '_' + (carouselIdx + 1) : '';
        const rand         = randDigits(6);
        return `${datePart}_${userPart}_${scPart}${carouselPart}_${rand}_${FILENAME_SUFFIX}.${ext}`;
    }

    function classifyFailReason(data, httpStatus) {
        if (httpStatus && httpStatus !== 200) {
            if (httpStatus === 404) return 'HTTP 404 — post not found / deleted';
            if (httpStatus === 403) return 'HTTP 403 — access denied / private account';
            if (httpStatus === 429) return 'HTTP 429 — rate limited by Instagram';
            if (httpStatus === 401) return 'HTTP 401 — authentication required';
            if (httpStatus >= 500)  return 'HTTP ' + httpStatus + ' — server error';
            return 'HTTP ' + httpStatus;
        }
        if (!data) return 'no response from API';
        if (typeof data === 'object') {
            if (data.error)   return 'API error: ' + data.error;
            if (data.message) return 'API message: ' + data.message;
            if (data.status && data.status !== 'ok' && data.status !== 200)
                return 'API status: ' + data.status;
        }
        const items   = Array.isArray(data) ? data : [data];
        const hasAnyUrl = items.some(item => item && item.url && item.url.length > 0);
        if (!hasAnyUrl) return 'media unavailable — deleted, private, or geo-blocked';
        return 'unknown';
    }

    // ── Crypto / Signing ──────────────────────────────────────────────────────
    async function importKey() {
        const raw = new Uint8Array(KEY_HEX.match(/.{2}/g).map(b => parseInt(b, 16)));
        return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    }

    async function sign(url, ts) {
        const key = await importKey();
        const msg = new TextEncoder().encode(url + ts);
        const sig = await crypto.subtle.sign('HMAC', key, msg);
        return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    async function buildBody(url) {
        const tsc = 0, ts = Date.now() - tsc;
        const _s  = await sign(url, ts);
        return new URLSearchParams({ sf_url: url, ts, _ts: _TS, _tsc: tsc, _sv: _SV, _s }).toString();
    }

    // ── API fetch ─────────────────────────────────────────────────────────────
    function fetchMedia(url) {
        return new Promise(async (resolve, reject) => {
            let body;
            try { body = await buildBody(url); } catch(e) { return reject(e); }
            GM_xmlhttpRequest({
                method: 'POST',
                url:    'https://api-wh.fastdl.app/api/convert',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
                    'Accept':       'application/json, text/plain, */*',
                    'Origin':       'https://fastdl.app',
                    'Referer':      'https://fastdl.app/',
                },
                data:     body,
                timeout:  API_TIMEOUT,
                onload(r) {
                    let parsed = null;
                    try { parsed = JSON.parse(r.responseText); } catch(e) {}
                    if (r.status < 200 || r.status >= 300) {
                        const err = new Error('HTTP ' + r.status);
                        err.httpStatus = r.status;
                        err.data = parsed;
                        return reject(err);
                    }
                    if (!parsed) {
                        const e2 = new Error('Bad JSON');
                        e2.httpStatus = r.status;
                        return reject(e2);
                    }
                    resolve({ data: parsed, httpStatus: r.status });
                },
                onerror()   { reject(new Error('Network error')); },
                ontimeout() { reject(new Error('Request timed out (2m)')); },
            });
        });
    }

    // ── Download ──────────────────────────────────────────────────────────────
    function downloadFile(downloadUrl, filename) {
        return new Promise((resolve, reject) => {
            try {
                const handle = GM_download({
                    url:       downloadUrl,
                    name:      filename,
                    onload()   { resolve(); },
                    onerror(e) { reject(new Error('DL error: ' + (e && e.error ? e.error : JSON.stringify(e)))); },
                    ontimeout(){ reject(new Error('DL timed out')); },
                });
                if (!handle || typeof handle.abort !== 'function') {
                    setTimeout(resolve, 120000);
                }
            } catch(e) { reject(e); }
        });
    }

    function pickBestUrl(item) {
        const urls = item.url;
        if (!urls || !urls.length) return null;
        return urls.slice().sort((a, b) => (b.quality || 0) - (a.quality || 0))[0];
    }

    // ── Checkpoint ────────────────────────────────────────────────────────────
    function writeCheckpointTxt(lastSuccessUrl, failedEntries) {
        const lines = [
            '# FastDL Checkpoint File',
            '# Generated: ' + new Date().toISOString(),
            '',
            'LAST_SUCCESS=' + (lastSuccessUrl || ''),
            '',
        ];
        if (failedEntries && failedEntries.length) {
            lines.push('# Failed links (' + failedEntries.length + '):');
            for (const fe of failedEntries) {
                lines.push('FAILED=' + (fe.date || '') + ', ' + (fe.username || '') + ', ' + fe.url + ' | REASON: ' + (fe.reason || 'unknown'));
            }
        } else {
            lines.push('# No failed URLs.');
        }
        lines.push('');

        const blob    = new Blob([lines.join('\n')], { type: 'text/plain' });
        const blobUrl = URL.createObjectURL(blob);
        const fname   = 'fastdl_checkpoint_' + Date.now() + '.txt';
        const a       = Object.assign(document.createElement('a'), { href: blobUrl, download: fname, style: 'display:none' });
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(blobUrl); a.remove(); }, 4000);
        return fname;
    }

    function parseCheckpointTxt(text) {
        let lastSuccess = null;
        const failed    = [];
        for (const line of text.split(/\r?\n/)) {
            const t = line.trim();
            if (t.startsWith('LAST_SUCCESS=')) {
                const v = t.slice('LAST_SUCCESS='.length).trim();
                if (v) lastSuccess = v;
            }
            if (t.startsWith('FAILED=')) {
                let raw    = t.slice('FAILED='.length);
                let reason = '';
                const ri   = raw.indexOf(' | REASON: ');
                if (ri !== -1) { reason = raw.slice(ri + ' | REASON: '.length).trim(); raw = raw.slice(0, ri); }
                const m = raw.match(/^(\d{4}-\d{2}-\d{2}[^,]*),\s*([^,]+),\s*(https?:\/\/\S+)\s*$/);
                if (m) failed.push({ date: m[1].trim(), username: m[2].trim(), url: m[3].trim(), reason });
                else { const u = raw.trim(); if (u) failed.push({ date: '', username: '', url: u, reason }); }
            }
        }
        return { lastSuccess, failed };
    }

    function parseInputFile(text) {
        const entries = [];
        for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;
            const m = line.match(/^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}),\s*([^,]+),\s*(https?:\/\/\S+)\s*$/);
            if (m) entries.push({ date: m[1].trim(), username: m[2].trim(), url: m[3].trim() });
            else if (/^https?:\/\//.test(line)) entries.push({ date: '', username: '', url: line });
        }
        return entries;
    }

    // ── UI ────────────────────────────────────────────────────────────────────
    function buildUI() {
        const fontLink = Object.assign(document.createElement('link'), {
            rel:  'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&display=swap',
        });
        document.head.appendChild(fontLink);

        const style = document.createElement('style');
        style.textContent = `
            /* ── Panel shell ── */
            #fdl-panel {
                position: fixed;
                z-index: 2147483647;
                background: #0d0d0f;
                color: #d4d4d8;
                font-family: 'JetBrains Mono', monospace;
                border: 1px solid #2a2a2f;
                display: flex;
                flex-direction: column;
                box-shadow: 0 12px 48px rgba(0,0,0,0.85);
                box-sizing: border-box;
                overflow: hidden;
                /* Always fill available viewport space */
                top: 12px;
                bottom: 12px;
                right: 12px;
                width: clamp(300px, 38vw, 500px);
                border-radius: 14px;
                font-size: 12px;
                /* Smooth transition when the window is resized */
                transition: width 0.25s ease, height 0.25s ease,
                            top 0.25s ease, bottom 0.25s ease,
                            right 0.25s ease, border-radius 0.2s ease;
            }

            /* Tablet: slightly narrower, same full-height approach */
            @media (max-width: 900px) {
                #fdl-panel {
                    width: clamp(280px, 55vw, 420px);
                    border-radius: 12px;
                    top: 10px; bottom: 10px; right: 10px;
                }
            }

            /* Mobile: full-width sheet pinned to bottom */
            @media (max-width: 540px) {
                #fdl-panel {
                    top: auto;
                    left: 0; right: 0; bottom: 0;
                    width: 100%;
                    max-height: 92vh;
                    border-radius: 16px 16px 0 0;
                    font-size: 13px;
                }
            }

            /* ── Log ── */
            #fdl-log {
                flex: 1 1 0;        /* grow to fill remaining space */
                overflow-y: auto;
                padding: 8px 14px;
                display: flex;
                flex-direction: column;
                gap: 2px;
                min-height: 80px;
                overscroll-behavior: contain;
                -webkit-overflow-scrolling: touch;
            }

            /* ── Tabs ── */
            .fdl-tab {
                flex: 1;
                padding: 7px 4px;
                background: none;
                border: none;
                border-bottom: 2px solid transparent;
                color: #71717a;
                font-family: 'JetBrains Mono', monospace;
                font-size: 11px;
                cursor: pointer;
                transition: color 0.2s;
            }
            .fdl-tab.active {
                border-bottom-color: #7c3aed;
                color: #e4e4e7;
                font-weight: 600;
            }

            /* ── Buttons ── */
            .fdl-btn-primary {
                flex: 1;
                background: #7c3aed;
                color: #fff;
                border: none;
                border-radius: 7px;
                padding: 8px 0;
                cursor: pointer;
                font-family: 'JetBrains Mono', monospace;
                font-size: 12px;
                font-weight: 700;
                letter-spacing: 0.04em;
                transition: background 0.15s;
            }
            .fdl-btn-primary:disabled { background: #3b1f6e; color: #7c5fb5; cursor: default; }
            .fdl-btn-secondary {
                flex: 1;
                background: #27272a;
                color: #a1a1aa;
                border: 1px solid #3f3f46;
                border-radius: 7px;
                padding: 8px 0;
                cursor: pointer;
                font-family: 'JetBrains Mono', monospace;
                font-size: 12px;
                font-weight: 700;
            }
            .fdl-btn-secondary:disabled { opacity: 0.4; cursor: default; }
            .fdl-btn-clear {
                background: #18181b;
                color: #52525b;
                border: 1px solid #2a2a2f;
                border-radius: 7px;
                padding: 8px 10px;
                cursor: pointer;
                font-family: 'JetBrains Mono', monospace;
                font-size: 12px;
            }

            /* ── Inputs ── */
            .fdl-input-text {
                width: 100%;
                box-sizing: border-box;
                background: #09090b;
                color: #e4e4e7;
                border: 1px solid #2a2a2f;
                border-radius: 5px;
                padding: 5px 8px;
                font-family: 'JetBrains Mono', monospace;
                font-size: 11px;
            }
            .fdl-file-input {
                flex: 1;
                color: #a1a1aa;
                font-size: 11px;
                cursor: pointer;
                background: #09090b;
                border: 1px solid #2a2a2f;
                border-radius: 5px;
                padding: 3px 6px;
                min-width: 0;
                font-family: 'JetBrains Mono', monospace;
            }
            .fdl-select {
                background: #09090b;
                color: #e4e4e7;
                border: 1px solid #2a2a2f;
                border-radius: 4px;
                font-family: 'JetBrains Mono', monospace;
                font-size: 11px;
                padding: 2px 5px;
            }

            /* ── Layout helpers ── */
            .fdl-section {
                padding: 8px 14px;
                border-bottom: 1px solid #1e1e23;
                flex-shrink: 0;
            }
            .fdl-row {
                display: flex;
                gap: 8px;
                align-items: center;
            }
            .fdl-label {
                color: #71717a;
                font-size: 11px;
                white-space: nowrap;
                width: 80px;
                flex-shrink: 0;
            }
            .fdl-hint {
                color: #71717a;
                font-size: 10px;
                margin-bottom: 3px;
            }
            .fdl-info-box {
                display: none;
                font-size: 11px;
                padding: 3px 8px;
                background: #1c1500;
                border-radius: 5px;
                border: 1px solid #3d2900;
                word-break: break-all;
                white-space: pre-wrap;
                margin-top: 4px;
            }

            /* ── Countdown badge ── */
            #fdl-countdown {
                color: #f59e0b;
                font-size: 10px;
                min-width: 60px;
                text-align: right;
                flex-shrink: 0;
            }

            /* ── Media-resume info box (success / error colours) ── */
            #fdl-media-resume-info {
                display: none;
                font-size: 11px;
                padding: 3px 8px;
                border-radius: 5px;
                word-break: break-all;
                white-space: pre-wrap;
                margin-top: 4px;
                border: 1px solid #3d2900;
                background: #1c1500;
            }
        `;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'fdl-panel';
        panel.innerHTML = `
            <!-- Header -->
            <div style="padding:10px 14px;background:#111114;border-bottom:1px solid #2a2a2f;display:flex;align-items:center;justify-content:space-between;flex-shrink:0;">
                <div style="display:flex;align-items:center;gap:8px;">
                    <span style="width:7px;height:7px;border-radius:50%;background:#a855f7;display:inline-block;box-shadow:0 0 5px #a855f7;"></span>
                    <span style="font-weight:700;font-size:12px;color:#e4e4e7;letter-spacing:0.04em;">FastDL Batch Pro</span>
                </div>
                <div style="display:flex;align-items:center;gap:8px;">
                    <span id="fdl-countdown"></span>
                    <span id="fdl-mode-badge" style="font-size:10px;color:#71717a;background:#1c1c21;padding:2px 7px;border-radius:4px;border:1px solid #2a2a2f;">idle</span>
                </div>
            </div>

            <!-- Tab bar -->
            <div style="display:flex;border-bottom:1px solid #1e1e23;flex-shrink:0;background:#0f0f12;">
                <button id="fdl-tab-main"  class="fdl-tab active">Normal Run</button>
                <button id="fdl-tab-retry" class="fdl-tab">Retry Failed</button>
            </div>

            <!-- ══ Main pane ══ -->
            <div id="fdl-pane-main">
                <div class="fdl-section" style="display:flex;flex-direction:column;gap:6px;">

                    <!-- Links file -->
                    <div class="fdl-row">
                        <label class="fdl-label">📂 Links file</label>
                        <input type="file" id="fdl-file-input" accept=".txt,.csv" class="fdl-file-input" />
                    </div>

                    <!-- Checkpoint resume -->
                    <div class="fdl-row">
                        <label class="fdl-label">🔖 Checkpoint</label>
                        <input type="file" id="fdl-resume-input" accept=".txt" class="fdl-file-input" />
                    </div>
                    <div id="fdl-resume-info" class="fdl-info-box"></div>

                    <!-- ── NEW: Media-file resume ── -->
                    <div class="fdl-row">
                        <label class="fdl-label">🎬 Media file</label>
                        <input type="file" id="fdl-media-file-input"
                               accept="video/*,image/*,.mp4,.mov,.avi,.mkv,.webm,.jpg,.jpeg,.png,.gif"
                               class="fdl-file-input" />
                    </div>
                    <div id="fdl-media-resume-info"></div>
                    <!-- ── END NEW ── -->

                </div>

                <!-- Resume after URL -->
                <div class="fdl-section">
                    <div class="fdl-hint">🔗 Resume after URL <span style="color:#3f3f46;">(overrides checkpoint / media file)</span></div>
                    <input type="text" id="fdl-resume-url-input" placeholder="https://www.instagram.com/p/..." class="fdl-input-text" />
                </div>

                <!-- Stop before URL -->
                <div class="fdl-section">
                    <div class="fdl-hint">🛑 Stop before URL</div>
                    <input type="text" id="fdl-stop-url-input" placeholder="https://www.instagram.com/p/..." class="fdl-input-text" />
                </div>
            </div>

            <!-- ══ Retry pane ══ -->
            <div id="fdl-pane-retry" style="display:none;">
                <div class="fdl-section" style="display:flex;flex-direction:column;gap:6px;">
                    <div class="fdl-hint">Load a checkpoint .txt to retry only failed links.</div>
                    <div class="fdl-row">
                        <label class="fdl-label">🔖 Checkpoint</label>
                        <input type="file" id="fdl-retry-input" accept=".txt" class="fdl-file-input" />
                    </div>
                    <div id="fdl-retry-info" class="fdl-info-box"></div>
                </div>
            </div>

            <!-- Settings -->
            <div class="fdl-section" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
                <span style="color:#71717a;font-size:11px;">Retries:</span>
                <select id="fdl-retries" class="fdl-select">
                    <option>1</option><option>2</option><option value="3" selected>3</option><option>5</option>
                </select>
                <span style="color:#3f3f46;margin-left:auto;font-size:10px;">30s wait · sequential</span>
            </div>

            <!-- Stats -->
            <div class="fdl-section" style="display:flex;gap:8px;font-size:11px;flex-wrap:wrap;align-items:center;">
                <span id="fdl-stat-total"  style="color:#71717a;">Total:-</span>
                <span id="fdl-stat-skip"   style="color:#3b82f6;">Skip:0</span>
                <span id="fdl-stat-done"   style="color:#22c55e;">Done:0</span>
                <span id="fdl-stat-fail"   style="color:#ef4444;">Fail:0</span>
            </div>

            <!-- Last downloaded URL -->
            <div style="padding:4px 14px;border-bottom:1px solid #1e1e23;flex-shrink:0;display:flex;gap:5px;align-items:center;overflow:hidden;min-height:20px;">
                <span style="color:#374151;font-size:10px;white-space:nowrap;flex-shrink:0;">✔</span>
                <span id="fdl-last-url" style="color:#34d399;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;" title="">-</span>
            </div>

            <!-- Progress bar -->
            <div id="fdl-progress-bar-wrap" style="height:2px;background:#1a1a1f;flex-shrink:0;display:none;">
                <div id="fdl-progress-bar" style="height:100%;width:0%;background:linear-gradient(90deg,#7c3aed,#a855f7);transition:width 0.4s ease;"></div>
            </div>

            <!-- Log (grows to fill all remaining space) -->
            <div id="fdl-log"></div>

            <!-- Action buttons -->
            <div style="padding:8px 14px;border-top:1px solid #1e1e23;display:flex;gap:7px;flex-shrink:0;">
                <button id="fdl-run"   class="fdl-btn-primary">▶ RUN</button>
                <button id="fdl-stop"  class="fdl-btn-secondary" disabled>❚❚ STOP</button>
                <button id="fdl-clear" class="fdl-btn-clear">✕</button>
            </div>
        `;

        document.body.appendChild(panel);
        return panel;
    }

    // ── UI helpers ────────────────────────────────────────────────────────────
    function log(panel, msg, color, indent) {
        color  = color  || '#52525b';
        indent = indent || 0;
        const el   = panel.querySelector('#fdl-log');
        const line = document.createElement('div');
        line.style.cssText = `color:${color};word-break:break-all;line-height:1.5;padding-left:${indent * 13}px;`;
        line.textContent   = msg;
        el.appendChild(line);
        while (el.children.length > 600) el.removeChild(el.firstChild);
        el.scrollTop = el.scrollHeight;
    }

    function setModeBadge(panel, text, color) {
        const b = panel.querySelector('#fdl-mode-badge');
        b.textContent = text;
        b.style.color = color || '#71717a';
    }

    function setLastUrl(panel, url) {
        const el = panel.querySelector('#fdl-last-url');
        el.textContent = url || '-';
        el.title = url || '';
    }

    function updateStats(panel, total, skipped, done, failed) {
        if (total !== null && total !== undefined) {
            panel.querySelector('#fdl-stat-total').textContent = 'Total:' + total;
            if (total > 0) {
                const pct  = Math.round(((skipped + done + failed) / total) * 100);
                const wrap = panel.querySelector('#fdl-progress-bar-wrap');
                const bar  = panel.querySelector('#fdl-progress-bar');
                wrap.style.display = 'block';
                bar.style.width    = pct + '%';
            }
        }
        panel.querySelector('#fdl-stat-skip').textContent = 'Skip:'  + skipped;
        panel.querySelector('#fdl-stat-done').textContent = 'Done:'  + done;
        panel.querySelector('#fdl-stat-fail').textContent = 'Fail:'  + failed;
    }

    // Countdown ticker shown in header
    let countdownInterval = null;
    function startCountdown(panel, seconds, label) {
        const el = panel.querySelector('#fdl-countdown');
        clearInterval(countdownInterval);
        let remaining = seconds;
        el.textContent = label + ' ' + remaining + 's';
        countdownInterval = setInterval(() => {
            remaining--;
            if (remaining <= 0) {
                clearInterval(countdownInterval);
                el.textContent = '';
            } else {
                el.textContent = label + ' ' + remaining + 's';
            }
        }, 1000);
    }

    function stopCountdown(panel) {
        clearInterval(countdownInterval);
        const el = panel.querySelector('#fdl-countdown');
        if (el) el.textContent = '';
    }

    // ── Process one entry ─────────────────────────────────────────────────────
    async function processEntry(entry, absIdx, total, panel, state, retryMax) {
        const url      = entry.url;
        const username = entry.username;
        const label    = `[${absIdx + 1}/${total}]${username ? ' @' + username : ''}`;

        if (stopRequested) return 'stopped';

        log(panel, `${label} Fetching…`, '#818cf8');

        let result   = null;
        let apiError = null;

        for (let attempt = 1; attempt <= retryMax; attempt++) {
            try {
                result   = await fetchMedia(url);
                apiError = null;
                break;
            } catch (err) {
                apiError = err;
                if (attempt < retryMax && !stopRequested) {
                    const reason = err.httpStatus ? classifyFailReason(err.data, err.httpStatus) : err.message;
                    log(panel, `${label} Attempt ${attempt}/${retryMax} failed: ${reason} — waiting 30s…`, '#f59e0b', 1);
                    startCountdown(panel, 30, '⏳ retry');
                    await sleep(RETRY_DELAY);
                    stopCountdown(panel);
                }
            }
        }

        if (!result) {
            const reason = apiError
                ? (apiError.httpStatus ? classifyFailReason(apiError.data, apiError.httpStatus) : apiError.message)
                : 'unknown';
            log(panel, `${label} FAILED — ${reason}`, '#ef4444', 1);
            state.failed++;
            state.failedEntries.push({ date: entry.date, username, url, reason });
            updateStats(panel, null, state.skipped, state.done, state.failed);
            return 'failed';
        }

        const data  = result.data;
        const items = Array.isArray(data) ? data : [data];

        const hasMedia = items.some(item => item && pickBestUrl(item));
        if (!hasMedia) {
            const reason = classifyFailReason(data, result.httpStatus);
            log(panel, `${label} FAILED — ${reason}`, '#f59e0b', 1);
            state.failed++;
            state.failedEntries.push({ date: entry.date, username, url, reason });
            updateStats(panel, null, state.skipped, state.done, state.failed);
            return 'failed';
        }

        const shortcode = extractShortcode(url);
        for (let j = 0; j < items.length; j++) {
            if (stopRequested) break;
            const item = items[j];
            const best = pickBestUrl(item);
            if (!best) continue;

            const ext      = best.ext || (best.type === 'image' ? 'jpg' : 'mp4');
            const filename = buildFilename(entry, shortcode, j, items.length, ext);
            const qualStr  = best.quality ? ` ${best.quality}p` : '';
            const typeStr  = best.type ? best.type.toUpperCase() : '?';

            log(panel, `  ↓ ${filename} [${typeStr}${qualStr}]`, '#818cf8', 1);
            const cdEl = panel.querySelector('#fdl-countdown');
            cdEl.textContent = '⬇ downloading…';

            try {
                await downloadFile(best.url, filename);
                stopCountdown(panel);
                log(panel, `  ✓ ${filename}`, '#22c55e', 1);
            } catch (err) {
                stopCountdown(panel);
                log(panel, `  ✗ ${err.message}`, '#ef4444', 1);
            }
        }

        state.done++;
        state.lastSuccessUrl = url;
        setLastUrl(panel, url);
        updateStats(panel, null, state.skipped, state.done, state.failed);
        return 'done';
    }

    // ── Sequential runner ─────────────────────────────────────────────────────
    async function runQueue(entries, panel, retryMax, preSkipped, totalCount, stopAtUrl) {
        const state = { done: 0, failed: 0, skipped: preSkipped, lastSuccessUrl: null, failedEntries: [] };

        for (let i = 0; i < entries.length; i++) {
            if (stopRequested) break;
            const entry = entries[i];

            if (stopAtUrl && entry.url === stopAtUrl) {
                log(panel, 'Reached stop URL — halting.', '#f59e0b');
                stopRequested = true;
                break;
            }

            await processEntry(entry, preSkipped + i, totalCount, panel, state, retryMax);

            if (i < entries.length - 1 && !stopRequested) {
                await sleep(REQ_DELAY);
            }
        }

        return state;
    }

    // ── Finish ────────────────────────────────────────────────────────────────
    async function finish(panel, state, totalCount) {
        stopCountdown(panel);
        const didStop = stopRequested;
        const summary = `${state.done} done  ${state.failed} failed  ${state.skipped} skipped`;

        if (didStop || state.failedEntries.length > 0) {
            log(panel, (didStop ? 'Stopped' : 'Finished') + ' — saving checkpoint…', '#f59e0b');
            const fname = writeCheckpointTxt(state.lastSuccessUrl, state.failedEntries);
            log(panel, 'Checkpoint: ' + fname, '#f59e0b');
        }

        log(panel, didStop ? `Partial: ${summary}` : `Done! ${summary}`, didStop ? '#f59e0b' : '#22c55e');
        updateStats(panel, totalCount, state.skipped, state.done, state.failed);
        setModeBadge(panel, didStop ? 'stopped' : 'complete', didStop ? '#f59e0b' : '#22c55e');

        panel.querySelector('#fdl-run').disabled  = false;
        panel.querySelector('#fdl-stop').disabled = true;
    }

    // ── Normal run ────────────────────────────────────────────────────────────
    async function runNormal(panel) {
        const fileInput      = panel.querySelector('#fdl-file-input');
        const resumeInput    = panel.querySelector('#fdl-resume-input');
        const resumeUrlInput = panel.querySelector('#fdl-resume-url-input');
        const stopUrlInput   = panel.querySelector('#fdl-stop-url-input');
        const retryMax       = parseInt(panel.querySelector('#fdl-retries').value, 10) || RETRY_MAX;

        if (!fileInput.files.length) { log(panel, 'Load a links .txt file first.', '#f59e0b'); return; }

        stopRequested = false;
        panel.querySelector('#fdl-run').disabled  = true;
        panel.querySelector('#fdl-stop').disabled = false;
        panel.querySelector('#fdl-log').innerHTML = '';
        setLastUrl(panel, null);
        setModeBadge(panel, 'running', '#a855f7');

        const fileText   = await fileInput.files[0].text();
        const allEntries = parseInputFile(fileText);
        loadedEntries    = allEntries; // keep in module scope for media-file resume

        if (!allEntries.length) {
            log(panel, 'No valid URLs found in file.', '#ef4444');
            panel.querySelector('#fdl-run').disabled  = false;
            panel.querySelector('#fdl-stop').disabled = true;
            setModeBadge(panel, 'idle');
            return;
        }

        log(panel, `Loaded ${allEntries.length} links — processing sequentially.`, '#a855f7');

        const stopAtUrl = stopUrlInput.value.trim() || null;
        if (stopAtUrl) log(panel, 'Will stop before: ' + stopAtUrl, '#f59e0b');

        // Priority: manual URL field > checkpoint file > (media-file resume was already
        // written into the URL field when the file was loaded)
        let resumeAfterUrl = resumeUrlInput.value.trim() || null;
        if (resumeAfterUrl) {
            log(panel, 'Paste resume: after ' + resumeAfterUrl, '#f59e0b');
        } else if (resumeInput.files.length) {
            const resumeText = await resumeInput.files[0].text();
            const parsed     = parseCheckpointTxt(resumeText);
            resumeAfterUrl   = parsed.lastSuccess || null;
            if (resumeAfterUrl) {
                log(panel, 'Checkpoint: resume after ' + resumeAfterUrl, '#f59e0b');
                if (parsed.failed.length)
                    log(panel, `  (${parsed.failed.length} previously failed — use Retry tab)`, '#3f3f46');
            }
        }

        let entries    = allEntries;
        let preSkipped = 0;

        if (resumeAfterUrl) {
            const idx = allEntries.findIndex(e => e.url === resumeAfterUrl);
            if (idx !== -1) {
                preSkipped = idx + 1;
                entries    = allEntries.slice(preSkipped);
                log(panel, `Skipping ${preSkipped}, starting at #${preSkipped + 1}.`, '#3b82f6');
            } else {
                log(panel, 'Resume URL not found in links file — starting from beginning.', '#f59e0b');
            }
        }

        const totalCount = allEntries.length;
        updateStats(panel, totalCount, preSkipped, 0, 0);

        const state = await runQueue(entries, panel, retryMax, preSkipped, totalCount, stopAtUrl);
        await finish(panel, state, totalCount);
    }

    // ── Retry-failed run ──────────────────────────────────────────────────────
    async function runRetryFailed(panel) {
        const retryFileInput = panel.querySelector('#fdl-retry-input');
        const retryMax       = parseInt(panel.querySelector('#fdl-retries').value, 10) || RETRY_MAX;

        if (!retryFileInput.files.length) { log(panel, 'Load a checkpoint .txt in the Retry Failed tab.', '#f59e0b'); return; }

        stopRequested = false;
        panel.querySelector('#fdl-run').disabled  = true;
        panel.querySelector('#fdl-stop').disabled = false;
        panel.querySelector('#fdl-log').innerHTML = '';
        setLastUrl(panel, null);
        setModeBadge(panel, 'retrying', '#f59e0b');

        const cpText  = await retryFileInput.files[0].text();
        const parsed  = parseCheckpointTxt(cpText);
        const entries = parsed.failed;

        if (!entries.length) {
            log(panel, 'No failed links in checkpoint.', '#ef4444');
            panel.querySelector('#fdl-run').disabled  = false;
            panel.querySelector('#fdl-stop').disabled = true;
            setModeBadge(panel, 'idle');
            return;
        }

        log(panel, `Retrying ${entries.length} failed link(s).`, '#f59e0b');
        updateStats(panel, entries.length, 0, 0, 0);

        const state = await runQueue(entries, panel, retryMax, 0, entries.length, null);
        await finish(panel, state, entries.length);
    }

    // ── Wire up ───────────────────────────────────────────────────────────────
    let activeTab = 'main';
    const panel   = buildUI();

    async function runDispatch() {
        if (activeTab === 'retry') await runRetryFailed(panel);
        else                       await runNormal(panel);
    }

    // ── Tabs ──────────────────────────────────────────────────────────────────
    panel.querySelector('#fdl-tab-main').addEventListener('click', () => {
        activeTab = 'main';
        panel.querySelector('#fdl-tab-main').classList.add('active');
        panel.querySelector('#fdl-tab-retry').classList.remove('active');
        panel.querySelector('#fdl-pane-main').style.display  = '';
        panel.querySelector('#fdl-pane-retry').style.display = 'none';
    });
    panel.querySelector('#fdl-tab-retry').addEventListener('click', () => {
        activeTab = 'retry';
        panel.querySelector('#fdl-tab-retry').classList.add('active');
        panel.querySelector('#fdl-tab-main').classList.remove('active');
        panel.querySelector('#fdl-pane-retry').style.display = '';
        panel.querySelector('#fdl-pane-main').style.display  = 'none';
    });

    // ── Links file ────────────────────────────────────────────────────────────
    panel.querySelector('#fdl-file-input').addEventListener('change', async e => {
        if (!e.target.files.length) { loadedEntries = []; return; }
        const text    = await e.target.files[0].text();
        const entries = parseInputFile(text);
        loadedEntries = entries;
        log(panel, `Links file: ${entries.length} URLs found.`, '#818cf8');
    });

    // ── Checkpoint preview ────────────────────────────────────────────────────
    panel.querySelector('#fdl-resume-input').addEventListener('change', async e => {
        const info = panel.querySelector('#fdl-resume-info');
        if (!e.target.files.length) { info.style.display = 'none'; return; }
        const parsed = parseCheckpointTxt(await e.target.files[0].text());
        info.style.display = 'block';
        if (parsed.lastSuccess) {
            info.style.color = '#f59e0b';
            info.textContent = 'Resume after: ' + parsed.lastSuccess
                + (parsed.failed.length ? `  (${parsed.failed.length} failed)` : '');
        } else {
            info.style.color = '#ef4444';
            info.textContent = 'No LAST_SUCCESS in this checkpoint.';
        }
    });

    // ── Retry-tab checkpoint preview ──────────────────────────────────────────
    panel.querySelector('#fdl-retry-input').addEventListener('change', async e => {
        const info = panel.querySelector('#fdl-retry-info');
        if (!e.target.files.length) { info.style.display = 'none'; return; }
        const parsed = parseCheckpointTxt(await e.target.files[0].text());
        info.style.display = 'block';
        if (parsed.failed.length) {
            info.style.color = '#f59e0b';
            let txt = `${parsed.failed.length} failed link(s) to retry:`;
            for (let i = 0; i < Math.min(parsed.failed.length, 4); i++) {
                const fe = parsed.failed[i];
                txt += `\n  ${fe.username || '?'} — ${fe.url.slice(0, 48)}${fe.reason ? ' [' + fe.reason + ']' : ''}`;
            }
            if (parsed.failed.length > 4) txt += `\n  …and ${parsed.failed.length - 4} more`;
            info.textContent = txt;
        } else {
            info.style.color = '#22c55e';
            info.textContent = 'No failed links in this checkpoint.';
        }
    });

    // ── ★ Media-file resume ★ ─────────────────────────────────────────────────
    //
    // When the user loads a previously-downloaded media file the script will:
    //   1. Extract the filename (no path).
    //   2. Parse the shortcode out of the filename using extractShortcodeFromFilename().
    //   3. Search loadedEntries for the first entry whose URL contains that shortcode.
    //   4. If found → paste that URL into the Resume-after-URL field and show a
    //      green confirmation in the info box below the file picker.
    //   5. If not found → show a red/orange error explaining what was tried.
    //
    panel.querySelector('#fdl-media-file-input').addEventListener('change', e => {
        const infoBox        = panel.querySelector('#fdl-media-resume-info');
        const resumeUrlInput = panel.querySelector('#fdl-resume-url-input');

        // Reset
        infoBox.style.display    = 'none';
        infoBox.style.background = '#1c1500';
        infoBox.style.border     = '1px solid #3d2900';

        if (!e.target.files.length) return;

        const file     = e.target.files[0];
        const filename = file.name; // browser gives only the filename, not the full path

        // ── Step 1: extract shortcode from filename ───────────────────────────
        const shortcode = extractShortcodeFromFilename(filename);

        infoBox.style.display = 'block';

        if (!shortcode) {
            infoBox.style.color      = '#ef4444';
            infoBox.style.background = '#1a0000';
            infoBox.style.border     = '1px solid #5a0000';
            infoBox.textContent =
                `⚠ Could not extract a shortcode from:\n"${filename}"\n\n` +
                `Make sure it was downloaded by this script (pattern: date_user_SHORTCODE_rand_ashraf.ext).`;
            return;
        }

        // ── Step 2: find matching entry in loaded links ───────────────────────
        if (!loadedEntries.length) {
            infoBox.style.color      = '#f59e0b';
            infoBox.style.background = '#1c1500';
            infoBox.style.border     = '1px solid #3d2900';
            infoBox.textContent =
                `Shortcode found: ${shortcode}\n\n` +
                `⚠ No links file is loaded yet — load a links .txt first, then the matching URL will be filled in automatically.`;
            return;
        }

        // Match: the entry URL must contain the shortcode surrounded by slashes or end-of-string
        const matchedEntry = loadedEntries.find(entry => {
            const sc = extractShortcode(entry.url);
            return sc === shortcode;
        });

        if (!matchedEntry) {
            infoBox.style.color      = '#f59e0b';
            infoBox.style.background = '#1c1500';
            infoBox.style.border     = '1px solid #3d2900';
            infoBox.textContent =
                `Shortcode extracted: "${shortcode}"\n\n` +
                `⚠ No matching URL found in the loaded links file.\n` +
                `The post may not be in this batch, or the filename may have been renamed.`;
            return;
        }

        // ── Step 3: paste URL into the Resume-after-URL field ─────────────────
        resumeUrlInput.value = matchedEntry.url;

        // Highlight the field briefly so the user sees it was filled
        resumeUrlInput.style.transition = 'box-shadow 0.3s';
        resumeUrlInput.style.boxShadow  = '0 0 0 2px #22c55e';
        setTimeout(() => { resumeUrlInput.style.boxShadow = ''; }, 1800);

        // ── Step 4: show success info ─────────────────────────────────────────
        infoBox.style.color      = '#22c55e';
        infoBox.style.background = '#001a08';
        infoBox.style.border     = '1px solid #004d18';

        const idx = loadedEntries.indexOf(matchedEntry);
        infoBox.textContent =
            `✓ Matched shortcode: ${shortcode}\n` +
            `✓ Entry #${idx + 1}${matchedEntry.username ? ' — @' + matchedEntry.username : ''}\n` +
            `✓ URL pasted into Resume field.\n\n` +
            `Run will continue from the NEXT link after this one.`;
    });

    // ── Run / Stop / Clear ────────────────────────────────────────────────────
    panel.querySelector('#fdl-run').addEventListener('click', runDispatch);

    panel.querySelector('#fdl-stop').addEventListener('click', () => {
        stopRequested = true;
        log(panel, 'Stop requested…', '#f59e0b');
        panel.querySelector('#fdl-stop').disabled = true;
    });

    panel.querySelector('#fdl-clear').addEventListener('click', () => {
        panel.querySelector('#fdl-log').innerHTML               = '';
        panel.querySelector('#fdl-media-resume-info').style.display = 'none';
        panel.querySelector('#fdl-resume-info').style.display   = 'none';
        panel.querySelector('#fdl-retry-info').style.display    = 'none';
        panel.querySelector('#fdl-progress-bar-wrap').style.display = 'none';
        setLastUrl(panel, null);
        updateStats(panel, 0, 0, 0, 0);
        setModeBadge(panel, 'idle');
        stopCountdown(panel);
    });

})();