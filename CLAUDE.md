# CLAUDE.md — auto_transfer Backend Context

**Nama:** `auto_transfer` — Node.js + Express + Socket.io + MySQL backend serving 3 clientapp (brimo + mybca + seabank) via URL prefix `:3010/brimo /mybca /seabank`.

**Status:** v4.8.1 prod @ okta-prod. 2 PM2 process: `unified-backend` + `telegram-bot`. Governance **independent** (not synced ke clientapp CLAUDE.md).

---

## Project Relations

- **Backend ini:** source of truth untuk session dispatcher + validation + callback delivery + Telegram bot CRUD.
- **Consumer clientapp (3 sibling repos):**
  - `../brimoclientapp` — BRI Mobile automation
  - `../mybcaclientapp` — BCA Mobile automation
  - `../seabankclientapp` — SeaBank automation
- **Clientapp CLAUDE.md governance** self-contained + sync via `brimoclientapp/scripts/sync-governance.js` ke 2 sibling. Backend tidak ikut sync (§13).
- **Cross-repo feature parity** tracked di `brimoclientapp/docs/FEATURE-PARITY-MATRIX.md` (master, gitignored, local-only).
- **Related:** `../licenses-manager` (clientapp activation @ okta-dev :3001, no direct auto_transfer dependency).
- **Infra docs SOT:** `../infra-tailscale/` — repo dedicated dokumentasi Tailscale fleet + Headscale control plane + Mirror (scrcpy) + VPS inventory + RDP convention + playbooks troubleshooting. Baca `../infra-tailscale/CLAUDE.md` saat debug infra (mirror blank, Tailscale version issue, Headscale admin). GitHub: `git@github.com:eth0kn/infra-tailscale.git` (private).

---

## Guarded Files (🔴 WAJIB options-first per §8 R3)

Edit file ini WAJIB present ≥2 opsi dgn trade-off + wait user decide sebelum apply:
- `index.js` — main backend monolithic (Express + Socket.io + MySQL)
- `callback-worker.js` — callback delivery queue tick
- `callback-security.js` — SSRF validator + HMAC signer
- `telegram-bot-ipc.js` — REST IPC router (`/api/tg/*`)
- `telegram-bot/handlers/operator.js` — monolithic operator commands
- `ecosystem.config.js` — PM2 config
- `schema-unified.sql` + semua `migrations/*.sql`

---

## Docs Pointer

Baca `docs/INDEX.md` untuk peta full. Primary reads:
1. `CLAUDE.md` (file ini — rules only)
2. `docs/MEMORY.md` — decision log historical (D-01+)
3. `docs/ARCHITECTURE.md` — system design + data flow
4. `docs/API-CONTRACT.md` — endpoint + socket event spec
5. `docs/DEPLOYMENT.md` — VPS setup + cutover SOP
6. `docs/feature-*.md` — fitur-spesifik spec (callback, multi-user, Telegram sprint, Fase A dashboard, dll)

Docs folder gitignored — working memory internal, not part of public repo.

---

## Runtime Essentials

- **Deploy target:** okta-prod VPS (`13.228.167.183`, SSH alias `ssh okta-prod`, user `robot` sudo-OK)
- **Deploy path:** `/var/automate/auto_transfer/`
- **Port:** `:3010` unified (routes `/brimo /mybca /seabank`)
- **DB:** MySQL 8 `auto_transfer_db_unified`
- **Node:** v22.21.1 via nvm (`source ~/.nvm/nvm.sh` kalau non-interactive sudo)
- **PM2 apps:** `unified-backend` + `telegram-bot`
- **Deploy SOP detail:** `docs/DEPLOYMENT.md`

---

## 🔴 Aturan Kerja (WAJIB)

1. **Zero asumsi.** Tidak yakin behavior endpoint/socket/payload → baca `docs/API-CONTRACT.md` atau tanya user, jangan tebak.
2. **Bot compatibility di atas segalanya.** Perubahan shape response/event/URL = potensi 3 clientapp broken simultaneous. Breaking change WAJIB approval + coordinated blue-green (§10).
3. **No production impact tanpa izin.** Guarded files per daftar di atas. VPS `.env` review + `pm2 reload` konfirmasi user dulu (§11).
4. **Docs sebagai memory.** Setiap keputusan arsitektur/migration step → catat di `docs/MEMORY.md`.
5. **Blue-green dulu.** Migration + protocol upgrade → parallel dulu, verifikasi, baru matikan lama (§12).
6. **Komunikasi chat WAJIB bahasa Indonesia.** Code (identifier/comment) boleh English.
7. **Feature test setiap implementasi (§14).** Setelah selesai → Claude guide user ke prod test proactive.

---

## 🔴 MANDATE §8 — Bug Fix Discipline

1. **Zero assumption** — scan actual code + log + fresh test sebelum speculate root cause.
2. **Root cause first** — identify failing component sebelum propose solution, state `file:line`.
3. **Options before action untuk guarded files** — ≥2 opsi dgn trade-off, wait user decide.
4. **Status tracking multi-issue** — kalau >1 issue di sesi, maintain markdown status table (ID/Issue/Area/Priority/Status).
5. **Kebal-update priority** — env-agnostic, no hardcoded IP/port kecuali loopback guard eksplisit.
6. **No deploy before dev-test** — kecuali §14 override apply.
7. **2-track post-implementation verify (WAJIB):**
   - Track A (Claude side): `node --check` + grep marker + static trace + schema verify
   - Track B (User side): eksplisit skenario test
8. **Post-fix mini-scan (G1)** — Explore audit post-fix 2-3 scenarios (happy + reject + concurrency) sebelum commit+deploy, prevent regresi.

