# FIX-DASHBOARD-ALIAS-TZ-ROADMAP

> Roadmap fix dashboard dua issue: alias "Riski Lubis" (dan RDP lain dalam gap transient) missing + timestamp WIB masih +7h offset post-v4.9.1.

**Created**: 2026-12-10
**Scope**: Backend-only fix di repo `auto_transfer`. Zero clientapp change (brimo/mybca/seabank intact).
**Session scope**: `backend-only`
**Status**: ✅ Shipped (apply + Track A + deploy + Track B ✅ verified 2026-12-10)
**Target release**: v4.9.2 (patch bump)
**Rollback budget**: OTA retention 3 versions di okta-dev2 feed

---
## 1. Governance Compliance

| MANDATE | Status | Catatan |
|---------|--------|---------|
| §8 Bug Fix Discipline (Zero asumsi, root cause first, options-first) | ✅ | 3 Explore agent scan, 3 hypothesis ranked per issue, 4+ options per issue |
| §10 Multi-project | ✅ | Backend-only, no cross-clientapp port |
| §11 Pre-release installer | N/A | Backend, bukan Electron installer |
| §12 Cross-clientapp feature parity | N/A | Backend-only |
| §14 Feature test prod | ⏳ | Track B pending setelah apply |
| §18 Roadmap doc | ✅ | File ini |

**Guarded files touched** (§8 R3 options-first dilakukan di sesi sebelum start):
- `index.js` (main backend monolithic)
- `telegram-bot-ipc.js` (REST IPC router)
- `telegram-bot/db.js` (secondary pool)

---
## 2. Fase Breakdown

| # | Item | Scope | File:line | Est LOC | Status |
|---|------|-------|-----------|---------|--------|
| **B-A1.1** | Backend fallback degraded accounts dari `botSockets` saat `rdp_offline` | `telegram-bot-ipc.js` fanoutListAccounts + deriveDegradedAccountsFromBotSockets helper | `telegram-bot-ipc.js:160-230` | 42 | ✅ applied |
| **B-A1.2** | Frontend indicator `partial` group + `_degraded: true` account styling | `index.js` HTML_DASHBOARD loadAccounts + renderBotList | `index.js:4361-4446` | ~30 | ✅ applied |
| **B-A2.1** | Pool `connection` event `SET time_zone='+00:00'` di main pool | `index.js` pool `connection` handler | `index.js:84-89` | 5 | ✅ applied |
| **B-A2.2** | Pool `connection` event `SET time_zone='+00:00'` di secondary pool | `telegram-bot/db.js` pool `connection` handler | `telegram-bot/db.js:23-28` | 5 | ✅ applied |
| **B-A2.3** | Frontend formatter force `timeZone: 'Asia/Jakarta'` (defense-in-depth) | `index.js` formatTime/formatDateTime | `index.js:3607-3618` | 2 | ✅ applied |
| **V-1** | Track A verify: node --check + grep marker | — | all touched files | — | ✅ pass |
| **V-2** | Track B verify prod: dashboard load + timestamp WIB correct + degraded RDP test | — | okta-prod live | — | ✅ pass (timestamp WIB ✓, alias sidebar lengkap pasca RDP-TF-BRImo4 approve) |
| **D-1** | Commit + release v4.9.2 + deploy okta-prod | `655edfa` commit | unified-backend + telegram-bot PM2 reloaded okta-prod 2026-12-10 01:43 WIB | — | ✅ deployed |

---
## 3. Decision Log

