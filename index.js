/**
 * auto_transfer — Unified Backend
 * Version: 2.0.0
 * Merge dari 2 backend legacy (brimo :3005 + mybca :3006) → unified :3010
 *
 * Baca docs/ARCHITECTURE.md untuk system design lengkap.
 * Baca docs/API-CONTRACT.md untuk endpoint + socket spec.
 * Baca docs/MIGRATION.md untuk cutover plan.
 */

require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mysql = require('mysql2/promise');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// Transfer Status Callback feature (callback-worker + validateCallbackUrl).
const callbackWorker = require('./callback-worker');
// Auto-prune transfer_request > 7 days (Issue 3b follow-up 2026-12-19)
const pruneWorker = require('./prune-worker');
const { validateCallbackUrl, validateSecret } = require('./callback-security');
const bcrypt = require('bcrypt'); // multi-user dashboard auth via DB + bcrypt
const BCRYPT_COST = 10;

// ==========================================================
// CONSTANTS
// ==========================================================
const APP_SOURCES = ['brimo', 'mybca', 'seabank'];
const PORT = parseInt(process.env.PORT) || 3010;
const VALIDATION_TIMEOUT_MS = parseInt(process.env.VALIDATION_TIMEOUT_MS) || 60000;
// PROCESSING_STALE_MS 300s (5min) safety window — catches true stuck/crashed bot
// without false-positive on slow network transfer during scale (e.g. 150 trx /
// 30 bots serial), which caused SUCCESS stamp onto FAILED row race at 180s.
const PROCESSING_STALE_MS = parseInt(process.env.PROCESSING_STALE_MS) || 300000;
// PENDING_STALE_MS 2h safety window for serial dispatcher ACK-P2 queue. Earlier
// 10m value was too tight during busy periods — legit PENDING tasks di-cancel
// sebelum bot sempat ambil, meskipun bot online. Independen dari
// PROCESSING_STALE_MS (bot crash while running), VALIDATION_TIMEOUT_MS (bot
// validation step), dan DISPATCH_ACK_TIMEOUT_MS (per-alias ACK).
const PENDING_STALE_MS = parseInt(process.env.PENDING_STALE_MS) || 2 * 60 * 60 * 1000; // 2 hours
// Per-alias dispatcher back-pressure (ACK-P2): backend emits task:new ONE AT A
// TIME per bot alias; next emit waits for ACK. Prevents 10-task burst →
// 10-ACK-same-timestamp → PROCESSING_STALE_MS false timeout.
const DISPATCH_ACK_TIMEOUT_MS = parseInt(process.env.DISPATCH_ACK_TIMEOUT_MS) || 60000;
const LEGACY_UNPREFIXED = process.env.LEGACY_UNPREFIXED_ROUTES === 'true';
// Admin key for callback admin endpoints (stats/dead/replay). Required only for
// callback admin operations — if unset, admin endpoints return 503.
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || null;
// v4.9.3+S1 Log Relay — ring buffer + scrub + per-socket rate-limit
const LOG_BUFFER_SIZE = parseInt(process.env.LOG_BUFFER_SIZE) || 300;
const LOG_SCRUB_ENABLED = process.env.LOG_SCRUB_ENABLED !== 'false';
const LOG_RATE_LIMIT_PER_SOCKET_PER_SEC = parseInt(process.env.LOG_RATE_LIMIT_PER_SOCKET_PER_SEC) || 50;
// Observability bundle toggle. Set `OBS_VERBOSE=1` di env (ecosystem.config.js)
// untuk enable verbose logging race investigation. Default OFF di prod.
const OBS_VERBOSE = process.env.OBS_VERBOSE === '1' || process.env.OBS_VERBOSE === 'true';

// ==========================================================
// APP + DB + IO
// ==========================================================
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// Pool `timezone: '+00:00'` (UTC) — mysql2 kirim Date param pakai UTC string
// dan parse row TIMESTAMP balik pakai UTC. Semua query tanggal pakai
// wibDayRangeUtc()/wibDateToUtcRange() yang generate UTC datetime string,
// jadi UTC-storage + UTC-wire sejalan. Jangan pakai '+07:00' karena
// wibDayRangeUtc() dan filter /api/history + /api/stats asumsi WIB->UTC
// conversion sudah di-handle sisi JS.
//
// Fix v4.9.2 B-A2: Pool `timezone` option mysql2 CLIENT-SIDE ONLY — tidak
// execute SET time_zone di koneksi. MySQL server session_tz default SYSTEM
// = OS tz (WIB di okta-prod). Hasil double-shift +7h di dashboard display.
// Force server session_tz '+00:00' via pool 'connection' event handler
// supaya NOW()/TIMESTAMP SELECT emit UTC string yang match mysql2 parse.
const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'auto_transfer_db_unified',
    timezone: '+00:00',
    waitForConnections: true,
    connectionLimit: 50,
    queueLimit: 0
});
pool.on('connection', (conn) => {
    conn.query("SET time_zone='+00:00'", (err) => {
        if (err) console.warn('[MySQL] SET session time_zone=UTC failed:', err.message);
    });
});

// ==========================================================
// IN-MEMORY STATE
// ==========================================================
const botSockets = new Map();       // key: `${app_source}:${alias}` → socket
const validationTimers = new Map(); // key: task_id → setTimeout handle
const taskOwner = new Map();        // key: task_id → { app, alias }

// Control-plane sockets from clientapp main.js (one per clientapp per RDP).
// Keyed by `${app_source}:${rdp_hostname}` — separate namespace from per-engine
// botSockets. Receives tg:account_create/edit/delete events from
// telegram-bot-ipc.js round-trip calls.
const rdpControlSockets = new Map();

// v4.9.3+S1: Log relay in-memory state + helpers (bot:log event from clientapp).
// logBuffers: ring buffer per mirror (key: `${app_source}:${alias}` → Array<line>)
// logRateBuckets: per-socket token bucket (key: socket.id → { tokens, refillAt, dropped })
// Buffers in-memory only — mirror-proxy fan-out consumer via socket.io-client subscribe.
const logBuffers = new Map();
const logRateBuckets = new Map();

// PII scrub — aggressive regex + keyword drop (roadmap D-05 aggressive mode).
// Defense-in-depth: clientapp side scrub first, server side here as 2nd layer.
function scrubLogLine(msg) {
  if (!LOG_SCRUB_ENABLED || typeof msg !== 'string') return msg;
  if (/\b(PIN|password|OTP|kode(?:\s+verifikasi|\s+OTP)?)\b/i.test(msg)) {
    return '[scrubbed-sensitive]';
  }
  let out = msg;
  // Card number 13-19 digit (allow optional space/dash grouping)
  out = out.replace(/\b(\d[\s-]?){13,19}\b/g, (m) => {
    const digits = m.replace(/[\s-]/g, '');
    return (digits.length >= 13 && digits.length <= 19) ? '[CARD]' : m;
  });
  // CVV 3-4 digit in close context after word CVV/CVC
  out = out.replace(/\b(cvv|cvc)\s*[:=]?\s*\d{3,4}\b/gi, '$1 [CVV]');
  // Indonesian phone +62 (with optional separators)
  out = out.replace(/\+?62[\s-]?\d[\d\s-]{8,13}/g, '[PHONE]');
  // OTP 4-6 digit explicit keyword (defense double-guard)
  out = out.replace(/\b(otp|kode)\s*[:=]?\s*\d{4,6}\b/gi, '$1 [OTP]');
  return out;
}

// Append log line to ring buffer; truncate from head jika exceed LOG_BUFFER_SIZE.
function appendToLogBuffer(key, line) {
  let buf = logBuffers.get(key);
  if (!buf) { buf = []; logBuffers.set(key, buf); }
  buf.push(line);
  if (buf.length > LOG_BUFFER_SIZE) buf.splice(0, buf.length - LOG_BUFFER_SIZE);
}

// Per-socket token bucket rate-limit. Return true untuk accept, false = drop silent.
// Aggregated drop count logged tiap 1-second window (observability per D-04).
function canAcceptLogLine(socketId) {
  const now = Date.now();
  let bucket = logRateBuckets.get(socketId);
  if (!bucket) {
    bucket = { tokens: LOG_RATE_LIMIT_PER_SOCKET_PER_SEC, refillAt: now + 1000, dropped: 0 };
    logRateBuckets.set(socketId, bucket);
  }
  if (now >= bucket.refillAt) {
    bucket.tokens = LOG_RATE_LIMIT_PER_SOCKET_PER_SEC;
    bucket.refillAt = now + 1000;
    if (bucket.dropped > 0) {
      console.warn(`[LOG-RATE] socket=${socketId} dropped=${bucket.dropped} in last 1s window`);
      bucket.dropped = 0;
    }
  }
  if (bucket.tokens > 0) {
    bucket.tokens--;
    return true;
  }
  bucket.dropped++;
  return false;
}

// Auto-approve global toggle.
// Loaded from app_config DB on boot (see loadAutoApprovalState).
// Mutated by /api/auto-approve/{enable,disable} endpoints.
// Read by /{app}/validate-confirmation handler to short-circuit admin decision.
let autoApprovalEnabled = false;

// ==========================================================
// MIDDLEWARE
// ==========================================================
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ==========================================================
// HELPERS
// ==========================================================
function emitToBot(app_source, alias, event, payload) {
    const sock = botSockets.get(`${app_source}:${alias}`);
    if (!sock) {
        if (OBS_VERBOSE) {
            console.log(`[OBS-BE] EMIT-TO-BOT key=${app_source}:${alias} event=${event} FAIL=no_socket ts_ms=${Date.now()}`);
        }
        return false;
    }
    // passive_mirror socket = clientapp registered utk mirror-only (bot engine
    // tidak running). Dispatch dilewati — task tetap PENDING sampai bot engine
    // aktif register ulang (non-passive).
    if (sock.passive_mirror) {
        if (OBS_VERBOSE) {
            console.log(`[OBS-BE] EMIT-TO-BOT key=${app_source}:${alias} event=${event} FAIL=passive_mirror ts_ms=${Date.now()}`);
        }
        return false;
    }
    // Guard emit ke socket pending-removal (60s grace timeout). Entry tetap di
    // botSockets selama grace period, tapi emit harus dilewati — socket dead,
    // task harus wait sampai bot re-register (fresh socket) atau prune tick
    // clear entry.
    if (sock.disconnected_at) {
        if (OBS_VERBOSE) {
            console.log(`[OBS-BE] EMIT-TO-BOT key=${app_source}:${alias} event=${event} FAIL=disconnected_pending_removal ts_ms=${Date.now()}`);
        }
        return false;
    }
    if (OBS_VERBOSE) {
        console.log(`[OBS-BE] EMIT-TO-BOT key=${app_source}:${alias} event=${event} socket_id=${sock.id} connected=${sock.connected} ts_ms=${Date.now()} task_id=${payload && payload.task_id || '-'}`);
    }
    sock.emit(event, payload);
    return true;
}

// WIB (Asia/Jakarta, UTC+7) day boundary helper. Node TZ sudah Asia/Jakarta per
// ecosystem.config.js TZ env, tapi MySQL session TZ ambiguous (default local/UTC
// tergantung OS). Approach: compute WIB-today midnight manually → convert ke
// UTC datetime string → pass eksplisit ke MySQL. Bypass CURDATE()/NOW() yang
// sensitive ke session TZ.
// dayOffset: 0 = today WIB, -1 = yesterday WIB, dst.
// Return: { start: 'YYYY-MM-DD HH:mm:ss' (UTC), end: 'YYYY-MM-DD HH:mm:ss' (UTC) }
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
function wibDayRangeUtc(dayOffset = 0) {
    const now = Date.now();
    const wibTodayMidnightUtcMs = Math.floor((now + WIB_OFFSET_MS) / 86400000) * 86400000 - WIB_OFFSET_MS;
    const startUtcMs = wibTodayMidnightUtcMs + dayOffset * 86400000;
    const endUtcMs = startUtcMs + 86400000;
    const fmt = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    return { start: fmt(startUtcMs), end: fmt(endUtcMs) };
}

// Parse 'YYYY-MM-DD' (WIB date, dari <input type="date">) → UTC range datetime
// strings ready for MySQL. Treat input as WIB date (dari dashboard filter picker).
function wibDateToUtcRange(dateStr) {
    // dateStr: '2026-12-04' (WIB)
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
    if (!m) return null;
    const y = parseInt(m[1]), mo = parseInt(m[2]) - 1, d = parseInt(m[3]);
    // WIB midnight → UTC: construct Date.UTC + subtract offset
    const startUtcMs = Date.UTC(y, mo, d, 0, 0, 0) - WIB_OFFSET_MS;
    const endUtcMs = startUtcMs + 86400000;
    const fmt = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    return { start: fmt(startUtcMs), end: fmt(endUtcMs) };
}

// ==========================================================
// SERIAL DISPATCHER PER-ALIAS
// ==========================================================
// Problem solved: previously backend fired all PENDING tasks in a for-loop
// (bot:register backlog) → bot ACKs 10× instantly on-receive → backend set
// 10 rows PROCESSING+updated_at=NOW() with same timestamp → cleanup killed
// tasks 7+ as stale before bot even started processing them.
//
// New model: dispatcher per-alias is single-slot. Only emit task:new when
// slot free; next emit happens after task:ack received (slot freed).
// Combined with ACK-at-dequeue bot-side (not ACK-on-receive), the backend
// updated_at anchor reflects REAL processing start.
//
// Recovery: if no ACK within DISPATCH_ACK_TIMEOUT_MS, assume stuck (bot crash
// / socket drop); free slot + pull next PENDING. Task row stays PENDING (never
// transitioned PROCESSING at DB) → safe re-dispatch. If late ACK arrives,
// UPDATE WHERE status='PENDING' guard prevents double-transition.
//
// Scope: all app_sources (brimo, mybca, seabank) use same dispatcher.
// Key: `${app_source}:${alias}` isolates per-bot state.
const dispatchers = new Map(); // key -> { busyWithTaskId, ackTimeoutHandle, dispatchedAt }

function dispatcherKey(appSource, alias) {
    return `${appSource}:${alias}`;
}

function isDispatcherFree(appSource, alias) {
    const d = dispatchers.get(dispatcherKey(appSource, alias));
    return !d || !d.busyWithTaskId;
}

function clearDispatcherState(appSource, alias) {
    const key = dispatcherKey(appSource, alias);
    const d = dispatchers.get(key);
    if (!d) return;
    // Preserve in-flight __RESERVED__ reservations. Only pullAndDispatchNext
    // owns __RESERVED__ state (reserved sync before DB SELECT). Self-managed
    // cleanup via its own error/success paths. External clearers (ACK handler
    // freeDispatcherAndPullNext, bot:disconnect, bot:unregister, markDispatched
    // defensive clear) MUST NOT wipe reservations — would allow concurrent
    // pullAndDispatchNext to overwrite + double-emit same oldest PENDING.
    if (d.busyWithTaskId === '__RESERVED__') {
        console.log(`[${appSource}] [DISPATCHER] clear skipped for ${alias} — __RESERVED__ in flight (preserving concurrent reservation)`);
        return;
    }
    if (d.ackTimeoutHandle) clearTimeout(d.ackTimeoutHandle);
    dispatchers.delete(key);
}

function markDispatched(appSource, alias, taskId) {
    const key = dispatcherKey(appSource, alias);
    clearDispatcherState(appSource, alias); // defensive: clear any leftover
    const ackTimeoutHandle = setTimeout(() => {
        handleAckTimeout(appSource, alias, taskId).catch(e =>
            console.error(`[${appSource}] handleAckTimeout fatal:`, e.message)
        );
    }, DISPATCH_ACK_TIMEOUT_MS);
    dispatchers.set(key, { busyWithTaskId: taskId, ackTimeoutHandle, dispatchedAt: Date.now() });
}

// Pull next PENDING task for this alias + emit. Returns dispatched task_id or null.
// NOP if dispatcher busy or no PENDING. Idempotent across callers.
async function pullAndDispatchNext(appSource, alias) {
    if (!isDispatcherFree(appSource, alias)) {
        return null;
    }
    // Reserve dispatcher slot SYNCHRONOUSLY before DB await, so concurrent
    // callers see isDispatcherFree=false. Prevents double-emit race where 2
    // simultaneous POST /transfer both pass free-check + both SELECT same
    // oldest PENDING → bot receives duplicate task:new (bot dedup catches, but
    // defeats serial contract + wastes socket I/O).
    const _resKey = dispatcherKey(appSource, alias);
    dispatchers.set(_resKey, { busyWithTaskId: '__RESERVED__', ackTimeoutHandle: null, dispatchedAt: Date.now() });
    try {
        const [rows] = await pool.execute(
            `SELECT id, bank_type, dest, amount, pin, bot_alias
             FROM transfer_request
             WHERE app_source = ? AND bot_alias = ? AND status = 'PENDING'
             ORDER BY created_at ASC LIMIT 1`,
            [appSource, alias]
        );
        if (rows.length === 0) {
            // Release reservation — no task to dispatch
            dispatchers.delete(_resKey);
            return null;
        }
        const task = rows[0];
        const dispatched = emitToBot(appSource, alias, 'task:new', {
            task_id: task.id,
            bank_type: task.bank_type,
            destination: task.dest,
            amount: parseFloat(task.amount),
            pin: task.pin,
            alias: task.bot_alias
        });
        if (dispatched) {
            markDispatched(appSource, alias, task.id);
            taskOwner.set(task.id, { app: appSource, alias });
            console.log(`[${appSource}] [SERIAL DISPATCH] ${task.id} -> ${alias} (dispatcher busy, ACK timeout in ${DISPATCH_ACK_TIMEOUT_MS/1000}s)`);
            return task.id;
        }
        // Bot socket not registered — leave as PENDING, release reservation, next bot:register triggers pull
        dispatchers.delete(_resKey);
        return null;
    } catch (e) {
        // Release reservation on any error — don't leak reserved slot
        dispatchers.delete(_resKey);
        console.error(`[${appSource}] pullAndDispatchNext error:`, e.message);
        return null;
    }
}

// On ACK timeout, free dispatcher + attempt re-dispatch. Task row stays PENDING
// (never transitioned PROCESSING yet). Next pull picks it up. If late ACK
// arrives, UPDATE WHERE status='PENDING' guard still works (safe).
async function handleAckTimeout(appSource, alias, taskId) {
    console.warn(`[${appSource}] [ACK TIMEOUT ${DISPATCH_ACK_TIMEOUT_MS/1000}s] task ${taskId} alias ${alias} — reset dispatcher + re-dispatch`);
    clearDispatcherState(appSource, alias);
    // Pull next PENDING (which may still be the same task_id if nothing newer arrived)
    await pullAndDispatchNext(appSource, alias);
}

// Free dispatcher slot on ACK + pull next PENDING. Called from task:ack handler.
async function freeDispatcherAndPullNext(appSource, alias) {
    clearDispatcherState(appSource, alias);
    await pullAndDispatchNext(appSource, alias);
}

// OBS helper: terse structured log, auto-skip kalau OBS_VERBOSE off.
function obsLog(marker, data) {
    if (!OBS_VERBOSE) return;
    const parts = [`[OBS-BE] ${marker}`, `ts_ms=${Date.now()}`];
    for (const [k, v] of Object.entries(data || {})) parts.push(`${k}=${v}`);
    console.log(parts.join(' '));
}

function generateTrxId() {
    const random = crypto.randomBytes(4).toString('hex').toUpperCase();
    return `TRX-${random}`;
}

function getApiKey(app_source) {
    const perApp = process.env[`API_KEY_${app_source.toUpperCase()}`];
    return perApp || process.env.API_KEY;
}

function requireAuth(req, res, next) {
    if (req.cookies.isLoggedIn === 'true') return next();
    res.redirect('/login');
}

function requireApiKey(app_source) {
    return (req, res, next) => {
        const key = req.headers['x-api-key'];
        const expected = getApiKey(app_source);
        if (!key || key !== expected) {
            console.log(`🛑 [${app_source}] Unauthorized POST /transfer attempt`);
            return res.status(401).json({ success: false, msg: 'Invalid or Missing X-API-KEY' });
        }
        next();
    };
}

// Guard admin callback endpoints with X-Admin-Key. If ADMIN_API_KEY unset in
// env, admin endpoints return 503 (feature not configured).
function requireAdminKey(req, res, next) {
    if (!ADMIN_API_KEY) {
        return res.status(503).json({ error: 'ADMIN_API_KEY not configured in env' });
    }
    const key = req.headers['x-admin-key'];
    if (!key || key !== ADMIN_API_KEY) {
        return res.status(401).json({ error: 'Invalid or Missing X-Admin-Key' });
    }
    next();
}

// Load auto_approve_enabled from app_config DB. Called once at server boot;
// safe to re-invoke if ever needed. Fails safe: if DB read errors, flag stays
// false (default disabled).
async function loadAutoApprovalState() {
    try {
        const [rows] = await pool.query(
            "SELECT value FROM app_config WHERE `key`='auto_approve_enabled'"
        );
        autoApprovalEnabled = !!(rows[0] && rows[0].value === 'true');
        console.log(`✅ [boot] auto_approve_enabled = ${autoApprovalEnabled}`);
    } catch (err) {
        autoApprovalEnabled = false;
        console.error(`⚠️ [boot] loadAutoApprovalState failed, default OFF — ${err.message}`);
    }
}

