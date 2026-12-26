-- ============================================================================
-- 004_enterprise_features.sql
-- Migration for Enterprise Modules:
--   1. Multi-Branch Franchise Controller (branches, transfers, relations)
--   2. Zero-Markup WhatsApp Automation Engine (config, logs, templates)
--   3. Direct S3/R2 Cloud Object Storage Fields on class_recordings
-- ============================================================================

-- 1. MULTI-BRANCH FRANCHISE CONTROLLER
CREATE TABLE IF NOT EXISTS branches (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  code VARCHAR(50) NOT NULL UNIQUE,
  address TEXT,
  city VARCHAR(100),
  phone VARCHAR(20),
  email VARCHAR(100),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Seed default main branch if none exists
INSERT INTO branches (name, code, address, city, is_active)
VALUES ('Main Campus (HQ)', 'HQ-01', 'Primary Center', 'Headquarters', true)
ON CONFLICT (code) DO NOTHING;

-- Add branch_id references to core tables
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'batches' AND column_name = 'branch_id') THEN
    ALTER TABLE batches ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'branch_id') THEN
    ALTER TABLE users ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'payments' AND column_name = 'branch_id') THEN
    ALTER TABLE payments ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'demo_requests' AND column_name = 'branch_id') THEN
    ALTER TABLE demo_requests ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL;
  END IF;
END $$;

-- Assign existing records without branch_id to the default HQ branch
DO $$
DECLARE
  default_branch_id INTEGER;
BEGIN
  SELECT id INTO default_branch_id FROM branches WHERE code = 'HQ-01' LIMIT 1;
  IF default_branch_id IS NOT NULL THEN
    UPDATE batches SET branch_id = default_branch_id WHERE branch_id IS NULL;
    UPDATE users SET branch_id = default_branch_id WHERE branch_id IS NULL AND role IN ('student', 'teacher', 'channel_partner');
  END IF;
END $$;

-- Table for tracking student inter-branch transfers
CREATE TABLE IF NOT EXISTS branch_transfers (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL,
  to_branch_id INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  transferred_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  transferred_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_branch_transfers_student ON branch_transfers(student_id);
CREATE INDEX IF NOT EXISTS idx_batches_branch ON batches(branch_id);
CREATE INDEX IF NOT EXISTS idx_users_branch ON users(branch_id);

-- 2. ZERO-MARKUP WHATSAPP AUTOMATION ENGINE
CREATE TABLE IF NOT EXISTS whatsapp_configs (
  id SERIAL PRIMARY KEY,
  provider VARCHAR(50) DEFAULT 'meta_cloud', -- 'meta_cloud' or 'qr_gateway'
  phone_number_id VARCHAR(100),
  business_account_id VARCHAR(100),
  access_token TEXT,
  api_version VARCHAR(20) DEFAULT 'v21.0',
  qr_gateway_url VARCHAR(255),
  qr_gateway_api_key VARCHAR(255),
  is_active BOOLEAN DEFAULT false,
  absence_alerts_enabled BOOLEAN DEFAULT true,
  fee_reminders_enabled BOOLEAN DEFAULT true,
  exam_scorecards_enabled BOOLEAN DEFAULT true,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Seed single-row config if missing
INSERT INTO whatsapp_configs (id, provider, is_active)
VALUES (1, 'meta_cloud', false)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS whatsapp_logs (
  id SERIAL PRIMARY KEY,
  recipient_phone VARCHAR(25) NOT NULL,
  student_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  trigger_type VARCHAR(50) NOT NULL, -- 'absence_alert', 'fee_reminder', 'exam_scorecard', 'manual_test'
  template_name VARCHAR(100),
  message_body TEXT NOT NULL,
  delivery_status VARCHAR(30) DEFAULT 'sent', -- 'sent', 'delivered', 'failed', 'mock'
  error_message TEXT,
  sent_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_recipient ON whatsapp_logs(recipient_phone);
CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_trigger ON whatsapp_logs(trigger_type);

-- 3. DIRECT S3 / OBJECT STORAGE STREAMING FIELDS
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_recordings' AND column_name = 's3_key') THEN
    ALTER TABLE class_recordings ADD COLUMN s3_key VARCHAR(500);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_recordings' AND column_name = 's3_bucket') THEN
    ALTER TABLE class_recordings ADD COLUMN s3_bucket VARCHAR(200);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_recordings' AND column_name = 's3_url') THEN
    ALTER TABLE class_recordings ADD COLUMN s3_url TEXT;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_recordings' AND column_name = 's3_synced') THEN
    ALTER TABLE class_recordings ADD COLUMN s3_synced BOOLEAN DEFAULT false;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_recordings' AND column_name = 's3_synced_at') THEN
    ALTER TABLE class_recordings ADD COLUMN s3_synced_at TIMESTAMP WITH TIME ZONE;
  END IF;
END $$;
