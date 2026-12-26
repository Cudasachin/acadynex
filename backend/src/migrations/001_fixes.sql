-- Migration: Concurrency & Security Hardening Fixes
-- Adds deleted_at to batches, locked_device_id and device_name to users, and alters languages icon size

ALTER TABLE batches ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP DEFAULT NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_device_id VARCHAR(255) DEFAULT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS device_name VARCHAR(255) DEFAULT NULL;
ALTER TABLE users DROP COLUMN IF EXISTS locked_ip;

ALTER TABLE languages ALTER COLUMN icon TYPE VARCHAR(2048);
