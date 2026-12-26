-- ============================================================================
-- 005_polish_features.sql
-- Migration for Enterprise Polish Modules:
--   1. Visual Attendance Register (status, duration, notes on class_participants)
--   2. Multi-File Homework Submissions (files JSONB on assignment_submissions)
--   3. Professional GST Fee Receipts (receipt_number on payments, institute info)
--   4. Pinned Notice Board & Announcements (is_pinned, priority on announcements)
-- ============================================================================

-- 1. ATTENDANCE REGISTER ENHANCEMENTS
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_participants' AND column_name = 'status') THEN
    ALTER TABLE class_participants ADD COLUMN status VARCHAR(20) DEFAULT 'present';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_participants' AND column_name = 'duration_minutes') THEN
    ALTER TABLE class_participants ADD COLUMN duration_minutes INTEGER DEFAULT 0;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'class_participants' AND column_name = 'notes') THEN
    ALTER TABLE class_participants ADD COLUMN notes TEXT;
  END IF;
END $$;

-- 2. MULTI-FILE HOMEWORK SUBMISSIONS
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'assignment_submissions' AND column_name = 'files') THEN
    ALTER TABLE assignment_submissions ADD COLUMN files JSONB DEFAULT '[]'::jsonb;
  END IF;
END $$;

-- 3. PROFESSIONAL GST RECEIPT NUMBER
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'payments' AND column_name = 'receipt_number') THEN
    ALTER TABLE payments ADD COLUMN receipt_number VARCHAR(100);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_payments_receipt_number ON payments(receipt_number);

-- Seed default system settings for GST Invoice / Receipts if not present
INSERT INTO system_settings (key, value, description) VALUES
  ('institute_name',                 'Acadynex',                                       'Official Institute Name for GST Fee Receipts'),
  ('institute_address',              'Acadynex Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103', 'Official Postal Address on Tax Invoices'),
  ('institute_phone',                '+91 98765 43210',                                       'Contact phone for invoicing & accounts'),
  ('institute_email',                'finance@acadynex.vita-m.com',                                    'Billing & accounts query email'),
  ('institute_gstin',                '29AAACE1234F1Z5',                                        'Goods and Services Tax Identification Number (GSTIN)'),
  ('institute_tax_rate_cgst',        '9',                                                      'Central GST percentage (CGST %)'),
  ('institute_tax_rate_sgst',        '9',                                                      'State GST percentage (SGST %)'),
  ('institute_authorized_signatory', 'Controller of Examinations & Finance',                   'Title of authorized signatory on receipts')
ON CONFLICT (key) DO NOTHING;

-- 4. PINNED NOTICE BOARD & ANNOUNCEMENTS
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'announcements' AND column_name = 'is_pinned') THEN
    ALTER TABLE announcements ADD COLUMN is_pinned BOOLEAN DEFAULT false;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'announcements' AND column_name = 'priority') THEN
    ALTER TABLE announcements ADD COLUMN priority VARCHAR(20) DEFAULT 'normal';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'batch_announcements' AND column_name = 'is_pinned') THEN
    ALTER TABLE batch_announcements ADD COLUMN is_pinned BOOLEAN DEFAULT false;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'batch_announcements' AND column_name = 'priority_level') THEN
    ALTER TABLE batch_announcements ADD COLUMN priority_level VARCHAR(20) DEFAULT 'normal';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_batch_announcements_pinned ON batch_announcements(is_pinned, priority);