---

## 🔴 MANDATE §9 — Multi-Project Session Discipline

1. **Session scope declaration (WAJIB turn pertama)** — user state scope dalam 1 kalimat. Claude tanya kalau tidak declare.
2. **Subagent for scanning (WAJIB)** — scan >2 file atau cross-project atau research question:
   - **Explore (preferred):** codebase scanning, file lookup, audit section, CSS/HTML inspection — read-only, context-efficient
   - **`Agent subagent_type: fork`:** complex research requiring full parent context atau non-read tools
3. **Progressive apply + commit-per-repo (cross-repo)** — backend → verify → commit → lanjut clientapp. No batch.
4. **Pre-apply pattern verification (paralel edit)** — Grep konfirmasi pattern identik sebelum paralel Edit.

---

## 🔴 MANDATE §10 — Cross-Clientapp Awareness

1. **Baca `FEATURE-PARITY-MATRIX.md` sebelum breaking API change** — scan matrix master + cross-check version pointer current clientapp.
2. **Coordinated release untuk breaking change** — blue-green (support old+new concurrently) sampai semua 3 clientapp release, baru hapus old.
3. **Update matrix di commit** — F-row + G-row sync dgn clientapp release.

---

## 🔴 MANDATE §11 — Backend Deploy Discipline

1. **`env.example` sync WAJIB** — setiap tambah env var sync `env.example` + VPS `.env` review sebelum `pm2 reload`.
2. **Migration idempotent WAJIB** — `.sql` pakai `IF NOT EXISTS` / `IF EXISTS` pattern.
3. **`pm2 reload --update-env` bukan `restart`** — zero-downtime. Restart = in-flight transfer drop.
4. **Dev-mode smoke WAJIB sebelum VPS** — kecuali §14 override apply.
5. **ABORT kalau R1-R4 fail** — fix root cause + rebuild + re-verify.
6. **Git tag canonical** — version di tag + CHANGELOG `docs/MEMORY.md`. Package.json stale OK (drift historical).

---

## 🔴 MANDATE §12 — DB Migration Safety

1. **Additive only via `IF NOT EXISTS`** — idempotent, blue-green safe, rerun-friendly.
2. **Blue-green schema evolution** untuk rename/type change/drop — dual-write → backfill → cutover → drop reference → migration drop.
3. **Index post-populated** — `CREATE INDEX` di table populated = table lock risk; pakai online DDL atau maintenance window.
4. **Rollback plan WAJIB dokumentasi** — tiap `.sql` include rollback SQL + pre-state snapshot comment.
5. **Dev DB apply dulu + verify** — `DESCRIBE` + row count sebelum VPS apply.

---

## 🔴 MANDATE §13 — Governance Sync Protocol

1. **Backend governance independent** — tidak ikut sync protocol clientapp. Edit CLAUDE.md direct, commit independent di repo auto_transfer.
2. **No SYNC markers di file ini** — clientapp pakai markers + `sync-governance.js`. Backend intentionally standalone.
3. **Adaptasi, no blind copy** — kalau MANDATE baru di clientapp berpotensi relevan ke backend, evaluate adaptasi (bukan copy). Dokumentasi decision di `docs/MEMORY.md`.
4. **Cross-repo tracking via matrix** — perubahan backend yang impact clientapp tracked di `brimoclientapp/docs/FEATURE-PARITY-MATRIX.md`.

---

## 🔴 MANDATE §14 — Post-Implementation Flow

1. **Track A code-verify Claude WAJIB** — `node --check` + grep marker + static trace + schema verify sebelum commit.
2. **Skip user local dev-mode test** — user operate dari VPS prod only.
3. **Flow:** implement → Track A → commit → push → deploy VPS → user feature test di prod.
4. **Rollback path WAJIB clear sebelum push** — dokumentasi di commit message atau report.
5. **User feature test di prod WAJIB guided** — Claude kasih eksplisit skenario test (bukan passive "silahkan check").
6. **Override §11 R4 dev-mode smoke** — kecuali exceptions:
   - Migration/schema → §12 WAJIB dev DB verify dulu
   - Breaking API cross-clientapp → §10 R2 blue-green tetap WAJIB
   - New env var → §11 R1 env.example sync + VPS `.env` review WAJIB

---

## 🔴 MANDATE §15 — UI Mobile Responsive Consistency

1. **UI-affecting change WAJIB mobile-verified** di 3 breakpoint: 375px (iPhone SE), 393px (Pixel 5), 500-900px (tablet). Zero horizontal scroll, no truncation, touch ≥40px, grid tidak crush.
2. **Standard breakpoints** — `@media (max-width: 900px)`, `500px`, `380px`, `(pointer: coarse)`. No ad-hoc new breakpoint.
3. **Text protection** — no `white-space: nowrap` tanpa parent scroll container, no ellipsis untuk text ≤20 char kecuali eksplisit, no grid `auto` column tanpa `min-content` fallback kalau dynamic content.
4. **Audit via Explore subagent kalau visual bug report** — ≥2 opsi proposed, bukan autonomous guess.
5. **Mobile smoke WAJIB di Track B feature test** — min 1 skenario mobile viewport (DevTools atau real HP).

---

## Kontak

- **Owner:** KN (`mknizar10@gmail.com`)
- **Local repo:** `C:\Users\KN\Documents\mygit\auto_transfer`
- **Infrastructure topology:** memory `[[infrastructure-staging-topology]]`
- **Related repos:** `../brimoclientapp`, `../mybcaclientapp`, `../seabankclientapp`, `../licenses-manager`
