/**
 * prune-worker.js — Auto-prune transfer_request > 7 days (Issue 3b follow-up)
 *
 * Deletes transfer_request rows whose updated_at < NOW() - INTERVAL TRANSFER_RETENTION_DAYS DAY.
 * FK CASCADE otomatis cleanup transfer_validations + callback_delivery_log rows
 * yang attach ke row ter-prune (accept cascade per D-P202-09 2026-12-19).
 *
 * Pattern mirror callback-worker.js:363-379 retentionTick (konsisten existing).
 *
 * ENV config:
 *   TRANSFER_RETENTION_DAYS=7                (default 7)
 *   TRANSFER_RETENTION_INTERVAL_HOURS=6      (default 6, match CALLBACK_RETENTION_CRON_HOUR_INTERVAL)
 *
 * Timezone-safe: pool session `+00:00` + MySQL NOW() UTC. Zero TZ pitfall per
 * memory [[feedback_js_timezone_arithmetic]] (TZ not applicable di DB interval delta).
 */

const RETENTION_DAYS = Math.max(1, parseInt(process.env.TRANSFER_RETENTION_DAYS || '7', 10));
const RETENTION_INTERVAL_MS = Math.max(1, parseInt(process.env.TRANSFER_RETENTION_INTERVAL_HOURS || '6', 10)) * 3600_000;
const BATCH_LIMIT = 5000;

const state = {
    pool: null,
    timer: null,
    shuttingDown: false,
};

function log(msg) {
    console.log(`[prune-worker] ${msg}`);
}

async function retentionTick() {
    if (!state.pool || state.shuttingDown) return;
    try {
        const [res] = await state.pool.query(
            `DELETE FROM transfer_request
             WHERE updated_at < DATE_SUB(NOW(), INTERVAL ? DAY)
             LIMIT ${BATCH_LIMIT}`,
            [RETENTION_DAYS]
        );
        const pruned = res.affectedRows || 0;
        if (pruned > 0) {
            log(`[cron] retention pruned ${pruned} transfer_request rows (>${RETENTION_DAYS}d) + FK cascade (transfer_validations + callback_delivery_log)`);
        }
    } catch (e) {
        log(`[cron] retention error: ${e.message}`);
    }
}

function start(pool) {
    if (state.timer) return;
    state.pool = pool;
    state.shuttingDown = false;
    log(`starting — retention ${RETENTION_DAYS}d, interval ${RETENTION_INTERVAL_MS / 3600_000}h`);
    // Trigger first tick 30s after boot (biar service stable dulu), lalu interval
    setTimeout(() => retentionTick().catch(() => { /* already logged */ }), 30_000);
    state.timer = setInterval(() => {
        retentionTick().catch(() => { /* already logged */ });
    }, RETENTION_INTERVAL_MS);
    if (state.timer.unref) state.timer.unref();
}

function shutdown() {
    state.shuttingDown = true;
    if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
    }
    log('shutdown');
}

module.exports = { start, shutdown };
