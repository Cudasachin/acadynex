-- ============================================================================
-- demo_data.sql — Acadynex Complete Deployment Dummy Data (PostgreSQL Raw SQL)
-- ============================================================================
-- Allows instant one-line deployment seeding via:
--   psql -U <db_user> -d <db_name> -f backend/src/seeds/demo_data.sql
-- or:
--   docker exec -i <postgres-container> psql -U <db_user> <db_name> < backend/src/seeds/demo_data.sql
--
-- Password for all seeded users: Acadynex@2026!
-- Bcrypt Hash ($2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy)
-- ============================================================================

BEGIN;

-- 1. USERS & ROLES
INSERT INTO users (name, email, password, role, phone, roll_number, blood_group, emergency_contact, date_of_birth, permissions, is_active)
VALUES
  ('Super Administrator', 'admin@acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'admin', '+919876543210', NULL, NULL, NULL, NULL, '{"users": true, "batches": true, "payments": true, "recordings": true, "demo_requests": true, "announcements": true, "courses": true}'::jsonb, true),
  ('Academic Coordinator', 'coordinator@acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'sub_admin', '+919876543211', NULL, NULL, NULL, NULL, '{"users": true, "batches": true, "payments": true, "recordings": true, "demo_requests": true, "announcements": true, "courses": true}'::jsonb, true),
  ('Dr. Vikramaditya Sen (Physics Faculty)', 'physics.faculty@acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'teacher', '+919811122233', NULL, NULL, NULL, NULL, NULL, true),
  ('Dr. Ananya Mukherjee (Biology Faculty)', 'biology.faculty@acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'teacher', '+919822233344', NULL, NULL, NULL, NULL, NULL, true),
  ('North Region Franchise Partner', 'partner@acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'channel_partner', '+919833344455', NULL, NULL, NULL, NULL, NULL, true),
  ('Aarav Sharma', 'aarav.sharma@student.acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'student', '+919910011223', 'EDU-2026-JEE-001', 'O+', '+91 98111 22334', '2008-05-14', NULL, true),
  ('Diya Patel', 'diya.patel@student.acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'student', '+919920022334', 'EDU-2026-NEET-002', 'B+', '+91 98222 33445', '2008-08-22', NULL, true),
  ('Rohan Verma', 'rohan.verma@student.acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'student', '+919930033445', 'EDU-2026-FND-003', 'A+', '+91 98333 44556', '2009-02-10', NULL, true),
  ('Sneha Reddy', 'sneha.reddy@student.acadynex.com', '$2b$10$GzoAxq7ETkP24B3jtjFhhuQjWBe6.8jz02/gL/hAAohC6a8Lr.Dxy', 'student', '+919940044556', 'EDU-2026-JEE-004', 'AB+', '+91 98444 55667', '2008-11-05', NULL, true)
ON CONFLICT (email) DO UPDATE
SET roll_number = COALESCE(EXCLUDED.roll_number, users.roll_number),
    blood_group = COALESCE(EXCLUDED.blood_group, users.blood_group),
    emergency_contact = COALESCE(EXCLUDED.emergency_contact, users.emergency_contact),
    date_of_birth = COALESCE(EXCLUDED.date_of_birth, users.date_of_birth);

-- 2. COURSES
INSERT INTO courses (title, description, language, level, price, status)
VALUES
  ('Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics', 'Rigorous 2-year preparation cohort for JEE Main & Advanced focusing on concept depth and speed.', 'English/Hindi', 'Class 11-12', 45000, 'active'),
  ('NEET-UG 2026 Elite Biology & Chemistry Masterclass', 'Complete NCERT line-by-line mastery with weekly mock tests and diagrammatic analysis.', 'English', 'Class 11-12', 36000, 'active'),
  ('Class 10 CBSE & Science Olympiad Foundation', 'Solid foundation building in Science and Mathematics for board exam distinction and NTSE/NSEJS.', 'English', 'Class 10', 30000, 'active')
ON CONFLICT DO NOTHING;

-- 3. BATCHES & BATCH TEACHERS
INSERT INTO batches (name, course_id, total_classes, price, is_active, is_demo_batch, start_date, end_date)
VALUES
  ('JEE 2026 - Newton Alpha Batch', 
   (SELECT id FROM courses WHERE title LIKE 'Target IIT-JEE%' LIMIT 1), 
   30, 45000, true, false, CURRENT_DATE - INTERVAL '14 days', CURRENT_DATE + INTERVAL '180 days'),
  ('NEET 2026 - AIIMS Achievers Morning', 
   (SELECT id FROM courses WHERE title LIKE 'NEET-UG%' LIMIT 1), 
   20, 36000, true, false, CURRENT_DATE - INTERVAL '14 days', CURRENT_DATE + INTERVAL '180 days'),
  ('Class 10 Foundation Weekend Cohort', 
   (SELECT id FROM courses WHERE title LIKE 'Class 10 CBSE%' LIMIT 1), 
   15, 30000, true, false, CURRENT_DATE - INTERVAL '14 days', CURRENT_DATE + INTERVAL '180 days')
ON CONFLICT (course_id, name) DO NOTHING;

INSERT INTO batch_teachers (batch_id, teacher_id, assigned_by)
VALUES
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'physics.faculty@acadynex.com'), (SELECT id FROM users WHERE email = 'admin@acadynex.com')),
  ((SELECT id FROM batches WHERE name = 'NEET 2026 - AIIMS Achievers Morning'), (SELECT id FROM users WHERE email = 'biology.faculty@acadynex.com'), (SELECT id FROM users WHERE email = 'admin@acadynex.com')),
  ((SELECT id FROM batches WHERE name = 'Class 10 Foundation Weekend Cohort'), (SELECT id FROM users WHERE email = 'physics.faculty@acadynex.com'), (SELECT id FROM users WHERE email = 'admin@acadynex.com'))
ON CONFLICT (batch_id, teacher_id) DO NOTHING;

-- 4. BATCH ENROLLMENTS
INSERT INTO batch_students (batch_id, student_id, enrolled_at, status, total_units, granted_units, used_units, remaining_units, access_status, payment_status)
VALUES
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'aarav.sharma@student.acadynex.com'), CURRENT_TIMESTAMP - INTERVAL '14 days', 'active', 30, 30, 6, 24, 'active', 'partial'),
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'sneha.reddy@student.acadynex.com'), CURRENT_TIMESTAMP - INTERVAL '14 days', 'active', 30, 30, 6, 24, 'active', 'completed'),
  ((SELECT id FROM batches WHERE name = 'NEET 2026 - AIIMS Achievers Morning'), (SELECT id FROM users WHERE email = 'diya.patel@student.acadynex.com'), CURRENT_TIMESTAMP - INTERVAL '14 days', 'active', 20, 20, 18, 2, 'active', 'partial'),
  ((SELECT id FROM batches WHERE name = 'Class 10 Foundation Weekend Cohort'), (SELECT id FROM users WHERE email = 'rohan.verma@student.acadynex.com'), CURRENT_TIMESTAMP - INTERVAL '14 days', 'active', 15, 15, 4, 11, 'locked', 'pending')
ON CONFLICT (batch_id, student_id) DO NOTHING;

-- 5. LIVE CLASSES
INSERT INTO live_classes (batch_id, instructor_id, title, description, scheduled_at, duration, status, meeting_provider)
VALUES
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'physics.faculty@acadynex.com'), 'Ray Optics & Dispersion of Light - Lecture 3', 'Total internal reflection, prism dispersion formula, and optical aberration analysis.', CURRENT_TIMESTAMP - INTERVAL '2 days', 60, 'completed', 'plugnmeet'),
  ((SELECT id FROM batches WHERE name = 'NEET 2026 - AIIMS Achievers Morning'), (SELECT id FROM users WHERE email = 'biology.faculty@acadynex.com'), 'Cell Biology & Mitosis Cell Division', 'Complete microscopic stages of karyokinesis, cytokinesis, and mitotic spindle assembly.', CURRENT_TIMESTAMP - INTERVAL '1 day', 60, 'completed', 'plugnmeet'),
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'physics.faculty@acadynex.com'), 'Electromagnetic Induction & Faraday Laws', 'Magnetic flux linkage, induced EMF, and Lenz Law demonstrations.', CURRENT_TIMESTAMP - INTERVAL '15 minutes', 60, 'live', 'plugnmeet'),
  ((SELECT id FROM batches WHERE name = 'NEET 2026 - AIIMS Achievers Morning'), (SELECT id FROM users WHERE email = 'biology.faculty@acadynex.com'), 'Organic Chemistry Reaction Mechanisms', 'Nucleophilic substitution SN1 and SN2 reaction kinetics and stereochemistry.', CURRENT_TIMESTAMP + INTERVAL '3 hours', 60, 'scheduled', 'plugnmeet');

