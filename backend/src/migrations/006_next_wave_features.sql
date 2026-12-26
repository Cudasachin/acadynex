-- ============================================================================
-- 006_next_wave_features.sql
-- Migration for Next Wave Normal Features:
--   1. Automated Fee Installments & Grace Period Lockout (fee_installments)
--   2. Student Profile Metadata for Digital ID Cards (roll_number, blood_group, emergency_contact, DOB)
--   3. Interactive Batch Doubt & Discussion Board (batch_doubts, batch_doubt_answers, batch_doubt_upvotes)
--   4. Enhanced Recording Bookmarks & Timestamp Notes (recording_bookmarks)
-- ============================================================================

-- 1. FEE INSTALLMENTS & GRACE PERIOD LOCKOUT
CREATE TABLE IF NOT EXISTS fee_installments (
  id SERIAL PRIMARY KEY,
  batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  student_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  installment_number INTEGER NOT NULL,
  amount NUMERIC(10, 2) NOT NULL,
  due_date DATE NOT NULL,
  grace_period_days INTEGER DEFAULT 5,
  status VARCHAR(20) DEFAULT 'pending', -- 'pending', 'paid', 'overdue', 'waived'
  paid_at TIMESTAMP,
  payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  payment_method VARCHAR(50),
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_fee_installments_student ON fee_installments(student_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_fee_installments_due ON fee_installments(due_date, status);

-- Add default grace period setting to system_settings if not present
INSERT INTO system_settings (key, value, description) VALUES
  ('default_fee_grace_period_days', '5', 'Number of grace days after installment due date before access lock triggers')
ON CONFLICT (key) DO NOTHING;

-- 2. STUDENT PROFILE METADATA FOR DIGITAL ID CARDS
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'roll_number') THEN
    ALTER TABLE users ADD COLUMN roll_number VARCHAR(50);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'blood_group') THEN
    ALTER TABLE users ADD COLUMN blood_group VARCHAR(10);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'emergency_contact') THEN
    ALTER TABLE users ADD COLUMN emergency_contact VARCHAR(20);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'date_of_birth') THEN
    ALTER TABLE users ADD COLUMN date_of_birth DATE;
  END IF;
END $$;

-- 3. INTERACTIVE BATCH DOUBT & DISCUSSION BOARD
CREATE TABLE IF NOT EXISTS batch_doubts (
  id SERIAL PRIMARY KEY,
  batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  student_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  title VARCHAR(255) NOT NULL,
  description TEXT NOT NULL,
  subject VARCHAR(100),
  chapter VARCHAR(150),
  image_urls JSONB DEFAULT '[]'::jsonb,
  status VARCHAR(20) DEFAULT 'open', -- 'open', 'resolved', 'closed'
  upvotes INTEGER DEFAULT 0,
  resolved_answer_id INTEGER,
  resolved_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_batch_doubts_batch ON batch_doubts(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_batch_doubts_student ON batch_doubts(student_id);

CREATE TABLE IF NOT EXISTS batch_doubt_answers (
  id SERIAL PRIMARY KEY,
  doubt_id INTEGER REFERENCES batch_doubts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  answer_text TEXT NOT NULL,
  image_urls JSONB DEFAULT '[]'::jsonb,
  is_verified_answer BOOLEAN DEFAULT false,
  verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verified_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_batch_doubt_answers_doubt ON batch_doubt_answers(doubt_id);

CREATE TABLE IF NOT EXISTS batch_doubt_upvotes (
  doubt_id INTEGER REFERENCES batch_doubts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (doubt_id, user_id)
);

-- 4. ENHANCED RECORDING BOOKMARKS & TIMESTAMP NOTES
CREATE TABLE IF NOT EXISTS recording_bookmarks (
  id SERIAL PRIMARY KEY,
  recording_id INTEGER REFERENCES class_recordings(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  timestamp_seconds INTEGER NOT NULL,
  title VARCHAR(150) NOT NULL,
  note TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_recording_bookmarks ON recording_bookmarks(recording_id, user_id);