| D | Decision | Resolution | Date |
|---|----------|------------|------|
| D-1 | Backend-only vs clientapp A1 fix | Backend-only (Option X) — degraded fallback dari `botSockets`. Verified normal reconnect path brimo main.js:1158-1161 sudah OK (socket.io v4 `connect` event re-fire on reconnect) — issue hanya transient race window. Zero clientapp redeploy. | 2026-12-10 |
| D-2 | B-A2 root cause scope | Pool `timezone:'+00:00'` option mysql2 **client-side ONLY**, tidak execute `SET time_zone` di koneksi. MySQL server session_tz default SYSTEM = WIB di okta-prod. Signature +7h exact match double-shift (emit WIB, interpret UTC, display WIB). Fix via pool `connection` event. | 2026-12-10 |
| D-3 | Scope B-A2 frontend | Fix `formatTime`/`formatDateTime` juga force `timeZone:'Asia/Jakarta'` sebagai defense-in-depth operator mobile di tz lain | 2026-12-10 |
| D-4 | Verifikasi H1 pre-apply | User requested `SHOW VARIABLES LIKE 'time_zone'` MySQL check sebelum apply fix | 2026-12-10 |
| D-5 | H1 verified | MySQL okta-prod `time_zone=SYSTEM`, `system_time_zone=WIB`. `NOW()=2026-12-10 01:37:24` vs `UTC_TIMESTAMP()=2026-12-09 18:37:24` = exact +7h diff. H1 confirmed 100%. Apply proceed. | 2026-12-10 |
| D-6 | Mini-scan G1 (§9 R8) | Happy path: `'ok'` branch unchanged, existing behavior intact. Reject path: control socket missing + NO bot sockets → tetap return 'offline' (bukan empty partial). Concurrency: `pool.on('connection')` async query pause koneksi sampai SET selesai, safe. Edge: `botSocketsRef` null → derive returns `[]` → fallback graceful ke 'offline'. | 2026-12-10 |
| D-7 | Template literal backtick-in-comment gotcha | Initial Track A fail karena comment `_degraded: true` dengan backtick di dalam HTML_DASHBOARD template literal string break outer string. Fix: remove backtick di comment. Same class bug sebagai lesson [[feedback_js_timezone_arithmetic]]. | 2026-12-10 |
| D-8 | Issue B-A3 identified post Track B — RDP pending filter | User report "banyak bot belum muncul" post-deploy v4.9.2. Investigasi: `/api/mirror/devices` 47 bot sockets aktif di 7 RDP. `rdp_registry` showing RDP-TF-BRImo4 status=pending (7 bot termasuk Riski Lubis affected). `getOperatorScopeRdps` filter `status='approved'` → BRImo4 invisible entirely. Beda root cause dari control socket gap. Fix: owner approve RDP-TF-BRImo4 via Telegram bot. Dashboard langsung lengkap. | 2026-12-10 |
| D-9 | bound_ts_ip NULL untuk RDP-TF-myBCA4/5 — WAI | Telegram reply tampil `IP: -` untuk 2 RDP approved. Verified: `last_ts_ip=NULL, bound_ts_ip=NULL` pada approve time. Clientapp myBCA4/5 belum pernah connect post-approval (zero bot sockets di `/api/mirror/devices`). Pattern owner-first approve: `bound_ts_ip` auto-backfill via `rdp:control_register` handler branch `index.js:1673-1686` saat clientapp pertama connect dengan rdp_ts_ip. No action needed (WAI). | 2026-12-10 |

---
## 4. Verification Matrix

### Track A — Claude Automated Checks

| Fase | Check | Expected |
|------|-------|----------|
| B-A1.1 | `node --check telegram-bot-ipc.js` | syntax OK |
| B-A1.1 | `grep -n "_degraded" telegram-bot-ipc.js` | marker present di fallback branch |
| B-A1.2 | `node --check index.js` | syntax OK |
| B-A1.2 | `grep -n "_degraded\|partial" index.js` | marker di frontend render |
| B-A2.1 | `grep -n "SET time_zone" index.js` | pool event handler present |
| B-A2.2 | `grep -n "SET time_zone" telegram-bot/db.js` | pool event handler present |
| B-A2.3 | `grep -n "Asia/Jakarta" index.js` | formatter options updated |

### Track B — User Prod Test (per §9 R7)

| Fase | Skenario | Expected Behavior |
|------|----------|-------------------|
| B-A1 | Dashboard load dengan 1 RDP running baru-reconnect | Alias semua RDP muncul, RDP transient show badge `partial` + accounts `_degraded` visible |
| B-A1 | Riski Lubis specific | Alias muncul di list dashboard brimo group |
| B-A1 | Force RDP hard offline (shutdown clientapp) | Group status `offline` tampil row warning bukan silent drop |
| B-A2 | Dashboard load pada 01:18 WIB | Timestamp display 01:18 WIB (bukan 08:18) |
| B-A2 | History filter "hari ini" | Row terbaru masih dalam tanggal WIB expected |
| B-A2 | Callback drawer delivered time | WIB display konsisten |

---
## 5. Rollback Strategy

**Per fase isolated rollback** (git revert single commit):
- B-A1 revert → fan-out kembali original silent drop `rdp_offline`; dashboard tetap functional tanpa degraded fallback
- B-A2 revert → timestamp kembali +7h offset; data integrity intact (storage UTC tidak affected), hanya display

**Full rollback** kalau Track B gagal:
```bash
ssh okta-prod
cd /var/automate/auto_transfer
git log --oneline -5
git revert <v4.9.2-commit-sha> --no-edit
pm2 reload unified-backend
pm2 reload telegram-bot
```

