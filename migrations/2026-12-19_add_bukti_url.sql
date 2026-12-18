-- Issue 3b: Tambah kolom bukti_url ke transfer_request
-- Replace "Ref Number" column di dashboard /history dengan "Bukti Transfer"
-- (screenshot URL signed public dari engine-banking).
--
-- bukti_url format: ${PUBLIC_BASE_URL}/public/bukti/${taskId}?token=...
-- Token-signed public URL (no auth). Engine-banking send via /{app}/update-task.
--
-- Idempotent — safe re-run. Run: mysql < 2026-12-19_add_bukti_url.sql

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='transfer_request' AND COLUMN_NAME='bukti_url');
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE transfer_request ADD COLUMN bukti_url VARCHAR(500) NULL AFTER ref_number',
  'SELECT ''transfer_request.bukti_url already exists, skipping'' AS note');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Verify
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='transfer_request' AND COLUMN_NAME='bukti_url';

-- ROLLBACK: ALTER TABLE transfer_request DROP COLUMN bukti_url;