// ==========================================================
// ROUTER FACTORY (per app_source)
// ==========================================================
function createBotRouter(app_source) {
    const r = express.Router();

    // A. External submit — /{app}/transfer
    r.post('/transfer', requireApiKey(app_source), async (req, res) => {
        try {
            const { alias, bank, dest, amount, pin, callback_url, callback_secret } = req.body;
            if (!alias || !dest || !amount || !pin) {
                return res.status(400).json({ success: false, msg: 'Data wajib diisi' });
            }

            // Optional callback_url + callback_secret.
            // SSRF guard: reject at create-time, task NOT created on bad URL.
            let cbUrl = null, cbSecret = null, cbStatus = 'NONE';
            if (callback_url) {
                const urlCheck = await validateCallbackUrl(callback_url);
                if (!urlCheck.valid) {
                    return res.status(400).json({ success: false, msg: `callback_url rejected: ${urlCheck.reason}` });
                }
                const secCheck = validateSecret(callback_secret);
                if (!secCheck.valid) {
                    return res.status(400).json({ success: false, msg: `callback_secret rejected: ${secCheck.reason}` });
                }
                cbUrl = callback_url;
                cbSecret = callback_secret || null;
                cbStatus = 'NONE';  // becomes PENDING only after /update-task finalize
            }

            const newTaskId = generateTrxId();
            await pool.execute(
                `INSERT INTO transfer_request
                   (id, app_source, bot_alias, bank_type, dest, amount, pin, status,
                    callback_url, callback_secret, callback_status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
                [newTaskId, app_source, alias, bank || 'BRI', dest, amount, pin,
                 cbUrl, cbSecret, cbStatus]
            );

            // Route through serial dispatcher — all emit paths go through it.
            // If dispatcher free for this alias → emit immediately. If busy → task stays
            // PENDING, picked up when current task ACKs (freeDispatcherAndPullNext).
            if (isDispatcherFree(app_source, alias)) {
                const dispatchedTaskId = await pullAndDispatchNext(app_source, alias);
                if (dispatchedTaskId === newTaskId) {
                    console.log(`[${app_source}] [SERIAL EMIT] ${newTaskId} -> ${alias} (dispatcher was free)`);
                } else if (dispatchedTaskId) {
                    // Rare: another older PENDING was picked up first (ordered by created_at).
                    console.log(`[${app_source}] [SERIAL EMIT] older PENDING ${dispatchedTaskId} picked -> ${alias}; ${newTaskId} stays PENDING`);
                }
            } else {
                console.log(`[${app_source}] [DISPATCH DEFERRED] ${newTaskId} queued PENDING; dispatcher busy for ${alias}`);
            }

            // Dashboard realtime — task masuk queue
            io.emit('new_task', {
                task_id: newTaskId,
                app_source,
                alias,
                bot_alias: alias,
                bank_type: bank || 'BRI',
                dest,
                amount: parseFloat(amount),
                status: 'PENDING',
                created_at: new Date().toISOString()
            });

            res.json({ success: true, msg: 'Request masuk antrian', task_id: newTaskId });
        } catch (err) {
            res.status(500).json({ success: false, msg: err.message });
        }
    });

    // B. Deprecated polling (410 Gone)
    r.post('/get-task', (req, res) => res.status(410).json({
        success: false,
        msg: 'Polling disabled. Use WebSocket only.'
    }));
    r.get('/get-validation-decision/:task_id', (req, res) => res.status(410).json({
        success: false,
        msg: 'Polling disabled. Decision via WebSocket only.'
    }));

    // C. Bot final report — /{app}/update-task
    r.post('/update-task', async (req, res) => {
        try {
            // Issue 3b: Extract bukti_url (engine-banking signed public URL)
            const { task_id, status, message, balance_after, balance_source, bukti_url } = req.body;
            if (!['SUCCESS', 'FAILED'].includes(status)) {
                return res.status(400).json({ msg: 'Invalid Status' });
            }
            let msgObj = null;
            try {
                msgObj = typeof message === 'string' ? JSON.parse(message) : message;
            } catch (_) {
                msgObj = { text: String(message) };
            }
            const finalMessage = msgObj?.text || msgObj?.reason || '';
            const refNumber = msgObj?.ref_number || null;

            // Validate balance_after + balance_source from clientapp. Accept null
            // safely; reject garbage via server-side enum guard before DB enum throws.
            // The n>=0 guard keeps backend authoritative, mirroring the invariant
            // clientapps already enforce in their compute path. Prevents a future /
            // custom clientapp from storing a negative value in the BIGINT column.
            const VALID_BALANCE_SOURCES = ['SCRAPED', 'COMPUTED', 'UNAVAILABLE'];
            const normalizedBalanceAfter = (() => {
                if (balance_after == null) return null;
                const n = Number(balance_after);
                return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
            })();
            const normalizedBalanceSource =
                balance_source && VALID_BALANCE_SOURCES.includes(String(balance_source).toUpperCase())
                    ? String(balance_source).toUpperCase()
                    : null;

            // Capture bot_alias for dispatcher free call + callback_url to decide
            // callback_status transition.
            const [rows] = await pool.execute(
                `SELECT bot_alias, callback_url FROM transfer_request WHERE id = ? AND app_source = ?`,
                [task_id, app_source]
            );
            const bot_alias = rows[0]?.bot_alias;
            const hasCallback = !!rows[0]?.callback_url;

            // UPDATE guard WHERE status IN ('PENDING', 'PROCESSING') allows
            // transition from EITHER non-terminal state. Earlier variant guarded
            // only 'PROCESSING' — but reject-path (bot rejects at onTaskNew, never
            // ACKs → status stays PENDING) then stuck the dispatcher 60s in an
            // infinite retry loop. Only blocks genuine duplicate reports where
            // status is already terminal (SUCCESS/FAILED).
            //
            // Atomic update extends to balance_after, balance_source, + conditional
            // callback_status transition NONE→PENDING kalau callback_url present
            // (transactional outbox pattern: status finalize + callback enqueue in
            // ONE statement, zero race window).
            // Issue 3b: bukti_url persist untuk /history kolom thumbnail
            const normalizedBuktiUrl = bukti_url && typeof bukti_url === 'string' && bukti_url.length <= 500
                ? bukti_url : null;
            const [updResult] = await pool.execute(
                `UPDATE transfer_request SET
                   status = ?,
                   message = ?,
                   ref_number = ?,
                   balance_after = ?,
                   balance_source = ?,
                   bukti_url = ?,
                   callback_status = CASE
                     WHEN callback_url IS NOT NULL AND callback_status = 'NONE' THEN 'PENDING'
                     ELSE callback_status
                   END,
                   callback_next_attempt_at = CASE
                     WHEN callback_url IS NOT NULL AND callback_status = 'NONE' THEN NOW()
                     ELSE callback_next_attempt_at
                   END,
                   updated_at = NOW()
                 WHERE id = ? AND app_source = ? AND status IN ('PENDING', 'PROCESSING')`,
                [status, finalMessage, refNumber,
                 normalizedBalanceAfter, normalizedBalanceSource,
                 normalizedBuktiUrl,
                 task_id, app_source]
            );
            if (updResult.affectedRows === 0) {
                console.warn(`[${app_source}] [UPDATE-TASK IGNORED] task ${task_id} status=${status} — no matching PROCESSING row (double-POST race or stale report)`);
                return res.json({ success: true, ignored: true });
            }
            taskOwner.delete(task_id);
            io.emit('task_completed', { task_id, status, app_source });
            console.log(`[${app_source}] [REPORT] Task ${task_id} -> ${status}`);

            // Gate freeDispatcher on dispatcher.busyWithTaskId === task_id — only
            // free kalau dispatcher ACTUALLY busy dengan task INI. Happy path: busy
            // with NEXT ≠ this task → NO-OP. Reject path: busy with rejected task
            // === this task → free + pull next.
            //
            // Earlier revision unconditionally called freeDispatcher di setiap
            // /update-task. Di happy path (ACK → emit next → result arrives late)
            // the dispatcher was already busy with NEXT task, so the unconditional
            // free wiped NEXT task state → re-emits NEXT task → bot dedup catches
            // tapi serial contract broken.
            if (bot_alias) {
                const _dstate = dispatchers.get(dispatcherKey(app_source, bot_alias));
                if (_dstate && _dstate.busyWithTaskId === task_id) {
                    console.log(`[${app_source}] [UPDATE-TASK] dispatcher busy with THIS task ${task_id} — freeing + pulling next (reject-path or stale ACK scenario)`);
                    await freeDispatcherAndPullNext(app_source, bot_alias);
                }
                // else: dispatcher busy with OTHER task (happy path post-ACK). No-op. Already correctly
                // pointed at NEXT task by ACK handler. Result event just records outcome in DB.
            }

            res.json({ success: true });

            // Fire-and-forget: signal callback worker to pick up this newly-enqueued
            // delivery immediately (optional; worker tick 10s also picks it up).
            // Must be AFTER res.json so client is not blocked waiting callback dispatch.
            if (hasCallback) {
                callbackWorker.signalPickup();
            }
        } catch (err) {
            console.error(`[${app_source}] [UPDATE-TASK ERROR]`, err.message);
            res.status(500).json({ success: false });
        }
    });

    // D. Bot validation request — /{app}/validate-confirmation
    r.post('/validate-confirmation', async (req, res) => {
        const _obsStart = Date.now();
        try {
            const d = req.body;
            obsLog('VC-ENTRY', { app: app_source, task_id: d && d.task_id, device: d && d.device_id, amount: d && d.total_amount });

            // Transaction wrapper: INSERT WAITING + conditional UPDATE PROCEED.
            // Earlier revision used 2 separate pool.execute() — kalau MySQL crash
            // atau connection drop antara INSERT & UPDATE di auto-approve path, bisa
            // partial state (stuck WAITING). Scope: INSERT + SELECT reqData +
            // conditional UPDATE (auto-approve only). Emit socket moved OUTSIDE
            // transaction (post-commit) karena side-effect non-DB.
            const conn = await pool.getConnection();
            let reqData;
            let autoApproved = false;
            try {
                await conn.beginTransaction();
                await conn.execute(
                    `INSERT INTO transfer_validations
                       (task_id, app_source, device_id, account_name, target_name_extracted, target_rek_extracted, bank_name, total_amount, status)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'WAITING')
                     ON DUPLICATE KEY UPDATE
                       status = 'WAITING',
                       target_name_extracted = VALUES(target_name_extracted),
                       target_rek_extracted = VALUES(target_rek_extracted),
                       bank_name = VALUES(bank_name),
                       total_amount = VALUES(total_amount),
                       updated_at = NOW()`,
                    [d.task_id, app_source, d.device_id, d.account_name,
                     d.account_name_extracted, d.account_number_extracted,
                     d.bank_name, d.total_amount]
                );
                [reqData] = await conn.execute(
                    `SELECT amount, dest FROM transfer_request WHERE id = ? AND app_source = ?`,
                    [d.task_id, app_source]
                );
                if (autoApprovalEnabled) {
                    await conn.execute(
                        `UPDATE transfer_validations SET status = 'PROCEED', decision_source = 'AUTO'
                         WHERE task_id = ? AND app_source = ?`,
                        [d.task_id, app_source]
                    );
                    autoApproved = true;
                }
                await conn.commit();
            } catch (txErr) {
                await conn.rollback();
                throw txErr;
            } finally {
                conn.release();
            }
            obsLog('VC-TX-COMMIT', { app: app_source, task_id: d.task_id, autoApproved, tx_duration_ms: Date.now() - _obsStart });

            // Auto-approve short-circuit.
            // If global toggle ON: immediately mark PROCEED + emit decision to bot + emit
            // decision_updated to dashboard, and SKIP timeout registration. Bot gets its
            // decision in <500ms instead of waiting for admin or 60s timeout.
            if (autoApproved) {
                console.log(`✅ [${app_source}] [auto-approve] PROCEED ${d.task_id}`);
                // Defer socket emit via setImmediate — fix race where bot engine
                // axios.post /validate-confirmation BELUM resolve saat backend
                // sync-emit decision. Bot sets up `pendingDecisions` resolver
                // SETELAH axios resolves, jadi kalau emit sync, event drop → bot
                // stuck wait → 180s stale cleanup FAILED. Dengan setImmediate,
                // emit terjadi SETELAH HTTP response terserialize → bot resolver
                // ready saat terima. Admin flow (toggle OFF) aman karena ada delay
                // admin-click (detik-ke-menit) sudah >> race window.
                const owner = taskOwner.get(d.task_id);
                obsLog('VC-SI-SCHEDULE', { app: app_source, task_id: d.task_id, owner_alias: owner && owner.alias || 'null' });
                const _siScheduledAt = Date.now();
                setImmediate(() => {
                    obsLog('VC-SI-FIRE', { app: app_source, task_id: d.task_id, delta_ms: Date.now() - _siScheduledAt });
                    if (owner) {
                        const sent = emitToBot(owner.app, owner.alias, 'decision', {
                            task_id: d.task_id, status: 'PROCEED', source: 'AUTO'
                        });
                        if (!sent) {
                            console.warn(`[${app_source}] [auto-approve] emitToBot failed for ${d.task_id} — bot socket not registered`);
                        }
                    } else {
                        console.warn(`[${app_source}] [auto-approve] no taskOwner for ${d.task_id} — bot socket may be disconnected`);
                    }
                    io.emit('decision_updated', {
                        task_id: d.task_id, status: 'PROCEED', source: 'AUTO', app_source
                    });
                });
                obsLog('VC-RESJSON', { app: app_source, task_id: d.task_id, total_duration_ms: Date.now() - _obsStart });
                return res.json({ success: true, auto_approved: true });
            }

            io.emit('new_validation', {
                ...d,
                app_source,
                alias: d.account_name,
                bot_alias: d.account_name,
                target_name_extracted: d.account_name_extracted,
                target_rek_extracted: d.account_number_extracted,
                original_amount: reqData[0]?.amount || 0,
                original_dest: reqData[0]?.dest || '-',
                created_at: new Date().toISOString()
            });

            // Validation timeout
            if (!validationTimers.has(d.task_id)) {
                const timer = setTimeout(async () => {
                    console.log(`⏰ [${app_source}] Validation timeout: ${d.task_id}`);
                    try {
                        // Persist decision_source='TIMEOUT' for audit
                        await pool.execute(
                            `UPDATE transfer_validations SET status = 'ABORT', decision_source = 'TIMEOUT'
                             WHERE task_id = ? AND status = 'WAITING'`,
                            [d.task_id]
                        );
                        await pool.execute(
                            `UPDATE transfer_request SET status = 'FAILED', message = 'Validation timeout'
                             WHERE id = ? AND status = 'PROCESSING'`,
                            [d.task_id]
                        );
                    } catch (e) {
                        console.error(`[${app_source}] Timeout DB error:`, e.message);
                    }
                    const owner = taskOwner.get(d.task_id);
                    if (owner) {
                        emitToBot(owner.app, owner.alias, 'decision', {
                            task_id: d.task_id, status: 'ABORT', source: 'TIMEOUT'
                        });
                    }
                    io.emit('decision_updated', { task_id: d.task_id, status: 'ABORT', app_source });
                    validationTimers.delete(d.task_id);
                }, VALIDATION_TIMEOUT_MS);
                validationTimers.set(d.task_id, timer);
            }

            res.json({ success: true });
        } catch (e) {
            console.error(`[${app_source}] [VALIDATE ERROR]`, e.message);
            res.status(500).json({ error: e.message });
        }
    });

    // E. Bot decision report — /{app}/update-decision
    r.post('/update-decision', async (req, res) => {
        try {
            const { task_id, status } = req.body;
            const msg = req.body.message || 'Rejected by Admin';

            // Detect bot internal timeout vs real admin action. Earlier revision
            // tagged all prefixed POSTs as ADMIN — bot timeout path (engine/bot.js)
            // POSTs { message: 'timeout auto rejected' } was mis-labeled as admin
            // in DB audit. Accept explicit source field OR fallback regex on message text.
            const rawSource = (req.body.source || '').toUpperCase();
            const isBotTimeout = rawSource === 'TIMEOUT' || /timeout/i.test(msg);
            const decisionSource = isBotTimeout ? 'TIMEOUT' : 'ADMIN';

            await pool.execute(
                `UPDATE transfer_validations SET status = ?, decision_source = ? WHERE task_id = ? AND app_source = ?`,
                [status, decisionSource, task_id, app_source]
            );
            if (validationTimers.has(task_id)) {
                clearTimeout(validationTimers.get(task_id));
                validationTimers.delete(task_id);
            }
            const owner = taskOwner.get(task_id);
            if (owner) {
                emitToBot(owner.app, owner.alias, 'decision', {
                    task_id, status, source: decisionSource
                });
            }
            if (status === 'ABORT') {
                if (msg === 'Rejected by Admin') {
                    await pool.execute(
                        `UPDATE transfer_request SET status = 'FAILED', message = ? WHERE id = ? AND app_source = ?`,
                        [msg, task_id, app_source]
                    );
                } else {
                    await pool.execute(
                        `UPDATE transfer_request SET status = 'FAILED', message = ? WHERE id = ? AND app_source = ? AND message != 'Rejected by Admin'`,
                        [msg, task_id, app_source]
                    );
                }
            }
            io.emit('decision_updated', { task_id, status, app_source });
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Transfer status endpoint — external client polling by task_id.
    // Auth mirrors /transfer (X-API-KEY). Returns rich response with derived
    // client-facing status (combination of transfer_request.status +
    // transfer_validations.status).
    r.get('/transfer-status/:task_id', requireApiKey(app_source), async (req, res) => {
        const { task_id } = req.params;
        // Format validation — TRX- prefix + 8 hex (uppercase)
        if (!/^TRX-[A-F0-9]{8}$/.test(task_id)) {
            return res.status(400).json({ error: 'invalid task_id format' });
        }
        try {
            const [rows] = await pool.execute(`
                SELECT tr.id AS task_id, tr.app_source, tr.status AS req_status,
                       tr.amount, tr.dest, tr.bank_type, tr.ref_number, tr.bukti_url, tr.message,
                       tr.bot_alias, tr.created_at, tr.updated_at,
                       tv.status AS validation_status, tv.decision_source
                FROM transfer_request tr
                LEFT JOIN transfer_validations tv ON tv.task_id = tr.id
                WHERE tr.id = ? AND tr.app_source = ?
            `, [task_id, app_source]);

            if (!rows[0]) {
                return res.status(404).json({ task_id, status: 'NOT_FOUND' });
            }
            const row = rows[0];

            // Derive client-facing status enum
            let clientStatus;
            if (row.req_status === 'SUCCESS') clientStatus = 'SUCCESS';
            else if (row.req_status === 'FAILED') clientStatus = 'FAILED';
            else if (row.req_status === 'PENDING') clientStatus = 'PENDING';
            else if (row.req_status === 'PROCESSING' && row.validation_status === 'WAITING') clientStatus = 'AWAITING_VALIDATION';
            else clientStatus = 'PROCESSING';

            return res.json({
                task_id: row.task_id,
                app_source: row.app_source,
                status: clientStatus,
                amount: row.amount,
                dest: row.dest,
                bank_type: row.bank_type,
                ref_number: row.ref_number,
                bukti_url: row.bukti_url,
                message: row.message,
                validation_status: row.validation_status,
                decision_source: row.decision_source,
                bot_alias: row.bot_alias,
                created_at: row.created_at,
                updated_at: row.updated_at,
            });
        } catch (err) {
            console.error(`[${app_source}] [transfer-status] db error:`, err.message);
            return res.status(500).json({ error: 'internal server error' });
        }
    });

    return r;
}

// Mount router per app
for (const src of APP_SOURCES) {
    app.use(`/${src}`, createBotRouter(src));
}

// Legacy unprefixed routes (backward compat, opt-in via env)
if (LEGACY_UNPREFIXED) {
    console.log('⚠️ LEGACY_UNPREFIXED_ROUTES=true — mounting unprefixed routes as brimo');
    app.use('/', createBotRouter('brimo'));
}

// ==========================================================
// DASHBOARD ACTION — /update-decision (default namespace, any app)
// ==========================================================
app.post('/update-decision', requireAuth, async (req, res) => {
    try {
        const { task_id, status } = req.body;
        const msg = req.body.message || 'Rejected by Admin';

        // Admin reject gate saat auto-approve ON. Prevent admin dari click
        // REJECT when global auto-approve is active — policy decision: admin
        // tidak bisa override auto-approve policy. Approve (PROCEED) tetap
        // allowed sebagai manual override backup.
        if (autoApprovalEnabled && status === 'ABORT') {
            return res.status(403).json({
                error: 'Admin reject disabled while auto-approve is ON',
                hint: 'Toggle auto-approve OFF via dashboard first, then reject.'
            });
        }

        // Detect app_source dari validation row
        const [rows] = await pool.execute(
            'SELECT app_source FROM transfer_validations WHERE task_id = ?',
            [task_id]
        );
        const app_source = rows[0]?.app_source;
        if (!app_source) {
            return res.status(404).json({ error: 'validation not found' });
        }

        // Persist decision_source='ADMIN' for audit
        await pool.execute(
            "UPDATE transfer_validations SET status = ?, decision_source = 'ADMIN' WHERE task_id = ?",
            [status, task_id]
        );
        if (validationTimers.has(task_id)) {
            clearTimeout(validationTimers.get(task_id));
            validationTimers.delete(task_id);
        }
        const owner = taskOwner.get(task_id);
        if (owner) {
            emitToBot(owner.app, owner.alias, 'decision', {
                task_id, status, source: 'ADMIN'
            });
        }
        if (status === 'ABORT' && msg === 'Rejected by Admin') {
            await pool.execute(
                `UPDATE transfer_request SET status = 'FAILED', message = ? WHERE id = ?`,
                [msg, task_id]
            );
        }
        io.emit('decision_updated', { task_id, status, app_source });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================================
// DASHBOARD API ENDPOINTS
// ==========================================================

// GET /api/history — filter: app, status, search, from, to, days (legacy), limit, offset
// v4.6.0: added `from`+`to` (WIB date YYYY-MM-DD) + `offset` pagination.
// `days` still accepted sebagai fallback (rolling window) untuk backward compat.
// `from`/`to` priority tinggi: kalau kedua di-set, overrides `days`.
app.get('/api/history', requireAuth, async (req, res) => {
    const appFilter = (req.query.app || 'all').toLowerCase();
    const statusFilter = (req.query.status || 'all').toUpperCase();
    const callbackFilter = (req.query.callback_status || 'all').toUpperCase();
    const search = req.query.search || '';
    const limit = Math.min(parseInt(req.query.limit) || 100, 500);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);
    const from = req.query.from;  // WIB date 'YYYY-MM-DD' atau null
    const to = req.query.to;      // WIB date 'YYYY-MM-DD' atau null
    const days = Math.min(Math.max(parseInt(req.query.days) || 7, 1), 90);

    const args = [];
    let where = `WHERE r.status IN ('SUCCESS','FAILED')`;

    // Date range: priority to from/to (WIB), fallback to days rolling
    if (from && to) {
        const startRange = wibDateToUtcRange(from);
        const endRange = wibDateToUtcRange(to);
        if (startRange && endRange) {
            where += ' AND r.updated_at >= ? AND r.updated_at < ?';
            args.push(startRange.start, endRange.end);
        } else {
            where += ` AND r.updated_at >= (NOW() - INTERVAL ${days} DAY)`;
        }
    } else {
        where += ` AND r.updated_at >= (NOW() - INTERVAL ${days} DAY)`;
    }

    if (appFilter !== 'all' && APP_SOURCES.includes(appFilter)) {
        where += ' AND r.app_source = ?';
        args.push(appFilter);
    }
    if (['SUCCESS', 'FAILED'].includes(statusFilter)) {
        where += ' AND r.status = ?';
        args.push(statusFilter);
    }
    if (['NONE', 'PENDING', 'DELIVERED', 'DEAD'].includes(callbackFilter)) {
        where += ' AND r.callback_status = ?';
        args.push(callbackFilter);
    }
    if (search) {
        where += ' AND (r.id LIKE ? OR r.ref_number LIKE ? OR r.dest LIKE ? OR v.target_name_extracted LIKE ?)';
        const like = `%${search}%`;
        args.push(like, like, like, like);
    }

    try {
        const [rows] = await pool.execute(
            `SELECT r.id, r.app_source, r.bot_alias, r.bank_type, r.dest, r.amount, r.status, r.ref_number, r.bukti_url, r.message, r.updated_at,
                    r.callback_url, r.callback_status, r.callback_attempts, r.callback_last_error,
                    r.callback_delivered_at, r.callback_last_attempt_at,
                    v.target_name_extracted, v.bank_name
             FROM transfer_request r
             LEFT JOIN transfer_validations v ON r.id = v.task_id
             ${where}
             ORDER BY r.updated_at DESC
             LIMIT ${limit} OFFSET ${offset}`,
            args
        );
        // Also return total count untuk pagination UI (separate query, same filters minus LIMIT/OFFSET)
        const [[{ total }]] = await pool.execute(
            `SELECT COUNT(*) AS total
             FROM transfer_request r
             LEFT JOIN transfer_validations v ON r.id = v.task_id
             ${where}`,
            args
        );
        res.json({ rows, total: Number(total), limit, offset });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/pending-validations — filter: app
app.get('/api/pending-validations', requireAuth, async (req, res) => {
    const appFilter = (req.query.app || 'all').toLowerCase();
    const args = [];
    let where = "WHERE v.status = 'WAITING'";
    if (appFilter !== 'all' && APP_SOURCES.includes(appFilter)) {
        where += ' AND v.app_source = ?';
        args.push(appFilter);
    }
    try {
        const [rows] = await pool.execute(
            `SELECT v.*, r.amount AS original_amount, r.dest AS original_dest, r.bot_alias
             FROM transfer_validations v
             JOIN transfer_request r ON v.task_id = r.id
             ${where}
             ORDER BY v.created_at DESC`,
            args
        );
        res.json(rows);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/queue/:task_id — admin cancel task PENDING (belum di-pickup bot)
app.delete('/api/queue/:task_id', requireAuth, async (req, res) => {
    try {
        const task_id = req.params.task_id;
        const [rows] = await pool.execute(
            'SELECT status, app_source, bot_alias FROM transfer_request WHERE id = ?',
            [task_id]
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'task not found' });

        const cur = rows[0];
        if (cur.status !== 'PENDING') {
            return res.status(409).json({
                success: false,
                error: `Hanya task PENDING yang bisa di-cancel. Task ini status ${cur.status}.`
            });
        }

        await pool.execute(
            `UPDATE transfer_request SET status = 'FAILED', message = 'Cancelled by admin' WHERE id = ? AND status = 'PENDING'`,
            [task_id]
        );
        taskOwner.delete(task_id);
        io.emit('task_completed', {
            task_id,
            status: 'FAILED',
            app_source: cur.app_source,
            message: 'Cancelled by admin'
        });
        console.log(`[${cur.app_source}] [ADMIN CANCEL] Task ${task_id} by dashboard admin`);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /api/queue — pending + processing tasks
app.get('/api/queue', requireAuth, async (req, res) => {
    const appFilter = (req.query.app || 'all').toLowerCase();
    const args = [];
    let where = "WHERE status IN ('PENDING','PROCESSING')";
    if (appFilter !== 'all' && APP_SOURCES.includes(appFilter)) {
        where += ' AND app_source = ?';
        args.push(appFilter);
    }
    try {
        const [rows] = await pool.execute(
            `SELECT id, app_source, bot_alias, bank_type, dest, amount, status, created_at
             FROM transfer_request
             ${where}
             ORDER BY created_at ASC
             LIMIT 100`,
            args
        );
        res.json(rows);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/stats — stats untuk periode (default: today WIB).
// Optional query `date=YYYY-MM-DD` (WIB) untuk stats di tanggal lain.
// v4.6.0: WIB boundary via wibDayRangeUtc helper (bypass CURDATE() yang
// sensitive ke MySQL session TZ — fix rollover 07:00 WIB bug).
app.get('/api/stats', requireAuth, async (req, res) => {
    try {
        // Resolve period range (UTC datetimes)
        let range;
        if (req.query.date) {
            const r = wibDateToUtcRange(req.query.date);
            if (!r) return res.status(400).json({ error: 'invalid date param, expected YYYY-MM-DD' });
            range = r;
        } else {
            range = wibDayRangeUtc(0);  // today WIB
        }
        const whereRange = 'created_at >= ? AND created_at < ?';
        const rangeArgs = [range.start, range.end];

        const [totalRows] = await pool.execute(
            `SELECT COUNT(*) c FROM transfer_request WHERE ${whereRange}`,
            rangeArgs
        );
        const [sumRows] = await pool.execute(
            `SELECT COALESCE(SUM(amount),0) s FROM transfer_request WHERE ${whereRange} AND status='SUCCESS'`,
            rangeArgs
        );
        const [statusRows] = await pool.execute(
            `SELECT status, COUNT(*) c FROM transfer_request WHERE ${whereRange} GROUP BY status`,
            rangeArgs
        );
        const [avgRows] = await pool.execute(
            `SELECT AVG(TIMESTAMPDIFF(SECOND, created_at, updated_at)) avg_sec
             FROM transfer_request WHERE ${whereRange} AND status='SUCCESS'`,
            rangeArgs
        );

        const by_bank = {};
        for (const src of APP_SOURCES) {
            const [c] = await pool.execute(
                `SELECT COUNT(*) c FROM transfer_request WHERE ${whereRange} AND app_source=?`,
                [...rangeArgs, src]
            );
            const [s] = await pool.execute(
                `SELECT COALESCE(SUM(amount),0) s FROM transfer_request WHERE ${whereRange} AND app_source=? AND status='SUCCESS'`,
                [...rangeArgs, src]
            );
            const [ss] = await pool.execute(
                `SELECT status, COUNT(*) c FROM transfer_request WHERE ${whereRange} AND app_source=? GROUP BY status`,
                [...rangeArgs, src]
            );
            const succ = Number(ss.find(r => r.status === 'SUCCESS')?.c || 0);
            const fail = Number(ss.find(r => r.status === 'FAILED')?.c || 0);
            const total = succ + fail;
            by_bank[src] = {
                count: Number(c[0].c),
                sum: parseFloat(s[0].s),
                success_count: succ,
                failed_count: fail,
                success_rate: total > 0 ? +(succ / total).toFixed(4) : null
            };
        }

        const successCount = Number(statusRows.find(r => r.status === 'SUCCESS')?.c || 0);
        const failedCount = Number(statusRows.find(r => r.status === 'FAILED')?.c || 0);
        const totalDone = successCount + failedCount;

        // v4.8.0 A2.1-A2.4: callback metrics scoped by period
        const [cbCounts] = await pool.execute(
            `SELECT callback_status, COUNT(*) c
             FROM transfer_request
             WHERE ${whereRange} AND callback_url IS NOT NULL
             GROUP BY callback_status`,
            rangeArgs
        );
        const cbMap = { NONE: 0, PENDING: 0, DELIVERED: 0, DEAD: 0 };
        for (const row of cbCounts) cbMap[row.callback_status] = Number(row.c);
        const cbTerminal = cbMap.DELIVERED + cbMap.DEAD;
        const [cbLatency] = await pool.execute(
            `SELECT
               AVG(TIMESTAMPDIFF(SECOND, updated_at, callback_delivered_at)) avg_sec,
               MAX(TIMESTAMPDIFF(SECOND, updated_at, callback_delivered_at)) max_sec,
               COUNT(*) samples
             FROM transfer_request
             WHERE ${whereRange} AND callback_status = 'DELIVERED' AND callback_delivered_at IS NOT NULL`,
            rangeArgs
        );
        // Separate window: DEAD callback last 24h (independent dari period range, untuk sticky banner)
        const [cbDead24h] = await pool.execute(
            `SELECT COUNT(*) c
             FROM transfer_request
             WHERE callback_status = 'DEAD' AND callback_last_attempt_at > (NOW() - INTERVAL 24 HOUR)`
        );

        res.json({
            today_count: Number(totalRows[0].c),
            today_sum: parseFloat(sumRows[0].s),
            success_count: successCount,
            failed_count: failedCount,
            success_rate: totalDone > 0 ? +(successCount / totalDone).toFixed(4) : null,
            avg_processing_sec: avgRows[0].avg_sec ? Math.round(Number(avgRows[0].avg_sec)) : null,
            by_bank,
            callback: {
                pending: cbMap.PENDING,
                delivered: cbMap.DELIVERED,
                dead: cbMap.DEAD,
                none: cbMap.NONE,
                terminal: cbTerminal,
                delivery_rate: cbTerminal > 0 ? +(cbMap.DELIVERED / cbTerminal).toFixed(4) : null,
                avg_latency_sec: cbLatency[0].avg_sec ? Math.round(Number(cbLatency[0].avg_sec)) : null,
                max_latency_sec: cbLatency[0].max_sec ? Math.round(Number(cbLatency[0].max_sec)) : null,
                latency_samples: Number(cbLatency[0].samples || 0),
                dead_24h: Number(cbDead24h[0].c || 0)
            },
            range_wib: req.query.date || new Date(Date.now() + WIB_OFFSET_MS).toISOString().slice(0, 10),
            range_utc: { start: range.start, end: range.end }
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/bots — online bot list
app.get('/api/bots', requireAuth, (req, res) => {
    const appFilter = (req.query.app || 'all').toLowerCase();
    const bots = [];
    for (const [key, sock] of botSockets.entries()) {
        const idx = key.indexOf(':');
        const app_source = key.substring(0, idx);
        const alias = key.substring(idx + 1);
        if (appFilter !== 'all' && app_source !== appFilter) continue;
        bots.push({
            alias,
            app_source,
            device_id: sock.device_id || null,
            bot_id: sock.bot_id || null,
            connected_at: sock.connected_at || null,
            // Reflect actual state (hardcoded true would lie during 60s grace
            // window after disconnect — mirror hub would show "online" for cards
            // that are actually dead but still in registry).
            online: !sock.disconnected_at && sock.connected !== false
        });
    }
    bots.sort((a, b) => a.alias.localeCompare(b.alias));
    res.json(bots);
});

// Telegram Bot IPC — loopback + Bearer auth, mounted here to share app + pool.
// Injected: DB pool, control-socket emitter (for IPC round-trips), the
// rdpControlSockets Map (for the dynamic app_source resolver — `callClientapp`
// without explicit app_source auto-picks the active clientapp at a given RDP),
// and the botSockets Map (for the GET /api/tg/status aggregate).
const tgIpc = require('./telegram-bot-ipc');
tgIpc.setDb(pool);
tgIpc.setControlSocketMap(rdpControlSockets);
tgIpc.setBotSocketMap(botSockets);
tgIpc.setEmitter((app_source, rdp_hostname, event, payload) => {
    const key = `${app_source}:${rdp_hostname}`;
    const sock = rdpControlSockets.get(key);
    if (!sock || sock.disconnected_at) return false;
    try {
        sock.emit(event, payload);
        return true;
    } catch (_) {
        return false;
    }
});
app.use('/api/tg', tgIpc.router);

// ==========================================================
// Dashboard Remote Control (Phase 1 v4.6.0)
// ==========================================================
// Cookie-auth proxy ke in-process tgIpc.fanoutListAccounts + tgIpc.botControl.
// Dashboard admin = owner-scope — synthesize operator_chat_id = OWNER_CHAT_ID
// (dashboard login sudah authenticate multi-user via bcrypt; mapping ke owner
// scope via env). Reuse TG audit log path — entries tag `role: 'dashboard'`.
const DASHBOARD_AUDIT_ROLE = 'dashboard';

app.get('/api/dashboard/accounts', requireAuth, async (req, res) => {
    const operator_chat_id = process.env.OWNER_CHAT_ID;
    if (!operator_chat_id) {
        return res.status(503).json({ error: 'owner_chat_id_unset', detail: 'OWNER_CHAT_ID must be set in .env' });
    }
    try {
        const result = await tgIpc.fanoutListAccounts(operator_chat_id);
        return res.json({ ok: true, ...result });
    } catch (e) {
        console.error('[dashboard /accounts]', e.message);
        return res.status(500).json({ error: 'internal_error', detail: e.message });
    }
});

app.post('/api/dashboard/bot/:action', requireAuth, async (req, res) => {
    const action = req.params.action;
    if (action !== 'start' && action !== 'stop') {
        return res.status(400).json({ error: 'bad_action', detail: 'action must be start|stop' });
    }
    const operator_chat_id = process.env.OWNER_CHAT_ID;
    if (!operator_chat_id) {
        return res.status(503).json({ error: 'owner_chat_id_unset' });
    }
    const { alias, rdp_hostname } = req.body || {};
    try {
        const result = await tgIpc.botControl({
            alias,
            rdp_hostname,
            operator_chat_id,
            action,
            audit_role: DASHBOARD_AUDIT_ROLE,
        });
        return res.status(result.status).json(result.data);
    } catch (e) {
        console.error(`[dashboard /bot/${action}]`, e.message);
        return res.status(500).json({ error: 'internal_error', detail: e.message });
    }
});

// GET /api/mirror/devices — device registry untuk mirror-proxy hub.
// Dual auth: cookie isLoggedIn (browser) OR X-Admin-Key header
// (mirror-proxy machine-to-machine).
app.get('/api/mirror/devices', (req, res) => {
    const providedKey = req.headers['x-admin-key'];
    const cookieAuth = req.cookies.isLoggedIn === 'true';
    const keyAuth = ADMIN_API_KEY && providedKey && providedKey === ADMIN_API_KEY;
    if (!cookieAuth && !keyAuth) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    const appFilter = (req.query.app || 'all').toLowerCase();
    const devices = [];
    for (const [key, sock] of botSockets.entries()) {
        const idx = key.indexOf(':');
        const app_source = key.substring(0, idx);
        const alias = key.substring(idx + 1);
        if (appFilter !== 'all' && app_source !== appFilter) continue;
        // Filter out explicit mirror_enabled=false — clientapp toggle OFF di
        // dashboard card means akun tidak mau muncul di hub. Backward compat:
        // undefined/true → show.
        if (sock.mirror_enabled === false) continue;
        devices.push({
            alias,
            app_source,
            device_id: sock.device_id || null,
            rdp_ts_ip: sock.rdp_ts_ip || null,
            rdp_hostname: sock.rdp_hostname || null,
            passive_mirror: sock.passive_mirror === true,
            mirror_enabled: sock.mirror_enabled !== false, // explicit untuk observability
            connected_at: sock.connected_at || null,
            // Reflect actual online state: during 60s grace window the entry is
            // present tapi disconnected → online: false, mirror hub UI shows
            // card dgn status accurate.
            online: !sock.disconnected_at && sock.connected !== false
        });
    }
    devices.sort((a, b) => a.alias.localeCompare(b.alias));
    res.json(devices);
});

// ==========================================================
// AUTH + UI ROUTES
// ==========================================================
app.get(['/', '/dashboard', '/history'], requireAuth, (req, res) => res.send(getUnifiedHtmlUI()));

// v4.10.2 Fase Z2: Terminal Grid Page (D1 3×N tile per-bot) — replace Fase X panel bawah dashboard
app.get('/terminal', requireAuth, (req, res) => res.send(getTerminalGridUI()));

app.get('/login', (req, res) => res.send(getLoginUI()));

// ==========================================================
// TAILSCALE NODE REGISTER
// UX: admin login dashboard → menu "Tailscale Register" → paste auth-id → submit
// Backend: exec `sudo docker exec headscale headscale auth register --auth-id X --user kn-fleet`
// Auth: dashboard session cookie (requireAuth middleware)
// ==========================================================

const TAILSCALE_AUTH_ID_REGEX = /^hskey-authreq-[a-zA-Z0-9_-]+$/;
const HEADSCALE_USER = 'kn-fleet';
const AUTO_ACCEPT_MAX_DURATION_MS = 60 * 60 * 1000; // 1 hour

// Auto-accept state (in-memory, reset on backend restart).
const autoAcceptState = {
    enabled: false,
    expires_at: null,   // ms epoch
    disable_timer: null // setTimeout handle
};

// Dedup auth-ids sudah di-handle dalam session ini (prevent race between manual + watcher)
const processedAuthIds = new Set();

// Helper: register auth-id via headscale CLI
function registerAuthId(authId, source, callback) {
    execFile('sudo', [
        '-n', 'docker', 'exec', 'headscale',
        'headscale', 'auth', 'register',
        '--auth-id', authId,
        '--user', HEADSCALE_USER
    ], { timeout: 10000 }, (err, stdout, stderr) => {
        const output = ((stdout || '') + (stderr || '')).trim();
        if (err) {
            console.error(`❌ [tailscale-register:${source}] FAILED auth-id=${authId}:`, output || err.message);
            callback({ success: false, error: output || err.message, auth_id: authId });
        } else {
            console.log(`✅ [tailscale-register:${source}] SUKSES: ${output}`);
            callback({ success: true, message: output, auth_id: authId });
        }
    });
}

// v2.1.0 F1 — Headscale nodes list endpoint (admin-key auth, 30s in-memory cache).
// Dipanggil oleh engine-banking proxy /api/tailscale/devices untuk Device Picker
// di PairWizard. Zero cookie session (shared secret pattern per auto_transfer:414).
const _tsNodesCache = { data: null, at: 0 }
const TS_NODES_CACHE_MS = 30_000
app.get('/api/tailscale/nodes', requireAdminKey, (req, res) => {
    const now = Date.now()
    if (_tsNodesCache.data && (now - _tsNodesCache.at) < TS_NODES_CACHE_MS) {
        return res.json({ cached: true, age_ms: now - _tsNodesCache.at, nodes: _tsNodesCache.data })
    }
    execFile('sudo', [
        '-n', 'docker', 'exec', 'headscale',
        'headscale', 'nodes', 'list', '-o', 'json',
        '--user', HEADSCALE_USER
    ], { timeout: 15000 }, (err, stdout, stderr) => {
        if (err) {
            console.error(`❌ [tailscale:nodes] CLI failed:`, (stderr || err.message).slice(0, 200))
            return res.status(500).json({ error: 'headscale CLI failed', detail: (stderr || err.message).slice(0, 200) })
        }
        let raw
        try { raw = JSON.parse(stdout) }
        catch (parseErr) { return res.status(500).json({ error: 'parse_error', detail: parseErr.message }) }
        // Normalize ke contract minimal untuk picker: id, hostname, given_name, ipv4, online, last_seen, user
        const nodes = (raw || []).map((n) => ({
            id: n.id,
            hostname: n.name,
            given_name: n.given_name,
            ipv4: (n.ip_addresses || []).find((ip) => !ip.includes(':')) || (n.ip_addresses || [])[0] || null,
            online: n.online === true,
            last_seen: n.last_seen,
            user: n.user?.name || null
        }))
        _tsNodesCache.data = nodes
        _tsNodesCache.at = now
        res.json({ cached: false, nodes })
    })
})

app.get('/tailscale/register', requireAuth, (req, res) => res.send(getTailscaleRegisterUI()));

app.post('/tailscale/register', requireAuth, (req, res) => {
    const authId = (req.body?.auth_id || '').trim();
    if (!TAILSCALE_AUTH_ID_REGEX.test(authId)) {
        return res.status(400).json({
            success: false,
            error: 'Invalid auth-id format. Harus dimulai dgn "hskey-authreq-" diikuti [A-Za-z0-9_-].'
        });
    }
    registerAuthId(authId, 'manual', (result) => {
        processedAuthIds.add(authId);
        // Emit ke dashboard biar pending card auto-dismiss
        io.emit('tailscale:register_completed', { auth_id: authId, success: result.success });
        res.status(result.success ? 200 : 500).json(result);
    });
});

// Auto-accept toggle API
app.get('/api/tailscale/auto-accept/status', requireAuth, (req, res) => {
    const now = Date.now();
    const remaining = (autoAcceptState.enabled && autoAcceptState.expires_at)
        ? Math.max(0, autoAcceptState.expires_at - now)
        : 0;
    res.json({
        enabled: autoAcceptState.enabled,
        expires_at: autoAcceptState.expires_at,
        remaining_ms: remaining,
        max_duration_ms: AUTO_ACCEPT_MAX_DURATION_MS
    });
});

app.post('/api/tailscale/auto-accept/enable', requireAuth, (req, res) => {
    if (autoAcceptState.disable_timer) clearTimeout(autoAcceptState.disable_timer);
    autoAcceptState.enabled = true;
    autoAcceptState.expires_at = Date.now() + AUTO_ACCEPT_MAX_DURATION_MS;
    autoAcceptState.disable_timer = setTimeout(() => {
        autoAcceptState.enabled = false;
        autoAcceptState.expires_at = null;
        autoAcceptState.disable_timer = null;
        console.log('⏱️ [tailscale-auto-accept] Auto-disabled after 1h');
        io.emit('tailscale:auto_accept_state', { enabled: false, expires_at: null, remaining_ms: 0 });
    }, AUTO_ACCEPT_MAX_DURATION_MS);
    console.log(`✅ [tailscale-auto-accept] ENABLED — expires ${new Date(autoAcceptState.expires_at).toISOString()}`);
    io.emit('tailscale:auto_accept_state', {
        enabled: true,
        expires_at: autoAcceptState.expires_at,
        remaining_ms: AUTO_ACCEPT_MAX_DURATION_MS
    });
    res.json({ success: true, expires_at: autoAcceptState.expires_at, remaining_ms: AUTO_ACCEPT_MAX_DURATION_MS });
});

app.post('/api/tailscale/auto-accept/disable', requireAuth, (req, res) => {
    if (autoAcceptState.disable_timer) clearTimeout(autoAcceptState.disable_timer);
    autoAcceptState.enabled = false;
    autoAcceptState.expires_at = null;
    autoAcceptState.disable_timer = null;
    console.log('🚫 [tailscale-auto-accept] DISABLED manually');
    io.emit('tailscale:auto_accept_state', { enabled: false, expires_at: null, remaining_ms: 0 });
    res.json({ success: true });
});

// ==========================================================
// Auto-approve toggle API (global, DB-backed).
// Pattern mirrors tailscale auto-accept above — in-memory flag + broadcast,
// but persisted in `app_config` so flag survives PM2 restart.
// ==========================================================
app.get('/api/auto-approve/status', requireAuth, (req, res) => {
    res.json({ enabled: autoApprovalEnabled });
});

app.post('/api/auto-approve/enable', requireAuth, async (req, res) => {
    try {
        await pool.query(
            "UPDATE app_config SET value='true' WHERE `key`='auto_approve_enabled'"
        );
        autoApprovalEnabled = true;
        console.log('✅ [auto-approve] ENABLED by admin');
        io.emit('auto_approve:state', { enabled: true });
        res.json({ success: true, enabled: true });
    } catch (err) {
        console.error('[auto-approve-enable] db error:', err);
        res.status(500).json({ success: false, msg: 'DB error' });
    }
});

app.post('/api/auto-approve/disable', requireAuth, async (req, res) => {
    try {
        await pool.query(
            "UPDATE app_config SET value='false' WHERE `key`='auto_approve_enabled'"
        );
        autoApprovalEnabled = false;
        console.log('🚫 [auto-approve] DISABLED by admin');
        io.emit('auto_approve:state', { enabled: false });
        res.json({ success: true, enabled: false });
    } catch (err) {
        console.error('[auto-approve-disable] db error:', err);
        res.status(500).json({ success: false, msg: 'DB error' });
    }
});

// Log watcher — tail Headscale docker log, extract new auth-ids.
const AUTH_ID_LOG_REGEX = /starting node registration using auth id: (hskey-authreq-[a-zA-Z0-9_-]+)/;
let headscaleLogWatcher = null;
let logWatcherBuffer = '';

function startHeadscaleLogWatcher() {
    console.log('👀 [tailscale-watcher] Starting Headscale log watcher...');
    headscaleLogWatcher = spawn('sudo', ['-n', 'docker', 'logs', '-f', '--tail=0', 'headscale']);

    const processData = (data) => {
        logWatcherBuffer += data.toString();
        const lines = logWatcherBuffer.split('\n');
        logWatcherBuffer = lines.pop() || ''; // Keep incomplete last line for next chunk
        for (const line of lines) {
            const match = line.match(AUTH_ID_LOG_REGEX);
            if (!match) continue;
            const authId = match[1];
            if (processedAuthIds.has(authId)) continue;
            processedAuthIds.add(authId);
            handleNewAuthId(authId);
        }
    };

    headscaleLogWatcher.stdout.on('data', processData);
    headscaleLogWatcher.stderr.on('data', processData);

    headscaleLogWatcher.on('close', (code) => {
        console.error(`⚠️ [tailscale-watcher] exited (code=${code}), restart in 5s`);
        headscaleLogWatcher = null;
        setTimeout(startHeadscaleLogWatcher, 5000);
    });

    headscaleLogWatcher.on('error', (err) => {
        console.error(`⚠️ [tailscale-watcher] error:`, err.message);
    });
}

function handleNewAuthId(authId) {
    if (autoAcceptState.enabled) {
        // Auto-register
        console.log(`🔔 [tailscale-watcher] Auto-accepting ${authId}`);
        registerAuthId(authId, 'auto', (result) => {
            io.emit('tailscale:auto_register', {
                auth_id: authId,
                success: result.success,
                message: result.message || result.error,
                timestamp: new Date().toISOString()
            });
        });
    } else {
        // Broadcast pending
        console.log(`🔔 [tailscale-watcher] Pending register (auto-accept OFF): ${authId}`);
        io.emit('tailscale:register_pending', {
            auth_id: authId,
            timestamp: new Date().toISOString()
        });
    }
}

// Start watcher after server listen (async)
setTimeout(startHeadscaleLogWatcher, 2000);

// Multi-user dashboard auth — DB lookup + bcrypt.compare. Env
// DASHBOARD_USER/DASHBOARD_PASS tidak lagi di-consume (di-seed ke DB via
// scripts/add-user.js). Table dashboard_users dengan password_hash bcrypt
// cost 10 + soft delete (disabled=1). Timing-attack-resistant via dummy
// bcrypt.compare untuk user tidak exist.
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ success: false, msg: 'Username dan password wajib' });
    }
    try {
        const conn = await pool.getConnection();
        try {
            const [rows] = await conn.execute(
                'SELECT id, password_hash FROM dashboard_users WHERE username = ? AND disabled = 0 LIMIT 1',
                [username]
            );
            if (rows.length === 0) {
                // Dummy bcrypt.compare untuk constant-time response (anti user enumeration)
                await bcrypt.compare(password, '$2b$10$DUMMYDUMMYDUMMYDUMMYDuxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
                return res.status(401).json({ success: false, msg: 'Username atau Password salah' });
            }
            const ok = await bcrypt.compare(password, rows[0].password_hash);
            if (!ok) {
                return res.status(401).json({ success: false, msg: 'Username atau Password salah' });
            }
            // Update last_login_at (fire-and-forget — tidak block response)
            conn.execute('UPDATE dashboard_users SET last_login_at = NOW() WHERE id = ?', [rows[0].id])
                .catch((e) => console.error('[login] last_login_at update failed:', e.message));
            res.cookie('isLoggedIn', 'true', { maxAge: 4 * 60 * 60 * 1000, httpOnly: true });
            return res.json({ success: true });
        } finally {
            conn.release();
        }
    } catch (err) {
        console.error('[login] DB error:', err.message);
        return res.status(500).json({ success: false, msg: 'Server error' });
    }
});

app.get('/logout', (req, res) => {
    res.clearCookie('isLoggedIn');
    res.redirect('/login');
});

// ==========================================================
// SOCKET.IO — BOT NAMESPACES (/brimo, /mybca, /seabank — auto dari APP_SOURCES)
// ==========================================================
function setupBotNamespace(app_source) {
    const ns = io.of(`/${app_source}`);
    ns.on('connection', (socket) => {
        console.log(`🔌 [${app_source}] Socket connected: ${socket.id}`);
        socket.app_source = app_source;

        socket.on('bot:register', async (payload) => {
            // Optional fields from clientapp payload:
            //   - rdp_ts_ip + rdp_hostname: mirror hub registry coordinates
            //   - passive_mirror: clientapp registered for mirror-only listing
            //     (bot engine not running). Dispatcher skip emit ke socket ini.
            //   - mirror_enabled: per-akun toggle di dashboard card. Backward
            //     compat: payload tanpa field → treat as enabled.
            const { bot_id, alias, device_id, rdp_ts_ip, rdp_hostname, passive_mirror, mirror_enabled } = payload || {};
            if (!alias) return console.log(`❌ [${app_source}] bot:register missing alias`);
            if (!bot_id) return console.log(`⚠️ [${app_source}] bot:register without bot_id`);

            // Revoked RDP gate — reject register + disconnect. Pairs with
            // POST /api/tg/rdp/revoke_kick (owner /revoke_rdp flow). Fail-open
            // on DB error to preserve availability (log + continue).
            if (rdp_hostname) {
                try {
                    const [revRows] = await pool.execute(
                        'SELECT status FROM rdp_registry WHERE rdp_hostname = ? LIMIT 1',
                        [rdp_hostname]
                    );
                    if (revRows[0]?.status === 'revoked') {
                        console.log(`🚫 [${app_source}] bot:register rejected — RDP '${rdp_hostname}' is revoked`);
                        try { socket.emit('rdp:revoked', { rdp_hostname }); } catch (_) {}
                        socket.disconnect(true);
                        return;
                    }
                } catch (e) {
                    console.error(`[${app_source}] bot:register revoke-check error (fail-open):`, e.message);
                }
            }

            const key = `${app_source}:${alias}`;
            // Force-disconnect old socket (defense against legacy client with
            // 1-global-socket + multi-register pattern). Prevents orphan entries
            // when a new socket register with same alias while old one still linger.
            const existingSocket = botSockets.get(key);
            if (existingSocket && existingSocket.id !== socket.id) {
                try {
                    existingSocket.disconnect(true);
                    console.log(`🚪 [${app_source}] Force-disconnected old socket ${existingSocket.id} for ${alias} (replaced by ${socket.id})`);
                } catch (_) { /* already dead */ }
            }
            const isReRegister = botSockets.has(key);

            socket.bot_id = bot_id;
            socket.device_id = device_id;
            socket.alias = alias;
            // Mirror hub coordinates — store RDP Tailscale IP + hostname.
            socket.rdp_ts_ip = rdp_ts_ip || null;
            socket.rdp_hostname = rdp_hostname || null;
            // Passive mirror flag — dispatcher skip emit ke socket ini.
            socket.passive_mirror = passive_mirror === true;
            // mirror_enabled flag — controls /api/mirror/devices visibility.
            // Backward compat: undefined → treat as enabled (allows older bots
            // to keep working). Current clientapp bots always send explicit boolean.
            socket.mirror_enabled = (mirror_enabled === undefined) ? true : (mirror_enabled !== false);
            socket.connected_at = new Date().toISOString();
            // Fresh register = clear pending-removal state. Kalau socket reconnect
            // sebelum 60s grace expire, wipe timestamp supaya tidak auto-pruned
            // by next tick. emitToBot guard akan allow emit lagi.
            socket.disconnected_at = null;

            // Auto-register RDP ke rdp_registry (TG Bot Model C Auto-Sync + Same-IP Relax).
            // State machine (race-safe INSERT ON DUPLICATE KEY):
            // - First-time hostname: INSERT pending (owner approve via Telegram /approve-rdp)
            // - Pending + sameIp (was bound before): auto-approve (Same-IP Relax)
            // - Approved + sameIp: no change (just update last_ts_ip)
            // - Approved + diff IP: SECURITY — downgrade to pending (prevent hostname spoofing)
            // - Revoked: stays revoked (owner security decision, requires manual re-approve)
            // Idempotent, non-blocking — error di sini tidak kill bot:register flow.
            if (rdp_hostname) {
                try {
                    const [existing] = await pool.execute(
                        'SELECT status, bound_ts_ip FROM rdp_registry WHERE rdp_hostname = ? LIMIT 1',
                        [rdp_hostname]
                    );
                    if (existing.length === 0) {
                        // F6 race-safe: INSERT ON DUPLICATE KEY — concurrent bot:register with same new hostname won't ER_DUP_ENTRY
                        await pool.execute(
                            `INSERT INTO rdp_registry (rdp_hostname, last_ts_ip, status) VALUES (?, ?, 'pending')
                             ON DUPLICATE KEY UPDATE last_ts_ip = VALUES(last_ts_ip)`,
                            [rdp_hostname, rdp_ts_ip]
                        );
                        console.log(`[TG] 🆕 New RDP registered pending: ${rdp_hostname} (${rdp_ts_ip})`);
                    } else {
                        const row = existing[0];
                        const sameIp = row.bound_ts_ip && rdp_ts_ip && row.bound_ts_ip === rdp_ts_ip;

                        if (row.status === 'pending' && sameIp) {
                            // Same-IP Relax: previously bound, reconnect pending → auto-approve
                            await pool.execute(
                                `UPDATE rdp_registry SET status = 'approved', approved_by = 'auto-same-ip-relax', approved_at = NOW(), last_ts_ip = ? WHERE rdp_hostname = ?`,
                                [rdp_ts_ip, rdp_hostname]
                            );
                            console.log(`[TG] 🔁 RDP auto-approved via Same-IP Relax: ${rdp_hostname}`);
                        } else if (row.status === 'approved' && row.bound_ts_ip && rdp_ts_ip && !sameIp) {
                            // Security: approved RDP connecting from different IP
                            // = possible hostname spoofing. Downgrade to pending,
                            // require owner re-approve.
                            await pool.execute(
                                `UPDATE rdp_registry SET status = 'pending', last_ts_ip = ? WHERE rdp_hostname = ?`,
                                [rdp_ts_ip, rdp_hostname]
                            );
                            console.warn(`[TG] ⚠️ RDP IP changed, security downgrade: ${rdp_hostname} (bound ${row.bound_ts_ip} → now ${rdp_ts_ip})`);
                        } else if (row.status === 'approved' && !row.bound_ts_ip && rdp_ts_ip) {
                            // Owner-first approve backfill bound_ts_ip.
                            // If owner approves RDP via /approve_rdp BEFORE any
                            // account paired, bound_ts_ip stays NULL (rdp:control_register
                            // payload only carries rdp_hostname, not rdp_ts_ip).
                            // First bot:register post-approve carries rdp_ts_ip in
                            // handshake payload → backfill here so /list_rdp shows
                            // IP + Same-IP Relax engages on future reconnects +
                            // security downgrade works on IP change.
                            await pool.execute(
                                `UPDATE rdp_registry SET bound_ts_ip = ?, last_ts_ip = ? WHERE rdp_hostname = ?`,
                                [rdp_ts_ip, rdp_ts_ip, rdp_hostname]
                            );
                            console.log(`[TG] 🔗 RDP owner-first backfill bound_ts_ip: ${rdp_hostname} = ${rdp_ts_ip}`);
                        } else {
                            // Status approved+sameIp OR revoked (stays revoked) OR pending without bound_ts_ip
                            // Just update last_ts_ip (last_seen_at auto via ON UPDATE CURRENT_TIMESTAMP)
                            await pool.execute(
                                'UPDATE rdp_registry SET last_ts_ip = ? WHERE rdp_hostname = ?',
                                [rdp_ts_ip, rdp_hostname]
                            );
                        }
                    }
                } catch (e) {
                    // Table missing (migration not applied) atau other DB error — log + continue.
                    // Bot engine functionality tidak dipengaruhi.
                    if (e.code === 'ER_NO_SUCH_TABLE') {
                        console.warn(`[TG] rdp_registry table missing — skip (run migration)`);
                    } else {
                        console.error(`[TG] rdp_registry upsert error:`, e.message);
                    }
                }
            }

            botSockets.set(key, socket);

            const regLabel = socket.passive_mirror ? 'PASSIVE MIRROR REGISTERED' : (isReRegister ? 'BOT RE-REGISTERED' : 'BOT REGISTERED');
            console.log(`${socket.passive_mirror ? '📺' : (isReRegister ? '🔁' : '🤖')} [${app_source}] ${regLabel}: ${bot_id} ${alias} (${device_id || '-'})`);
            io.emit('bot:status', { alias, app_source, device_id, online: true, connected_at: socket.connected_at, passive_mirror: socket.passive_mirror });

            // Backlog dispatch via serial dispatcher (replaces earlier for-loop
            // burst). On bot reconnect, clear any stale dispatcher state + pull
            // SINGLE next PENDING. Chain continues on each ACK
            // (freeDispatcherAndPullNext in task:ack handler).
            // SKIP backlog dispatch untuk passive_mirror — tidak ada bot engine
            // utk consume task.
            if (socket.passive_mirror) {
                // mirror-only register, abaikan dispatcher sepenuhnya
                return;
            }
            try {
                clearDispatcherState(app_source, alias); // fresh slate on bot:register
                const [countRows] = await pool.execute(
                    `SELECT COUNT(*) as cnt FROM transfer_request
                     WHERE app_source = ? AND bot_alias = ? AND status = 'PENDING'`,
                    [app_source, alias]
                );
                const pendingCount = countRows[0].cnt;
                if (pendingCount > 0) {
                    console.log(`[${app_source}] [BACKLOG] ${alias} has ${pendingCount} PENDING — serial dispatch starting`);
                    const firstTaskId = await pullAndDispatchNext(app_source, alias);
                    if (firstTaskId) {
                        console.log(`[${app_source}] [BACKLOG] first task ${firstTaskId} dispatched; remaining ${pendingCount - 1} will chain via ACK`);
                    }
                }
            } catch (e) {
                console.error(`[${app_source}] Backlog dispatch error:`, e.message);
            }
        });

        socket.on('task:ack', async ({ task_id }) => {
            try {
                // Capture affectedRows to gate dispatcher free — prevents
                // bogus/spoofed ACK from freeing dispatcher that was legitimately
                // busy with other task → re-emit chain gets confused.
                const [result] = await pool.execute(
                    `UPDATE transfer_request
                     SET status = 'PROCESSING', updated_at = NOW()
                     WHERE id = ? AND status = 'PENDING' AND bot_alias = ? AND app_source = ?`,
                    [task_id, socket.alias, app_source]
                );
                if (result.affectedRows === 0) {
                    console.warn(`[${app_source}] [ACK IGNORED] task ${task_id} from ${socket.alias} — no matching PENDING row (spoofed/stale ACK?)`);
                    return;
                }
                console.log(`[${app_source}] [ACK] ${socket.alias} accepted task ${task_id} (at dequeue)`);
                io.emit('task_ack', { task_id, app_source, alias: socket.alias });
                // Free dispatcher slot + pull next PENDING for this alias
                // (gated by affectedRows check above).
                await freeDispatcherAndPullNext(app_source, socket.alias);
            } catch (e) {
                console.error(`[${app_source}] [ACK ERROR] ${task_id}`, e.message);
            }
        });

        // v4.9.3+S1 Log Relay — terima bot:log dari clientapp, scrub, buffer, fan-out.
        // Additive event (zero touch existing contracts per §10 R7 D-07 additive-only).
        // Rate-limit per-socket via canAcceptLogLine(); scrub via scrubLogLine() 2nd
        // layer defense (clientapp also scrubs); ring buffer per mirror via
        // appendToLogBuffer(). Mirror-proxy subscribe sebagai socket.io-client ke
        // io.emit('log:fanout', ...) untuk tampil per-cell log overlay di grid view.
        socket.on('bot:log', (payload) => {
            try {
                // v4.10.1 fix: fallback ke payload.alias — control-plane socket (_controlSocket
                // di clientapp register via 'rdp:control_register', bukan 'bot:register') tidak
                // punya socket.alias. Producer kirim alias di payload-level (main.js forwardLogToAdmin).
                // Pre-fix guard `!socket.alias return` silent-drop semua bot:log dari control-plane.
                const effectiveAlias = socket.alias || (payload && payload.alias);
                if (!effectiveAlias) return;
                if (!canAcceptLogLine(socket.id)) return; // silent drop per rate-limit
                const { bot_id, device_id, rdp_hostname, ts, level, msg } = payload || {};
                if (typeof msg !== 'string' || !msg) return;
                const scrubbed = scrubLogLine(msg);
                const key = `${app_source}:${effectiveAlias}`;
                const line = {
                    ts: ts || new Date().toISOString(),
                    app_source,
                    alias: effectiveAlias,
                    bot_id: bot_id || socket.bot_id || null,
                    device_id: device_id || socket.device_id || null,
                    rdp_hostname: rdp_hostname || socket.rdp_hostname || null,
                    level: level || 'info',
                    msg: scrubbed,
                };
                appendToLogBuffer(key, line);
                io.emit('log:fanout', line);
            } catch (e) {
                console.error(`[${app_source}] [bot:log] error:`, e.message);
            }
        });

        socket.on('bot:unregister', ({ bot_id }) => {
            if (!bot_id || !socket.alias) return;
            const key = `${app_source}:${socket.alias}`;
            // Guard — hanya delete kalau socket ini masih socket aktif untuk key.
            // Prevents accidental delete of newer socket in a force-disconnect
            // (legacy client with multi-register pattern can trigger unregister
            // dari socket yang sudah di-superseded).
            const current = botSockets.get(key);
            if (current && current.id !== socket.id) {
                console.log(`[${app_source}] unregister from superseded socket ${socket.id} (${socket.alias}) — skip`);
                return;
            }
            // Clear dispatcher state so new tasks for this alias don't silent-block
            // waiting for 60s ACK timeout to recover from stale lock.
            clearDispatcherState(app_source, socket.alias);
            botSockets.delete(key);
            console.log(`👋 [${app_source}] BOT UNREGISTERED: ${bot_id} ${socket.alias}`);
            io.emit('bot:status', { alias: socket.alias, app_source, online: false });
        });

        // Control-plane socket registration from clientapp main.js.
        // Distinct from bot:register — no engine semantics, no bot socket wiring.
        // Just stashes socket for tg:account_* round-trips, and auto-upserts
        // pending row to rdp_registry (enables owner-first workflow:
        // /approve_rdp BEFORE pairing any accounts). No-op if RDP already in
        // registry (preserves status via ON DUPLICATE KEY). Mirrors bot:register
        // upsert pattern tanpa rdp_ts_ip (control socket payload hanya carries
        // rdp_hostname).
        socket.on('rdp:control_register', async (payload) => {
            const { rdp_hostname } = payload || {};
            if (!rdp_hostname) {
                console.log(`❌ [${app_source}] rdp:control_register missing rdp_hostname`);
                socket.emit('rdp:control_registered', { ok: false, error: 'missing_rdp_hostname' });
                return;
            }

            // Revoked RDP gate — reject control register + disconnect. Pairs with
            // POST /api/tg/rdp/revoke_kick (owner /revoke_rdp flow). Fail-open on
            // DB error to preserve availability (log + continue).
            try {
                const [revRows] = await pool.execute(
                    'SELECT status FROM rdp_registry WHERE rdp_hostname = ? LIMIT 1',
                    [rdp_hostname]
                );
                if (revRows[0]?.status === 'revoked') {
                    console.log(`🚫 [${app_source}] rdp:control_register rejected — RDP '${rdp_hostname}' is revoked`);
                    socket.emit('rdp:control_registered', { ok: false, error: 'rdp_revoked' });
                    socket.disconnect(true);
                    return;
                }
            } catch (e) {
                console.error(`[${app_source}] rdp:control_register revoke-check error (fail-open):`, e.message);
            }

            const key = `${app_source}:${rdp_hostname}`;
            const existing = rdpControlSockets.get(key);
            if (existing && existing.id !== socket.id) {
                try {
                    existing.disconnect(true);
                    console.log(`🚪 [${app_source}] Force-disconnected old control socket ${existing.id} for ${rdp_hostname}`);
                } catch (_) { /* already dead */ }
            }
            socket.is_control_plane = true;
            socket.control_rdp_hostname = rdp_hostname;
            rdpControlSockets.set(key, socket);
            console.log(`🎛️ [${app_source}] CONTROL-PLANE REGISTERED: ${rdp_hostname} (socket ${socket.id})`);

            // Upsert pending row (idempotent) — see comment block above.
            try {
                await pool.execute(
                    `INSERT INTO rdp_registry (rdp_hostname, status) VALUES (?, 'pending')
                     ON DUPLICATE KEY UPDATE rdp_hostname = rdp_hostname`,
                    [rdp_hostname]
                );
                console.log(`[TG] 🆕 Control-plane upsert rdp_registry: ${rdp_hostname} (pending if new, unchanged if existing)`);
            } catch (e) {
                if (e.code === 'ER_NO_SUCH_TABLE') {
                    console.warn(`[TG] rdp_registry table missing — skip (run migration)`);
                } else {
                    console.error(`[TG] rdp:control_register upsert error:`, e.message);
                }
            }

            socket.emit('rdp:control_registered', { ok: true, rdp_hostname });
        });

        // ack dispatch for round-trip from telegram-bot-ipc.js /account/*.
        // Clientapp emits this after executing DB CRUD + adb pair with request_id echoed back.
        socket.on('tg:account_ack', (payload) => {
            try { tgIpc.resolveAck(payload); }
            catch (e) { console.error('[tg-ctrl] resolveAck threw:', e.message); }
        });

        // ack dispatch for /api/tg/account/devices (device list query from
        // /edit device_id picker). Uses the same request_id → pending-map resolver.
        socket.on('tg:devices_ack', (payload) => {
            try { tgIpc.resolveAck(payload); }
            catch (e) { console.error('[tg-ctrl] devices_ack resolveAck threw:', e.message); }
        });

        // ack dispatch for fan-out alias lookup (/account/alias_lookup + /edit
        // + /delete + /bot/start + /bot/stop when rdp_hostname omitted).
        socket.on('tg:alias_lookup_ack', (payload) => {
            try { tgIpc.resolveAck(payload); }
            catch (e) { console.error('[tg-ctrl] alias_lookup_ack resolveAck threw:', e.message); }
        });

        // ack dispatch for /bot/start + /bot/stop runtime control.
        socket.on('tg:bot_control_ack', (payload) => {
            try { tgIpc.resolveAck(payload); }
            catch (e) { console.error('[tg-ctrl] bot_control_ack resolveAck threw:', e.message); }
        });

        // ack dispatch for /list_accounts fan-out.
        socket.on('tg:list_accounts_ack', (payload) => {
            try { tgIpc.resolveAck(payload); }
            catch (e) { console.error('[tg-ctrl] list_accounts_ack resolveAck threw:', e.message); }
        });

        socket.on('disconnect', async (reason) => {
            // v4.9.3+S1 Log Relay — cleanup rate-limit bucket (prevent memory leak)
            logRateBuckets.delete(socket.id);
            // Control-plane socket cleanup. Runs first — control sockets don't
            // have bot_id so the bot cleanup path below short-circuits for them.
            if (socket.is_control_plane && socket.control_rdp_hostname) {
                const ctrlKey = `${app_source}:${socket.control_rdp_hostname}`;
                const current = rdpControlSockets.get(ctrlKey);
                if (current && current.id === socket.id) {
                    rdpControlSockets.delete(ctrlKey);
                    console.log(`🎛️ [${app_source}] CONTROL-PLANE DISCONNECTED: ${socket.control_rdp_hostname} | ${reason}`);
                }
            }

            if (!socket.bot_id) return;
            const key = `${app_source}:${socket.alias}`;
            const alias = socket.alias;
            // Same guard — skip kalau socket sudah di-supersede.
            const current = botSockets.get(key);
            if (current && current.id !== socket.id) {
                console.log(`[${app_source}] disconnect superseded socket ${socket.id} (${alias}) — skip cleanup`);
                return;
            }
            // Clear dispatcher state. Prevents 60s window where POST /transfer
            // same alias sees busy dispatcher + silent PENDING queue.
            clearDispatcherState(app_source, alias);
            // DELAY delete — set disconnected_at timestamp. Prune tick (60s
            // interval) akan hapus entry setelah grace > 60000ms. Card tetap
            // muncul di mirror hub selama grace period, kemudian auto-remove.
            // bot:unregister handler tetap IMMEDIATE delete — user intent eksplisit.
            // emitToBot guard disconnected_at — task tidak di-emit ke dead socket.
            socket.disconnected_at = Date.now();
            console.log(`🟡 [${app_source}] BOT DISCONNECTED: ${socket.bot_id} ${alias} | ${reason} (card kept 60s grace)`);
            io.emit('bot:status', { alias, app_source, online: false });

            // Fail PROCESSING task milik bot ini
            for (const [taskId, owner] of taskOwner.entries()) {
                if (owner.app === app_source && owner.alias === alias) {
                    try {
                        await pool.execute(
                            `UPDATE transfer_request SET status = 'FAILED', message = 'Bot disconnected'
                             WHERE id = ? AND status = 'PROCESSING'`,
                            [taskId]
                        );
                    } catch (_) {}
                    taskOwner.delete(taskId);
                }
            }
        });
    });
}

for (const src of APP_SOURCES) setupBotNamespace(src);

// Default namespace — dashboard clients only
io.on('connection', (socket) => {
    console.log(`🖥️ Dashboard client connected: ${socket.id}`);
    socket.on('disconnect', () => {
        console.log(`🖥️ Dashboard client disconnected: ${socket.id}`);
    });
});

// ==========================================================
// AUTO-CLEANUP INTERVAL
// ==========================================================
setInterval(async () => {
    try {
        // 1. PROCESSING > threshold → auto-fail (bot crash / hang)
        const staleSec = Math.round(PROCESSING_STALE_MS / 1000);
        const [processingStale] = await pool.execute(
            `SELECT id, app_source FROM transfer_request
             WHERE status = 'PROCESSING' AND updated_at < (NOW() - INTERVAL ${staleSec} SECOND)`
        );
        if (processingStale.length) {
            const placeholders = processingStale.map(() => '?').join(',');
            await pool.execute(
                `UPDATE transfer_request SET status = 'FAILED', message = 'Auto-reset by system -> PROCESSING > ${staleSec}s'
                 WHERE id IN (${placeholders})`,
                processingStale.map(r => r.id)
            );
            for (const r of processingStale) {
                taskOwner.delete(r.id);
                io.emit('task_completed', { task_id: r.id, status: 'FAILED', app_source: r.app_source });
            }
            console.log(`♻️ [CLEANUP] Reset ${processingStale.length} stale PROCESSING task(s)`);
        }

        // 2. PENDING > threshold (default 10 min) → auto-cancel (antisipasi tumpukan queue)
        const pendingSec = Math.round(PENDING_STALE_MS / 1000);
        const pendingMin = Math.round(pendingSec / 60);
        const [pendingStale] = await pool.execute(
            `SELECT id, app_source FROM transfer_request
             WHERE status = 'PENDING' AND created_at < (NOW() - INTERVAL ${pendingSec} SECOND)`
        );
        if (pendingStale.length) {
            const placeholders = pendingStale.map(() => '?').join(',');
            await pool.execute(
                `UPDATE transfer_request SET status = 'FAILED', message = 'Auto-cancelled: PENDING > ${pendingMin} min'
                 WHERE id IN (${placeholders})`,
                pendingStale.map(r => r.id)
            );
            for (const r of pendingStale) {
                taskOwner.delete(r.id);
                io.emit('task_completed', { task_id: r.id, status: 'FAILED', app_source: r.app_source });
            }
            console.log(`♻️ [CLEANUP] Auto-cancelled ${pendingStale.length} stale PENDING task(s) (>${pendingMin} min)`);
        }

        // 3. Prune stale botSockets entries (socket disconnected tapi masih di
        // Map). Dual-condition:
        //   1. silentDrop (!sock.connected): socket.io heartbeat detected drop
        //      tapi disconnect handler tidak fire (legacy clients, orphan dari
        //      socket.alias overwrite pattern).
        //   2. graceExpired (disconnected_at > 60s ago): disconnect handler fired,
        //      kartu stayed di mirror hub selama grace period 60s, sekarang auto-remove.
        let prunedCount = 0;
        const nowPrune = Date.now();
        for (const [key, sock] of botSockets.entries()) {
            const silentDrop = !sock.connected;
            const graceExpired = sock.disconnected_at && (nowPrune - sock.disconnected_at) > 60000;
            if (silentDrop || graceExpired) {
                const idx = key.indexOf(':');
                const app_source = key.substring(0, idx);
                const alias = key.substring(idx + 1);
                botSockets.delete(key);
                io.emit('bot:status', { alias, app_source, online: false });
                const reason = graceExpired
                    ? `60s grace expired (${Math.round((nowPrune - sock.disconnected_at) / 1000)}s)`
                    : 'socket.connected=false';
                console.log(`🧹 [prune] Removed stale socket ${key} (${reason})`);
                prunedCount++;
            }
        }
        if (prunedCount > 0) {
            console.log(`🧹 [CLEANUP] Pruned ${prunedCount} stale botSockets entries`);
        }
    } catch (e) {
        console.error('[CLEANUP ERROR]', e.message);
    }
}, 60000);

// ==========================================================
// CALLBACK ADMIN ENDPOINTS
// Auth: X-Admin-Key header must match env ADMIN_API_KEY.
// ==========================================================
app.get('/api/admin/callbacks/stats', requireAdminKey, async (req, res) => {
    try {
        const hours = parseInt(req.query.hours, 10);
        const stats = await callbackWorker.getStats(pool, Number.isFinite(hours) ? hours : 24);
        res.json(stats);
    } catch (err) {
        console.error('[CALLBACK-ADMIN /stats]', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/admin/callbacks/dead', requireAdminKey, async (req, res) => {
    try {
        const result = await callbackWorker.listDead(pool, req.query.limit, req.query.offset);
        res.json(result);
    } catch (err) {
        console.error('[CALLBACK-ADMIN /dead]', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/callbacks/replay/:task_id', requireAdminKey, async (req, res) => {
    try {
        const result = await callbackWorker.replayTask(pool, req.params.task_id);
        if (result.success) {
            callbackWorker.signalPickup();
            return res.json({ success: true, task_id: req.params.task_id });
        }
        return res.status(409).json({ success: false, reason: result.reason, task_id: req.params.task_id });
    } catch (err) {
        console.error('[CALLBACK-ADMIN /replay]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// v4.8.0 A2.5 — cookie-auth wrapper untuk replay dari dashboard (idem logic + audit trail)
app.post('/api/dashboard/callbacks/replay/:task_id', requireAuth, async (req, res) => {
    try {
        const taskId = req.params.task_id;
        const result = await callbackWorker.replayTask(pool, taskId);
        if (result.success) {
            callbackWorker.signalPickup();
            console.log(`[CALLBACK-DASHBOARD /replay] ${taskId} by dashboard user`);
            return res.json({ success: true, task_id: taskId });
        }
        return res.status(409).json({ success: false, reason: result.reason, task_id: taskId });
    } catch (err) {
        console.error('[CALLBACK-DASHBOARD /replay]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// v4.9.0 A3.4 — per-task callback detail + delivery log timeline (cookie-auth)
app.get('/api/dashboard/callbacks/:task_id', requireAuth, async (req, res) => {
    try {
        const taskId = req.params.task_id;
        const detail = await callbackWorker.getTaskDetail(pool, taskId);
        if (!detail) return res.status(404).json({ error: 'task not found' });
        res.json(detail);
    } catch (err) {
        console.error('[CALLBACK-DASHBOARD /detail]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// v4.9.0 A3.6 — evidence bundle export sebagai Markdown
app.get('/api/dashboard/callbacks/:task_id/evidence.md', requireAuth, async (req, res) => {
    try {
        const taskId = req.params.task_id;
        const detail = await callbackWorker.getTaskDetail(pool, taskId);
        if (!detail) return res.status(404).send('task not found');
        const t = detail.transfer;
        const fmt = (v) => (v == null ? '-' : String(v));
        const fmtTs = (v) => {
            if (!v) return '-';
            try { return new Date(v).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'; }
            catch { return String(v); }
        };
        const lines = [];
        lines.push(`# Callback Delivery Evidence — ${t.task_id}`);
        lines.push('');
        lines.push(`**Generated**: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`);
        lines.push(`**Source**: auto_transfer backend @ okta-prod`);
        lines.push('');
        lines.push('## Transfer Summary');
        lines.push('');
        lines.push(`- **Task ID**: \`${t.task_id}\``);
        lines.push(`- **App source**: ${fmt(t.app_source)}`);
        lines.push(`- **Bot alias**: ${fmt(t.bot_alias)}`);
        lines.push(`- **Bank**: ${fmt(t.bank_type)}`);
        lines.push(`- **Destination**: \`${fmt(t.dest)}\``);
        lines.push(`- **Amount**: ${fmt(t.amount)}`);
        lines.push(`- **Transfer status**: ${fmt(t.transfer_status)}`);
        lines.push(`- **Ref number**: ${fmt(t.ref_number)}`);
        lines.push(`- **Created at**: ${fmtTs(t.created_at)}`);
        lines.push(`- **Completed at**: ${fmtTs(t.updated_at)}`);
        lines.push('');
        lines.push('## Callback State');
        lines.push('');
        lines.push(`- **Callback URL**: \`${fmt(t.callback_url)}\``);
        lines.push(`- **HMAC signature**: ${t.callback_secret_present ? 'present (HMAC-SHA256 signed)' : 'none'}`);
        lines.push(`- **Current status**: \`${fmt(t.callback_status)}\``);
        lines.push(`- **Total attempts**: ${fmt(t.callback_attempts)}`);
        lines.push(`- **Delivered at**: ${fmtTs(t.callback_delivered_at)}`);
        lines.push(`- **Last attempt at**: ${fmtTs(t.callback_last_attempt_at)}`);
        lines.push(`- **Next attempt at**: ${fmtTs(t.callback_next_attempt_at)}`);
        if (t.callback_last_error) lines.push(`- **Last error**: \`${t.callback_last_error}\``);
        lines.push('');
        lines.push(`## Delivery Timeline (${detail.total_attempts} attempt${detail.total_attempts === 1 ? '' : 's'})`);
        lines.push('');
        if (!detail.delivery_log.length) {
            lines.push('_No delivery log entries (audit log kosong — mungkin callback pre-v4.9.0 atau SSRF rejected sebelum audit infra)._');
        } else {
            for (const log of detail.delivery_log) {
                lines.push(`### Attempt ${log.attempt} — ${log.outcome}`);
                lines.push('');
                lines.push(`- **Delivery ID**: \`${log.delivery_id}\``);
                lines.push(`- **Issued at**: ${fmtTs(log.issued_at)}`);
                lines.push(`- **URL**: \`https://${log.callback_url_host}${log.callback_url_path}\``);
                lines.push(`- **Response status**: ${log.response_status != null ? log.response_status : 'network/timeout (no HTTP response)'}`);
                lines.push(`- **Duration**: ${log.response_duration_ms}ms`);
                if (log.outcome_reason) lines.push(`- **Outcome reason**: \`${log.outcome_reason}\``);
                if (log.request_signature) lines.push(`- **HMAC signature sent**: \`${log.request_signature.slice(0, 20)}...\``);
                if (log.response_body) {
                    lines.push('');
                    lines.push('**Response body:**');
                    lines.push('```');
                    lines.push(String(log.response_body).slice(0, 2000));
                    if (log.response_body.length > 2000) lines.push('[...truncated in evidence export, full body di DB...]');
                    lines.push('```');
                }
                if (log.response_headers) {
                    lines.push('');
                    lines.push('**Response headers:**');
                    lines.push('```json');
                    try { lines.push(JSON.stringify(typeof log.response_headers === 'string' ? JSON.parse(log.response_headers) : log.response_headers, null, 2)); }
                    catch { lines.push(String(log.response_headers)); }
                    lines.push('```');
                }
                lines.push('');
            }
        }
        lines.push('---');
        lines.push('');
        lines.push('_Evidence generated by auto_transfer backend v4.9.0 Fase A3 audit infrastructure._');
        const markdown = lines.join('\n');
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="evidence-${taskId}.md"`);
        res.send(markdown);
    } catch (err) {
        console.error('[CALLBACK-DASHBOARD /evidence.md]', err.message);
        res.status(500).send('Error generating evidence: ' + err.message);
    }
});

// ==========================================================
// MULTI-USER DASHBOARD AUTH — USER CRUD
// ADMIN_API_KEY protected (reuse requireAdminKey middleware).
// Soft delete pattern (disabled=1), no hard delete (audit trail preserved).
// ==========================================================

// POST /api/admin/users — create user
// Body: { username: string, password: string }
app.post('/api/admin/users', requireAdminKey, async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ error: 'username + password required' });
    }
    if (typeof username !== 'string' || username.length < 3 || username.length > 100) {
        return res.status(400).json({ error: 'username must be 3-100 chars' });
    }
    if (typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ error: 'password min 6 chars' });
    }
    try {
        const hash = await bcrypt.hash(password, BCRYPT_COST);
        const conn = await pool.getConnection();
        try {
            const [result] = await conn.execute(
                'INSERT INTO dashboard_users (username, password_hash) VALUES (?, ?)',
                [username, hash]
            );
            return res.status(201).json({ id: result.insertId, username });
        } finally {
            conn.release();
        }
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ error: `Username '${username}' already exists` });
        }
        console.error('[ADMIN /users POST]', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// GET /api/admin/users — list users (password_hash NEVER included in response)
app.get('/api/admin/users', requireAdminKey, async (req, res) => {
    try {
        const conn = await pool.getConnection();
        try {
            const [rows] = await conn.execute(
                'SELECT id, username, created_at, last_login_at, disabled FROM dashboard_users ORDER BY id ASC'
            );
            return res.json({ users: rows });
        } finally {
            conn.release();
        }
    } catch (err) {
        console.error('[ADMIN /users GET]', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// DELETE /api/admin/users/:id — soft delete (set disabled=1)
app.delete('/api/admin/users/:id', requireAdminKey, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id || id < 1) {
        return res.status(400).json({ error: 'Invalid user id' });
    }
    try {
        const conn = await pool.getConnection();
        try {
            // Guard: prevent deleting the last active user (lock out risk)
            const [countRows] = await conn.execute(
                'SELECT COUNT(*) AS n FROM dashboard_users WHERE disabled = 0'
            );
            if (countRows[0].n <= 1) {
                return res.status(409).json({ error: 'Cannot disable last active user (lock-out protection)' });
            }
            const [result] = await conn.execute(
                'UPDATE dashboard_users SET disabled = 1 WHERE id = ? AND disabled = 0',
                [id]
            );
            if (result.affectedRows === 0) {
                return res.status(404).json({ error: 'User not found or already disabled' });
            }
            return res.json({ success: true, id, disabled: 1 });
        } finally {
            conn.release();
        }
    } catch (err) {
        console.error('[ADMIN /users DELETE]', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ==========================================================
// CRASH SAFETY HANDLERS
// Prevent 1 unhandled async throw / uncaught exception from killing
// backend when running 30+ bot socket + concurrent transfers.
// Log + continue (don't exit); monitor logs for recurring patterns.
// ==========================================================
process.on('unhandledRejection', (reason, promise) => {
    const stack = reason instanceof Error ? reason.stack : String(reason);
    console.error('🔥 [UNHANDLED REJECTION]', stack);
});

process.on('uncaughtException', (err) => {
    console.error('💥 [UNCAUGHT EXCEPTION]', err.stack || err);
});

// Graceful shutdown — stop callback worker ticks on SIGTERM/SIGINT. In-flight
// fetch() allowed to finish (up to CALLBACK_TIMEOUT_MS). PM2 reload = zero lost delivery.
process.on('SIGTERM', () => {
    console.log('📴 [SIGTERM] shutdown signal received');
    callbackWorker.shutdown();
});
process.on('SIGINT', () => {
    console.log('📴 [SIGINT] shutdown signal received');
    callbackWorker.shutdown();
});

// ==========================================================
// SERVER START
// ==========================================================
server.listen(PORT, () => {
    console.log('==========================================');
    console.log(`🚀 auto_transfer unified backend v2.0.0`);
    console.log(`   Port: ${PORT}`);
    console.log(`   DB: ${process.env.DB_NAME || 'auto_transfer_db_unified'}`);
    console.log(`   Namespaces: ${APP_SOURCES.map(s => `/${s}`).join(', ')}`);
    console.log(`   Validation timeout: ${VALIDATION_TIMEOUT_MS}ms`);
    console.log(`   Stale PROCESSING threshold: ${PROCESSING_STALE_MS}ms`);
    console.log(`   Stale PENDING threshold: ${PENDING_STALE_MS}ms (${Math.round(PENDING_STALE_MS/60000)} min)`);
    console.log(`   Legacy unprefixed routes: ${LEGACY_UNPREFIXED ? 'ENABLED' : 'disabled'}`);
    console.log(`   Callback feature: ${ADMIN_API_KEY ? 'ENABLED (admin endpoints LIVE)' : 'core only (ADMIN_API_KEY unset → admin endpoints 503)'}`);
    console.log('==========================================');
    // Load auto-approve flag from DB (fire-and-forget, logs own result).
    loadAutoApprovalState();
    // Start callback delivery worker.
    callbackWorker.start(pool);
    // Start transfer_request retention cron (Issue 3b follow-up, prune > 7 days)
    pruneWorker.start(pool);
});

// ==========================================================
// HTML TEMPLATES
// ==========================================================

function getLoginUI() {
    return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>Transfer Center · Sign in</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #f6f7fb; --shell: #ffffff; --input: #f2f5fa; --border: #e4e8f0;
    --fg: #0b1220; --fg-muted: #5a6b83;
    --brimo: #2563eb; --mybca: #f97316; --seabank: #0284c7;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #070b14; --shell: #0d1421; --input: #0d1523; --border: #223047;
      --fg: #eaf1fa; --fg-muted: #94a5be;
      --brimo: #60a5fa; --mybca: #fb923c; --seabank: #38bdf8;
      color-scheme: dark;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh;
    display: flex; align-items: center; justify-content: center;
    background: var(--bg); color: var(--fg);
    font-family: 'Inter', system-ui, sans-serif;
    padding: 20px;
  }
  .card {
    background: var(--shell);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 32px 28px;
    width: 100%; max-width: 380px;
    box-shadow: 0 12px 32px -8px rgb(11 18 32 / 0.14);
  }
  .brand {
    display: flex; align-items: center; gap: 10px;
    margin-bottom: 22px;
  }
  .brand-mark {
    width: 40px; height: 40px; border-radius: 10px;
    background: linear-gradient(135deg, var(--brimo), var(--mybca));
    display: flex; align-items: center; justify-content: center;
    color: white; font-weight: 800; font-size: 15px;
  }
  h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  .sub { color: var(--fg-muted); font-size: 12px; margin-top: 3px; }
  label { display: block; font-size: 12px; font-weight: 600; margin: 14px 0 6px 0; color: var(--fg-muted); text-transform: uppercase; letter-spacing: 0.06em; }
  input[type=text], input[type=password] {
    width: 100%; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--border); background: var(--input);
    color: var(--fg); font-family: inherit; font-size: 14px;
    outline: none; transition: border-color 0.15s;
  }
  input:focus { border-color: var(--brimo); }
  button.primary {
    width: 100%; margin-top: 20px;
    padding: 11px 16px; border-radius: 8px;
    background: var(--fg); color: var(--bg);
    border: none; font-weight: 600; font-size: 14px;
    cursor: pointer; transition: opacity 0.15s;
    font-family: inherit;
  }
  button.primary:hover { opacity: 0.9; }
  .err { color: #dc2626; font-size: 12px; margin-top: 12px; text-align: center; min-height: 16px; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="brand-mark">TC</div>
      <div>
        <h1>Transfer Center</h1>
        <div class="sub">Admin sign in</div>
      </div>
    </div>
    <label>Username</label>
    <input type="text" id="user" autocomplete="username" autofocus>
    <label>Password</label>
    <input type="password" id="pass" autocomplete="current-password">
    <button class="primary" id="btn" onclick="doLogin()">Sign in</button>
    <div class="err" id="err"></div>
  </div>
  <script>
    async function doLogin() {
      const u = document.getElementById('user').value;
      const p = document.getElementById('pass').value;
      const btn = document.getElementById('btn');
      const err = document.getElementById('err');
      err.textContent = '';
      btn.textContent = 'Signing in...';
      btn.disabled = true;
      try {
        const res = await fetch('/api/login', {
          method: 'POST',
          headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ username: u, password: p })
        });
        const data = await res.json();
        if (data.success) { window.location.href = '/dashboard'; return; }
        err.textContent = data.msg || 'Login failed';
      } catch (e) {
        err.textContent = 'Network error';
      }
      btn.textContent = 'Sign in';
      btn.disabled = false;
    }
    document.querySelectorAll('input').forEach(el => {
      el.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
    });
  </script>
</body>
</html>`;
}

function getUnifiedHtmlUI() {
    return HTML_DASHBOARD;
}

// Tailscale register form — admin paste auth-id → backend exec `headscale auth register`.
// Style consistent dgn getLoginUI (same tokens, same dark/light behavior).
function getTailscaleRegisterUI() {
    return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>Tailscale Register · Transfer Center</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #f6f7fb; --shell: #ffffff; --input: #f2f5fa; --border: #e4e8f0;
    --fg: #0b1220; --fg-muted: #5a6b83;
    --brimo: #2563eb; --mybca: #f97316; --seabank: #0284c7;
    --success: #059669; --success-bg: #ecfdf5;
    --danger: #dc2626; --danger-bg: #fee2e2;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #070b14; --shell: #0d1421; --input: #0d1523; --border: #223047;
      --fg: #eaf1fa; --fg-muted: #94a5be;
      --brimo: #60a5fa; --mybca: #fb923c; --seabank: #38bdf8;
      --success: #34d399; --success-bg: rgb(5 150 105 / 0.14);
      --danger: #f87171; --danger-bg: rgb(220 38 38 / 0.14);
      color-scheme: dark;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh;
    display: flex; align-items: center; justify-content: center;
    background: var(--bg); color: var(--fg);
    font-family: 'Inter', system-ui, sans-serif;
    padding: 20px;
  }
  .card {
    background: var(--shell); border: 1px solid var(--border);
    border-radius: 16px; padding: 32px 28px;
    width: 100%; max-width: 520px;
    box-shadow: 0 12px 32px -8px rgb(11 18 32 / 0.14);
  }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
  .brand-mark {
    width: 40px; height: 40px; border-radius: 10px;
    background: linear-gradient(135deg, var(--brimo), var(--mybca));
    display: flex; align-items: center; justify-content: center;
    color: white; font-weight: 800; font-size: 15px;
  }
  h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  .sub { color: var(--fg-muted); font-size: 12px; margin-top: 3px; }
  .desc { color: var(--fg-muted); font-size: 13px; margin: 18px 0 10px 0; line-height: 1.5; }
  code { font-family: 'JetBrains Mono', monospace; font-size: 12px; background: var(--input); padding: 2px 6px; border-radius: 4px; }
  label { display: block; font-size: 12px; font-weight: 600; margin: 14px 0 6px 0; color: var(--fg-muted); text-transform: uppercase; letter-spacing: 0.06em; }
  input[type=text] {
    width: 100%; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--border); background: var(--input); color: var(--fg);
    font-family: 'JetBrains Mono', monospace; font-size: 13px;
    outline: none; transition: border-color 0.15s;
  }
  input:focus { border-color: var(--brimo); }
  .btn-row { display: flex; gap: 10px; margin-top: 20px; }
  button.primary {
    flex: 1; padding: 11px 16px; border-radius: 8px;
    background: var(--fg); color: var(--bg);
    border: none; font-weight: 600; font-size: 14px;
    cursor: pointer; transition: opacity 0.15s;
    font-family: inherit;
  }
  button.primary:hover { opacity: 0.9; }
  button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
  button.secondary {
    padding: 11px 16px; border-radius: 8px;
    background: transparent; color: var(--fg-muted);
    border: 1px solid var(--border);
    font-weight: 500; font-size: 14px; cursor: pointer;
    font-family: inherit;
  }
  .result {
    margin-top: 18px; padding: 14px; border-radius: 8px;
    font-size: 13px; word-break: break-word;
    display: none;
  }
  .result.success { background: var(--success-bg); color: var(--success); border: 1px solid var(--success); display: block; }
  .result.error { background: var(--danger-bg); color: var(--danger); border: 1px solid var(--danger); display: block; }
  .result strong { display: block; margin-bottom: 4px; font-size: 14px; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="brand-mark">TS</div>
      <div>
        <h1>Tailscale Node Register</h1>
        <div class="sub">Registrasi HP/RDP baru ke VPN mesh</div>
      </div>
    </div>
    <div class="desc">
      Setelah client tap <strong>Sign in</strong> di Tailscale app + Chrome buka page Headscale, catat <strong>auth-id</strong> (bagian setelah <code>/register/</code> di URL, contoh: <code>hskey-authreq-XXXXX</code>) → paste di sini → klik <strong>Register</strong>.
    </div>
    <label for="auth-id">Auth ID dari Tailscale client</label>
    <input type="text" id="auth-id" placeholder="hskey-authreq-..." autofocus autocomplete="off">
    <div class="btn-row">
      <button class="secondary" onclick="window.location.href='/dashboard'">← Dashboard</button>
      <button class="primary" id="btn-register" onclick="doRegister()">Register Node</button>
    </div>
    <div class="result" id="result"></div>
  </div>
  <script>
    async function doRegister() {
      const authId = document.getElementById('auth-id').value.trim();
      const btn = document.getElementById('btn-register');
      const result = document.getElementById('result');
      result.style.display = 'none';
      if (!authId) { showResult('error', 'Auth ID wajib diisi.'); return; }
      if (!/^hskey-authreq-[a-zA-Z0-9_-]+$/.test(authId)) {
        showResult('error', 'Format auth-id tidak valid. Harus mulai dgn "hskey-authreq-" diikuti [A-Za-z0-9_-].');
        return;
      }
      btn.disabled = true; btn.textContent = 'Registering...';
      try {
        const res = await fetch('/tailscale/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ auth_id: authId })
        });
        const data = await res.json();
        if (data.success) {
          showResult('success', '<strong>✅ Register sukses.</strong>' + (data.message ? '<br><code>' + escapeHtml(data.message) + '</code>' : ''));
          document.getElementById('auth-id').value = '';
        } else {
          showResult('error', '<strong>❌ Register gagal.</strong><br>' + escapeHtml(data.error || 'Unknown error'));
        }
      } catch (e) {
        showResult('error', '<strong>❌ Network error.</strong><br>' + escapeHtml(e.message));
      }
      btn.disabled = false; btn.textContent = 'Register Node';
    }
    function showResult(kind, html) {
      const el = document.getElementById('result');
      el.className = 'result ' + kind;
      el.innerHTML = html;
    }
    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    document.getElementById('auth-id').addEventListener('keydown', e => {
      if (e.key === 'Enter') doRegister();
    });
  </script>
</body>
</html>`;
}

// Dashboard HTML embedded as a single template literal for maintainability.
// Adapted from approved preview at https://claude.ai/artifact/LAAoYD9YVBNWkBJNF85joH
const HTML_DASHBOARD = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>Transfer Command Center</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root {
    --bg-page: #f6f7fb; --bg-shell: #ffffff; --bg-surface: #fbfcfe;
    --bg-elev: #ffffff; --bg-input: #f2f5fa;
    --border: #e4e8f0; --border-strong: #d4dae5;
    --fg: #0b1220; --fg-muted: #5a6b83; --fg-subtle: #8b9aae;
    --brimo: #2563eb; --brimo-bg: #eff5ff; --brimo-strong: #1d4ed8;
    --mybca: #f97316; --mybca-bg: #fff4e6; --mybca-strong: #ea580c;
    --seabank: #0284c7; --seabank-bg: #e0f2fe; --seabank-strong: #0369a1;
    --success: #059669; --success-bg: #ecfdf5;
    --warning: #d97706; --warning-bg: #fef3c7;
    --danger: #dc2626; --danger-bg: #fee2e2;
    --pending: #eab308; --pending-bg: #fef9c3;
    --info: #0891b2;
    --shadow-sm: 0 1px 2px rgb(11 18 32 / 0.05);
    --shadow-md: 0 4px 12px -2px rgb(11 18 32 / 0.08);
    --shadow-lg: 0 12px 32px -8px rgb(11 18 32 / 0.14);
    --radius-sm: 6px; --radius-md: 10px; --radius-lg: 14px; --radius-pill: 999px;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg-page: #070b14; --bg-shell: #0d1421; --bg-surface: #101927;
      --bg-elev: #141d2e; --bg-input: #0d1523;
      --border: #223047; --border-strong: #2d3d58;
      --fg: #eaf1fa; --fg-muted: #94a5be; --fg-subtle: #6a7a92;
      --brimo: #60a5fa; --brimo-bg: rgb(37 99 235 / 0.14); --brimo-strong: #93c5fd;
      --mybca: #fb923c; --mybca-bg: rgb(249 115 22 / 0.14); --mybca-strong: #fdba74;
      --seabank: #38bdf8; --seabank-bg: rgb(2 132 199 / 0.14); --seabank-strong: #7dd3fc;
      --success: #34d399; --success-bg: rgb(5 150 105 / 0.14);
      --warning: #fbbf24; --warning-bg: rgb(217 119 6 / 0.14);
      --danger: #f87171; --danger-bg: rgb(220 38 38 / 0.14);
      --pending: #facc15; --pending-bg: rgb(234 179 8 / 0.14);
      --info: #22d3ee;
      --shadow-sm: 0 1px 2px rgb(0 0 0 / 0.3);
      --shadow-md: 0 4px 12px -2px rgb(0 0 0 / 0.4);
      --shadow-lg: 0 12px 32px -8px rgb(0 0 0 / 0.5);
      color-scheme: dark;
    }
  }
  :root[data-theme="dark"] {
    --bg-page: #070b14; --bg-shell: #0d1421; --bg-surface: #101927;
    --bg-elev: #141d2e; --bg-input: #0d1523;
    --border: #223047; --border-strong: #2d3d58;
    --fg: #eaf1fa; --fg-muted: #94a5be; --fg-subtle: #6a7a92;
    --brimo: #60a5fa; --brimo-bg: rgb(37 99 235 / 0.14); --brimo-strong: #93c5fd;
    --mybca: #fb923c; --mybca-bg: rgb(249 115 22 / 0.14); --mybca-strong: #fdba74;
    --seabank: #38bdf8; --seabank-bg: rgb(2 132 199 / 0.14); --seabank-strong: #7dd3fc;
    --success: #34d399; --success-bg: rgb(5 150 105 / 0.14);
    --warning: #fbbf24; --warning-bg: rgb(217 119 6 / 0.14);
    --danger: #f87171; --danger-bg: rgb(220 38 38 / 0.14);
    --pending: #facc15; --pending-bg: rgb(234 179 8 / 0.14);
    --info: #22d3ee;
    --shadow-sm: 0 1px 2px rgb(0 0 0 / 0.3);
    --shadow-md: 0 4px 12px -2px rgb(0 0 0 / 0.4);
    --shadow-lg: 0 12px 32px -8px rgb(0 0 0 / 0.5);
    color-scheme: dark;
  }

  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg-page); color: var(--fg);
    font-family: 'Inter', system-ui, -apple-system, "Segoe UI", sans-serif;
    font-size: 14px; line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    min-height: 100vh;
  }
  .mono { font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace; font-variant-numeric: tabular-nums; }
  .num-tab { font-variant-numeric: tabular-nums; }

  .app { display: grid; grid-template-columns: 260px 1fr; min-height: 100vh; }

  .sidebar {
    background: var(--bg-shell); border-right: 1px solid var(--border);
    padding: 20px 16px;
    display: flex; flex-direction: column; gap: 18px;
    position: sticky; top: 0; height: 100vh; overflow-y: auto;
  }
  .brand { display: flex; align-items: center; gap: 10px; padding: 6px 4px 14px 4px; border-bottom: 1px solid var(--border); }
  .brand-mark {
    width: 34px; height: 34px; border-radius: 9px;
    background: linear-gradient(135deg, var(--brimo), var(--mybca));
    display: flex; align-items: center; justify-content: center;
    color: white; font-weight: 800; font-size: 14px;
    box-shadow: var(--shadow-sm);
  }
  .brand-title { display: flex; flex-direction: column; line-height: 1.1; }
  .brand-title .name { font-weight: 700; font-size: 14px; letter-spacing: -0.01em; }
  .brand-title .sub { color: var(--fg-subtle); font-size: 11px; margin-top: 2px; }

  .sidebar-section-label {
    text-transform: uppercase; letter-spacing: 0.08em;
    font-size: 10px; color: var(--fg-subtle); font-weight: 600;
    padding: 0 4px; margin-bottom: -6px;
    display: flex; justify-content: space-between;
  }
  .bot-list { display: flex; flex-direction: column; gap: 4px; }
  .bot-item {
    display: grid; grid-template-columns: 8px 1fr auto;
    gap: 10px; align-items: center;
    padding: 9px 10px; border-radius: var(--radius-sm);
    transition: background 0.12s; cursor: pointer;
  }
  .bot-item:hover { background: var(--bg-input); }
  .bot-dot { width: 8px; height: 8px; border-radius: 50%; }
  .bot-dot.online { background: var(--success); box-shadow: 0 0 0 3px color-mix(in oklab, var(--success) 25%, transparent); }
  .bot-dot.offline { background: var(--fg-subtle); opacity: 0.5; }
  .bot-meta { display: flex; flex-direction: column; line-height: 1.2; overflow: hidden; }
  .bot-name { font-weight: 600; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bot-info { font-size: 11px; color: var(--fg-subtle); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bot-bank { font-size: 9px; text-transform: uppercase; letter-spacing: 0.06em; padding: 2px 6px; border-radius: 4px; font-weight: 700; }
  .bot-bank.brimo { color: var(--brimo-strong); background: var(--brimo-bg); }
  .bot-bank.mybca { color: var(--mybca-strong); background: var(--mybca-bg); }
  .bot-bank.seabank { color: var(--seabank-strong); background: var(--seabank-bg); }

  /* Running/Stopped tab switcher + per-card action button (Phase 1 v4.6.0) */
  .bot-tabs { display: flex; gap: 4px; margin-bottom: 8px; }
  .bot-tab {
    flex: 1; padding: 6px 8px; font-size: 11px; font-weight: 600;
    background: transparent; color: var(--fg-muted);
    border: 1px solid var(--border); border-radius: var(--radius-sm);
    cursor: pointer; transition: all 0.12s; font-family: inherit;
  }
  .bot-tab:hover { background: var(--bg-input); color: var(--fg); }
  .bot-tab.active { background: var(--bg-input); color: var(--fg); border-color: var(--fg-muted); }
  .bot-tab .mono { margin-left: 4px; opacity: 0.7; font-size: 10px; }
  .bot-item-row { display: grid; grid-template-columns: 8px 1fr auto; gap: 10px; align-items: center; padding: 9px 10px; border-radius: var(--radius-sm); transition: background 0.12s; }
  .bot-item-row:hover { background: var(--bg-input); }
  .bot-action-btn {
    font-size: 10px; padding: 4px 10px; border-radius: 4px; font-weight: 700;
    cursor: pointer; border: 1px solid transparent; white-space: nowrap;
    font-family: inherit; letter-spacing: 0.02em;
  }
  .bot-action-btn.start { background: var(--success-bg, #d1fae5); color: var(--success-strong, #065f46); }
  .bot-action-btn.start:hover { background: var(--success-strong, #065f46); color: #fff; }
  .bot-action-btn.stop { background: var(--danger-bg, #fee2e2); color: var(--danger-strong, #991b1b); }
  .bot-action-btn.stop:hover { background: var(--danger-strong, #991b1b); color: #fff; }
  .bot-action-btn:disabled { opacity: 0.6; cursor: wait; }

  .sidebar-footer {
    margin-top: auto; padding-top: 14px; border-top: 1px solid var(--border);
    display: flex; align-items: center; gap: 10px;
    font-size: 12px; color: var(--fg-muted);
  }
  .user-avatar {
    width: 28px; height: 28px; border-radius: 50%;
    background: var(--fg); color: var(--bg-shell);
    display: flex; align-items: center; justify-content: center;
    font-weight: 700; font-size: 11px;
  }

  main { padding: 20px 24px 40px 24px; display: flex; flex-direction: column; gap: 22px; min-width: 0; }

  .top-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .page-title h1 { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.015em; text-wrap: balance; }
  .page-title .subtitle { font-size: 12px; color: var(--fg-muted); margin-top: 2px; }
  .header-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
  .icon-btn {
    background: var(--bg-elev); border: 1px solid var(--border);
    width: 36px; height: 36px; border-radius: var(--radius-sm);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; color: var(--fg-muted); transition: all 0.12s;
  }
  .icon-btn:hover { color: var(--fg); border-color: var(--border-strong); background: var(--bg-input); }

  /* Auto-Approve toggle (amber accent) + warning banner */
  .aa-toggle {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 8px 12px; border-radius: var(--radius-sm);
    background: var(--bg-elev); border: 1px solid var(--border);
    color: var(--fg-muted); cursor: pointer;
    font-family: inherit; font-size: 12px; font-weight: 600;
    transition: all 0.15s;
  }
  .aa-toggle:hover { border-color: var(--border-strong); background: var(--bg-input); }
  .aa-toggle.on {
    color: #f59e0b; border-color: #f59e0b;
    background: color-mix(in oklab, #f59e0b 12%, transparent);
  }
  .aa-toggle-dot {
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--fg-subtle); flex-shrink: 0;
  }
  .aa-toggle.on .aa-toggle-dot {
    background: #f59e0b;
    box-shadow: 0 0 0 3px color-mix(in oklab, #f59e0b 25%, transparent);
    animation: ts-pulse 2s infinite;
  }
  .aa-warning {
    margin: 12px 0;
    padding: 10px 14px;
    background: color-mix(in oklab, #f59e0b 12%, transparent);
    border-left: 3px solid #f59e0b;
    border-radius: var(--radius-sm);
    font-size: 12px; color: var(--fg);
  }
  .aa-warning strong { color: #f59e0b; }

  /* Tailscale Auto-Accept toggle di header */
  .ts-toggle {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 8px 12px; border-radius: var(--radius-sm);
    background: var(--bg-elev); border: 1px solid var(--border);
    color: var(--fg-muted); cursor: pointer;
    font-family: inherit; font-size: 12px; font-weight: 600;
    transition: all 0.15s;
  }
  .ts-toggle:hover { border-color: var(--border-strong); background: var(--bg-input); }
  .ts-toggle.on {
    color: #a855f7; border-color: #a855f7;
    background: color-mix(in oklab, #a855f7 12%, transparent);
  }
  .ts-toggle-dot {
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--fg-subtle); flex-shrink: 0;
  }
  .ts-toggle.on .ts-toggle-dot {
    background: #a855f7;
    box-shadow: 0 0 0 3px color-mix(in oklab, #a855f7 25%, transparent);
    animation: ts-pulse 2s infinite;
  }
  @keyframes ts-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.5; }
  }

  /* Section Tailscale Pending Register — violet accent untuk distinguish */
  .ts-pending-section { display: none; }
  .ts-pending-section.has-items { display: block; }
  .ts-pending-section .section-header h3 { color: #a855f7; }
  .ts-pending-grid {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
    gap: 14px; padding: 16px;
  }
  .ts-card {
    background: var(--bg-elev); border: 1px solid var(--border);
    border-left: 3px solid #a855f7;
    border-radius: var(--radius-md); overflow: hidden;
    padding: 14px;
    display: flex; flex-direction: column; gap: 12px;
    animation: ts-slide-in 0.3s ease-out;
  }
  @keyframes ts-slide-in {
    from { opacity: 0; transform: translateY(-8px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .ts-card-head {
    display: flex; justify-content: space-between; align-items: center;
  }
  .ts-card-title {
    font-size: 12px; font-weight: 700; color: #a855f7;
    text-transform: uppercase; letter-spacing: 0.05em;
    display: inline-flex; align-items: center; gap: 6px;
  }
  .ts-card-time { font-size: 11px; color: var(--fg-subtle); font-family: 'JetBrains Mono', monospace; }
  .ts-card-authid {
    background: var(--bg-input); padding: 8px 10px; border-radius: 6px;
    font-family: 'JetBrains Mono', monospace; font-size: 11px;
    color: var(--fg); word-break: break-all; line-height: 1.35;
  }
  .ts-card-actions { display: flex; gap: 8px; }
  .btn-ts-accept {
    flex: 1; padding: 8px 14px; border-radius: 6px;
    background: #a855f7; color: white;
    border: 1px solid #a855f7; font-weight: 600; font-size: 13px;
    cursor: pointer; transition: filter 0.15s;
    font-family: inherit;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  }
  .btn-ts-accept:hover { filter: brightness(1.05); }
  .btn-ts-accept:disabled { opacity: 0.6; cursor: not-allowed; }

  .stats-grid { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 14px; }
  .stat-card {
    background: var(--bg-elev); border: 1px solid var(--border);
    border-radius: var(--radius-md); padding: 16px 18px;
    display: flex; flex-direction: column; gap: 8px;
    position: relative; overflow: hidden;
  }
  .stat-card::before { content: ''; position: absolute; top: 0; left: 0; right: 0; height: 2px; background: var(--accent, var(--brimo)); opacity: 0.7; }
  .stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.07em; color: var(--fg-subtle); font-weight: 600; display: flex; align-items: center; gap: 6px; }
  .stat-value { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; line-height: 1; font-variant-numeric: tabular-nums; }
  .stat-value.small { font-size: 20px; }
  .stat-value .unit { font-size: 12px; font-weight: 500; color: var(--fg-subtle); margin-left: 6px; }
  .stat-delta { font-size: 11px; color: var(--fg-subtle); display: flex; align-items: center; gap: 6px; font-weight: 500; }
  /* v4.8.0 A2.3: clickable stat card untuk filter binding */
  .stat-card-clickable { cursor: pointer; transition: transform 0.12s, border-color 0.12s; }
  .stat-card-clickable:hover { transform: translateY(-2px); border-color: var(--accent, var(--brimo)); }

  /* v4.8.0 A2.4: DEAD callback banner (sticky top) */
  .dead-banner {
    background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.4);
    border-left: 3px solid var(--danger);
    border-radius: var(--radius-md); padding: 12px 14px;
    margin-bottom: 14px; cursor: pointer;
    transition: background 0.12s;
    font-size: 13px;
  }
  .dead-banner:hover { background: rgba(239, 68, 68, 0.15); }
  .dead-banner-content { display: flex; align-items: center; gap: 10px; }
  .dead-banner-icon {
    width: 10px; height: 10px; border-radius: 50%;
    background: var(--danger); flex-shrink: 0;
    box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.7);
    animation: dead-pulse 2s infinite;
  }
  @keyframes dead-pulse {
    0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.6); }
    70% { box-shadow: 0 0 0 10px rgba(239, 68, 68, 0); }
    100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
  }
  .dead-banner strong { color: var(--danger); }
  .dead-banner-cta { color: var(--fg-subtle); font-size: 12px; margin-left: 8px; }

  /* v4.8.0 A2.6: Per-bank comparison mini-cards */
  .bank-compare {
    display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px; margin-top: 14px;
  }
  .bank-compare-card {
    background: var(--bg-elev); border: 1px solid var(--border);
    border-left: 3px solid var(--bank-accent, var(--brimo));
    border-radius: var(--radius-sm); padding: 12px 14px;
    display: flex; flex-direction: column; gap: 6px;
  }
  .bank-compare-label {
    font-size: 11px; font-weight: 700; text-transform: uppercase;
    letter-spacing: 0.06em; color: var(--bank-accent, var(--brimo));
  }
  .bank-compare-row {
    display: flex; justify-content: space-between; align-items: center;
    font-size: 12px; color: var(--fg-subtle);
  }
  .bank-compare-row .num-tab { color: var(--fg); font-weight: 600; }

  .tabs-wrap { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; border-bottom: 1px solid var(--border); }
  .tabs { display: flex; gap: 4px; }
  .tab {
    background: transparent; border: none;
    padding: 12px 14px 14px 14px;
    display: flex; align-items: center; gap: 8px;
    color: var(--fg-muted); font-family: inherit; font-size: 13px; font-weight: 600;
    cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px;
    transition: color 0.12s; position: relative;
  }
  .tab:hover { color: var(--fg); }
  .tab.active { color: var(--fg); border-bottom-color: var(--tab-accent, var(--fg)); }
  .tab[data-tab="brimo"] { --tab-accent: var(--brimo); }
  .tab[data-tab="mybca"] { --tab-accent: var(--mybca); }
  .tab[data-tab="seabank"] { --tab-accent: var(--seabank); }
  .tab[data-tab="brimo"].active { color: var(--brimo-strong); }
  .tab[data-tab="mybca"].active { color: var(--mybca-strong); }
  .tab[data-tab="seabank"].active { color: var(--seabank-strong); }
  .tab-notif {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 20px; height: 20px; padding: 0 6px;
    border-radius: var(--radius-pill);
    background: var(--fg-subtle); color: var(--bg-page);
    font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums;
    transition: transform 0.2s, background 0.2s;
  }
  .tab[data-tab="brimo"] .tab-notif { background: var(--brimo); color: white; }
  .tab[data-tab="mybca"] .tab-notif { background: var(--mybca); color: white; }
  .tab[data-tab="seabank"] .tab-notif { background: var(--seabank); color: white; }
  .tab-notif.pulse { animation: pulse 1.4s ease-out; }
  @keyframes pulse {
    0% { transform: scale(1); }
    50% { transform: scale(1.25); }
    100% { transform: scale(1); }
  }
  .tab-notif[data-count="0"] { display: none; }

  .tabs-tools { display: flex; align-items: center; gap: 10px; padding: 8px 0; }
  .status-pill {
    display: inline-flex; align-items: center; gap: 6px;
    background: var(--bg-input); padding: 5px 10px; border-radius: var(--radius-pill);
    font-size: 11px; color: var(--fg-muted); font-weight: 500;
  }
  .status-pill .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--danger); }
  .status-pill.online .dot { background: var(--success); box-shadow: 0 0 0 3px color-mix(in oklab, var(--success) 25%, transparent); animation: ping 2s infinite; }
  @keyframes ping { 0%,100% { opacity: 1; } 50% { opacity: 0.4; } }

  .section { background: var(--bg-shell); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; }
  .section-header { padding: 14px 18px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border); gap: 12px; }
  .section-header h3 { margin: 0; font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 10px; }
  .section-header .count-chip { background: var(--bg-input); color: var(--fg-muted); padding: 2px 8px; border-radius: var(--radius-pill); font-size: 11px; font-weight: 700; }

  .queue-list { display: flex; flex-direction: column; }
  .queue-row {
    display: grid; grid-template-columns: 6px 100px 1fr auto auto 110px auto 32px;
    gap: 14px; align-items: center; padding: 12px 18px;
    border-top: 1px solid var(--border); font-size: 13px;
    transition: background 0.12s;
  }
  .queue-delete {
    background: transparent; border: 1px solid transparent;
    color: var(--fg-subtle); width: 28px; height: 28px;
    border-radius: 6px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    transition: all 0.12s;
    padding: 0;
  }
  .queue-row[data-status="PROCESSING"] .queue-delete { visibility: hidden; pointer-events: none; }
  .queue-delete:hover { color: var(--danger); background: var(--danger-bg); border-color: color-mix(in oklab, var(--danger) 30%, transparent); }
  .queue-delete svg { width: 14px; height: 14px; }
  .queue-list .queue-row:first-child { border-top: none; }
  .queue-row:hover { background: var(--bg-surface); }
  .queue-status-bar { width: 3px; height: 24px; border-radius: 2px; background: var(--pending); }
  .queue-row[data-status="PROCESSING"] .queue-status-bar { background: var(--info); animation: pulse-slow 1.5s ease-in-out infinite; }
  @keyframes pulse-slow { 50% { opacity: 0.5; } }
  .queue-id { font-family: 'JetBrains Mono', monospace; font-size: 12px; color: var(--fg-muted); font-weight: 600; }
  .queue-detail { display: flex; flex-direction: column; line-height: 1.35; overflow: hidden; min-width: 0; }
  .queue-detail .primary { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .queue-detail .secondary { font-size: 11px; color: var(--fg-subtle); font-family: 'JetBrains Mono', monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .queue-amount { font-weight: 700; font-variant-numeric: tabular-nums; }
  /* v4.8.4 R-02: Queue aging timer — pola typography .mono + palette existing */
  .queue-age {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--fg-muted);
    min-width: 42px;
    text-align: right;
    letter-spacing: 0.02em;
  }
  .queue-row[data-status="PROCESSING"] .queue-age { display: none; }
  .queue-row[data-status="SUCCESS"] .queue-age,
  .queue-row[data-status="FAILED"] .queue-age { display: none; }

  .empty { padding: 40px 20px; text-align: center; color: var(--fg-subtle); font-size: 13px; }
  .empty .emoji { font-size: 28px; opacity: 0.5; display: block; margin-bottom: 10px; }

  .bank-badge {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 9px 3px 8px; border-radius: var(--radius-pill);
    font-size: 11px; font-weight: 700; letter-spacing: 0.02em;
  }
  .bank-badge::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .bank-badge.brimo { color: var(--brimo-strong); background: var(--brimo-bg); }
  .bank-badge.mybca { color: var(--mybca-strong); background: var(--mybca-bg); }
  .bank-badge.seabank { color: var(--seabank-strong); background: var(--seabank-bg); }
  .status-chip {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 3px 9px; border-radius: var(--radius-pill);
    font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
    white-space: nowrap; flex-shrink: 0;
  }
  .status-chip.PENDING { color: var(--pending); background: var(--pending-bg); }
  .status-chip.PROCESSING { color: var(--info); background: color-mix(in oklab, var(--info) 15%, transparent); }
  .status-chip.SUCCESS { color: var(--success); background: var(--success-bg); }
  .status-chip.FAILED { color: var(--danger); background: var(--danger-bg); }
  .status-cell { display: flex; flex-direction: column; gap: 4px; align-items: flex-start; min-width: 160px; }
  .status-message {
    font-size: 11px; color: var(--fg-muted); line-height: 1.35;
    max-width: 240px;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden; word-break: break-word;
  }
  .status-message.empty { font-style: italic; opacity: 0.7; }

  .val-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 14px; padding: 16px; }
  .val-card {
    background: var(--bg-elev); border: 1px solid var(--border);
    border-radius: var(--radius-md); overflow: hidden;
    display: flex; flex-direction: column;
    transition: transform 0.15s, box-shadow 0.15s, border-color 0.15s;
    position: relative;
  }
  .val-card:hover { border-color: var(--border-strong); box-shadow: var(--shadow-md); transform: translateY(-1px); }
  .val-card::before { content: ''; position: absolute; top: 0; left: 0; bottom: 0; width: 3px; background: var(--brimo); }
  .val-card.brimo::before { background: var(--brimo); }
  .val-card.mybca::before { background: var(--mybca); }
  .val-card.seabank::before { background: var(--seabank); }
  .val-card-head { padding: 12px 14px 10px 14px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .val-tx-id { font-family: 'JetBrains Mono', monospace; font-size: 11px; color: var(--fg-muted); font-weight: 600; }
  .val-time { font-size: 11px; color: var(--fg-subtle); display: flex; align-items: center; gap: 5px; }
  .val-time .countdown { color: var(--warning); font-weight: 700; font-family: 'JetBrains Mono', monospace; font-variant-numeric: tabular-nums; }
  .val-body { padding: 4px 14px 14px 14px; display: flex; flex-direction: column; gap: 10px; }
  .val-recipient { display: flex; align-items: center; gap: 10px; padding: 10px; background: var(--bg-input); border-radius: var(--radius-sm); }
  .val-avatar {
    width: 38px; height: 38px; border-radius: 8px;
    color: white; display: flex; align-items: center; justify-content: center;
    font-weight: 700; font-size: 12px; flex-shrink: 0;
  }
  .val-card.brimo .val-avatar { background: var(--brimo); }
  .val-card.mybca .val-avatar { background: var(--mybca); }
  .val-card.seabank .val-avatar { background: var(--seabank); }
  .val-name-block { display: flex; flex-direction: column; line-height: 1.2; overflow: hidden; min-width: 0; }
  .val-name { font-weight: 600; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .val-rek { font-family: 'JetBrains Mono', monospace; font-size: 11px; color: var(--fg-muted); }
  .val-figures { display: grid; grid-template-columns: 1fr; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
  .val-figures > div { padding: 8px 10px; border-right: 1px solid var(--border); }
  .val-figures > div:last-child { border-right: none; }
  .val-fig-label { font-size: 10px; color: var(--fg-subtle); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; margin-bottom: 3px; }
  .val-fig-value { font-weight: 700; font-size: 13px; font-variant-numeric: tabular-nums; }
  .val-card.brimo .val-fig-value.total { color: var(--brimo-strong); }
  .val-card.mybca .val-fig-value.total { color: var(--mybca-strong); }
  .val-card.seabank .val-fig-value.total { color: var(--seabank-strong); }
  .val-meta { display: flex; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--fg-subtle); }
  .val-actions { padding: 10px 14px; background: var(--bg-input); display: flex; gap: 8px; justify-content: flex-end; border-top: 1px solid var(--border); }
  .btn {
    font-family: inherit; font-size: 13px; font-weight: 600;
    border: 1px solid var(--border-strong); background: var(--bg-elev); color: var(--fg);
    padding: 7px 14px; border-radius: 6px; cursor: pointer; transition: all 0.15s;
    display: inline-flex; align-items: center; gap: 6px;
  }
  .btn:hover { background: var(--bg-input); }
  .btn.small { padding: 5px 10px; font-size: 12px; }
  .btn.success { background: var(--success); color: white; border-color: var(--success); }
  .btn.success:hover { filter: brightness(1.05); }
  .btn.danger { background: var(--danger); color: white; border-color: var(--danger); }
  .btn.danger:hover { filter: brightness(1.05); }
  .btn.ghost { background: transparent; border-color: transparent; color: var(--fg-muted); }
  .btn.ghost:hover { color: var(--fg); background: var(--bg-input); }

  .filter-bar { padding: 14px 18px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; border-bottom: 1px solid var(--border); background: var(--bg-surface); }
  .search-box { flex: 1; min-width: 200px; position: relative; }
  .search-box input {
    width: 100%; background: var(--bg-elev);
    border: 1px solid var(--border); color: var(--fg);
    padding: 8px 12px 8px 34px; border-radius: var(--radius-sm);
    font-family: inherit; font-size: 13px; outline: none;
  }
  .search-box input:focus { border-color: var(--brimo); }
  .search-box svg { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--fg-subtle); width: 15px; height: 15px; }
  .filter-select {
    background: var(--bg-elev); border: 1px solid var(--border); color: var(--fg);
    padding: 7px 26px 7px 12px; border-radius: var(--radius-sm);
    font-family: inherit; font-size: 13px; cursor: pointer;
    appearance: none;
    background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='%2394a5be'><path d='M5.23 7.21a.75.75 0 011.06.02L10 11.06l3.71-3.83a.75.75 0 011.08 1.04l-4.25 4.4a.75.75 0 01-1.08 0l-4.25-4.4a.75.75 0 01.02-1.06z'/></svg>");
    background-repeat: no-repeat; background-position: right 6px center; background-size: 18px;
  }
  .pill {
    background: var(--bg-elev); border: 1px solid var(--border); color: var(--fg);
    padding: 6px 12px; border-radius: 999px;
    font-family: inherit; font-size: 12px; cursor: pointer;
    transition: background 0.15s, border-color 0.15s, color 0.15s;
  }
  .pill:hover:not(:disabled) { background: var(--bg-input); border-color: var(--accent, var(--brimo)); }
  .pill:disabled { opacity: 0.4; cursor: not-allowed; }
  .pill.active {
    background: var(--accent, var(--brimo));
    border-color: var(--accent, var(--brimo));
    color: #fff;
  }
  .pill.active:hover { background: var(--accent, var(--brimo)); }
  .history-table-wrap { overflow-x: auto; }
  table.history { width: 100%; border-collapse: collapse; font-size: 13px; }
  table.history th, table.history td { text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--border); }
  table.history th { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--fg-subtle); font-weight: 600; background: var(--bg-surface); position: sticky; top: 0; }
  table.history tbody tr:hover { background: var(--bg-surface); }
  table.history tbody tr:last-child td { border-bottom: none; }
  table.history .col-tx { font-family: 'JetBrains Mono', monospace; font-size: 12px; color: var(--fg-muted); font-weight: 600; }
  table.history .col-amount { font-weight: 700; font-variant-numeric: tabular-nums; }
  table.history .col-time { color: var(--fg-muted); font-size: 12px; font-family: 'JetBrains Mono', monospace; white-space: nowrap; }
  table.history .col-ref { font-family: 'JetBrains Mono', monospace; font-size: 12px; }

  #toast-container { position: fixed; bottom: 20px; right: 20px; display: flex; flex-direction: column; gap: 10px; z-index: 1000; max-width: 340px; }
  .toast {
    background: var(--bg-elev); border: 1px solid var(--border);
    border-left: 3px solid var(--info); border-radius: var(--radius-md);
    padding: 12px 14px; box-shadow: var(--shadow-lg);
    animation: toast-in 0.25s ease-out; font-size: 13px;
    display: flex; align-items: center; gap: 10px;
  }
  .toast.success { border-left-color: var(--success); }
  .toast.danger { border-left-color: var(--danger); }
  @keyframes toast-in { from { opacity: 0; transform: translateX(20px); } to { opacity: 1; transform: translateX(0); } }

  /* v4.9.0 A3.5: Callback detail drawer (slide-in from right + backdrop) */
  .drawer-backdrop {
    position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5);
    z-index: 1100; opacity: 0; pointer-events: none;
    transition: opacity 0.2s ease-out;
  }
  .drawer-backdrop.open { opacity: 1; pointer-events: auto; }
  .drawer-panel {
    position: fixed; top: 0; right: 0; height: 100vh;
    width: min(680px, 100vw); background: var(--bg-shell);
    border-left: 1px solid var(--border); box-shadow: var(--shadow-lg);
    z-index: 1101; transform: translateX(100%);
    transition: transform 0.25s ease-out;
    display: flex; flex-direction: column;
    overflow: hidden;
  }
  .drawer-panel.open { transform: translateX(0); }
  .drawer-header {
    padding: 14px 18px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    background: var(--bg-elev); flex-shrink: 0;
  }
  .drawer-title { font-size: 14px; font-weight: 700; color: var(--fg); margin: 0; }
  .drawer-subtitle { font-size: 11px; color: var(--fg-subtle); margin-top: 2px; font-family: 'JetBrains Mono', monospace; }
  .drawer-close {
    width: 32px; height: 32px; border-radius: var(--radius-sm);
    background: transparent; border: 1px solid var(--border); color: var(--fg);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; font-size: 18px; line-height: 1;
  }
  .drawer-close:hover { background: var(--bg-input); }
  .drawer-body { flex: 1; overflow-y: auto; padding: 18px; }
  .drawer-section { margin-bottom: 20px; }
  .drawer-section h4 { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--fg-subtle); margin: 0 0 8px 0; }
  .drawer-info-grid { display: grid; grid-template-columns: 140px 1fr; gap: 6px 12px; font-size: 12px; }
  .drawer-info-grid dt { color: var(--fg-subtle); }
  .drawer-info-grid dd { margin: 0; color: var(--fg); word-break: break-word; }
  .drawer-timeline { display: flex; flex-direction: column; gap: 10px; }
  .drawer-attempt {
    border: 1px solid var(--border); border-left: 3px solid var(--border-strong);
    border-radius: var(--radius-sm); padding: 12px 14px;
    background: var(--bg-elev); font-size: 12px;
  }
  .drawer-attempt.DELIVERED { border-left-color: var(--success); }
  .drawer-attempt.DEAD_4XX, .drawer-attempt.DEAD_EXHAUSTED, .drawer-attempt.SSRF_REJECT { border-left-color: var(--danger); }
  .drawer-attempt.RETRY, .drawer-attempt.REDIRECT, .drawer-attempt.NET_ERROR, .drawer-attempt.TIMEOUT { border-left-color: var(--warning); }
  .drawer-attempt-head {
    display: flex; align-items: center; gap: 8px; margin-bottom: 8px;
    flex-wrap: wrap;
  }
  .drawer-attempt-num { font-weight: 700; }
  .drawer-outcome-badge {
    font-size: 10px; font-weight: 700; text-transform: uppercase;
    padding: 2px 8px; border-radius: var(--radius-pill);
    letter-spacing: 0.04em;
  }
  .drawer-pre {
    background: var(--bg-input); border: 1px solid var(--border);
    border-radius: var(--radius-sm); padding: 8px 10px;
    font-family: 'JetBrains Mono', monospace; font-size: 11px;
    max-height: 200px; overflow: auto; white-space: pre-wrap; word-break: break-word;
    margin: 6px 0 0 0;
  }
  .drawer-actions {
    padding: 12px 18px; border-top: 1px solid var(--border);
    display: flex; gap: 8px; flex-wrap: wrap; flex-shrink: 0;
    background: var(--bg-elev);
  }

  @media (max-width: 900px) {
    .app { grid-template-columns: 1fr; }
    .sidebar {
      position: static; height: auto; max-height: 50vh; overflow-y: auto;
      border-right: none; border-bottom: 1px solid var(--border);
    }
    .stats-grid { grid-template-columns: repeat(2, 1fr); }
    /* v4.8.1: 5 tracks (status-bar + detail + amount + chip + delete) matching 5 visible children
       setelah queue-id + bank-badge hidden. Pre-v4.8.1 bug: 4 tracks → chip collide dengan
       32px delete track → "PROCESSING" text terpotong (§15 R3 incident).
       v4.8.4 R-02: +1 track aging (6 total). Aging hide di ≤500px via display:none (precedent .status-message). */
    .queue-row { grid-template-columns: 6px 1fr auto auto auto 32px; gap: 8px; }
    .queue-row .queue-id, .queue-row .bank-badge { display: none; }
  }
  @media (max-width: 500px) {
    main { padding: 16px; padding-bottom: calc(16px + env(safe-area-inset-bottom)); }
    .stats-grid { gap: 10px; }
    .stat-card { padding: 12px 14px; }
    .stat-value { font-size: 22px; }
    .val-grid { grid-template-columns: 1fr; padding: 12px; }
    .bank-compare { grid-template-columns: 1fr; gap: 8px; }
    .dead-banner-cta { display: block; margin-left: 0; margin-top: 4px; }
    .drawer-panel { width: 100vw; }
    .drawer-info-grid { grid-template-columns: 1fr; gap: 2px 0; }
    .drawer-info-grid dt { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; margin-top: 6px; }
    /* Prevent iOS auto-zoom on input focus — min 16px font */
    .search-box input, .filter-select,
    input[type="date"], input[type="text"], input[type="password"] {
      font-size: 16px;
    }
    /* Toggles jadi compact di mobile — tetap tampil tapi narrower */
    .aa-toggle, .ts-toggle { font-size: 11px; padding: 7px 10px; }
    /* Queue row ketat di mobile — hide status message panjang + aging, keep chip only */
    .queue-row .status-message { display: none; }
    .queue-row .queue-age { display: none; }
    .status-cell { min-width: 0; }
    /* Pagination info stacks di bawah buttons kalau sempit */
    .pagination-bar { font-size: 11px; }
    /* Date range bar — labels wrap jadi dua baris */
    #date-range-bar label { flex: 1 1 100%; justify-content: space-between; }
    #date-range-bar input[type="date"] { flex: 1; min-width: 0; }
  }
  @media (max-width: 380px) {
    .stats-grid { grid-template-columns: 1fr; }
    /* Hide label text only (keep status dot visible) — icon-only toggles di layar super sempit */
    .header-actions .aa-toggle-text, .header-actions .ts-toggle-text { display: none; }
  }
  /* Touch devices: raise min-height actionable elements ke 44px recommended */
  @media (pointer: coarse) {
    .pill, .btn.small, .bot-action-btn, .filter-select,
    input[type="date"] { min-height: 40px; padding-top: 8px; padding-bottom: 8px; }
    .icon-btn { width: 40px; height: 40px; }
    .queue-delete { width: 40px; height: 40px; }
  }
  /* Nicer tap feedback di iOS — zero-out native blue flash + add subtle overlay */
  button, .pill, .bot-action-btn, .filter-select, .icon-btn, .tab, .bot-tab {
    -webkit-tap-highlight-color: transparent;
  }
</style>
</head>
<body>
<div class="app">

  <aside class="sidebar">
    <div class="brand">
      <div class="brand-mark">TC</div>
      <div class="brand-title">
        <div class="name">Transfer Center</div>
        <div class="sub">v2.0 · unified</div>
      </div>
    </div>

    <div class="sidebar-section-label">
      <span>Bot Fleet</span>
      <span id="bot-online-count" class="mono">—</span>
    </div>
    <div class="bot-tabs">
      <button class="bot-tab active" data-tab="running" onclick="switchBotTab('running')">Running <span id="tab-running-count" class="mono">0</span></button>
      <button class="bot-tab" data-tab="stopped" onclick="switchBotTab('stopped')">Stopped <span id="tab-stopped-count" class="mono">0</span></button>
    </div>
    <div class="bot-list" id="bot-list">
      <div class="empty" style="padding: 12px 6px; font-size: 12px;">Memuat…</div>
    </div>

    <div class="sidebar-footer">
      <div class="user-avatar">A</div>
      <div>
        <div style="color: var(--fg); font-weight: 600; font-size: 12px;">admin</div>
        <div style="font-size: 10px;" id="session-time">signed in</div>
      </div>
      <button class="icon-btn" style="margin-left: auto; width: 28px; height: 28px;" title="Sign out" onclick="handleLogout()">
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/></svg>
      </button>
    </div>
  </aside>

  <main>
    <div class="top-header">
      <div class="page-title">
        <h1>Command Center</h1>
        <div class="subtitle">Kelola validasi transfer BRImo, myBCA, dan SeaBank di satu tempat</div>
      </div>
      <div class="header-actions">
        <a class="icon-btn" href="/terminal" title="Terminal — realtime log grid per-bot" style="text-decoration:none; display:inline-flex; align-items:center; justify-content:center;">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
        </a>
        <button class="icon-btn" onclick="toggleTheme()" title="Toggle theme">
          <svg id="theme-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>
        </button>
        <button class="icon-btn" onclick="refreshAll()" title="Refresh">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>
        </button>
        <button class="icon-btn" onclick="window.location.href='/tailscale/register'" title="Tailscale Register (add HP/RDP baru ke VPN)">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s-8-4.5-8-11.8A8 8 0 0 1 12 2a8 8 0 0 1 8 8.2c0 7.3-8 11.8-8 11.8z"/><circle cx="12" cy="10" r="3"/></svg>
        </button>
        <button class="ts-toggle" id="ts-toggle" onclick="toggleAutoAccept()" title="Toggle Tailscale Auto-Accept (max 1 jam)">
          <span class="ts-toggle-dot" id="ts-toggle-dot"></span>
          <span class="ts-toggle-text" id="ts-toggle-text">Auto-Accept: OFF</span>
        </button>
        <button class="aa-toggle" id="aa-toggle" onclick="toggleAutoApprove()" title="Toggle Auto-Approve — SEMUA transaksi (brimo+mybca+seabank) di-approve otomatis tanpa review admin">
          <span class="aa-toggle-dot" id="aa-toggle-dot"></span>
          <span class="aa-toggle-text" id="aa-toggle-text">Auto-Approve: OFF</span>
        </button>
      </div>
    </div>

    <!-- Warning banner saat Auto-Approve ON -->
    <div class="aa-warning" id="aa-warning" style="display:none">
      <strong>Auto-Approve AKTIF</strong> — SEMUA transaksi (BRImo + myBCA + SeaBank) di-approve otomatis tanpa review admin. Pastikan matikan kembali setelah selesai.
    </div>

    <!-- v4.8.0 A2.4: Sticky top banner DEAD callback last 24h -->
    <div class="dead-banner" id="dead-banner" style="display:none" onclick="scrollToCallbackFilter('DEAD')">
      <div class="dead-banner-content">
        <span class="dead-banner-icon"></span>
        <div>
          <strong>Callback DEAD terdeteksi:</strong>
          <span id="dead-banner-count">0</span> callback gagal delivery 24 jam terakhir (sudah max retry 5× atau 4xx dari receiver).
          <span class="dead-banner-cta">Klik untuk filter DEAD →</span>
        </div>
      </div>
    </div>

    <div class="stats-grid">
      <div class="stat-card" style="--accent: var(--brimo);">
        <div class="stat-label">Transaksi hari ini</div>
        <div class="stat-value num-tab" id="stat-count">—</div>
        <div class="stat-delta" id="stat-count-sub">memuat…</div>
      </div>
      <div class="stat-card" style="--accent: var(--success);">
        <div class="stat-label">Nilai hari ini</div>
        <div class="stat-value small num-tab" id="stat-sum">—</div>
        <div class="stat-delta" id="stat-sum-sub">memuat…</div>
      </div>
      <div class="stat-card" style="--accent: var(--mybca);">
        <div class="stat-label">Success rate</div>
        <div class="stat-value num-tab" id="stat-rate">—</div>
        <div class="stat-delta" id="stat-rate-sub">memuat…</div>
      </div>
      <div class="stat-card" style="--accent: var(--info);">
        <div class="stat-label">Avg processing</div>
        <div class="stat-value num-tab" id="stat-avg">—</div>
        <div class="stat-delta" id="stat-avg-sub">memuat…</div>
      </div>
      <!-- v4.8.0 A2.1-A2.3: Callback metrics cards -->
      <div class="stat-card" style="--accent: var(--success);">
        <div class="stat-label">Callback delivery rate</div>
        <div class="stat-value num-tab" id="stat-cb-rate">—</div>
        <div class="stat-delta" id="stat-cb-rate-sub">memuat…</div>
      </div>
      <div class="stat-card" style="--accent: var(--info);">
        <div class="stat-label">Callback latency</div>
        <div class="stat-value num-tab" id="stat-cb-latency">—</div>
        <div class="stat-delta" id="stat-cb-latency-sub">memuat…</div>
      </div>
      <div class="stat-card stat-card-clickable" style="--accent: var(--danger);" onclick="scrollToCallbackFilter('DEAD')" title="Klik untuk filter DEAD">
        <div class="stat-label">DEAD callbacks</div>
        <div class="stat-value num-tab" id="stat-cb-dead">—</div>
        <div class="stat-delta" id="stat-cb-dead-sub">memuat…</div>
      </div>
    </div>

    <!-- v4.8.0 A2.6: Per-bank mini-cards comparison -->
    <div class="bank-compare" id="bank-compare">
      <div class="bank-compare-card" style="--bank-accent: var(--brimo);" data-bank="brimo">
        <div class="bank-compare-label">BRImo</div>
        <div class="bank-compare-row"><span>Volume</span><span class="num-tab" id="bank-brimo-count">—</span></div>
        <div class="bank-compare-row"><span>Nilai</span><span class="num-tab" id="bank-brimo-sum">—</span></div>
        <div class="bank-compare-row"><span>Success rate</span><span class="num-tab" id="bank-brimo-rate">—</span></div>
      </div>
      <div class="bank-compare-card" style="--bank-accent: var(--mybca);" data-bank="mybca">
        <div class="bank-compare-label">myBCA</div>
        <div class="bank-compare-row"><span>Volume</span><span class="num-tab" id="bank-mybca-count">—</span></div>
        <div class="bank-compare-row"><span>Nilai</span><span class="num-tab" id="bank-mybca-sum">—</span></div>
        <div class="bank-compare-row"><span>Success rate</span><span class="num-tab" id="bank-mybca-rate">—</span></div>
      </div>
      <div class="bank-compare-card" style="--bank-accent: var(--seabank);" data-bank="seabank">
        <div class="bank-compare-label">SeaBank</div>
        <div class="bank-compare-row"><span>Volume</span><span class="num-tab" id="bank-seabank-count">—</span></div>
        <div class="bank-compare-row"><span>Nilai</span><span class="num-tab" id="bank-seabank-sum">—</span></div>
        <div class="bank-compare-row"><span>Success rate</span><span class="num-tab" id="bank-seabank-rate">—</span></div>
      </div>
    </div>

    <div class="tabs-wrap">
      <div class="tabs">
        <button class="tab active" data-tab="all" onclick="switchTab('all')">Semua <span class="tab-notif" data-count="0">0</span></button>
        <button class="tab" data-tab="brimo" onclick="switchTab('brimo')">BRImo <span class="tab-notif" data-count="0">0</span></button>
        <button class="tab" data-tab="mybca" onclick="switchTab('mybca')">myBCA <span class="tab-notif" data-count="0">0</span></button>
        <button class="tab" data-tab="seabank" onclick="switchTab('seabank')">SeaBank <span class="tab-notif" data-count="0">0</span></button>
      </div>
      <div class="tabs-tools">
        <div class="status-pill" id="socket-status">
          <span class="dot"></span>
          <span id="socket-status-label">Connecting…</span>
        </div>
      </div>
    </div>

    <!-- Tailscale Pending Register — muncul saat ada request + auto-accept OFF -->
    <section class="section ts-pending-section" id="ts-pending-section">
      <div class="section-header">
        <h3>
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s-8-4.5-8-11.8A8 8 0 0 1 12 2a8 8 0 0 1 8 8.2c0 7.3-8 11.8-8 11.8z"/><circle cx="12" cy="10" r="3"/></svg>
          Tailscale — Permintaan Register
          <span class="count-chip" id="ts-pending-count">0</span>
        </h3>
        <div class="section-actions">
          <span style="font-size: 11px; color: var(--fg-muted);">Auto-accept OFF · perlu approval admin</span>
        </div>
      </div>
      <div class="ts-pending-grid" id="ts-pending-grid"></div>
    </section>

    <section class="section">
      <div class="section-header">
        <h3>Antrian transfer <span class="count-chip" id="queue-count">0</span></h3>
      </div>
      <div class="queue-list" id="queue-list">
        <div class="empty"><span class="emoji">📥</span>Belum ada antrian</div>
      </div>
    </section>

    <section class="section">
      <div class="section-header">
        <h3>Menunggu keputusan <span class="count-chip" id="val-count">0</span></h3>
      </div>
      <div class="val-grid" id="val-grid">
        <div class="empty" style="grid-column: 1/-1;"><span class="emoji">✅</span>All caught up! Tidak ada validasi menunggu.</div>
      </div>
    </section>

    <section class="section">
      <div class="section-header">
        <h3>Riwayat transaksi</h3>
      </div>
      <div class="filter-bar">
        <div class="search-box">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
          <input type="text" id="search-input" placeholder="Cari TX ID, rekening, nama penerima, ref number…" oninput="onFilterChange()">
        </div>
        <select class="filter-select" id="filter-status" onchange="onFilterChange()">
          <option value="all">Semua status</option>
          <option value="SUCCESS">Success</option>
          <option value="FAILED">Failed</option>
        </select>
        <select class="filter-select" id="filter-callback" onchange="onFilterChange()">
          <option value="all">Semua callback</option>
          <option value="NONE">No callback</option>
          <option value="PENDING">Pending</option>
          <option value="DELIVERED">Delivered</option>
          <option value="DEAD">Dead</option>
        </select>
      </div>
      <div class="filter-bar" id="date-range-bar" style="margin-top:-8px; flex-wrap:wrap; gap:8px;">
        <button class="pill" type="button" onclick="applyPreset('today')" id="preset-today">Hari ini</button>
        <button class="pill" type="button" onclick="applyPreset('yesterday')" id="preset-yesterday">Kemarin</button>
        <button class="pill" type="button" onclick="applyPreset('7d')" id="preset-7d">7 hari</button>
        <button class="pill" type="button" onclick="applyPreset('30d')" id="preset-30d">30 hari</button>
        <button class="pill" type="button" onclick="applyPreset('90d')" id="preset-90d">90 hari</button>
        <label style="display:flex;align-items:center;gap:6px;color:var(--fg-subtle);font-size:12px;">
          Dari <input type="date" id="filter-from" onchange="onDateRangeChange()" class="filter-select" style="padding:4px 8px;">
        </label>
        <label style="display:flex;align-items:center;gap:6px;color:var(--fg-subtle);font-size:12px;">
          Sampai <input type="date" id="filter-to" onchange="onDateRangeChange()" class="filter-select" style="padding:4px 8px;">
        </label>
        <button class="pill" type="button" onclick="clearDateRange()" style="margin-left:auto;">Reset</button>
      </div>
      <div class="history-table-wrap">
        <table class="history">
          <thead>
            <tr>
              <th>Waktu</th>
              <th>TX ID</th>
              <th>App</th>
              <th>Bot</th>
              <th>Rekening Tujuan</th>
              <th>Bank Tujuan</th>
              <th>Nominal</th>
              <th>Status</th>
              <th>Bukti</th>
              <th>Callback</th>
              <th>Aksi</th>
            </tr>
          </thead>
          <tbody id="history-tbody">
            <tr><td colspan="11" style="text-align:center; padding: 24px; color: var(--fg-subtle);">Memuat…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pagination-bar" id="pagination-bar" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;padding:8px 4px;color:var(--fg-subtle);font-size:12px;">
        <span id="pagination-info">—</span>
        <div style="display:flex;gap:8px;">
          <button class="pill" type="button" id="btn-prev-page" onclick="changePage(-1)" disabled>‹ Prev</button>
          <button class="pill" type="button" id="btn-next-page" onclick="changePage(1)" disabled>Next ›</button>
        </div>
      </div>
    </section>

  </main>
</div>

<div id="toast-container"></div>

<!-- v4.9.0 A3.5: Callback Detail Drawer -->
<div class="drawer-backdrop" id="drawer-backdrop" onclick="closeDrawer()"></div>
<aside class="drawer-panel" id="drawer-panel" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
  <div class="drawer-header">
    <div>
      <h3 class="drawer-title" id="drawer-title">Callback Detail</h3>
      <div class="drawer-subtitle" id="drawer-subtitle">—</div>
    </div>
    <button type="button" class="drawer-close" onclick="closeDrawer()" aria-label="Close">&times;</button>
  </div>
  <div class="drawer-body" id="drawer-body">
    <div style="padding: 24px; text-align: center; color: var(--fg-subtle); font-size: 13px;">Memuat…</div>
  </div>
  <div class="drawer-actions" id="drawer-actions">
    <button type="button" class="pill" onclick="exportEvidenceMd()" id="drawer-export">Download Evidence (.md)</button>
    <button type="button" class="pill" onclick="copyDrawerJson()" id="drawer-copy">Copy JSON</button>
    <button type="button" class="pill" id="drawer-replay" style="display:none;background:var(--danger);border-color:var(--danger);color:#fff;" onclick="drawerReplay()">Replay</button>
  </div>
</aside>

<script src="/socket.io/socket.io.js"></script>
<script>
  // ------- State -------
  let currentTab = 'all';
  let socket;

  // ------- Theme -------
  function toggleTheme() {
    const root = document.documentElement;
    const cur = root.getAttribute('data-theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const next = !cur ? (prefersDark ? 'light' : 'dark') : (cur === 'dark' ? 'light' : 'dark');
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('tcc-theme', next); } catch(_) {}
    updateThemeIcon();
  }
  function updateThemeIcon() {
    const theme = document.documentElement.getAttribute('data-theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const icon = document.getElementById('theme-icon');
    if (theme === 'dark') {
      icon.innerHTML = '<path d="M12 3a6.36 6.36 0 0 0 9 9 9 9 0 1 1-9-9Z"/>';
    } else {
      icon.innerHTML = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>';
    }
  }
  try { const s = localStorage.getItem('tcc-theme'); if (s) document.documentElement.setAttribute('data-theme', s); } catch(_) {}
  updateThemeIcon();

  // ------- Utils -------
  function formatRupiah(n) {
    if (n === null || n === undefined) return 'Rp —';
    return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(Number(n));
  }
  // Fix v4.9.2 B-A2: Force timeZone 'Asia/Jakarta' — defense-in-depth untuk
  // operator di tz non-WIB. Tanpa opsi ini, formatter pakai browser local tz.
  function formatTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Jakarta' });
  }
  function formatDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
  }
  function initials(name) {
    if (!name) return '?';
    const parts = String(name).trim().split(/\\s+/);
    return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }
  // Mapping bank identity. Tambah entry baru di sini untuk support fleet baru.
  const BANK_LABELS = {
    brimo:   { label: 'BRImo',   short: 'BRI' },
    mybca:   { label: 'myBCA',   short: 'BCA' },
    seabank: { label: 'SeaBank', short: 'SeaBank' }
  };
  function bankLabel(app_source)  { return BANK_LABELS[app_source]?.label || app_source; }
  function bankShort(app_source)  { return BANK_LABELS[app_source]?.short || app_source; }
  function bankPill(app_source) {
    return \`<span class="bank-badge \${app_source}">\${bankLabel(app_source)}</span>\`;
  }
  function el(id) { return document.getElementById(id); }
  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function displayMessage(status, message) {
    // Kalau SUCCESS, backend biasanya store JSON blob dari bot payload (ref_number, details).
    // Cek: kalau raw JSON, extract ref_number saja. Kalau text plain, tampilkan.
    if (!message) {
      return status === 'FAILED'
        ? '<div class="status-message empty">(no reason)</div>'
        : '';
    }
    let text = String(message);
    // Coba parse JSON untuk pesan bot yang dikirim as JSON string
    if (text.startsWith('{')) {
      try {
        const obj = JSON.parse(text);
        text = obj.text || obj.reason || obj.message || (obj.ref_number ? \`Ref: \${obj.ref_number}\` : text);
      } catch (_) { /* fall through, tampilkan as-is */ }
    }
    return \`<div class="status-message" title="\${escapeHtml(text)}">\${escapeHtml(text)}</div>\`;
  }

  // ------- Tabs -------
  function switchTab(tab) {
    currentTab = tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelector(\`.tab[data-tab="\${tab}"]\`).classList.add('active');
    reloadSections();
  }

  // ------- Notif badges -------
  function setNotifBadge(tab, count) {
    const badge = document.querySelector(\`.tab[data-tab="\${tab}"] .tab-notif\`);
    if (!badge) return;
    const prev = parseInt(badge.dataset.count) || 0;
    badge.textContent = count;
    badge.dataset.count = count;
    if (count > prev) {
      badge.classList.remove('pulse');
      void badge.offsetWidth;
      badge.classList.add('pulse');
    }
  }

  // ------- Toast -------
  function showToast(kind, msg) {
    const c = el('toast-container');
    const t = document.createElement('div');
    t.className = 'toast ' + kind;
    const emoji = kind === 'success' ? '✅' : kind === 'danger' ? '⛔' : '🔔';
    t.innerHTML = \`<span>\${emoji}</span><span>\${msg}</span>\`;
    c.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity 0.3s, transform 0.3s';
      t.style.opacity = '0';
      t.style.transform = 'translateX(20px)';
      setTimeout(() => t.remove(), 300);
    }, 3800);
  }

  // ------- Load stats -------
  async function loadStats() {
    try {
      const res = await fetch('/api/stats');
      const s = await res.json();
      el('stat-count').textContent = (s.today_count ?? 0).toLocaleString('id-ID');
      el('stat-count-sub').textContent = Object.keys(BANK_LABELS)
        .map(src => \`\${bankLabel(src)} \${s.by_bank?.[src]?.count ?? 0}\`)
        .join(' · ');
      el('stat-sum').textContent = formatRupiah(s.today_sum || 0);
      el('stat-sum-sub').textContent = \`\${s.success_count ?? 0} sukses · \${s.failed_count ?? 0} gagal\`;
      el('stat-rate').innerHTML = s.success_rate === null ? '—' : \`\${(s.success_rate * 100).toFixed(1)}<span class="unit">%</span>\`;
      el('stat-rate-sub').textContent = s.today_count > 0 ? \`\${s.success_count}/\${s.success_count + s.failed_count} berhasil\` : 'belum ada transaksi';
      if (s.avg_processing_sec === null) {
        el('stat-avg').textContent = '—';
        el('stat-avg-sub').textContent = 'belum ada sukses';
      } else {
        const m = Math.floor(s.avg_processing_sec / 60);
        const sec = s.avg_processing_sec % 60;
        el('stat-avg').innerHTML = m > 0 ? \`\${m}<span class="unit">m \${sec}s</span>\` : \`\${sec}<span class="unit">s</span>\`;
        el('stat-avg-sub').textContent = 'dari task SUCCESS hari ini';
      }

      // v4.8.0 A2.1-A2.4: Callback metrics cards + DEAD banner
      const cb = s.callback || {};
      if (cb.delivery_rate === null || cb.delivery_rate === undefined) {
        el('stat-cb-rate').textContent = '—';
        el('stat-cb-rate-sub').textContent = 'belum ada callback terminal';
      } else {
        el('stat-cb-rate').innerHTML = \`\${(cb.delivery_rate * 100).toFixed(1)}<span class="unit">%</span>\`;
        el('stat-cb-rate-sub').textContent = \`\${cb.delivered}/\${cb.terminal} delivered\`;
      }
      if (cb.avg_latency_sec == null) {
        el('stat-cb-latency').textContent = '—';
        el('stat-cb-latency-sub').textContent = 'belum ada callback delivered';
      } else {
        const ms = cb.avg_latency_sec;
        el('stat-cb-latency').innerHTML = ms >= 60
          ? \`\${Math.floor(ms / 60)}<span class="unit">m \${ms % 60}s</span>\`
          : \`\${ms}<span class="unit">s</span>\`;
        el('stat-cb-latency-sub').textContent = \`avg · max \${cb.max_latency_sec ?? '—'}s · \${cb.latency_samples} sample\`;
      }
      el('stat-cb-dead').textContent = (cb.dead ?? 0).toLocaleString('id-ID');
      el('stat-cb-dead-sub').textContent = cb.pending
        ? \`\${cb.pending} pending retry\`
        : (cb.dead > 0 ? 'periode ini' : 'bersih');

      // Sticky DEAD banner — show kalau dead_24h > 0 (independent dari period)
      const banner = el('dead-banner');
      if (banner) {
        if ((cb.dead_24h ?? 0) > 0) {
          el('dead-banner-count').textContent = cb.dead_24h;
          banner.style.display = 'block';
        } else {
          banner.style.display = 'none';
        }
      }

      // v4.8.0 A2.6: Per-bank comparison cards
      for (const bank of ['brimo', 'mybca', 'seabank']) {
        const b = s.by_bank?.[bank] || {};
        const cEl = el(\`bank-\${bank}-count\`);
        const sEl = el(\`bank-\${bank}-sum\`);
        const rEl = el(\`bank-\${bank}-rate\`);
        if (cEl) cEl.textContent = (b.count ?? 0).toLocaleString('id-ID');
        if (sEl) sEl.textContent = formatRupiah(b.sum || 0);
        if (rEl) rEl.innerHTML = b.success_rate === null || b.success_rate === undefined
          ? '—'
          : \`\${(b.success_rate * 100).toFixed(1)}<span class="unit">%</span>\`;
      }
    } catch (e) { console.error('loadStats', e); }
  }

  // v4.8.0 A2.3/A2.4 — scroll + set callback filter dropdown + reload
  function scrollToCallbackFilter(status) {
    const sel = el('filter-callback');
    if (sel) {
      sel.value = status;
      historyOffset = 0;
      loadHistory();
    }
    const tbody = el('history-tbody');
    if (tbody) tbody.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // v4.9.0 A3.5: Callback Detail Drawer
  let currentDrawerTaskId = null;
  let currentDrawerDetail = null;

  function openCallbackDetail(taskId) {
    currentDrawerTaskId = taskId;
    currentDrawerDetail = null;
    el('drawer-subtitle').textContent = taskId;
    el('drawer-body').innerHTML = '<div style="padding: 24px; text-align: center; color: var(--fg-subtle); font-size: 13px;">Memuat…</div>';
    el('drawer-replay').style.display = 'none';
    el('drawer-backdrop').classList.add('open');
    el('drawer-panel').classList.add('open');
    document.body.style.overflow = 'hidden';
    fetchDrawerDetail(taskId);
  }

  // v2.1.0 F5 (Issue 3): hash deep-link #task=TRX-xxx → auto-open drawer.
  // Dipakai oleh engine-banking Accounts.jsx toast bukti link.
  function parseTaskHash() {
    const m = (location.hash || '').match(/task=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }
  function handleTaskHash() {
    const taskId = parseTaskHash();
    if (taskId && taskId !== currentDrawerTaskId) openCallbackDetail(taskId);
  }
  // Initial parse on load — kalau tab dibuka langsung dengan hash
  if (parseTaskHash()) setTimeout(handleTaskHash, 100);  // defer biar DOM drawer siap
  // Live hashchange — kalau user ganti tab back/forward atau paste link baru
  window.addEventListener('hashchange', handleTaskHash);

  function closeDrawer() {
    el('drawer-backdrop').classList.remove('open');
    el('drawer-panel').classList.remove('open');
    document.body.style.overflow = '';
    currentDrawerTaskId = null;
    currentDrawerDetail = null;
  }

  async function fetchDrawerDetail(taskId) {
    try {
      const res = await fetch(\`/api/dashboard/callbacks/\${encodeURIComponent(taskId)}\`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'failed' }));
        el('drawer-body').innerHTML = \`<div style="padding: 24px; text-align: center; color: var(--danger); font-size: 13px;">Error: \${escapeHtml(err.error || 'unknown')}</div>\`;
        return;
      }
      const data = await res.json();
      currentDrawerDetail = data;
      renderDrawerContent(data);
      if (data.transfer.callback_status === 'DEAD') {
        el('drawer-replay').style.display = '';
      }
    } catch (e) {
      el('drawer-body').innerHTML = \`<div style="padding: 24px; text-align: center; color: var(--danger); font-size: 13px;">Network error: \${escapeHtml(e.message)}</div>\`;
    }
  }

  function renderDrawerContent(data) {
    const t = data.transfer;
    const parts = [];
    parts.push('<div class="drawer-section">');
    parts.push('<h4>Transfer</h4>');
    parts.push('<dl class="drawer-info-grid">');
    parts.push(\`<dt>Task ID</dt><dd class="mono">\${escapeHtml(t.task_id)}</dd>\`);
    parts.push(\`<dt>App</dt><dd>\${escapeHtml(t.app_source)}</dd>\`);
    parts.push(\`<dt>Bot alias</dt><dd>\${escapeHtml(t.bot_alias || '—')}</dd>\`);
    parts.push(\`<dt>Bank · Dest</dt><dd>\${escapeHtml(t.bank_type || '—')} · \${escapeHtml(t.dest || '—')}</dd>\`);
    parts.push(\`<dt>Amount</dt><dd>\${formatRupiah(t.amount)}</dd>\`);
    parts.push(\`<dt>Status</dt><dd><span class="status-chip \${t.transfer_status}">\${t.transfer_status}</span></dd>\`);
    parts.push(\`<dt>Ref number</dt><dd class="mono">\${escapeHtml(t.ref_number || '—')}</dd>\`);
    // Issue 3b: Bukti transfer preview di drawer detail
    if (t.bukti_url) {
      const safeBukti = escapeHtml(t.bukti_url);
      parts.push(\`<dt>Bukti</dt><dd><a href="\${safeBukti}" target="_blank" rel="noopener noreferrer" style="display:inline-block;line-height:0;" title="Lihat bukti full (new tab)">
        <img src="\${safeBukti}" alt="Bukti transfer" loading="lazy" style="max-width:180px;max-height:280px;border:1px solid var(--border);border-radius:6px;background:var(--bg-subtle);" onerror="this.outerHTML='<span style=color:var(--danger);font-size:11px;>⚠ bukti unavailable</span>'">
      </a></dd>\`);
    }
    parts.push(\`<dt>Created</dt><dd>\${formatDateTime(t.created_at)}</dd>\`);
    parts.push(\`<dt>Completed</dt><dd>\${formatDateTime(t.updated_at)}</dd>\`);
    parts.push('</dl></div>');

    parts.push('<div class="drawer-section">');
    parts.push('<h4>Callback State</h4>');
    parts.push('<dl class="drawer-info-grid">');
    parts.push(\`<dt>URL</dt><dd class="mono" style="font-size:11px;">\${escapeHtml(t.callback_url || '—')}</dd>\`);
    parts.push(\`<dt>HMAC</dt><dd>\${t.callback_secret_present ? 'Signed (HMAC-SHA256)' : 'None'}</dd>\`);
    parts.push(\`<dt>Status</dt><dd><span class="status-chip \${t.callback_status === 'DELIVERED' ? 'SUCCESS' : (t.callback_status === 'DEAD' ? 'FAILED' : 'PENDING')}">\${t.callback_status}</span></dd>\`);
    parts.push(\`<dt>Attempts</dt><dd>\${t.callback_attempts}</dd>\`);
    parts.push(\`<dt>Delivered</dt><dd>\${formatDateTime(t.callback_delivered_at)}</dd>\`);
    parts.push(\`<dt>Last attempt</dt><dd>\${formatDateTime(t.callback_last_attempt_at)}</dd>\`);
    if (t.callback_last_error) parts.push(\`<dt>Last error</dt><dd class="mono" style="color: var(--danger); font-size:11px;">\${escapeHtml(t.callback_last_error)}</dd>\`);
    parts.push('</dl></div>');

    parts.push(\`<div class="drawer-section"><h4>Delivery Timeline (\${data.total_attempts} attempt\${data.total_attempts === 1 ? '' : 's'})</h4>\`);
    if (!data.delivery_log.length) {
      parts.push('<div style="color: var(--fg-subtle); font-size: 12px; font-style: italic;">Belum ada audit log entry. Mungkin trx pre-v4.9.0 atau callback belum fire.</div>');
    } else {
      parts.push('<div class="drawer-timeline">');
      for (const log of data.delivery_log) {
        parts.push(\`<div class="drawer-attempt \${log.outcome}">\`);
        parts.push('<div class="drawer-attempt-head">');
        parts.push(\`<span class="drawer-attempt-num">Attempt \${log.attempt}</span>\`);
        parts.push(\`<span class="drawer-outcome-badge" style="background:var(--bg-input);color:var(--fg-muted);">\${log.outcome}</span>\`);
        if (log.response_status != null) parts.push(\`<span class="mono" style="font-size:11px;">HTTP \${log.response_status}</span>\`);
        parts.push(\`<span style="color: var(--fg-subtle); font-size:11px;">\${log.response_duration_ms}ms</span>\`);
        parts.push(\`<span style="color: var(--fg-subtle); font-size:11px; margin-left:auto;">\${formatDateTime(log.created_at)}</span>\`);
        parts.push('</div>');
        parts.push(\`<div style="color: var(--fg-subtle); font-size: 11px; font-family: 'JetBrains Mono', monospace;">\${escapeHtml(log.delivery_id)}</div>\`);
        parts.push(\`<div style="color: var(--fg-subtle); font-size: 11px; margin-top: 4px;">→ \${escapeHtml(log.callback_url_host)}\${escapeHtml(log.callback_url_path)}</div>\`);
        if (log.outcome_reason) parts.push(\`<div style="color: var(--warning); font-size: 11px; margin-top: 4px;">Reason: \${escapeHtml(log.outcome_reason)}</div>\`);
        if (log.response_body) {
          parts.push('<details style="margin-top: 8px;"><summary style="cursor: pointer; font-size: 11px; color: var(--info);">Response body</summary>');
          parts.push(\`<pre class="drawer-pre">\${escapeHtml(String(log.response_body))}</pre>\`);
          parts.push('</details>');
        }
        if (log.response_headers) {
          parts.push('<details style="margin-top: 6px;"><summary style="cursor: pointer; font-size: 11px; color: var(--info);">Response headers</summary>');
          let headersStr;
          try {
            const h = typeof log.response_headers === 'string' ? JSON.parse(log.response_headers) : log.response_headers;
            headersStr = JSON.stringify(h, null, 2);
          } catch (_) { headersStr = String(log.response_headers); }
          parts.push(\`<pre class="drawer-pre">\${escapeHtml(headersStr)}</pre>\`);
          parts.push('</details>');
        }
        parts.push('</div>');
      }
      parts.push('</div>');
    }
    parts.push('</div>');

    el('drawer-body').innerHTML = parts.join('');
  }

  async function copyDrawerJson() {
    if (!currentDrawerDetail) return;
    const text = JSON.stringify(currentDrawerDetail, null, 2);
    try {
      if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast('success', 'JSON ter-copy ke clipboard');
        return;
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try {
        const ok = document.execCommand('copy');
        if (ok) showToast('success', 'JSON ter-copy ke clipboard');
        else throw new Error('execCommand returned false');
      } finally { document.body.removeChild(ta); }
    } catch (e) {
      showToast('danger', 'Copy gagal: ' + e.message);
    }
  }

  function exportEvidenceMd() {
    if (!currentDrawerTaskId) return;
    const url = \`/api/dashboard/callbacks/\${encodeURIComponent(currentDrawerTaskId)}/evidence.md\`;
    const a = document.createElement('a');
    a.href = url;
    a.download = \`evidence-\${currentDrawerTaskId}.md\`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast('success', 'Evidence .md diunduh');
  }

  async function drawerReplay() {
    if (!currentDrawerTaskId) return;
    const btn = el('drawer-replay');
    btn.disabled = true; btn.textContent = 'Replay…';
    try {
      const res = await fetch(\`/api/dashboard/callbacks/replay/\${encodeURIComponent(currentDrawerTaskId)}\`, { method: 'POST' });
      const payload = await res.json();
      if (res.ok && payload.success) {
        showToast('success', \`Replay \${currentDrawerTaskId} terjadwal\`);
        setTimeout(() => { fetchDrawerDetail(currentDrawerTaskId); loadHistory(); loadStats(); }, 1500);
      } else {
        showToast('danger', \`Replay gagal: \${payload.reason || 'unknown'}\`);
      }
    } catch (e) {
      showToast('danger', 'Replay error: ' + e.message);
    } finally {
      btn.disabled = false; btn.textContent = 'Replay';
    }
  }

  // ESC key closes drawer
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el('drawer-backdrop').classList.contains('open')) closeDrawer();
  });

  // v4.8.0 A2.5 — replay callback dari row history DEAD
  async function replayCallback(taskId, btn) {
    if (!taskId) return;
    const origText = btn ? btn.textContent : '';
    try {
      if (btn) { btn.disabled = true; btn.textContent = 'Replay…'; }
      const res = await fetch(\`/api/dashboard/callbacks/replay/\${encodeURIComponent(taskId)}\`, { method: 'POST' });
      const payload = await res.json();
      if (res.ok && payload.success) {
        showToast('success', \`Replay \${taskId} terjadwal — worker akan retry\`);
        setTimeout(() => { loadHistory(); loadStats(); }, 1500);
      } else {
        showToast('danger', \`Replay gagal: \${payload.reason || payload.error || 'unknown'}\`);
        if (btn) { btn.disabled = false; btn.textContent = origText; }
      }
    } catch (e) {
      showToast('danger', 'Replay error: ' + e.message);
      if (btn) { btn.disabled = false; btn.textContent = origText; }
    }
  }

  // v4.8.4 R-02: Queue aging timer — pola startCountdown (konsisten codebase pattern)
  const queueTimers = new Map(); // task_id → { intervalId }
  const QUEUE_AGE_WARN_MS = 30000;
  const QUEUE_AGE_DANGER_MS = 120000;
  function startQueueAging(task_id, createdIso) {
    if (queueTimers.has(task_id)) {
      clearInterval(queueTimers.get(task_id).intervalId);
    }
    const startMs = createdIso ? new Date(createdIso).getTime() : Date.now();
    function tick() {
      const ageEl = document.getElementById('age-' + task_id);
      if (!ageEl) { clearInterval(intervalId); queueTimers.delete(task_id); return; }
      const row = ageEl.closest('.queue-row');
      if (!row || row.getAttribute('data-status') !== 'PENDING') {
        ageEl.textContent = '';
        clearInterval(intervalId);
        queueTimers.delete(task_id);
        return;
      }
      const elapsed = Date.now() - startMs;
      const sec = Math.floor(elapsed / 1000);
      let text;
      if (sec < 3600) {
        const mm = String(Math.floor(sec / 60)).padStart(2, '0');
        const ss = String(sec % 60).padStart(2, '0');
        text = \`\${mm}:\${ss}\`;
      } else {
        const hh = Math.floor(sec / 3600);
        const mm = Math.floor((sec % 3600) / 60);
        text = \`\${hh}h \${mm}m\`;
      }
      ageEl.textContent = text;
      if (elapsed >= QUEUE_AGE_DANGER_MS) ageEl.style.color = 'var(--danger)';
      else if (elapsed >= QUEUE_AGE_WARN_MS) ageEl.style.color = 'var(--warning)';
      else ageEl.style.color = 'var(--fg-muted)';
    }
    tick();
    const intervalId = setInterval(tick, 1000);
    queueTimers.set(task_id, { intervalId });
  }

  // ------- Load queue -------
  async function loadQueue() {
    try {
      // v4.8.4 R-02: cleanup aging timers sebelum DOM replace (prevent orphan interval leak)
      for (const { intervalId } of queueTimers.values()) clearInterval(intervalId);
      queueTimers.clear();
      const q = currentTab === 'all' ? '' : \`?app=\${currentTab}\`;
      const res = await fetch('/api/queue' + q);
      const rows = await res.json();
      const list = el('queue-list');
      if (!rows.length) {
        list.innerHTML = '<div class="empty"><span class="emoji">📥</span>Belum ada antrian</div>';
      } else {
        list.innerHTML = rows.map(r => \`
          <div class="queue-row" data-status="\${r.status}" data-bank="\${r.app_source}" data-id="\${r.id}">
            <div class="queue-status-bar"></div>
            <div class="queue-id">\${r.id}</div>
            <div class="queue-detail">
              <div class="primary">\${r.bot_alias || '—'}</div>
              <div class="secondary">\${r.dest || '—'} · \${(r.bank_type || '').toUpperCase()}</div>
            </div>
            \${bankPill(r.app_source)}
            <span class="queue-amount">\${formatRupiah(r.amount)}</span>
            <span class="status-chip \${r.status}">\${r.status}</span>
            <span class="queue-age" id="age-\${r.id}" data-created="\${r.created_at}"></span>
            <button class="queue-delete" onclick="cancelTask('\${r.id}')" title="Batalkan queue (hanya PENDING)">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>
            </button>
          </div>
        \`).join('');
        // v4.8.4 R-02: start aging timer per PENDING row (konsisten startCountdown pattern)
        rows.forEach(r => { if (r.status === 'PENDING') startQueueAging(r.id, r.created_at); });
      }
      el('queue-count').textContent = \`\${rows.length} aktif\`;
    } catch (e) { console.error('loadQueue', e); }
  }

  // ------- Load validations -------
  const activeCards = new Map(); // task_id → { intervalId }
  async function loadValidations() {
    try {
      // Load all first, then compute per-app counts for badges
      const res = await fetch('/api/pending-validations');
      const rows = await res.json();
      const filtered = currentTab === 'all' ? rows : rows.filter(r => r.app_source === currentTab);
      const grid = el('val-grid');
      if (!filtered.length) {
        grid.innerHTML = '<div class="empty" style="grid-column: 1/-1;"><span class="emoji">✅</span>All caught up! Tidak ada validasi menunggu.</div>';
      } else {
        grid.innerHTML = filtered.map(r => renderValCard(r)).join('');
        filtered.forEach(r => startCountdown(r.task_id, r.created_at));
      }
      el('val-count').textContent = \`\${filtered.length} perlu aksi\`;
      // Notif badges (semua data, bukan filtered) — dynamic per bank di BANK_LABELS
      let totalN = 0;
      for (const src of Object.keys(BANK_LABELS)) {
        const n = rows.filter(r => r.app_source === src).length;
        setNotifBadge(src, n);
        totalN += n;
      }
      setNotifBadge('all', totalN);
    } catch (e) { console.error('loadValidations', e); }
  }

  function renderValCard(r) {
    const label = bankLabel(r.app_source);
    const nameShort = r.target_name_extracted || '—';
    const rek = r.target_rek_extracted || '—';
    return \`
      <div class="val-card \${r.app_source}" data-bank="\${r.app_source}" data-id="\${r.task_id}">
        <div class="val-card-head">
          <div>
            <span class="val-tx-id">\${r.task_id}</span>
            <span class="bank-badge \${r.app_source}" style="margin-left: 6px;">\${label}</span>
          </div>
          <div class="val-time">
            expires in <span class="countdown" id="cd-\${r.task_id}">--:--</span>
          </div>
        </div>
        <div class="val-body">
          <div class="val-recipient">
            <div class="val-avatar">\${initials(nameShort)}</div>
            <div class="val-name-block">
              <div class="val-name">\${nameShort}</div>
              <div class="val-rek">\${rek} · \${r.bank_name || '—'}</div>
            </div>
          </div>
          <div class="val-figures">
            <div>
              <div class="val-fig-label">Nominal</div>
              <div class="val-fig-value total">\${formatRupiah(r.total_amount)}</div>
            </div>
          </div>
          <div class="val-meta">
            <span>Bot: <strong style="color: var(--fg);">\${r.bot_alias || r.account_name}</strong></span>
            <span>· \${r.device_id || '—'}</span>
          </div>
        </div>
        <div class="val-actions">
          <button class="btn danger small" onclick="decide('\${r.task_id}','ABORT')">REJECT</button>
          <button class="btn success small" onclick="decide('\${r.task_id}','PROCEED')">ACCEPT</button>
        </div>
      </div>
    \`;
  }

  function startCountdown(task_id, createdIso) {
    if (activeCards.has(task_id)) {
      clearInterval(activeCards.get(task_id).intervalId);
    }
    const startMs = createdIso ? new Date(createdIso).getTime() : Date.now();
    const expiresMs = startMs + 60000;
    function tick() {
      const remaining = Math.max(0, Math.round((expiresMs - Date.now()) / 1000));
      const cd = document.getElementById('cd-' + task_id);
      if (!cd) { clearInterval(intervalId); return; }
      const mm = String(Math.floor(remaining / 60)).padStart(2, '0');
      const ss = String(remaining % 60).padStart(2, '0');
      cd.textContent = \`\${mm}:\${ss}\`;
      if (remaining < 15) cd.style.color = 'var(--danger)';
      else if (remaining < 30) cd.style.color = 'var(--warning)';
      else cd.style.color = 'var(--warning)';
      if (remaining === 0) clearInterval(intervalId);
    }
    tick();
    const intervalId = setInterval(tick, 1000);
    activeCards.set(task_id, { intervalId });
  }

  async function cancelTask(task_id) {
    if (!confirm(\`Batalkan queue task \${task_id}?\\n\\nTask akan di-mark FAILED. Hanya berlaku untuk task PENDING (belum di-pickup bot).\`)) return;
    try {
      const res = await fetch('/api/queue/' + encodeURIComponent(task_id), { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        showToast('success', \`Queue \${task_id} dibatalkan\`);
        loadQueue(); loadStats(); loadHistory();
      } else {
        showToast('danger', 'Gagal cancel: ' + (data.error || 'unknown'));
      }
    } catch (e) {
      showToast('danger', 'Network error saat cancel');
    }
  }

  async function decide(task_id, status) {
    if (!confirm(\`\${status === 'PROCEED' ? 'Terima' : 'Tolak'} transaksi \${task_id}?\`)) return;
    try {
      const res = await fetch('/update-decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id, status })
      });
      const data = await res.json();
      if (data.success) {
        showToast(status === 'PROCEED' ? 'success' : 'danger', \`\${task_id} \${status === 'PROCEED' ? 'DITERIMA' : 'DITOLAK'}\`);
      } else {
        showToast('danger', 'Gagal: ' + (data.error || 'unknown'));
      }
    } catch (e) {
      showToast('danger', 'Network error');
    }
  }

  // ------- History pagination state (v4.6.0) -------
  const HISTORY_PAGE_SIZE = 100;
  let historyOffset = 0;
  let historyTotal = 0;
  let historyRowsCache = [];  // cache current page rows untuk JSON copy lookup

  // ------- Date-range helpers (v4.6.0) -------
  // Return 'YYYY-MM-DD' di zona Asia/Jakarta (WIB, UTC+7), independent dari
  // browser TZ. en-CA locale native emit ISO date format YYYY-MM-DD.
  // Fix v4.8.2: formula lama "now + (7*60 - getTimezoneOffset()) * 60000"
  // keliru — di browser WIB getTimezoneOffset = -420, jadi (420-(-420))*60000
  // = +14 jam alih-alih +7 jam. Preset Hari ini jadi return besok mulai
  // 17:00 WIB. Explicit Intl API tidak rentan ke OS TZ browser.
  function todayWibIso() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  }
  // activePreset tracks current filter preset ('today'/'yesterday'/'7d'/'30d'/'90d'/null)
  // Used to highlight active preset button. null = custom range atau default.
  let activePreset = null;
  function applyPreset(preset) {
    const today = todayWibIso();
    const from = el('filter-from');
    const to = el('filter-to');
    if (preset === 'today') {
      from.value = today; to.value = today;
    } else if (preset === 'yesterday') {
      const d = new Date(today); d.setDate(d.getDate() - 1);
      const y = d.toISOString().slice(0, 10);
      from.value = y; to.value = y;
    } else if (preset === '7d') {
      const d = new Date(today); d.setDate(d.getDate() - 6);
      from.value = d.toISOString().slice(0, 10); to.value = today;
    } else if (preset === '30d') {
      const d = new Date(today); d.setDate(d.getDate() - 29);
      from.value = d.toISOString().slice(0, 10); to.value = today;
    } else if (preset === '90d') {
      const d = new Date(today); d.setDate(d.getDate() - 89);
      from.value = d.toISOString().slice(0, 10); to.value = today;
    }
    activePreset = preset;
    updatePresetHighlight();
    historyOffset = 0;
    loadHistory();
  }
  function clearDateRange() {
    el('filter-from').value = '';
    el('filter-to').value = '';
    activePreset = null;
    updatePresetHighlight();
    historyOffset = 0;
    loadHistory();
  }
  function onDateRangeChange() {
    // Manual date input change → clear active preset
    activePreset = null;
    updatePresetHighlight();
    historyOffset = 0;
    loadHistory();
  }
  function updatePresetHighlight() {
    for (const p of ['today', 'yesterday', '7d', '30d', '90d']) {
      const btn = el('preset-' + p);
      if (!btn) continue;
      if (p === activePreset) btn.classList.add('active');
      else btn.classList.remove('active');
    }
  }

  // ------- Issue 3b: Bukti thumbnail cell renderer -------
  // Replace ref_number column dengan bukti screenshot preview (clickable to full).
  // bukti_url = engine-banking signed public URL /public/bukti/:taskId?token=...
  // Fallback kalau null (task failed / pre-dispatch / clientapp lama belum send).
  function buktiCell(r) {
    if (!r.bukti_url) return '<span style="color:var(--fg-subtle);">—</span>';
    const safeUrl = escapeHtml(r.bukti_url);
    return \`<a href="\${safeUrl}" target="_blank" rel="noopener noreferrer" title="Klik untuk lihat bukti full (new tab)" style="display:inline-block;line-height:0;">
      <img src="\${safeUrl}" alt="Bukti" loading="lazy" style="width:40px;height:60px;object-fit:cover;border:1px solid var(--border);border-radius:4px;background:var(--bg-subtle);" onerror="this.outerHTML='<span style=color:var(--danger);font-size:11px;>⚠ bukti unavailable</span>'">
    </a>\`;
  }

  // ------- Callback chip renderer (v4.6.0) -------
  function callbackCell(r) {
    const st = r.callback_status || 'NONE';
    if (st === 'NONE') return '<span style="color:var(--fg-subtle);">—</span>';
    const label = { PENDING: 'Pending', DELIVERED: 'Delivered', DEAD: 'Dead' }[st] || st;
    const clsMap = { PENDING: 'PENDING', DELIVERED: 'SUCCESS', DEAD: 'FAILED' };
    const cls = clsMap[st] || 'PENDING';
    const attempts = r.callback_attempts != null ? \`\${r.callback_attempts}×\` : '';
    const tooltip = st === 'DEAD' && r.callback_last_error
      ? \`title="\${escapeHtml(r.callback_last_error)}"\` : '';
    const timeHint = st === 'DELIVERED' && r.callback_delivered_at
      ? \`<span style="color:var(--fg-subtle);font-size:11px;">\${formatDateTime(r.callback_delivered_at)}</span>\` : '';
    return \`<div style="display:flex;flex-direction:column;gap:2px;">
      <span class="status-chip \${cls}" \${tooltip}>\${label} \${attempts}</span>
      \${timeHint}
    </div>\`;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  // ------- JSON copy for client forward (v4.6.0) -------
  // Supports both secure-context (navigator.clipboard) + legacy HTTP context (execCommand fallback).
  // Dashboard diakses via http://IP:3010 — browser deny navigator.clipboard di non-secure context.
  async function copyRowJson(taskId) {
    const r = historyRowsCache.find(x => x.id === taskId);
    if (!r) { showToast('warn', 'Row tidak ditemukan di cache'); return; }
    const text = JSON.stringify(r, null, 2);
    try {
      if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast('success', \`JSON \${taskId} ter-copy ke clipboard\`);
        return;
      }
      // Fallback: legacy execCommand via hidden textarea (HTTP non-secure context)
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.width = '2em';
      ta.style.height = '2em';
      ta.style.padding = '0';
      ta.style.border = 'none';
      ta.style.outline = 'none';
      ta.style.boxShadow = 'none';
      ta.style.background = 'transparent';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try {
        const ok = document.execCommand('copy');
        if (ok) {
          showToast('success', \`JSON \${taskId} ter-copy ke clipboard\`);
        } else {
          throw new Error('execCommand returned false');
        }
      } finally {
        document.body.removeChild(ta);
      }
    } catch (e) {
      showToast('danger', 'Copy gagal: ' + e.message);
    }
  }

  // ------- Load history -------
  async function loadHistory() {
    try {
      const app = currentTab === 'all' ? 'all' : currentTab;
      const status = el('filter-status').value;
      const callback_status = el('filter-callback')?.value || 'all';
      const search = el('search-input').value.trim();
      const from = el('filter-from').value;
      const to = el('filter-to').value;
      const params = new URLSearchParams({
        app, status, callback_status,
        limit: String(HISTORY_PAGE_SIZE),
        offset: String(historyOffset),
      });
      // Priority: explicit from/to → send as range; else server default days=7
      if (from && to) {
        params.set('from', from);
        params.set('to', to);
      }
      if (search) params.set('search', search);
      const res = await fetch('/api/history?' + params.toString());
      const payload = await res.json();
      const rows = Array.isArray(payload) ? payload : (payload.rows || []);
      historyTotal = Array.isArray(payload) ? rows.length : Number(payload.total || 0);
      historyRowsCache = rows;
      const tbody = el('history-tbody');
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="11" style="text-align:center; padding: 24px; color: var(--fg-subtle);">Tidak ada data untuk filter ini</td></tr>';
      } else {
        tbody.innerHTML = rows.map(r => \`
          <tr>
            <td class="col-time">\${formatDateTime(r.updated_at)}</td>
            <td class="col-tx">\${r.id}</td>
            <td>\${bankPill(r.app_source)}</td>
            <td>\${r.bot_alias || '—'}</td>
            <td>\${r.target_name_extracted || r.dest || '—'} <span class="mono num-tab" style="color: var(--fg-subtle); font-size: 11px;">· \${r.dest || '—'}</span></td>
            <td>\${r.bank_name || (r.bank_type ? r.bank_type.toUpperCase() : '—')}</td>
            <td class="col-amount">\${formatRupiah(r.amount)}</td>
            <td>
              <div class="status-cell">
                <span class="status-chip \${r.status}">\${r.status}</span>
                \${displayMessage(r.status, r.message)}
              </div>
            </td>
            <td class="col-bukti">\${buktiCell(r)}</td>
            <td>\${callbackCell(r)}</td>
            <td>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="pill" type="button" onclick="openCallbackDetail('\${r.id}')" title="Lihat detail callback + timeline audit log" style="padding:4px 8px;font-size:11px;">Detail</button>
                <button class="pill" type="button" onclick="copyRowJson('\${r.id}')" title="Copy JSON row untuk forward ke client" style="padding:4px 8px;font-size:11px;">Copy JSON</button>
                \${r.callback_status === 'DEAD' ? \`<button class="pill" type="button" onclick="replayCallback('\${r.id}', this)" title="Resend callback (reset DEAD → PENDING)" style="padding:4px 8px;font-size:11px;background:var(--danger);border-color:var(--danger);color:#fff;">Replay</button>\` : ''}
              </div>
            </td>
          </tr>
        \`).join('');
      }
      // Pagination UI
      const info = el('pagination-info');
      const prev = el('btn-prev-page');
      const next = el('btn-next-page');
      if (info && prev && next) {
        const start = rows.length ? historyOffset + 1 : 0;
        const end = historyOffset + rows.length;
        info.textContent = \`Menampilkan \${start}–\${end} dari \${historyTotal}\`;
        prev.disabled = historyOffset <= 0;
        next.disabled = end >= historyTotal;
      }
    } catch (e) { console.error('loadHistory', e); }
  }

  function changePage(delta) {
    const nextOffset = historyOffset + delta * HISTORY_PAGE_SIZE;
    if (nextOffset < 0) return;
    if (nextOffset >= historyTotal) return;
    historyOffset = nextOffset;
    loadHistory();
  }

  let historyDebounce;
  function onFilterChange() {
    historyOffset = 0;  // reset to first page on filter change
    clearTimeout(historyDebounce);
    historyDebounce = setTimeout(loadHistory, 200);
  }

  // ------- Load accounts (Phase 1 v4.6.0: tabs Running + Stopped) -------
  // Replaces old loadBots() which showed online bots only. Fetches
  // /api/dashboard/accounts (fan-outs to all RDPs, returns both running
  // + stopped) and renders tabbed sidebar with Start/Stop button per card.
  let currentBotTab = 'running';
  let botAccounts = { running: [], stopped: [] };

  async function loadAccounts() {
    try {
      const res = await fetch('/api/dashboard/accounts');
      const payload = await res.json();
      if (!payload.ok) throw new Error(payload.error || payload.detail || 'load_failed');
      const running = [];
      const stopped = [];
      for (const group of (payload.groups || [])) {
        // group status: 'ok' | 'partial' | 'offline' | 'error'
        // - 'ok': control socket responded dengan accounts array (full fields)
        // - 'partial': Fix v4.9.2 B-A1 — control socket missing/timeout tapi
        //   bot engine socket alive. Backend derive alias dari botSockets.
        //   Fields degraded: keep_balance, mutasi_enabled, mirror_enabled null.
        //   Acc marked _degraded:true — render dengan visual indicator.
        // - 'offline' / 'error': group hidden (no fallback possible).
        if ((group.status !== 'ok' && group.status !== 'partial') || !Array.isArray(group.accounts)) continue;
        for (const acc of group.accounts) {
          const row = {
            alias: acc.alias,
            rdp_hostname: group.rdp_hostname,
            app_source: group.app_source || null,
            device_id: acc.device_id,
            bot_state: acc.bot_state,
            mirror_enabled: acc.mirror_enabled,
            _degraded: !!acc._degraded,
            _group_status: group.status,
          };
          if (acc.bot_state === 'running') running.push(row);
          else stopped.push(row);
        }
      }
      running.sort((a, b) => a.alias.localeCompare(b.alias));
      stopped.sort((a, b) => a.alias.localeCompare(b.alias));
      botAccounts = { running, stopped };
      el('tab-running-count').textContent = running.length;
      el('tab-stopped-count').textContent = stopped.length;
      const totalAcc = (payload.totals && payload.totals.accounts) || (running.length + stopped.length);
      el('bot-online-count').textContent = \`\${running.length} / \${totalAcc}\`;
      renderBotList();
      // Surface RDP state — offline (full hide) + partial (degraded fallback).
      const groups = payload.groups || [];
      const offlineRdps = groups.filter(g => g.status === 'offline').length;
      const partialRdps = groups.filter(g => g.status === 'partial').length;
      if (offlineRdps > 0) {
        console.warn(\`[loadAccounts] \${offlineRdps} RDP(s) offline — accounts hidden\`);
      }
      if (partialRdps > 0) {
        const partialList = groups.filter(g => g.status === 'partial').map(g => g.rdp_hostname).join(', ');
        console.warn(\`[loadAccounts] \${partialRdps} RDP(s) partial (control socket gap, bot aktif) — \${partialList}\`);
      }
    } catch (e) {
      console.error('loadAccounts', e);
      el('bot-list').innerHTML = \`<div class="empty" style="padding: 12px 6px; font-size: 12px;">Error: \${escapeHtml(e.message)}</div>\`;
    }
  }

  function renderBotList() {
    const rows = botAccounts[currentBotTab] || [];
    const list = el('bot-list');
    if (!rows.length) {
      const empty = currentBotTab === 'running' ? 'Belum ada bot running' : 'Semua bot running';
      list.innerHTML = \`<div class="empty" style="padding: 12px 6px; font-size: 12px;">\${empty}</div>\`;
      return;
    }
    list.innerHTML = rows.map(r => {
      const isRunning = r.bot_state === 'running';
      const btnLabel = isRunning ? 'Stop' : 'Start';
      const btnClass = isRunning ? 'stop' : 'start';
      const action = isRunning ? 'stop' : 'start';
      const bank = r.app_source || inferBankFromRdp(r.rdp_hostname);
      const bankTag = bank ? \`<span class="bot-bank \${bank}" style="margin-right: 8px;">\${bankShort(bank)}</span>\` : '';
      // Fix v4.9.2 B-A1: degraded indicator — control socket gap fallback.
      // Visual cue tipis (opacity + badge ⚠) biar operator aware tapi tidak
      // ganggu alur normal. Tooltip jelaskan kondisi.
      const degradedBadge = r._degraded
        ? \`<span class="bot-degraded-badge" title="Control socket transient — alias dari bot engine. 3 field (keep_balance/mutasi/mirror) tidak tersedia sampai control socket re-register." style="margin-right: 6px; font-size: 11px; color: #d97706;">⚠</span>\`
        : '';
      const rowStyle = r._degraded ? 'opacity: 0.75;' : '';
      return \`
        <div class="bot-item-row" data-alias="\${escapeHtml(r.alias)}" data-rdp="\${escapeHtml(r.rdp_hostname)}" style="\${rowStyle}">
          <div class="bot-dot \${isRunning ? 'online' : 'offline'}"></div>
          <div class="bot-meta">
            <div class="bot-name">\${degradedBadge}\${escapeHtml(r.alias)}</div>
            <div class="bot-info">\${escapeHtml(r.device_id || '—')} · \${escapeHtml(r.rdp_hostname)}</div>
          </div>
          <div style="display:flex; align-items:center;">
            \${bankTag}
            <button class="bot-action-btn \${btnClass}" data-action="\${action}" data-alias="\${escapeHtml(r.alias)}" data-rdp="\${escapeHtml(r.rdp_hostname)}" onclick="handleBotAction(event)">\${btnLabel}</button>
          </div>
        </div>
      \`;
    }).join('');
  }

  // RDP hostname convention: RDP-TF-BRImoN / RDP-TF-myBCAn / RDP-TF-Seabankn.
  // Fallback if accounts/list payload doesn't carry app_source.
  function inferBankFromRdp(hostname) {
    if (!hostname) return null;
    const lower = hostname.toLowerCase();
    if (lower.includes('brimo')) return 'brimo';
    if (lower.includes('mybca')) return 'mybca';
    if (lower.includes('seabank')) return 'seabank';
    return null;
  }

  function switchBotTab(tab) {
    if (tab !== 'running' && tab !== 'stopped') return;
    currentBotTab = tab;
    document.querySelectorAll('.bot-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    renderBotList();
  }

  async function handleBotAction(evt) {
    evt.stopPropagation();
    const btn = evt.currentTarget;
    const alias = btn.dataset.alias;
    const rdp_hostname = btn.dataset.rdp;
    const action = btn.dataset.action;
    if (!alias || !rdp_hostname || !action) return;
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = action === 'start' ? 'Starting…' : 'Stopping…';
    try {
      const res = await fetch(\`/api/dashboard/bot/\${action}\`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alias, rdp_hostname }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        showToast('success', \`\${action === 'start' ? '▶' : '⏸'} \${alias} — \${data.bot_state || action}\`);
        // Refresh sidebar after action ack. Socket bot:status will also fire
        // for running→stopped transitions (control socket flow) but Stopped→
        // Running path we need manual refresh since bot:register is per-engine.
        await loadAccounts();
      } else {
        showToast('danger', \`\${action} \${alias} failed: \${data.detail || data.error || 'unknown'}\`);
      }
    } catch (err) {
      showToast('danger', \`Network error: \${err.message}\`);
    } finally {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }

  // ------- Actions -------
  function reloadSections() { loadQueue(); loadValidations(); loadHistory(); }
  async function refreshAll() { await Promise.all([loadStats(), loadAccounts(), loadQueue(), loadValidations(), loadHistory()]); showToast('info', 'Refreshed'); }
  function handleLogout() {
    if (!confirm('Sign out?')) return;
    window.location.href = '/logout';
  }

  // ------- Socket -------
  function setupSocket() {
    socket = io({ transports: ['websocket', 'polling'] });
    const pill = el('socket-status');
    const lbl = el('socket-status-label');
    socket.on('connect', () => {
      pill.classList.add('online');
      lbl.textContent = 'Realtime · connected';
    });
    socket.on('disconnect', () => {
      pill.classList.remove('online');
      lbl.textContent = 'Reconnecting…';
    });
    socket.on('new_validation', (data) => {
      loadValidations();
      showToast('info', \`📥 Validasi \${bankLabel(data.app_source)} baru masuk\`);
    });
    socket.on('decision_updated', () => loadValidations());
    socket.on('task_completed', () => { loadStats(); loadQueue(); loadHistory(); });
    socket.on('new_task', () => { loadQueue(); loadStats(); });
    socket.on('task_ack', () => loadQueue());
    socket.on('bot:status', () => loadAccounts());
    // Tailscale auto-accept + pending register events
    socket.on('tailscale:auto_accept_state', (data) => renderAutoAcceptToggle(data));
    // Cross-session sync untuk Auto-Approve toggle
    socket.on('auto_approve:state', (data) => renderAutoApproveToggle(data.enabled));
    socket.on('tailscale:register_pending', (data) => { addPendingRegister(data); showToast('info', \`🛡️ Tailscale register request masuk\`); });
    socket.on('tailscale:register_completed', (data) => removePendingRegister(data.auth_id));
    socket.on('tailscale:auto_register', (data) => {
      if (data.success) showToast('success', \`🛡️ Auto-register: \${data.auth_id.slice(0, 25)}…\`);
      else showToast('danger', \`🛡️ Auto-register gagal: \${data.message}\`);
    });
  }

  // ------- Tailscale Auto-Accept + Pending Register -------
  let autoAcceptCountdownTimer = null;
  const pendingRegisterAuthIds = new Set();

  async function loadAutoAcceptStatus() {
    try {
      const res = await fetch('/api/tailscale/auto-accept/status');
      const data = await res.json();
      renderAutoAcceptToggle(data);
    } catch (e) { console.error('loadAutoAcceptStatus', e); }
  }

  // Auto-Approve toggle UI (orange/amber accent, persistent — no auto-expiry)
  async function loadAutoApproveStatus() {
    try {
      const res = await fetch('/api/auto-approve/status');
      const data = await res.json();
      renderAutoApproveToggle(data.enabled);
    } catch (e) { console.error('loadAutoApproveStatus', e); }
  }

  function renderAutoApproveToggle(enabled) {
    const btn = el('aa-toggle');
    const txt = el('aa-toggle-text');
    const warn = el('aa-warning');
    if (!btn || !txt || !warn) return;
    if (enabled) {
      btn.classList.add('on');
      txt.textContent = 'Auto-Approve: ON';
      warn.style.display = 'block';
    } else {
      btn.classList.remove('on');
      txt.textContent = 'Auto-Approve: OFF';
      warn.style.display = 'none';
    }
  }

  async function toggleAutoApprove() {
    const btn = el('aa-toggle');
    const currentlyOn = btn.classList.contains('on');
    const url = currentlyOn ? '/api/auto-approve/disable' : '/api/auto-approve/enable';
    try {
      const res = await fetch(url, { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        renderAutoApproveToggle(data.enabled);
        showToast(data.enabled ? 'warning' : 'info',
          data.enabled ? 'Auto-Approve AKTIF — semua transaksi akan di-approve otomatis' : 'Auto-Approve dimatikan');
      } else {
        showToast('danger', 'Gagal toggle auto-approve: ' + (data.msg || 'unknown'));
      }
    } catch (e) {
      showToast('danger', 'Error toggle auto-approve: ' + e.message);
    }
  }

  function renderAutoAcceptToggle(data) {
    const btn = el('ts-toggle');
    const txt = el('ts-toggle-text');
    if (autoAcceptCountdownTimer) { clearInterval(autoAcceptCountdownTimer); autoAcceptCountdownTimer = null; }
    if (data.enabled && data.expires_at) {
      btn.classList.add('on');
      const updateCountdown = () => {
        const remaining = Math.max(0, data.expires_at - Date.now());
        if (remaining === 0) {
          clearInterval(autoAcceptCountdownTimer);
          autoAcceptCountdownTimer = null;
          btn.classList.remove('on');
          txt.textContent = 'Auto-Accept: OFF';
          return;
        }
        const mins = Math.floor(remaining / 60000);
        const secs = Math.floor((remaining % 60000) / 1000);
        txt.textContent = \`Auto-Accept: ON (\${mins}m \${String(secs).padStart(2,'0')}s)\`;
      };
      updateCountdown();
      autoAcceptCountdownTimer = setInterval(updateCountdown, 1000);
    } else {
      btn.classList.remove('on');
      txt.textContent = 'Auto-Accept: OFF';
    }
  }

  async function toggleAutoAccept() {
    const btn = el('ts-toggle');
    const currentlyOn = btn.classList.contains('on');
    const url = currentlyOn ? '/api/tailscale/auto-accept/disable' : '/api/tailscale/auto-accept/enable';
    const confirmMsg = currentlyOn
      ? 'Matikan Auto-Accept Tailscale sekarang?'
      : 'Nyalakan Auto-Accept Tailscale untuk 1 jam?\\n\\nSelama mode ON, siapa saja yang tap Sign in via URL server → auto-join VPN mesh tanpa admin approval.';
    if (!confirm(confirmMsg)) return;
    try {
      const res = await fetch(url, { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        showToast('success', currentlyOn ? '🛡️ Auto-Accept OFF' : '🛡️ Auto-Accept ON (1 jam)');
      } else {
        showToast('danger', 'Gagal: ' + (data.error || 'unknown'));
      }
    } catch (e) {
      showToast('danger', 'Network error');
    }
  }

  function addPendingRegister(data) {
    if (pendingRegisterAuthIds.has(data.auth_id)) return;
    pendingRegisterAuthIds.add(data.auth_id);
    const grid = el('ts-pending-grid');
    const card = document.createElement('div');
    card.className = 'ts-card';
    card.id = 'ts-card-' + data.auth_id;
    card.innerHTML = \`
      <div class="ts-card-head">
        <span class="ts-card-title">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s-8-4.5-8-11.8A8 8 0 0 1 12 2a8 8 0 0 1 8 8.2c0 7.3-8 11.8-8 11.8z"/><circle cx="12" cy="10" r="3"/></svg>
          New Register Request
        </span>
        <span class="ts-card-time">\${formatTime(data.timestamp)}</span>
      </div>
      <div class="ts-card-authid">\${escapeHtml(data.auth_id)}</div>
      <div class="ts-card-actions">
        <button class="btn ghost small" onclick="dismissPending('\${data.auth_id}')">Dismiss</button>
        <button class="btn-ts-accept" onclick="acceptPending('\${data.auth_id}', this)">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          Accept + Enable Auto (1h)
        </button>
      </div>
    \`;
    grid.appendChild(card);
    el('ts-pending-section').classList.add('has-items');
    el('ts-pending-count').textContent = pendingRegisterAuthIds.size + ' perlu approval';
  }

  function removePendingRegister(authId) {
    pendingRegisterAuthIds.delete(authId);
    const card = document.getElementById('ts-card-' + authId);
    if (card) card.remove();
    if (pendingRegisterAuthIds.size === 0) el('ts-pending-section').classList.remove('has-items');
    else el('ts-pending-count').textContent = pendingRegisterAuthIds.size + ' perlu approval';
  }

  async function dismissPending(authId) {
    removePendingRegister(authId);
  }

  async function acceptPending(authId, btn) {
    btn.disabled = true; btn.textContent = 'Registering...';
    try {
      // 1. Enable auto-accept first (so future requests dalam session ini juga auto)
      await fetch('/api/tailscale/auto-accept/enable', { method: 'POST' });
      // 2. Register this specific auth-id
      const res = await fetch('/tailscale/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auth_id: authId })
      });
      const data = await res.json();
      if (data.success) {
        showToast('success', \`✅ Registered + Auto-Accept ON 1h\`);
        removePendingRegister(authId);
      } else {
        showToast('danger', 'Register gagal: ' + (data.error || 'unknown'));
        btn.disabled = false;
        btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Accept + Enable Auto (1h)';
      }
    } catch (e) {
      showToast('danger', 'Network error');
      btn.disabled = false;
    }
  }

  // ------- Boot -------
  refreshAll();
  loadAutoAcceptStatus();
  loadAutoApproveStatus();
  setupSocket();

  // Session time display
  const startAt = new Date();
  el('session-time').textContent = 'signed in · ' + startAt.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
</script>
</body>
</html>`;

// =========================================================
// v4.10.2 Fase Z2: Terminal Grid Page — /terminal route
// Standalone HTML, D1 Grid 3×N tile per-bot (replace Fase X panel bawah dashboard).
// Consume event 'log:fanout' (sudah di-broadcast backend socket.on('bot:log') di
// index.js sejak v4.9.3-S1 + fix effectiveAlias v4.10.1). Per-alias buffer Map,
// pagination 12/page, filter app+search, status dot (active<30s/idle<5min/stale),
// maximize modal single-tile fullscreen.
// =========================================================
function getTerminalGridUI() {
    return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>Terminal Logs · Transfer Center</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<script src="/socket.io/socket.io.js"></script>
<style>
:root {
  --bg: #0a0f19;
  --bg-elev: #111827;
  --bg-input: #1f2937;
  --bg-tile: #0f172a;
  --bg-term: #050a14;
  --border: #334155;
  --border-strong: #475569;
  --fg: #e2e8f0;
  --fg-muted: #94a3b8;
  --fg-subtle: #64748b;
  --accent: #60a5fa;
  --success: #4ade80;
  --warning: #fcd34d;
  --danger: #f87171;
  --radius: 10px;
  --radius-sm: 6px;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: 'Inter', -apple-system, 'Segoe UI', Roboto, sans-serif; font-size: 13px; }
.mono { font-family: 'JetBrains Mono', Menlo, Consolas, monospace; }

header {
  position: sticky; top: 0; z-index: 10;
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  padding: 12px 20px;
  display: flex; align-items: center; gap: 16px; flex-wrap: wrap;
}
header .back {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 11px; background: var(--bg-input); border: 1px solid var(--border);
  border-radius: var(--radius-sm); color: var(--fg); text-decoration: none; font-size: 12px; font-weight: 600;
}
header .back:hover { background: var(--border); }
header .brand { display: flex; align-items: center; gap: 10px; }
header .brand-mark {
  width: 28px; height: 28px; background: var(--accent); color: #0a0f19;
  border-radius: 7px; display: grid; place-items: center; font-weight: 800; font-size: 12px;
}
header .brand .title { font-size: 14px; font-weight: 700; }
header .brand .sub { font-size: 11px; color: var(--fg-muted); font-weight: 400; }

.filter-bar { display: flex; align-items: center; gap: 8px; flex: 1; flex-wrap: wrap; }
.search-box { position: relative; }
.search-box input {
  padding: 7px 10px 7px 30px; background: var(--bg-input); border: 1px solid var(--border);
  border-radius: var(--radius-sm); color: var(--fg); font-size: 12px; outline: none; min-width: 200px; font-family: inherit;
}
.search-box input:focus { border-color: var(--accent); }
.search-box .sicon { position: absolute; left: 9px; top: 50%; transform: translateY(-50%); color: var(--fg-subtle); }
.chip {
  padding: 6px 12px; background: var(--bg-input); color: var(--fg); border: 1px solid var(--border);
  border-radius: var(--radius-sm); cursor: pointer; font-size: 12px; font-weight: 600; font-family: inherit;
}
.chip.active { background: var(--accent); color: #0a0f19; border-color: var(--accent); }
.chip:hover:not(.active) { background: var(--border); }
.status-pill {
  padding: 5px 11px; background: var(--bg-input); border: 1px solid var(--border);
  border-radius: 999px; font-size: 11px; color: var(--fg-muted); font-weight: 600;
}

main { padding: 16px 20px; }
.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
@media (max-width: 1200px) { .grid { grid-template-columns: repeat(2, 1fr); } }
@media (max-width: 720px)  { .grid { grid-template-columns: 1fr; } }

.tile {
  background: var(--bg-tile); border: 1px solid var(--border); border-radius: var(--radius);
  overflow: hidden; display: flex; flex-direction: column; min-height: 260px; position: relative;
  transition: border-color .15s;
}
.tile:hover { border-color: var(--border-strong); }
.tile[data-status="active"] { border-color: var(--success); box-shadow: 0 0 0 1px rgba(74, 222, 128, 0.25); }
.tile[data-status="idle"] { border-color: var(--warning); }
.tile[data-status="stale"] { border-color: var(--danger); opacity: 0.85; }

.tile-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 10px; background: var(--bg-elev);
  border-bottom: 1px solid var(--border); font-size: 12px;
}
.tile-header .alias-group { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
.tile-header .dot {
  width: 8px; height: 8px; border-radius: 50%; background: var(--fg-subtle); flex-shrink: 0;
  transition: background .2s, box-shadow .2s;
}
.tile-header .dot[data-status="active"] { background: var(--success); box-shadow: 0 0 6px rgba(74, 222, 128, 0.6); }
.tile-header .dot[data-status="idle"] { background: var(--warning); }
.tile-header .dot[data-status="stale"] { background: var(--danger); }
.tile-header .alias { font-weight: 700; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tile-header .app-badge {
  padding: 2px 6px; border-radius: 4px; font-size: 10px; font-weight: 700; text-transform: uppercase;
  background: rgba(96, 165, 250, 0.15); color: var(--accent); border: 1px solid rgba(96, 165, 250, 0.3);
}
.tile-header .app-badge[data-app="mybca"] { background: rgba(168, 85, 247, 0.15); color: #c084fc; border-color: rgba(168, 85, 247, 0.3); }
.tile-header .app-badge[data-app="seabank"] { background: rgba(251, 146, 60, 0.15); color: #fdba74; border-color: rgba(251, 146, 60, 0.3); }
.tile-header .rdp { font-size: 10px; color: var(--fg-subtle); font-family: 'JetBrains Mono', monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 90px; }
.tile-header .maximize {
  background: transparent; border: 1px solid var(--border); color: var(--fg-muted);
  padding: 2px 7px; border-radius: 4px; font-size: 11px; cursor: pointer; font-family: inherit; flex-shrink: 0;
}
.tile-header .maximize:hover { background: var(--border); color: var(--fg); }

.tile-term {
  flex: 1; background: var(--bg-term); padding: 8px 10px; overflow-y: auto;
  font-family: 'JetBrains Mono', Menlo, Consolas, monospace;
  font-size: 11px; line-height: 1.5; color: var(--fg);
  max-height: 220px; min-height: 180px;
}
.tile-term::-webkit-scrollbar { width: 6px; }
.tile-term::-webkit-scrollbar-track { background: var(--bg-term); }
.tile-term::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
.tile-term::-webkit-scrollbar-thumb:hover { background: var(--border-strong); }

.term-line { white-space: pre-wrap; word-break: break-word; margin-bottom: 1px; }
.term-line .ts { color: var(--fg-subtle); margin-right: 5px; }
.term-line.success { color: var(--success); }
.term-line.warn    { color: var(--warning); }
.term-line.error   { color: var(--danger); }
.term-line.info    { color: var(--fg); }

.empty-state {
  grid-column: 1 / -1;
  text-align: center; padding: 60px 20px; color: var(--fg-muted);
  border: 1px dashed var(--border); border-radius: var(--radius);
}

.pagination {
  display: flex; justify-content: center; align-items: center; gap: 10px;
  padding: 16px; font-size: 13px;
}
.pagination button {
  padding: 7px 14px; background: var(--bg-input); border: 1px solid var(--border);
  color: var(--fg); border-radius: var(--radius-sm); cursor: pointer; font-weight: 600; font-family: inherit;
}
.pagination button:disabled { opacity: .4; cursor: not-allowed; }
.pagination button:hover:not(:disabled) { background: var(--border); }
.pagination .info { color: var(--fg-muted); min-width: 140px; text-align: center; }

.modal-backdrop {
  position: fixed; inset: 0; background: rgba(5, 10, 20, 0.85); z-index: 100;
  display: none; align-items: center; justify-content: center; padding: 30px;
}
.modal-backdrop.open { display: flex; }
.modal-tile {
  width: 100%; max-width: 1100px; max-height: 92vh;
  background: var(--bg-tile); border: 1px solid var(--border-strong); border-radius: var(--radius);
  overflow: hidden; display: flex; flex-direction: column;
}
.modal-tile .tile-term { max-height: none; flex: 1; font-size: 13px; line-height: 1.6; }
.modal-tile .tile-header { padding: 12px 16px; }
.close-modal {
  background: var(--danger); color: #0a0f19; border: none;
  padding: 4px 10px; border-radius: 4px; font-size: 11px; cursor: pointer; font-weight: 700; font-family: inherit;
}
.close-modal:hover { opacity: 0.85; }

.conn-status {
  position: fixed; bottom: 13px; right: 20px; z-index: 50;
  display: flex; align-items: center; gap: 6px;
  padding: 4px 10px; border-radius: 999px;
  background: var(--bg-input); border: 1px solid var(--border);
  font-size: 11px; color: var(--fg-muted); font-weight: 600;
}
.conn-status .conn-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--danger); }
.conn-status.online .conn-dot { background: var(--success); box-shadow: 0 0 5px rgba(74, 222, 128, 0.6); }

@media (max-width: 500px) {
  header { padding: 10px 14px; gap: 10px; }
  main { padding: 12px 14px; }
  .search-box input { min-width: 140px; font-size: 16px; }
  .chip { padding: 5px 10px; font-size: 11px; }
  .tile-term { font-size: 10px; max-height: 200px; min-height: 160px; }
  .modal-backdrop { padding: 10px; }
}
</style>
</head>
<body>

<header>
  <a class="back" href="/" title="Back ke dashboard">
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg>
    Back
  </a>
  <div class="brand">
    <div class="brand-mark">TG</div>
    <div>
      <div class="title">Terminal Logs <span class="sub" id="brand-sub">— menunggu bot…</span></div>
    </div>
  </div>
  <div class="filter-bar">
    <div class="search-box">
      <span class="sicon"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></span>
      <input type="text" id="search-input" placeholder="Search alias / msg…">
    </div>
    <button class="chip active" data-filter="all" onclick="setFilter('all')">All</button>
    <button class="chip" data-filter="brimo" onclick="setFilter('brimo')">BRImo</button>
    <button class="chip" data-filter="mybca" onclick="setFilter('mybca')">myBCA</button>
    <button class="chip" data-filter="seabank" onclick="setFilter('seabank')">SeaBank</button>
    <span class="status-pill" id="status-pill">— tile</span>
  </div>
</header>

<main>
  <div class="grid" id="grid">
    <div class="empty-state" id="empty-state">Belum ada log masuk.<br>Tile akan muncul saat bot pertama kirim log.</div>
  </div>
  <div class="pagination" id="pagination" style="display:none;">
    <button id="prev-btn" onclick="prevPage()">← Prev</button>
    <span class="info" id="page-info">—</span>
    <button id="next-btn" onclick="nextPage()">Next →</button>
  </div>
</main>

<div class="modal-backdrop" id="modal" onclick="onModalBackdrop(event)">
  <div class="modal-tile">
    <div class="tile-header">
      <div class="alias-group">
        <span class="dot" id="modal-dot"></span>
        <span class="alias" id="modal-alias">—</span>
        <span class="app-badge" id="modal-app">—</span>
        <span class="rdp" id="modal-rdp">—</span>
      </div>
      <button class="close-modal" onclick="closeModal()">✕ Close</button>
    </div>
    <div class="tile-term" id="modal-term"></div>
  </div>
</div>

<div class="conn-status" id="conn-status">
  <span class="conn-dot"></span>
  <span id="conn-label">Connecting…</span>
</div>

<script>
const MAX_LINES_PER_ALIAS = 300;
const PER_PAGE = 12;
const DOT_ACTIVE_MS = 30 * 1000;
const DOT_IDLE_MS = 5 * 60 * 1000;

// perAliasBuffers: key "APP:ALIAS" → { app, alias, rdp, lines[], lastAt }
const perAliasBuffers = new Map();
const tileEls = new Map();
let currentFilter = 'all';
let currentPage = 0;
let currentSearch = '';
let searchDebounce = null;
let modalKey = null;

function el(id) { return document.getElementById(id); }
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  }[c]));
}

function formatTs(iso) {
  if (!iso) return '--.--.--';
  return String(iso).slice(11, 19).replace(/:/g, '.');
}

function levelClass(lvl) {
  const l = String(lvl || 'info').toLowerCase();
  return ['success', 'warn', 'error', 'info'].includes(l) ? l : 'info';
}

function statusDotClass(ageMs) {
  if (ageMs < DOT_ACTIVE_MS) return 'active';
  if (ageMs < DOT_IDLE_MS) return 'idle';
  return 'stale';
}

function buildLineDiv(line) {
  const div = document.createElement('div');
  div.className = 'term-line ' + levelClass(line.level);
  div.innerHTML = '<span class="ts">[' + escapeHtml(formatTs(line.ts)) + ']</span>' + escapeHtml(line.msg || '');
  return div;
}

// v4.10.3: auto-scroll helper — rAF-batched + double-tick untuk cover layout
// re-flow setelah appendChild / re-attach ke DOM (grid.innerHTML wipe case).
function scrollToBottom(container) {
  if (!container) return;
  requestAnimationFrame(() => {
    container.scrollTop = container.scrollHeight;
    requestAnimationFrame(() => { container.scrollTop = container.scrollHeight; });
  });
}

function appendLine(line) {
  if (!line || !line.alias || !line.app_source) return;
  const key = line.app_source + ':' + line.alias;
  let buf = perAliasBuffers.get(key);
  const isNew = !buf;
  if (isNew) {
    buf = { app: line.app_source, alias: line.alias, rdp: line.rdp_hostname || '', lines: [], lastAt: Date.now() };
    perAliasBuffers.set(key, buf);
  }
  buf.lines.push(line);
  if (buf.lines.length > MAX_LINES_PER_ALIAS) {
    buf.lines.splice(0, buf.lines.length - MAX_LINES_PER_ALIAS);
  }
  buf.lastAt = Date.now();
  if (line.rdp_hostname) buf.rdp = line.rdp_hostname;

  if (isNew) {
    renderPage();
  } else {
    const tile = tileEls.get(key);
    if (tile) appendLineToTile(tile, line);
  }

  if (modalKey === key) appendLineToModal(line);
  updateStatusPill();
}

function appendLineToTile(tile, line) {
  const term = tile.querySelector('.tile-term');
  if (!term) return;
  term.appendChild(buildLineDiv(line));
  while (term.children.length > MAX_LINES_PER_ALIAS) {
    term.firstElementChild.remove();
  }
  scrollToBottom(term);
  tile.setAttribute('data-status', 'active');
  const dot = tile.querySelector('.dot');
  if (dot) dot.setAttribute('data-status', 'active');
}

function appendLineToModal(line) {
  const term = el('modal-term');
  if (!term) return;
  term.appendChild(buildLineDiv(line));
  while (term.children.length > MAX_LINES_PER_ALIAS) {
    term.firstElementChild.remove();
  }
  scrollToBottom(term);
}

function getFiltered() {
  const now = Date.now();
  let entries = Array.from(perAliasBuffers.values());
  if (currentFilter !== 'all') {
    entries = entries.filter(b => b.app === currentFilter);
  }
  if (currentSearch) {
    const needle = currentSearch.toLowerCase();
    entries = entries.filter(b => {
      if (b.alias.toLowerCase().includes(needle)) return true;
      const recent = b.lines.slice(-10);
      return recent.some(l => (l.msg || '').toLowerCase().includes(needle));
    });
  }
  const rank = { active: 0, idle: 1, stale: 2 };
  entries.sort((a, b) => {
    const as = statusDotClass(now - a.lastAt);
    const bs = statusDotClass(now - b.lastAt);
    if (rank[as] !== rank[bs]) return rank[as] - rank[bs];
    return a.alias.localeCompare(b.alias);
  });
  return entries;
}

function renderTile(buf, now) {
  const t = document.createElement('div');
  const status = statusDotClass(now - buf.lastAt);
  const key = buf.app + ':' + buf.alias;
  t.className = 'tile';
  t.setAttribute('data-status', status);
  t.setAttribute('data-key', key);
  t.innerHTML = ''
    + '<div class="tile-header">'
    +   '<div class="alias-group">'
    +     '<span class="dot" data-status="' + status + '"></span>'
    +     '<span class="alias" title="' + escapeHtml(buf.alias) + '">' + escapeHtml(buf.alias) + '</span>'
    +     '<span class="app-badge" data-app="' + escapeHtml(buf.app) + '">' + escapeHtml(buf.app) + '</span>'
    +     '<span class="rdp" title="' + escapeHtml(buf.rdp || '') + '">' + escapeHtml(buf.rdp || '') + '</span>'
    +   '</div>'
    +   '<button class="maximize" title="Maximize">⤢</button>'
    + '</div>'
    + '<div class="tile-term"></div>';
  const term = t.querySelector('.tile-term');
  for (const line of buf.lines) term.appendChild(buildLineDiv(line));
  scrollToBottom(term);
  t.querySelector('.maximize').onclick = (ev) => { ev.stopPropagation(); openModal(key); };
  return t;
}

function updateTileStatus(tile, buf, now) {
  const status = statusDotClass(now - buf.lastAt);
  tile.setAttribute('data-status', status);
  const dot = tile.querySelector('.dot');
  if (dot) dot.setAttribute('data-status', status);
}

function renderPage() {
  const filtered = getFiltered();
  const grid = el('grid');
  const empty = el('empty-state');
  const totalPages = Math.max(1, Math.ceil(filtered.length / PER_PAGE));
  if (currentPage >= totalPages) currentPage = totalPages - 1;
  if (currentPage < 0) currentPage = 0;
  const start = currentPage * PER_PAGE;
  const pageItems = filtered.slice(start, start + PER_PAGE);

  if (!pageItems.length) {
    grid.innerHTML = '';
    if (empty) {
      empty.style.display = 'block';
      if (perAliasBuffers.size === 0) empty.innerHTML = 'Belum ada log masuk.<br>Tile akan muncul saat bot pertama kirim log.';
      else empty.innerHTML = 'Tidak ada tile sesuai filter / search.';
      grid.appendChild(empty);
    }
    el('pagination').style.display = 'none';
    tileEls.clear();
    return;
  }
  if (empty && empty.parentNode) empty.style.display = 'none';

  const activeKeys = new Set(pageItems.map(b => b.app + ':' + b.alias));
  for (const [k, tile] of Array.from(tileEls.entries())) {
    if (!activeKeys.has(k)) {
      if (tile.parentNode) tile.remove();
      tileEls.delete(k);
    }
  }
  const now = Date.now();
  grid.innerHTML = '';
  for (const b of pageItems) {
    const key = b.app + ':' + b.alias;
    let t = tileEls.get(key);
    const reattach = !!t;
    if (!t) {
      t = renderTile(b, now);
      tileEls.set(key, t);
    } else {
      updateTileStatus(t, b, now);
    }
    grid.appendChild(t);
    // v4.10.3: restore scroll-to-bottom on existing tile re-attach
    // (grid.innerHTML wipe above detaches .tile-term, scroll state can drop
    // after DOM re-insertion). renderTile() already scrolls for new tiles.
    if (reattach) {
      const term = t.querySelector('.tile-term');
      if (term) scrollToBottom(term);
    }
  }

  const pag = el('pagination');
  if (totalPages > 1) {
    pag.style.display = 'flex';
    el('page-info').textContent = 'Page ' + (currentPage + 1) + ' / ' + totalPages;
    el('prev-btn').disabled = currentPage === 0;
    el('next-btn').disabled = currentPage >= totalPages - 1;
  } else {
    pag.style.display = 'none';
  }
}

function openModal(key) {
  const buf = perAliasBuffers.get(key);
  if (!buf) return;
  modalKey = key;
  const status = statusDotClass(Date.now() - buf.lastAt);
  el('modal-dot').setAttribute('data-status', status);
  el('modal-alias').textContent = buf.alias;
  el('modal-app').textContent = buf.app;
  el('modal-app').setAttribute('data-app', buf.app);
  el('modal-rdp').textContent = buf.rdp || '';
  const term = el('modal-term');
  term.innerHTML = '';
  for (const line of buf.lines) term.appendChild(buildLineDiv(line));
  scrollToBottom(term);
  el('modal').classList.add('open');
}

function closeModal() {
  modalKey = null;
  el('modal').classList.remove('open');
}

function onModalBackdrop(ev) {
  if (ev.target.id === 'modal') closeModal();
}

function setFilter(f) {
  currentFilter = f;
  currentPage = 0;
  document.querySelectorAll('.chip').forEach(c => c.classList.toggle('active', c.dataset.filter === f));
  renderPage();
}

function prevPage() { if (currentPage > 0) { currentPage--; renderPage(); } }
function nextPage() { currentPage++; renderPage(); }

function updateStatusPill() {
  const pill = el('status-pill');
  const brand = el('brand-sub');
  const total = perAliasBuffers.size;
  const now = Date.now();
  let active = 0;
  for (const b of perAliasBuffers.values()) {
    if (statusDotClass(now - b.lastAt) === 'active') active++;
  }
  if (pill) pill.textContent = total + ' tile · ' + active + ' aktif';
  if (brand) brand.textContent = '— ' + total + ' bot · ' + active + ' aktif';
}

// Periodic status dot refresh every 15s
setInterval(() => {
  const now = Date.now();
  for (const [key, tile] of tileEls.entries()) {
    const buf = perAliasBuffers.get(key);
    if (buf) updateTileStatus(tile, buf, now);
  }
  updateStatusPill();
}, 15000);

document.getElementById('search-input').addEventListener('input', (ev) => {
  const val = (ev.target.value || '').trim();
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    currentSearch = val;
    currentPage = 0;
    renderPage();
  }, 200);
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && modalKey) closeModal();
});

// Socket wire — default namespace, subscribe log:fanout
const socket = io({ transports: ['websocket', 'polling'] });
const connStatus = el('conn-status');
const connLabel = el('conn-label');
socket.on('connect', () => {
  connStatus.classList.add('online');
  connLabel.textContent = 'Live · connected';
});
socket.on('disconnect', () => {
  connStatus.classList.remove('online');
  connLabel.textContent = 'Reconnecting…';
});
socket.on('log:fanout', appendLine);

renderPage();
updateStatusPill();
</script>
</body>
</html>`;
}