-- 6. CLASS RECORDINGS
INSERT INTO class_recordings (class_id, file_name, file_path, duration, file_size, status, is_accessible, recording_provider)
VALUES
  ((SELECT id FROM live_classes WHERE title LIKE 'Ray Optics%' LIMIT 1), 'optics-lecture.mp4', 'node_01/acadynex-class-sample/optics-lecture.mp4', 3720, 471859200, 'completed', true, 'plugnmeet'),
  ((SELECT id FROM live_classes WHERE title LIKE 'Cell Biology%' LIMIT 1), 'cell-biology-lecture.mp4', 'node_01/acadynex-class-sample/cell-biology-lecture.mp4', 3450, 429916160, 'completed', true, 'plugnmeet');

-- 7. RECORDING BOOKMARKS & CHAPTER NOTES
INSERT INTO recording_bookmarks (recording_id, user_id, timestamp_seconds, title, note)
VALUES
  ((SELECT id FROM class_recordings WHERE file_name = 'optics-lecture.mp4' LIMIT 1), (SELECT id FROM users WHERE email = 'aarav.sharma@student.acadynex.com'), 255, 'Snells Law Derivation', 'Formula: n1 * sin(theta1) = n2 * sin(theta2)'),
  ((SELECT id FROM class_recordings WHERE file_name = 'optics-lecture.mp4' LIMIT 1), (SELECT id FROM users WHERE email = 'aarav.sharma@student.acadynex.com'), 1290, 'Total Internal Reflection & Critical Angle', 'Ray condition: Denser to rarer medium with angle > theta_c'),
  ((SELECT id FROM class_recordings WHERE file_name = 'cell-biology-lecture.mp4' LIMIT 1), (SELECT id FROM users WHERE email = 'diya.patel@student.acadynex.com'), 400, 'Prophase Condensation', 'Nuclear envelope disintegration and centrosome migration');

