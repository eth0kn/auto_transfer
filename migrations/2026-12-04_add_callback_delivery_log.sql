-- =============================================================
-- Migration: 2026-12-04_add_callback_delivery_log.sql
-- Feature:   v4.9.0 — Callback Delivery Audit Log (Fase A3)
-- Spec:      docs/feature_fase_a_dashboard_enhancement_2026-12-04.md
-- Scope:     NEW table callback_delivery_log — append-only per-attempt
--            audit trail (status code, duration, body, headers, outcome)
--            untuk dispute-grade evidence forwarding ke client.
-- Idempotent: Yes (CREATE TABLE IF NOT EXISTS)
-- Rollback:   DROP TABLE IF EXISTS callback_delivery_log;
-- =============================================================

CREATE TABLE IF NOT EXISTS `callback_delivery_log` (
  `id`                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `task_id`              VARCHAR(50)     NOT NULL,
  `app_source`           ENUM('brimo','mybca','seabank') NOT NULL,
  `attempt`              INT             NOT NULL,
  `delivery_id`          VARCHAR(50)     NOT NULL,
  `callback_url_host`    VARCHAR(255)    NOT NULL,
  `callback_url_path`    VARCHAR(2048)   NOT NULL,
  `request_payload`      JSON            NOT NULL,
  `request_signature`    VARCHAR(80)     NULL,
  `issued_at`            TIMESTAMP(3)    NOT NULL,
  `response_status`      SMALLINT        NULL,
  `response_duration_ms` INT             NOT NULL,
  `response_body`        MEDIUMTEXT      NULL COMMENT 'Truncated max 64KB at ingress',
  `response_headers`     JSON            NULL,
  `outcome`              ENUM('DELIVERED','RETRY','DEAD_4XX','DEAD_EXHAUSTED','SSRF_REJECT','NET_ERROR','TIMEOUT','REDIRECT') NOT NULL,
  `outcome_reason`       VARCHAR(255)    NULL,
  `created_at`           TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_task_attempt` (`task_id`, `attempt`),
  KEY `idx_outcome_created` (`outcome`, `created_at`),
  KEY `idx_created_at` (`created_at`),
  CONSTRAINT `fk_cbdl_task`
    FOREIGN KEY (`task_id`) REFERENCES `transfer_request` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Verify:
--   SHOW CREATE TABLE callback_delivery_log\G
--   SHOW INDEX FROM callback_delivery_log;
--   SELECT COUNT(*) FROM callback_delivery_log; -- expect 0