**Rollback window**: Keep v4.9.1 ready di okta-dev2 OTA feed retention (3 versions) — N/A untuk backend karena non-Electron, tapi git revert cukup.

**Risk assessment**:
- B-A1: LOW — fallback additive, tidak modify existing logic. Degraded mode degrade gracefully.
- B-A2: MEDIUM — timezone change touches SEMUA query timestamp output. Verifikasi Track B WAJIB cover endpoint utama.

---
## 6. Deploy Sequence

1. **Local apply** semua fase + Track A pass
2. **Commit single** dengan message terstruktur: `fix(dashboard): backend-only alias fallback + MySQL session tz UTC`
3. **Release**: `npm run release:patch` → v4.9.2
4. **Deploy prod**:
   ```bash
   ssh okta-prod
   cd /var/automate/auto_transfer
   git pull
   source ~/.nvm/nvm.sh
   npm install    # kalau deps changed (tidak di fix ini)
   pm2 reload unified-backend
   pm2 reload telegram-bot
   pm2 logs unified-backend --lines 30 --nostream   # verify boot clean
   ```
5. **Track B**: operator verify dashboard + timestamp live
6. **Post-verify**: update row status `✅ shipped` + commit roadmap doc update

---
## 7. References

- Commit: `655edfa` fix(dashboard): v4.9.2 — backend-only alias fallback + MySQL session tz UTC + frontend WIB formatter
- Session memory: `[[feedback_js_timezone_arithmetic]]`, `[[project_pm2_reload_multi_target]]`
- Prior fix: v4.9.1 `0e2a315` — timezone UTC lock scope (incomplete at session_tz layer, completed in v4.9.2 via pool connection handler)
- Prior roadmap: `docs/fix_timezone_wib_consistency_2026-12-08.md`
- Explore reports (sesi 2026-12-10): B-A1 fan-out flow, B-A2 +7h signature, brimo backend-only feasibility
- Cross-ref infra: `../infra-tailscale/docs/mirror/MULTI-RDP-POLICY.md` (operator convention context)
- CLAUDE.md governance: this repo's `CLAUDE.md` §8 Bug Fix MANDATE

## 9. Post-Ship Lessons

### Lesson L-TZ2 — mysql2 pool `timezone` option CLIENT-SIDE ONLY
v4.9.1 asumsi pool option `timezone:'+00:00'` sufficient. Reality: option hanya mempengaruhi mysql2 client-side parsing/serialization. Server session_tz tetap default (SYSTEM). Untuk MySQL VPS dengan OS tz Asia/Jakarta, double-shift +7h bug. **Fix pattern**: `pool.on('connection', c => c.query("SET time_zone='+00:00'"))` untuk force session_tz UTC per new connection. Diingat untuk project lain dengan mysql2.

### Lesson L-A1 — Dashboard socket architecture dual-plane
Backend punya 2 socket lifecycle TERPISAH per clientapp: `botSockets` (bot engine runtime, aktif saat task dispatch) + `rdpControlSockets` (control plane IPC untuk dashboard fan-out). Dashboard fan-out EXCLUSIVELY depend control plane. Bot engine aktif ≠ control plane aktif. Pattern "operator lihat alias aktif tapi dashboard missing" = control plane gap, bukan bot engine mati. Fallback deriveDegradedAccountsFromBotSockets v4.9.2 handle gracefully.

### Lesson L-A3 — RDP pending status silent filter
`getOperatorScopeRdps` filter `status='approved'` → RDP pending TIDAK masuk fan-out list sama sekali (tidak muncul sebagai 'offline' atau 'partial'). Beda semantic dari control socket gap. Operator approve step WAJIB untuk visibility. UX improvement candidate (v4.9.3): dashboard surface pending RDP dengan bot active count sebagai actionable warning.

### Lesson L-A4 — owner-first approve pattern + bound_ts_ip auto-backfill
Owner boleh approve RDP sebelum clientapp running (pre-emptive). Saat approve, `bound_ts_ip` di-copy dari `last_ts_ip` (bisa NULL kalau belum pernah register). Saat clientapp pertama connect dengan `rdp_ts_ip`, backfill trigger (`index.js:1673-1686`): `bound_ts_ip ← rdp_ts_ip` (trust-on-first-use). Telegram reply `IP: -` untuk approved-but-never-connected = expected state.

---
## 8. Status Legend

- ⏳ pending — awaiting apply
- 🔄 in-progress — apply started
- ✅ shipped — Track A+B pass, deployed
- ❌ blocked — abort trigger, rollback or re-scope