-- 8. ATTENDANCE LOGS
INSERT INTO class_participants (class_id, user_id, joined_at, left_at, status, duration_minutes, notes)
VALUES
  ((SELECT id FROM live_classes WHERE title LIKE 'Ray Optics%' LIMIT 1), (SELECT id FROM users WHERE email = 'aarav.sharma@student.acadynex.com'), CURRENT_TIMESTAMP - INTERVAL '48 hours', CURRENT_TIMESTAMP - INTERVAL '47 hours', 'present', 60, 'Active participation'),
  ((SELECT id FROM live_classes WHERE title LIKE 'Ray Optics%' LIMIT 1), (SELECT id FROM users WHERE email = 'sneha.reddy@student.acadynex.com'), CURRENT_TIMESTAMP - INTERVAL '48 hours' + INTERVAL '12 minutes', CURRENT_TIMESTAMP - INTERVAL '47 hours', 'late', 48, 'Transit delay'),
  ((SELECT id FROM live_classes WHERE title LIKE 'Ray Optics%' LIMIT 1), (SELECT id FROM users WHERE email = 'rohan.verma@student.acadynex.com'), NULL, NULL, 'absent', 0, 'Absent without leave')
ON CONFLICT (class_id, user_id) DO NOTHING;

-- 9. FEE INSTALLMENT SCHEDULES
INSERT INTO fee_installments (batch_id, student_id, installment_number, amount, due_date, grace_period_days, status, paid_at, payment_method, notes)
VALUES
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'aarav.sharma@student.acadynex.com'), 1, 15000.00, CURRENT_DATE - INTERVAL '30 days', 7, 'paid', CURRENT_TIMESTAMP - INTERVAL '32 days', 'UPI', 'Paid on time'),
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'aarav.sharma@student.acadynex.com'), 2, 15000.00, CURRENT_DATE + INTERVAL '30 days', 7, 'pending', NULL, NULL, 'Upcoming installment 2'),
  ((SELECT id FROM batches WHERE name = 'NEET 2026 - AIIMS Achievers Morning'), (SELECT id FROM users WHERE email = 'diya.patel@student.acadynex.com'), 1, 12000.00, CURRENT_DATE - INTERVAL '35 days', 7, 'paid', CURRENT_TIMESTAMP - INTERVAL '36 days', 'Card', 'Paid on time'),
  ((SELECT id FROM batches WHERE name = 'NEET 2026 - AIIMS Achievers Morning'), (SELECT id FROM users WHERE email = 'diya.patel@student.acadynex.com'), 2, 12000.00, CURRENT_DATE - INTERVAL '2 days', 7, 'pending', NULL, NULL, 'Grace period active (due 2 days ago)'),
  ((SELECT id FROM batches WHERE name = 'Class 10 Foundation Weekend Cohort'), (SELECT id FROM users WHERE email = 'rohan.verma@student.acadynex.com'), 1, 10000.00, CURRENT_DATE - INTERVAL '14 days', 5, 'overdue', NULL, NULL, 'Grace expired 9 days ago. Lockout active.');

-- 10. BATCH DOUBT BOARD
INSERT INTO batch_doubts (batch_id, student_id, title, description, subject, chapter, status, upvotes)
VALUES
  ((SELECT id FROM batches WHERE name = 'JEE 2026 - Newton Alpha Batch'), (SELECT id FROM users WHERE email = 'aarav.sharma@student.acadynex.com'), 'How to resolve tension components in an inclined Atwood machine?', 'When the wedge accelerates, does pseudo force act along incline or horizontal?', 'Physics', 'Laws of Motion', 'resolved', 6),
  ((SELECT id FROM batches WHERE name = 'NEET 2026 - AIIMS Achievers Morning'), (SELECT id FROM users WHERE email = 'diya.patel@student.acadynex.com'), 'Clarification on Calvin Cycle ATP expenditure per Glucose', 'Why 3 ATP per CO2 fixed instead of 2 in non-cyclic photophosphorylation?', 'Biology', 'Photosynthesis', 'open', 4);

-- 11. VERIFIED TEACHER ANSWER
INSERT INTO batch_doubt_answers (doubt_id, user_id, answer_text, is_verified_answer, verified_by, verified_at)
VALUES
  ((SELECT id FROM batch_doubts WHERE title LIKE 'How to resolve tension%' LIMIT 1), (SELECT id FROM users WHERE email = 'physics.faculty@acadynex.com'), 'Always work in the wedge frame. Add pseudo force m*a_wedge in the backward horizontal direction, then resolve along and normal to the incline.', true, (SELECT id FROM users WHERE email = 'physics.faculty@acadynex.com'), CURRENT_TIMESTAMP - INTERVAL '1 day');

-- 12. ANNOUNCEMENTS
INSERT INTO announcements (title, content, is_pinned, priority, instructor_id)
VALUES
  ('📢 All India Major Mock Test 01 Scheduled for this Sunday', 'The first full-syllabus CBT mock test will be active this Sunday from 09:00 AM to 12:00 PM IST.', true, 'urgent', (SELECT id FROM users WHERE email = 'admin@acadynex.com')),
  ('New Lecture Recordings & Timestamp Bookmarks Uploaded', 'Recordings for Ray Optics and Cell Division are now live in your dashboard library.', false, 'normal', (SELECT id FROM users WHERE email = 'admin@acadynex.com'));

COMMIT;
