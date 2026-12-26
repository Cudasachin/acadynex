/**
 * seed_demo_data.js — Acadynex Master Enterprise Dummy Data Seeder
 *
 * Populates a fully realistic, end-to-end sandbox database for client demos,
 * sales trials, QA verification, local development, and production staging.
 *
 * Rebranded 100% to ACADYNEX across all accounts, logins, batches, and data records.
 *
 * Primary Login Credentials:
 *   👑 Super Admin:        admin@acadynex.com              / Acadynex@2026!
 *   🛠️ Academic Sub-Admin: coordinator@acadynex.com        / Acadynex@2026!
 *   👨‍🏫 Physics Faculty:    physics.faculty@acadynex.com    / Acadynex@2026!
 *   👩‍🏫 Biology Faculty:    biology.faculty@acadynex.com    / Acadynex@2026!
 *   📐 Maths Faculty:      maths.faculty@acadynex.com      / Acadynex@2026!
 *   🧪 Chemistry Faculty:  chemistry.faculty@acadynex.com  / Acadynex@2026!
 *   🤝 Channel Partner:    partner@acadynex.com            / Acadynex@2026!
 *   🎓 Student (Paid):     aarav.sharma@student.acadynex.com / Acadynex@2026!
 *   ⚠️ Student (Grace):    diya.patel@student.acadynex.com   / Acadynex@2026!
 *   🔒 Student (Locked):   rohan.verma@student.acadynex.com  / Acadynex@2026!
 *   ⭐ Student (Ranker):   sneha.reddy@student.acadynex.com  / Acadynex@2026!
 *   💻 Student (CS/AI):    arjun.nair@student.acadynex.com   / Acadynex@2026!
 *
 */

'use strict';

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const DEMO_DB_HOSTS = ['localhost', '127.0.0.1', '::1', 'host.docker.internal'];
if (process.env.SEED_DEMO_DATA !== '1') {
  console.error(
    '\n⛔ Refusing to seed demo data.\n' +
    '   Every seeded account shares one published password, so this must never\n' +
    '   touch a real database.\n\n' +
    '   Run it as:  SEED_DEMO_DATA=1 node src/seeds/seed_demo_data.js\n'
  );
  process.exit(1);
}
const dbHost = process.env.DB_HOST || 'localhost';
if (!DEMO_DB_HOSTS.includes(dbHost) && process.env.SEED_DEMO_ALLOW_REMOTE !== '1') {
  console.error(
    `\n⛔ Refusing to seed demo data into a REMOTE database (DB_HOST=${dbHost}).\n` +
    '   The seeded accounts share a published password.\n' +
    '   If this really is a throwaway demo box, set SEED_DEMO_ALLOW_REMOTE=1.\n'
  );
  process.exit(1);
}

const pool = require('../config/database');

// Ensure sample recording directory and MP4 test files exist on disk
function ensureSampleVideoFiles() {
  const dir = path.join(__dirname, '../../class-recordings/node_01/acadynex-class-sample');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Lightweight valid ISO BMFF MP4 structure for range requests & seeking
  const b64Mp4 = 'AAAAHGZ0eXBpc29tAAAAAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAUBtZGF0AAAAABAH//+QAAAAAQAAAeEAAAAQAAAAAABtZWFkAAAAHAAAAAAAZnJlZQAAAUBtZGF0AAAAABAH//+QAAAAAQAAAeEAAAAQAAAAAABtZWFkAAAAHAAA';
  const buf = Buffer.from(b64Mp4, 'base64');

  const files = [
    'optics-lecture.mp4',
    'cell-biology-lecture.mp4',
    'calculus-integrals.mp4',
    'thermodynamics.mp4'
  ];

  for (const f of files) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) fs.writeFileSync(p, buf);
  }

  // Also support legacy directory path
  const oldDir = path.join(__dirname, '../../class-recordings/node_01/acadynex-class-sample');
  if (!fs.existsSync(oldDir)) {
    fs.mkdirSync(oldDir, { recursive: true });
  }
  for (const f of ['optics-lecture.mp4', 'cell-biology-lecture.mp4']) {
    const p = path.join(oldDir, f);
    if (!fs.existsSync(p)) fs.writeFileSync(p, buf);
  }

  console.log('  📁 Verified sample recording video files on disk at:', dir);
}

async function runSeed() {
  console.log('\n======================================================');
  console.log('🚀 SEEDING ACADYNEX MASTER INTERACTIVE DEMO DATA');
  console.log('======================================================\n');

  ensureSampleVideoFiles();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Default primary password: Acadynex@2026!
    const defaultPasswordHash = await bcrypt.hash('Acadynex@2026!', 10);

    // Ensure tenant 1 is named Acadynex
    await client.query(`
      UPDATE tenants 
      SET name = 'Acadynex', institute_name = 'Acadynex' 
      WHERE id = 1
    `);

    // ─────────────────────────────────────────────────────────────
    // 1. SYSTEM USERS & COMPREHENSIVE ROLE PROFILES
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣ Seeding Users & Role Profiles (Faculty, Students, Admin, Partners)...');

    const usersData = [
      // Staff / Leadership
      {
        name: 'Super Administrator',
        email: 'admin@acadynex.com',
        role: 'admin',
        phone: '+919876543210',
        permissions: { users: true, batches: true, payments: true, recordings: true, demo_requests: true, announcements: true, courses: true, settings: true, payroll: true }
      },
      {
        name: 'Academic Coordinator (Head of Curriculum)',
        email: 'coordinator@acadynex.com',
        role: 'sub_admin',
        phone: '+919876543211',
        permissions: { users: true, batches: true, payments: true, recordings: true, demo_requests: true, announcements: true, courses: true }
      },
      // Faculty Members
      {
        name: 'Dr. Vikramaditya Sen (Senior Physics Faculty)',
        email: 'physics.faculty@acadynex.com',
        role: 'teacher',
        phone: '+919811122233'
      },
      {
        name: 'Dr. Ananya Mukherjee (Senior Biology Faculty)',
        email: 'biology.faculty@acadynex.com',
        role: 'teacher',
        phone: '+919822233344'
      },
      {
        name: 'Prof. Rajeshwar Rao (Senior Mathematics Faculty)',
        email: 'maths.faculty@acadynex.com',
        role: 'teacher',
        phone: '+919833344411'
      },
      {
        name: 'Dr. Shalini Verma (Senior Chemistry Faculty)',
        email: 'chemistry.faculty@acadynex.com',
        role: 'teacher',
        phone: '+919844455522'
      },
      // Channel / Franchise Partner
      {
        name: 'North Region Franchise Partner (Kota Centre)',
        email: 'partner@acadynex.com',
        role: 'channel_partner',
        phone: '+919833344455'
      },
      // Diverse Enrolled Students
      {
        name: 'Aarav Sharma',
        email: 'aarav.sharma@student.acadynex.com',
        role: 'student',
        phone: '+919910011223',
        roll_number: 'ACAD-2026-JEE-001',
        blood_group: 'O+',
        emergency_contact: '+91 98111 22334',
        date_of_birth: '2008-05-14',
        locked_device_id: 'DEV-ACAD-WIN-9821'
      },
      {
        name: 'Diya Patel',
        email: 'diya.patel@student.acadynex.com',
        role: 'student',
        phone: '+919920022334',
        roll_number: 'ACAD-2026-NEET-002',
        blood_group: 'B+',
        emergency_contact: '+91 98222 33445',
        date_of_birth: '2008-08-22',
        locked_device_id: 'DEV-ACAD-MAC-4190'
      },
      {
        name: 'Rohan Verma',
        email: 'rohan.verma@student.acadynex.com',
        role: 'student',
        phone: '+919930033445',
        roll_number: 'ACAD-2026-FND-003',
        blood_group: 'A+',
        emergency_contact: '+91 98333 44556',
        date_of_birth: '2009-02-10',
        locked_device_id: 'DEV-ACAD-AND-3312'
      },
      {
        name: 'Sneha Reddy',
        email: 'sneha.reddy@student.acadynex.com',
        role: 'student',
        phone: '+919940044556',
        roll_number: 'ACAD-2026-JEE-004',
        blood_group: 'AB+',
        emergency_contact: '+91 98444 55667',
        date_of_birth: '2008-11-05',
        locked_device_id: 'DEV-ACAD-IPAD-7761'
      },
      {
        name: 'Arjun Nair',
        email: 'arjun.nair@student.acadynex.com',
        role: 'student',
        phone: '+919950055667',
        roll_number: 'ACAD-2026-CS-005',
        blood_group: 'O-',
        emergency_contact: '+91 98555 66778',
        date_of_birth: '2004-03-19',
        locked_device_id: 'DEV-ACAD-LINUX-5521'
      },
      {
        name: 'Priya Singh',
        email: 'priya.singh@student.acadynex.com',
        role: 'student',
        phone: '+919960066778',
        roll_number: 'ACAD-2026-NEET-006',
        blood_group: 'A-',
        emergency_contact: '+91 98666 77889',
        date_of_birth: '2008-01-25',
        locked_device_id: 'DEV-ACAD-WIN-1002'
      },
      {
        name: 'Kavya Iyer',
        email: 'kavya.iyer@student.acadynex.com',
        role: 'student',
        phone: '+919970077889',
        roll_number: 'ACAD-2026-FND-007',
        blood_group: 'B-',
        emergency_contact: '+91 98777 88990',
        date_of_birth: '2009-07-12',
        locked_device_id: 'DEV-ACAD-MAC-8812'
      },
      {
        name: 'Ananya Deshmukh',
        email: 'ananya.deshmukh@student.acadynex.com',
        role: 'student',
        phone: '+919980088990',
        roll_number: 'ACAD-2026-JEE-008',
        blood_group: 'O+',
        emergency_contact: '+91 98888 99001',
        date_of_birth: '2007-10-30',
        locked_device_id: 'DEV-ACAD-WIN-6643'
      }
    ];

    const usersMap = {};

    for (const u of usersData) {
      // Upsert primary @acadynex.com user
      const res = await client.query(
        `INSERT INTO users (name, email, password, role, phone, roll_number, blood_group, emergency_contact, date_of_birth, locked_device_id, permissions, is_active, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, 1)
         ON CONFLICT (email) DO UPDATE
         SET name = EXCLUDED.name,
             password = EXCLUDED.password,
             role = EXCLUDED.role,
             phone = EXCLUDED.phone,
             roll_number = COALESCE(EXCLUDED.roll_number, users.roll_number),
             blood_group = COALESCE(EXCLUDED.blood_group, users.blood_group),
             emergency_contact = COALESCE(EXCLUDED.emergency_contact, users.emergency_contact),
             date_of_birth = COALESCE(EXCLUDED.date_of_birth, users.date_of_birth),
             locked_device_id = COALESCE(EXCLUDED.locked_device_id, users.locked_device_id),
             permissions = COALESCE(EXCLUDED.permissions, users.permissions),
             is_active = true
         RETURNING id, email`,
        [
          u.name,
          u.email,
          defaultPasswordHash,
          u.role,
          u.phone,
          u.roll_number || null,
          u.blood_group || null,
          u.emergency_contact || null,
          u.date_of_birth || null,
          u.locked_device_id || null,
          u.permissions ? JSON.stringify(u.permissions) : null
        ]
      );
      usersMap[u.email] = res.rows[0].id;

    }

    // ─────────────────────────────────────────────────────────────
    // 2. HARDWARE DEVICE LOCKS (Zero-Trust Security & Sentry)
    // ─────────────────────────────────────────────────────────────
    console.log('2️⃣ Enrolling Verified Hardware Sentry Devices (student_devices)...');

    const devicesToSeed = [
      { email: 'aarav.sharma@student.acadynex.com', label: "Aarav's ThinkPad X1 (Windows 11)", platform: 'Windows', browser: 'Chrome 122', ip: '103.21.244.15', hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
      { email: 'diya.patel@student.acadynex.com', label: "Diya's MacBook Air M2 (macOS Sonoma)", platform: 'macOS', browser: 'Safari 17.3', ip: '103.22.108.92', hash: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb' },
      { email: 'sneha.reddy@student.acadynex.com', label: "Sneha's iPad Pro 12.9 (iPadOS 17)", platform: 'iOS', browser: 'Mobile Safari', ip: '49.36.128.45', hash: '4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce' },
      { email: 'rohan.verma@student.acadynex.com', label: "Rohan's Galaxy Tab S9 (Android 14)", platform: 'Android', browser: 'Chrome Mobile', ip: '157.34.88.19', hash: '4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a' },
      { email: 'arjun.nair@student.acadynex.com', label: "Arjun's Dell XPS Developer Edition (Ubuntu 24.04)", platform: 'Linux', browser: 'Firefox 124', ip: '115.111.45.62', hash: 'ef2d127de37b942baad06145e54b0c619a1f22327b2ebbcfbec78f5564afe39d' }
    ];

    for (const d of devicesToSeed) {
      const uId = usersMap[d.email];
      if (uId) {
        await client.query(`
          INSERT INTO student_devices (tenant_id, user_id, token_hash, label, platform_hint, browser_hint, enrolment_source, enrolment_ip, last_ip, first_seen_at, last_seen_at, seen_count)
          VALUES (1, $1, $2, $3, $4, $5, 'auto', $6, $6, NOW() - INTERVAL '10 days', NOW() - INTERVAL '2 hours', 42)
          ON CONFLICT (token_hash) DO UPDATE
          SET label = EXCLUDED.label, last_seen_at = NOW(), seen_count = student_devices.seen_count + 1
        `, [uId, d.hash, d.label, d.platform, d.browser, d.ip]);
      }
    }

    // ─────────────────────────────────────────────────────────────
    // 3. ACADEMIC CATALOG, COURSES & MODULES
    // ─────────────────────────────────────────────────────────────
    console.log('3️⃣ Seeding Academic Catalog, Programs & Modules...');

    const catalogData = [
      {
        name: 'IIT-JEE (Engineering)',
        icon: '⚛️',
        description: 'Comprehensive Physics, Chemistry & Mathematics preparation for JEE Main & Advanced.',
        subCourses: [
          {
            level: 'Class 11-12',
            description: 'Rigorous 2-year preparation track for Class 11 & 12 engineering aspirants.',
            duration: '24 months',
            available_classes: 'Group',
            applicable_for: 'Class 11 & 12 Students',
            modules: 'Mechanics, Electrodynamics, Calculus, Physical & Organic Chemistry',
            sort_order: 1
          },
          {
            level: 'Target / Dropper Batch',
            description: 'Intensive 1-year rank-booster program for JEE Main & Advanced.',
            duration: '12 months',
            available_classes: 'Group',
            applicable_for: 'Class 12 Passed / Repeaters',
            modules: 'High-Weightage Problem Solving, CBT Mock Series, Doubt Clinics',
            sort_order: 2
          }
        ]
      },
      {
        name: 'NEET-UG (Medical)',
        icon: '🧬',
        description: 'Complete NCERT mastery in Biology, Physics & Chemistry for medical entrance exams.',
        subCourses: [
          {
            level: 'Class 11-12',
            description: '2-year medical entrance track with NCERT line-by-line coverage and weekly CBT mocks.',
            duration: '24 months',
            available_classes: 'Group',
            applicable_for: 'Class 11 & 12 Medical Aspirants',
            modules: 'Human Physiology, Genetics, Botany, Organic Chemistry, Physics',
            sort_order: 1
          },
          {
            level: 'Crash Course & Test Series',
            description: 'Fast-track revision and grand test series for NEET-UG aspirants.',
            duration: '6 months',
            available_classes: 'Group',
            applicable_for: 'Class 12 & Repeaters',
            modules: 'NCERT Rapid Revision, Diagram Analysis, Full Syllabus CBT Mocks',
            sort_order: 2
          }
        ]
      },
      {
        name: 'Foundation & Olympiads',
        icon: '🏅',
        description: 'Early STEM foundation for Board distinction, NTSE, NSEJS, and Mathematical Olympiads.',
        subCourses: [
          {
            level: 'Class 10',
            description: 'Board exam mastery + NTSE & Science Olympiad preparation.',
            duration: '12 months',
            available_classes: 'Group',
            applicable_for: 'Class 10 Students',
            modules: 'Science, Mathematics, Mental Ability (MAT), Olympiad Prep',
            sort_order: 1
          },
          {
            level: 'Class 8-9 Foundation',
            description: 'Conceptual STEM and logical reasoning foundation for middle school learners.',
            duration: '12 months',
            available_classes: 'Group',
            applicable_for: 'Class 8 & 9 Students',
            modules: 'Conceptual Physics & Chemistry, Olympiad Maths, Logical Reasoning',
            sort_order: 2
          }
        ]
      },
      {
        name: 'Computer Science & AI',
        icon: '💻',
        description: 'Industry-aligned Full-Stack Web Development, Data Structures, and Applied AI programs.',
        subCourses: [
          {
            level: 'Full-Stack Web Development',
            description: 'Hands-on modern web engineering with React, Node.js, PostgreSQL, and Cloud.',
            duration: '6 months',
            available_classes: 'Group',
            applicable_for: 'College Students & Professionals',
            modules: 'Frontend Architecture, Backend APIs, Databases, System Design',
            sort_order: 1
          },
          {
            level: 'Data Science & GenAI',
            description: 'Applied Python, Machine Learning, Deep Learning, and LLM engineering.',
            duration: '6 months',
            available_classes: 'Group',
            applicable_for: 'College Students & Professionals',
            modules: 'Python, Statistics, Machine Learning, Neural Networks, GenAI',
            sort_order: 2
          }
        ]
      }
    ];

    const languageIdMap = {};
    const levelIdMap = {};

    for (const cat of catalogData) {
      const langRes = await client.query(
        `INSERT INTO languages (name, icon, description, is_published, tenant_id)
         VALUES ($1, $2, $3, true, 1)
         ON CONFLICT (name) DO UPDATE
         SET icon = EXCLUDED.icon,
             description = EXCLUDED.description,
             is_published = true
         RETURNING id`,
        [cat.name, cat.icon, cat.description]
      );
      const langId = langRes.rows[0].id;
      languageIdMap[cat.name] = langId;

      for (const sc of cat.subCourses) {
        const lvlRes = await client.query(
          `INSERT INTO course_levels (language_id, level, description, duration, available_classes, applicable_for, modules, is_active, sort_order, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, 1)
           ON CONFLICT (language_id, level) DO UPDATE
           SET description = EXCLUDED.description,
               duration = EXCLUDED.duration,
               available_classes = EXCLUDED.available_classes,
               applicable_for = EXCLUDED.applicable_for,
               modules = EXCLUDED.modules,
               is_active = true,
               sort_order = EXCLUDED.sort_order
           RETURNING id`,
          [langId, sc.level, sc.description, sc.duration, sc.available_classes, sc.applicable_for, sc.modules, sc.sort_order]
        );
        levelIdMap[`${cat.name}:${sc.level}`] = lvlRes.rows[0].id;
      }
    }

    const coursesData = [
      {
        title: 'Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics',
        description: 'Rigorous 2-year preparation cohort for JEE Main & Advanced focusing on concept depth and speed.',
        language: 'IIT-JEE (Engineering)',
        level: 'Class 11-12',
        price: 45000
      },
      {
        title: 'NEET-UG 2026 Elite Biology & Chemistry Masterclass',
        description: 'Complete NCERT line-by-line mastery with weekly mock tests and diagrammatic analysis.',
        language: 'NEET-UG (Medical)',
        level: 'Class 11-12',
        price: 36000
      },
      {
        title: 'Class 10 CBSE & Science Olympiad Foundation',
        description: 'Solid foundation building in Science and Mathematics for board exam distinction and NTSE/NSEJS.',
        language: 'Foundation & Olympiads',
        level: 'Class 10',
        price: 30000
      },
      {
        title: 'Target JEE Advanced 2026 - Rankers Crucible (Droppers)',
        description: 'Intensive 1-year problem solving crucible for 99+ percentile aspirants.',
        language: 'IIT-JEE (Engineering)',
        level: 'Target / Dropper Batch',
        price: 48000
      },
      {
        title: 'Applied GenAI & Full-Stack Cloud Engineering 2026',
        description: 'Production systems engineering with Node.js, React, Docker, and LLM orchestration.',
        language: 'Computer Science & AI',
        level: 'Full-Stack Web Development',
        price: 40000
      }
    ];

    const courseMap = {};
    for (const c of coursesData) {
      const langId = languageIdMap[c.language] || null;
      const lvlId = levelIdMap[`${c.language}:${c.level}`] || null;
      let res = await client.query('SELECT id FROM courses WHERE title = $1', [c.title]);
      if (res.rows.length === 0) {
        res = await client.query(
          `INSERT INTO courses (title, description, language, level, language_id, level_id, price, status, is_published, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'published', true, 1) RETURNING id`,
          [c.title, c.description, c.language, c.level, langId, lvlId, c.price]
        );
      } else {
        await client.query(
          `UPDATE courses SET language = $1, level = $2, language_id = $3, level_id = $4, price = $5, is_published = true WHERE id = $6`,
          [c.language, c.level, langId, lvlId, c.price, res.rows[0].id]
        );
      }
      courseMap[c.title] = res.rows[0].id;
    }

    // ─────────────────────────────────────────────────────────────
    // 4. ACTIVE BATCHES & COHORTS
    // ─────────────────────────────────────────────────────────────
    console.log('4️⃣ Seeding Institutional Batches & Cohorts...');

    const batchesData = [
      {
        name: 'JEE 2026 - Newton Alpha Batch',
        courseId: courseMap['Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics'],
        languageId: languageIdMap['IIT-JEE (Engineering)'],
        levelId: levelIdMap['IIT-JEE (Engineering):Class 11-12'],
        teacherId: usersMap['physics.faculty@acadynex.com'],
        totalClasses: 36,
        price: 45000
      },
      {
        name: 'NEET 2026 - AIIMS Achievers Morning',
        courseId: courseMap['NEET-UG 2026 Elite Biology & Chemistry Masterclass'],
        languageId: languageIdMap['NEET-UG (Medical)'],
        levelId: levelIdMap['NEET-UG (Medical):Class 11-12'],
        teacherId: usersMap['biology.faculty@acadynex.com'],
        totalClasses: 30,
        price: 36000
      },
      {
        name: 'Class 10 Foundation Weekend Cohort',
        courseId: courseMap['Class 10 CBSE & Science Olympiad Foundation'],
        languageId: languageIdMap['Foundation & Olympiads'],
        levelId: levelIdMap['Foundation & Olympiads:Class 10'],
        teacherId: usersMap['physics.faculty@acadynex.com'],
        totalClasses: 20,
        price: 30000
      },
      {
        name: 'Target JEE Advanced 2026 - Rankers Crucible',
        courseId: courseMap['Target JEE Advanced 2026 - Rankers Crucible (Droppers)'],
        languageId: languageIdMap['IIT-JEE (Engineering)'],
        levelId: levelIdMap['IIT-JEE (Engineering):Target / Dropper Batch'],
        teacherId: usersMap['maths.faculty@acadynex.com'],
        totalClasses: 40,
        price: 48000
      },
      {
        name: 'Applied GenAI & Full-Stack Engineering 2026',
        courseId: courseMap['Applied GenAI & Full-Stack Cloud Engineering 2026'],
        languageId: languageIdMap['Computer Science & AI'],
        levelId: levelIdMap['Computer Science & AI:Full-Stack Web Development'],
        teacherId: usersMap['admin@acadynex.com'],
        totalClasses: 24,
        price: 40000
      }
    ];

    const batchMap = {};
    for (const b of batchesData) {
      let res = await client.query('SELECT id FROM batches WHERE name = $1', [b.name]);
      if (res.rows.length === 0) {
        res = await client.query(
          `INSERT INTO batches (name, course_id, language_id, level_id, total_classes, price, is_active, is_demo_batch, start_date, end_date, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, true, false, CURRENT_DATE - INTERVAL '30 days', CURRENT_DATE + INTERVAL '240 days', 1) RETURNING id`,
          [b.name, b.courseId, b.languageId, b.levelId, b.totalClasses, b.price]
        );
      } else {
        await client.query(
          `UPDATE batches SET course_id = $1, language_id = $2, level_id = $3, total_classes = $4, price = $5, is_active = true WHERE id = $6`,
          [b.courseId, b.languageId, b.levelId, b.totalClasses, b.price, res.rows[0].id]
        );
      }
      const batchId = res.rows[0].id;
      batchMap[b.name] = batchId;

      if (b.teacherId) {
        await client.query(
          `INSERT INTO batch_teachers (batch_id, teacher_id, assigned_by, tenant_id)
           VALUES ($1, $2, $3, 1)
           ON CONFLICT (batch_id, teacher_id) DO NOTHING`,
          [batchId, b.teacherId, usersMap['admin@acadynex.com']]
        );
        if (b.languageId && b.levelId) {
          await client.query(
            `INSERT INTO teacher_languages (teacher_id, language_id, level_id, assigned_by, tenant_id)
             VALUES ($1, $2, $3, $4, 1)
             ON CONFLICT DO NOTHING`,
            [b.teacherId, b.languageId, b.levelId, usersMap['admin@acadynex.com']]
          );
        }
      }
    }

    // ─────────────────────────────────────────────────────────────
    // 5. WEEKLY TIMETABLE SLOTS (batch_schedule_slots)
    // ─────────────────────────────────────────────────────────────
    console.log('5️⃣ Seeding Weekly Recurring Timetable Slots (batch_schedule_slots)...');

    const jeeBatchId = batchMap['JEE 2026 - Newton Alpha Batch'];
    const neetBatchId = batchMap['NEET 2026 - AIIMS Achievers Morning'];
    const fndBatchId = batchMap['Class 10 Foundation Weekend Cohort'];
    const rankerBatchId = batchMap['Target JEE Advanced 2026 - Rankers Crucible'];

    const physTeacherId = usersMap['physics.faculty@acadynex.com'];
    const bioTeacherId = usersMap['biology.faculty@acadynex.com'];
    const mathsTeacherId = usersMap['maths.faculty@acadynex.com'];
    const chemTeacherId = usersMap['chemistry.faculty@acadynex.com'];

    const slots = [
      // JEE Batch: Mon, Wed, Fri 08:00 AM (Physics) & 10:00 AM (Maths)
      { batchId: jeeBatchId, teacherId: physTeacherId, dow: 1, start: '08:00', dur: 90, room: 'HALL-A-NEWTON' },
      { batchId: jeeBatchId, teacherId: mathsTeacherId, dow: 1, start: '10:00', dur: 90, room: 'HALL-A-NEWTON' },
      { batchId: jeeBatchId, teacherId: physTeacherId, dow: 3, start: '08:00', dur: 90, room: 'HALL-A-NEWTON' },
      { batchId: jeeBatchId, teacherId: chemTeacherId, dow: 3, start: '10:00', dur: 90, room: 'HALL-A-NEWTON' },
      { batchId: jeeBatchId, teacherId: mathsTeacherId, dow: 5, start: '08:00', dur: 90, room: 'HALL-A-NEWTON' },
      { batchId: jeeBatchId, teacherId: physTeacherId, dow: 5, start: '10:00', dur: 90, room: 'HALL-A-NEWTON' },

      // NEET Batch: Tue, Thu, Sat 08:30 AM (Biology) & 10:30 AM (Chemistry)
      { batchId: neetBatchId, teacherId: bioTeacherId, dow: 2, start: '08:30', dur: 90, room: 'HALL-B-CHARAKA' },
      { batchId: neetBatchId, teacherId: chemTeacherId, dow: 2, start: '10:30', dur: 90, room: 'HALL-B-CHARAKA' },
      { batchId: neetBatchId, teacherId: bioTeacherId, dow: 4, start: '08:30', dur: 90, room: 'HALL-B-CHARAKA' },
      { batchId: neetBatchId, teacherId: physTeacherId, dow: 4, start: '10:30', dur: 90, room: 'HALL-B-CHARAKA' },
      { batchId: neetBatchId, teacherId: bioTeacherId, dow: 6, start: '08:30', dur: 90, room: 'HALL-B-CHARAKA' },

      // Foundation Batch: Saturday & Sunday Afternoon
      { batchId: fndBatchId, teacherId: physTeacherId, dow: 6, start: '14:00', dur: 120, room: 'STUDIO-FND-1' },
      { batchId: fndBatchId, teacherId: mathsTeacherId, dow: 0, start: '10:00', dur: 120, room: 'STUDIO-FND-1' },

      // Rankers Crucible: Mon, Tue, Wed, Thu Evening
      { batchId: rankerBatchId, teacherId: physTeacherId, dow: 1, start: '17:30', dur: 120, room: 'CRUCIBLE-LAB' },
      { batchId: rankerBatchId, teacherId: mathsTeacherId, dow: 3, start: '17:30', dur: 120, room: 'CRUCIBLE-LAB' }
    ];

    for (const s of slots) {
      await client.query(`
        INSERT INTO batch_schedule_slots (tenant_id, batch_id, teacher_id, day_of_week, start_time, duration_minutes, room_code, effective_from, is_active, created_by)
        VALUES (1, $1, $2, $3, $4::time, $5, $6, CURRENT_DATE - INTERVAL '30 days', true, $7)
        ON CONFLICT DO NOTHING
      `, [s.batchId, s.teacherId, s.dow, s.start, s.dur, s.room, usersMap['admin@acadynex.com']]);
    }

    // ─────────────────────────────────────────────────────────────
    // 6. STUDENT ENROLLMENTS & CREDITS
    // ─────────────────────────────────────────────────────────────
    console.log('6️⃣ Enrolling Students and allocating course credits...');

    const enrollments = [
      { batchName: 'JEE 2026 - Newton Alpha Batch', studentEmail: 'aarav.sharma@student.acadynex.com', total: 36, used: 8, remaining: 28, access: 'active', paymentStatus: 'partial' },
      { batchName: 'JEE 2026 - Newton Alpha Batch', studentEmail: 'sneha.reddy@student.acadynex.com', total: 36, used: 8, remaining: 28, access: 'active', paymentStatus: 'completed' },
      { batchName: 'JEE 2026 - Newton Alpha Batch', studentEmail: 'ananya.deshmukh@student.acadynex.com', total: 36, used: 5, remaining: 31, access: 'active', paymentStatus: 'completed' },
      { batchName: 'NEET 2026 - AIIMS Achievers Morning', studentEmail: 'diya.patel@student.acadynex.com', total: 30, used: 24, remaining: 6, access: 'active', paymentStatus: 'partial' },
      { batchName: 'NEET 2026 - AIIMS Achievers Morning', studentEmail: 'priya.singh@student.acadynex.com', total: 30, used: 12, remaining: 18, access: 'active', paymentStatus: 'completed' },
      { batchName: 'Class 10 Foundation Weekend Cohort', studentEmail: 'rohan.verma@student.acadynex.com', total: 20, used: 6, remaining: 14, access: 'locked', paymentStatus: 'pending' }, // Overdue fee lock demo
      { batchName: 'Class 10 Foundation Weekend Cohort', studentEmail: 'kavya.iyer@student.acadynex.com', total: 20, used: 6, remaining: 14, access: 'active', paymentStatus: 'completed' },
      { batchName: 'Applied GenAI & Full-Stack Engineering 2026', studentEmail: 'arjun.nair@student.acadynex.com', total: 24, used: 10, remaining: 14, access: 'active', paymentStatus: 'completed' }
    ];

    for (const e of enrollments) {
      const bId = batchMap[e.batchName];
      const sId = usersMap[e.studentEmail];
      if (bId && sId) {
        let res = await client.query('SELECT id FROM batch_students WHERE batch_id = $1 AND student_id = $2', [bId, sId]);
        if (res.rows.length === 0) {
          await client.query(
            `INSERT INTO batch_students (batch_id, student_id, enrolled_at, status, total_units, granted_units, used_units, remaining_units, access_status, payment_status, tenant_id)
             VALUES ($1, $2, CURRENT_TIMESTAMP - INTERVAL '30 days', 'active', $3, $3, $4, $5, $6, $7, 1)`,
            [bId, sId, e.total, e.used, e.remaining, e.access, e.paymentStatus]
          );
        } else {
          await client.query(
            `UPDATE batch_students SET total_units = $1, granted_units = $1, used_units = $2, remaining_units = $3, access_status = $4, payment_status = $5 WHERE id = $6`,
            [e.total, e.used, e.remaining, e.access, e.paymentStatus, res.rows[0].id]
          );
        }
      }
    }

    // ─────────────────────────────────────────────────────────────
    // 7. LIVE CLASSES & RECORDINGS PIPELINE
    // ─────────────────────────────────────────────────────────────
    console.log('7️⃣ Seeding Live Classes and HD Cloud Recordings...');

    // Class 1: Completed with Recording (Physics)
    const class1Res = await client.query(
      `INSERT INTO live_classes (batch_id, instructor_id, title, description, scheduled_at, duration, status, meeting_provider, tenant_id)
       VALUES ($1, $2, 'Ray Optics & Dispersion of Light - Lecture 3', 'Total internal reflection, prism dispersion formula, and optical aberration analysis.', CURRENT_TIMESTAMP - INTERVAL '2 days', 60, 'completed', 'plugnmeet', 1)
       RETURNING id`,
      [jeeBatchId, physTeacherId]
    );
    const class1Id = class1Res.rows[0].id;

    // Class 2: Completed with Recording (Biology)
    const class2Res = await client.query(
      `INSERT INTO live_classes (batch_id, instructor_id, title, description, scheduled_at, duration, status, meeting_provider, tenant_id)
       VALUES ($1, $2, 'Cell Biology & Mitosis Cell Division', 'Complete microscopic stages of karyokinesis, cytokinesis, and mitotic spindle assembly.', CURRENT_TIMESTAMP - INTERVAL '1 day', 60, 'completed', 'plugnmeet', 1)
       RETURNING id`,
      [neetBatchId, bioTeacherId]
    );
    const class2Id = class2Res.rows[0].id;

    // Class 3: Completed with Recording (Calculus)
    const class3Res = await client.query(
      `INSERT INTO live_classes (batch_id, instructor_id, title, description, scheduled_at, duration, status, meeting_provider, tenant_id)
       VALUES ($1, $2, 'Definite Integrals & Area Under Curves', 'Fundamental theorem of calculus, symmetry transformations, and Leibniz integral rule.', CURRENT_TIMESTAMP - INTERVAL '3 days', 90, 'completed', 'plugnmeet', 1)
       RETURNING id`,
      [jeeBatchId, mathsTeacherId]
    );
    const class3Id = class3Res.rows[0].id;

    // Class 4: Live Right Now! (Active Status)
    await client.query(
      `INSERT INTO live_classes (batch_id, instructor_id, title, description, scheduled_at, duration, status, meeting_provider, tenant_id)
       VALUES ($1, $2, 'Electromagnetic Induction & Faraday Laws', 'Magnetic flux linkage, induced EMF, and Lenz Law demonstrations with real-time simulations.', CURRENT_TIMESTAMP - INTERVAL '15 minutes', 60, 'live', 'plugnmeet', 1)`,
      [jeeBatchId, physTeacherId]
    );

    // Class 5: Scheduled Today
    await client.query(
      `INSERT INTO live_classes (batch_id, instructor_id, title, description, scheduled_at, duration, status, meeting_provider, tenant_id)
       VALUES ($1, $2, 'Organic Chemistry Reaction Mechanisms: SN1 vs SN2', 'Nucleophilic substitution SN1 and SN2 reaction kinetics, solvent effects, and stereochemistry inversion.', CURRENT_TIMESTAMP + INTERVAL '3 hours', 60, 'scheduled', 'plugnmeet', 1)`,
      [neetBatchId, chemTeacherId]
    );

    // Class 6: Scheduled Tomorrow
    await client.query(
      `INSERT INTO live_classes (batch_id, instructor_id, title, description, scheduled_at, duration, status, meeting_provider, tenant_id)
       VALUES ($1, $2, 'Rotational Dynamics Problem Solving Masterclass', 'Moment of inertia tensors, rolling without slipping, and angular momentum conservation.', CURRENT_TIMESTAMP + INTERVAL '24 hours', 90, 'scheduled', 'plugnmeet', 1)`,
      [rankerBatchId, physTeacherId]
    );

    // Seed Recordings
    const rec1Res = await client.query(
      `INSERT INTO class_recordings (class_id, file_name, file_path, duration, file_size, status, is_accessible, recording_provider, tenant_id)
       VALUES ($1, 'optics-lecture.mp4', 'node_01/acadynex-class-sample/optics-lecture.mp4', 3720, 471859200, 'completed', true, 'plugnmeet', 1)
       RETURNING id`,
      [class1Id]
    );
    const rec1Id = rec1Res.rows[0].id;

    const rec2Res = await client.query(
      `INSERT INTO class_recordings (class_id, file_name, file_path, duration, file_size, status, is_accessible, recording_provider, tenant_id)
       VALUES ($1, 'cell-biology-lecture.mp4', 'node_01/acadynex-class-sample/cell-biology-lecture.mp4', 3450, 429916160, 'completed', true, 'plugnmeet', 1)
       RETURNING id`,
      [class2Id]
    );
    const rec2Id = rec2Res.rows[0].id;

    const rec3Res = await client.query(
      `INSERT INTO class_recordings (class_id, file_name, file_path, duration, file_size, status, is_accessible, recording_provider, tenant_id)
       VALUES ($1, 'calculus-integrals.mp4', 'node_01/acadynex-class-sample/calculus-integrals.mp4', 5400, 681574400, 'completed', true, 'plugnmeet', 1)
       RETURNING id`,
      [class3Id]
    );
    const rec3Id = rec3Res.rows[0].id;

    // Seed Bookmarks & Notes
    const aaravId = usersMap['aarav.sharma@student.acadynex.com'];
    const diyaId = usersMap['diya.patel@student.acadynex.com'];
    const snehaId = usersMap['sneha.reddy@student.acadynex.com'];

    await client.query(`
      INSERT INTO recording_bookmarks (recording_id, user_id, timestamp_seconds, title, note, tenant_id)
      VALUES 
        ($1, $2, 255, 'Snells Law Derivation', 'Formula: n1 * sin(theta1) = n2 * sin(theta2). High-probability JEE Main numericals.', 1),
        ($1, $2, 1290, 'Total Internal Reflection & Critical Angle', 'Ray must propagate denser to rarer; angle must exceed critical angle.', 1),
        ($1, $2, 2710, 'Prism Minimum Deviation Formula', 'Delta_m formula and graph analysis from past 5 years JEE Advanced.', 1),
        ($3, $4, 400, 'Prophase Chromosome Condensation', 'Nuclear envelope breakdown and sister chromatid alignment notes.', 1),
        ($3, $4, 1515, 'Metaphase Equatorial Plate', 'High-yield NEET question point on spindle fiber attachment to kinetochores.', 1),
        ($5, $6, 720, 'Symmetry Transformation Proof', 'Integral from 0 to a of f(x)dx = integral from 0 to a of f(a-x)dx.', 1)
    `, [rec1Id, aaravId, rec2Id, diyaId, rec3Id, snehaId]);

    // ─────────────────────────────────────────────────────────────
    // 8. VISUAL ATTENDANCE REGISTER
    // ─────────────────────────────────────────────────────────────
    console.log('8️⃣ Seeding Visual Attendance Register logs...');

    const rohanId = usersMap['rohan.verma@student.acadynex.com'];

    await client.query(`
      INSERT INTO class_participants (class_id, user_id, joined_at, left_at, status, duration_minutes, notes, tenant_id)
      VALUES 
        ($1, $2, CURRENT_TIMESTAMP - INTERVAL '48 hours', CURRENT_TIMESTAMP - INTERVAL '47 hours', 'present', 60, 'Attended full session; participated in interactive chat poll.', 1),
        ($1, $3, CURRENT_TIMESTAMP - INTERVAL '48 hours' + INTERVAL '8 minutes', CURRENT_TIMESTAMP - INTERVAL '47 hours', 'late', 52, 'Joined 8 minutes late due to metro transit delay.', 1),
        ($1, $4, NULL, NULL, 'absent', 0, 'Absent without prior intimation.', 1),
        ($5, $2, CURRENT_TIMESTAMP - INTERVAL '72 hours', CURRENT_TIMESTAMP - INTERVAL '70 hours 30 min', 'present', 90, 'Active throughout calculus proof workshop.', 1),
        ($5, $3, CURRENT_TIMESTAMP - INTERVAL '72 hours', CURRENT_TIMESTAMP - INTERVAL '70 hours 30 min', 'present', 90, 'Scored 100% on exit checkpoint.', 1)
      ON CONFLICT (class_id, user_id) DO UPDATE
      SET status = EXCLUDED.status,
          duration_minutes = EXCLUDED.duration_minutes,
          notes = EXCLUDED.notes
    `, [class1Id, aaravId, snehaId, rohanId, class3Id]);

    // ─────────────────────────────────────────────────────────────
    // 9. QUESTION BANK & CBT ASSESSMENTS
    // ─────────────────────────────────────────────────────────────
    console.log('9️⃣ Seeding Rich STEM Question Bank & Full CBT Assessment Papers...');

    // 1. Reusable Question Bank Items (assessment_id IS NULL)
    const q1Res = await client.query(`
      INSERT INTO assessment_questions (
        batch_id, course_id, subject, chapter, difficulty, bloom_level,
        question_text, options, correct_options, answer_type, explanation_text,
        marks, negative_marks, time_seconds, status, created_by, is_shared, tenant_id
      ) VALUES (
        $1, $2, 'Physics', 'Wave Optics', 'medium', 'apply',
        'In a Young''s Double Slit Experiment, the slit separation is 0.5 mm and the screen is at a distance of 1.0 m. If light of wavelength 600 nm is used, what is the fringe width on the screen?',
        '[{"text":"1.2 mm"},{"text":"2.4 mm"},{"text":"0.6 mm"},{"text":"3.0 mm"}]'::jsonb,
        '[0]'::jsonb,
        'single',
        'Fringe width beta = (lambda * D) / d = (600e-9 * 1.0) / (0.5e-3) = 1.2e-3 m = 1.2 mm.',
        4.00, 1.00, 90, 'published', $3, true, 1
      ) RETURNING id
    `, [jeeBatchId, courseMap['Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics'], physTeacherId]);
    const q1Id = q1Res.rows[0].id;

    const q2Res = await client.query(`
      INSERT INTO assessment_questions (
        batch_id, course_id, subject, chapter, difficulty, bloom_level,
        question_text, options, correct_options, answer_type, explanation_text,
        marks, negative_marks, time_seconds, status, created_by, is_shared, tenant_id
      ) VALUES (
        $1, $2, 'Physics', 'Rotational Dynamics', 'hard', 'analyze',
        'A solid cylinder of mass M and radius R rolls without slipping down an inclined plane of inclination theta. The acceleration of its center of mass is:',
        '[{"text":"g * sin(theta)"},{"text":"(2/3) * g * sin(theta)"},{"text":"(1/2) * g * sin(theta)"},{"text":"(3/4) * g * sin(theta)"}]'::jsonb,
        '[1]'::jsonb,
        'single',
        'For pure rolling down an incline: a = (g * sin(theta)) / (1 + I_cm/(M*R^2)). For a solid cylinder I_cm = 1/2 M R^2, so a = (g * sin(theta)) / (1 + 1/2) = (2/3) g sin(theta).',
        4.00, 1.00, 120, 'published', $3, true, 1
      ) RETURNING id
    `, [jeeBatchId, courseMap['Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics'], physTeacherId]);
    const q2Id = q2Res.rows[0].id;

    const q3Res = await client.query(`
      INSERT INTO assessment_questions (
        batch_id, course_id, subject, chapter, difficulty, bloom_level,
        question_text, options, correct_options, answer_type, explanation_text,
        marks, negative_marks, time_seconds, status, created_by, is_shared, tenant_id
      ) VALUES (
        $1, $2, 'Biology', 'Cell Cycle & Cell Division', 'easy', 'remember',
        'During which phase of the cell cycle does DNA replication take place in eukaryotes?',
        '[{"text":"G1 phase"},{"text":"S phase (Synthesis phase)"},{"text":"G2 phase"},{"text":"M phase (Mitosis)"}]'::jsonb,
        '[1]'::jsonb,
        'single',
        'According to NCERT Chapter 10, DNA synthesis or replication takes place during the S phase of the interphase.',
        4.00, 1.00, 45, 'published', $3, true, 1
      ) RETURNING id
    `, [neetBatchId, courseMap['NEET-UG 2026 Elite Biology & Chemistry Masterclass'], bioTeacherId]);
    const q3Id = q3Res.rows[0].id;

    // 2. CBT Assessment Papers
    // Paper A: All India Major Mock Test 01 - JEE Advanced (Paper 1)
    const test1Res = await client.query(`
      INSERT INTO assessments (
        title, description, batch_id, course_id, subject, starts_at, ends_at,
        duration_minutes, marks_per_correct, negative_marks, passing_percent,
        shuffle_questions, shuffle_options, max_attempts_per_student, status,
        results_published_at, show_solutions, created_by, tenant_id
      ) VALUES (
        'All India Major Mock Test 01 - JEE Advanced (Paper 1)',
        'Full syllabus diagnostic covering Mechanics, Electromagnetism, Calculus and Physical Chemistry.',
        $1, $2, 'Physics & Mathematics',
        NOW() - INTERVAL '1 day', NOW() + INTERVAL '6 days',
        180, 4.00, 1.00, 40.00,
        true, true, 1, 'active',
        NOW() + INTERVAL '6 days', true, $3, 1
      ) RETURNING id
    `, [jeeBatchId, courseMap['Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics'], physTeacherId]);
    const test1Id = test1Res.rows[0].id;

    // Copy questions into Paper A
    await client.query(`
      INSERT INTO assessment_questions (
        assessment_id, batch_id, course_id, subject, chapter, difficulty, bloom_level,
        question_text, options, correct_options, answer_type, explanation_text,
        marks, negative_marks, time_seconds, status, created_by, origin_question_id, section_name, sort_order, tenant_id
      ) VALUES 
        ($1, $2, $3, 'Physics', 'Wave Optics', 'medium', 'apply',
         'In a Young''s Double Slit Experiment, the slit separation is 0.5 mm and the screen is at a distance of 1.0 m. If light of wavelength 600 nm is used, what is the fringe width on the screen?',
         '[{"text":"1.2 mm"},{"text":"2.4 mm"},{"text":"0.6 mm"},{"text":"3.0 mm"}]'::jsonb,
         '[0]'::jsonb, 'single', 'beta = (lambda * D) / d = 1.2 mm', 4.00, 1.00, 90, 'published', $4, $5, 'Section A - Physics', 1, 1),
        ($1, $2, $3, 'Physics', 'Rotational Dynamics', 'hard', 'analyze',
         'A solid cylinder of mass M and radius R rolls without slipping down an inclined plane of inclination theta. The acceleration of its center of mass is:',
         '[{"text":"g * sin(theta)"},{"text":"(2/3) * g * sin(theta)"},{"text":"(1/2) * g * sin(theta)"},{"text":"(3/4) * g * sin(theta)"}]'::jsonb,
         '[1]'::jsonb, 'single', 'a = (2/3) g sin(theta)', 4.00, 1.00, 120, 'published', $4, $6, 'Section A - Physics', 2, 1)
    `, [test1Id, jeeBatchId, courseMap['Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics'], physTeacherId, q1Id, q2Id]);

    // Paper B: NEET Weekly Diagnostic 04 (Completed with published results!)
    const test2Res = await client.query(`
      INSERT INTO assessments (
        title, description, batch_id, course_id, subject, starts_at, ends_at,
        duration_minutes, marks_per_correct, negative_marks, passing_percent,
        shuffle_questions, shuffle_options, max_attempts_per_student, status,
        results_published_at, show_solutions, created_by, tenant_id
      ) VALUES (
        'NEET-UG 2026 Weekly Diagnostic 04 - Botany & Cell Division',
        'Line-by-line NCERT evaluation covering Cell Cycle, Mitosis, Meiosis, and Plant Cytology.',
        $1, $2, 'Biology',
        NOW() - INTERVAL '3 days', NOW() - INTERVAL '1 day',
        60, 4.00, 1.00, 50.00,
        true, true, 1, 'closed',
        NOW() - INTERVAL '1 day', true, $3, 1
      ) RETURNING id
    `, [neetBatchId, courseMap['NEET-UG 2026 Elite Biology & Chemistry Masterclass'], bioTeacherId]);
    const test2Id = test2Res.rows[0].id;

    // Student Assessment Attempt & Result
    const attemptRes = await client.query(`
      INSERT INTO assessment_attempts (
        assessment_id, student_id, attempt_number, started_at, deadline_at, submitted_at,
        time_spent_seconds, status, raw_score, max_score, correct_count, is_best, tenant_id
      ) VALUES (
        $1, $2, 1, NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days' + INTERVAL '60 minutes', NOW() - INTERVAL '2 days' + INTERVAL '42 minutes',
        2520, 'submitted', 96.00, 100.00, 24, true, 1
      ) RETURNING id
    `, [test2Id, diyaId]);
    const attemptId = attemptRes.rows[0].id;

    await client.query(`
      INSERT INTO assessment_results (
        assessment_id, student_id, attempt_id, score, max_score, percentage,
        rank, percentile, outcome, computed_at, tenant_id
      ) VALUES (
        $1, $2, $3, 96.00, 100.00, 96.00, 1, 99.20, 'pass', NOW() - INTERVAL '1 day', 1
      ) ON CONFLICT (assessment_id, student_id) DO NOTHING
    `, [test2Id, diyaId, attemptId]);

    // ─────────────────────────────────────────────────────────────
    // 10. INTERACTIVE H5P COURSEWARE & QUIZZES
    // ─────────────────────────────────────────────────────────────
    console.log('🔟 Seeding Interactive H5P Courseware & Branching Quizzes...');

    await client.query(`
      INSERT INTO h5p_contents (course_id, batch_id, title, description, content_json, is_quiz, is_lesson, is_published, max_score, author_id, tenant_id)
      VALUES 
        (
          $1, $2,
          'Ray Optics Interactive Video Checkpoint: Total Internal Reflection',
          'Interactive checkpoint video with embedded questions at second 45 and second 120 testing critical angle calculations.',
          '{"type":"interactive_video","duration":180,"checkpoints":[{"time":45,"question":"What happens when incidence angle exceeds critical angle?","answer":"Total Internal Reflection"},{"time":120,"question":"Calculate critical angle for diamond (n=2.42) in air","answer":"24.4 degrees"}]}'::jsonb,
          true, true, true, 100, $3, 1
        ),
        (
          $4, $5,
          'Cell Division Phase Identification Flashcard Deck',
          'High-resolution microscopic micrograph flashcards for identifying Prophase, Metaphase, Anaphase, and Telophase.',
          '{"type":"flashcards","cards":[{"front":"Micrograph with chromosomes aligned at the equator","back":"Metaphase"},{"front":"Micrograph with sister chromatids pulling apart towards poles","back":"Anaphase"}]}'::jsonb,
          false, true, true, 50, $6, 1
        )
    `, [
      courseMap['Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics'], jeeBatchId, physTeacherId,
      courseMap['NEET-UG 2026 Elite Biology & Chemistry Masterclass'], neetBatchId, bioTeacherId
    ]);

    // ─────────────────────────────────────────────────────────────
    // 11. FEE INSTALLMENTS, TRANSACTIONS & FINANCIAL LEDGER
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣1️⃣ Seeding Financial Ledger, Fee Installments & Dunning...');

    // Student 1: Aarav Sharma — Installment 1 Paid, Installment 2 Upcoming
    await client.query(`
      INSERT INTO fee_installments (batch_id, student_id, installment_number, amount, due_date, grace_period_days, status, paid_at, payment_method, notes, tenant_id)
      VALUES 
        ($1, $2, 1, 15000.00, CURRENT_DATE - INTERVAL '30 days', 7, 'paid', CURRENT_TIMESTAMP - INTERVAL '32 days', 'UPI', 'Installment 1 paid via Razorpay/UPI on time.', 1),
        ($1, $2, 2, 15000.00, CURRENT_DATE + INTERVAL '30 days', 7, 'pending', NULL, NULL, 'Installment 2 upcoming.', 1),
        ($1, $2, 3, 15000.00, CURRENT_DATE + INTERVAL '90 days', 7, 'pending', NULL, NULL, 'Installment 3 upcoming.', 1)
    `, [jeeBatchId, aaravId]);

    // Student 2: Diya Patel — Installment 1 Paid, Installment 2 in Grace Period (Warning banner visible!)
    await client.query(`
      INSERT INTO fee_installments (batch_id, student_id, installment_number, amount, due_date, grace_period_days, status, paid_at, notes, tenant_id)
      VALUES 
        ($1, $2, 1, 12000.00, CURRENT_DATE - INTERVAL '35 days', 7, 'paid', CURRENT_TIMESTAMP - INTERVAL '36 days', 'Installment 1 paid.', 1),
        ($1, $2, 2, 12000.00, CURRENT_DATE - INTERVAL '2 days', 7, 'pending', NULL, 'Due 2 days ago. Active grace period of 7 days. Access retained with banner.', 1),
        ($1, $2, 3, 12000.00, CURRENT_DATE + INTERVAL '60 days', 7, 'pending', NULL, 'Installment 3 upcoming.', 1)
    `, [neetBatchId, diyaId]);

    // Student 3: Rohan Verma — Installment 1 Overdue past grace period! (LOCKED OUT)
    await client.query(`
      INSERT INTO fee_installments (batch_id, student_id, installment_number, amount, due_date, grace_period_days, status, paid_at, notes, tenant_id)
      VALUES 
        ($1, $2, 1, 10000.00, CURRENT_DATE - INTERVAL '14 days', 5, 'overdue', NULL, 'Grace period of 5 days expired 9 days ago. Automated lockout engaged.', 1)
    `, [fndBatchId, rohanId]);

    // Student 4: Sneha Reddy — Fully Paid Upfront
    await client.query(`
      INSERT INTO fee_installments (batch_id, student_id, installment_number, amount, due_date, grace_period_days, status, paid_at, payment_method, notes, tenant_id)
      VALUES 
        ($1, $2, 1, 45000.00, CURRENT_DATE - INTERVAL '25 days', 7, 'paid', CURRENT_TIMESTAMP - INTERVAL '26 days', 'NetBanking', 'Full course fee paid in single settlement.', 1)
    `, [jeeBatchId, snehaId]);

    // Seed Ledger Records in `payments` Table
    await client.query(`
      INSERT INTO payments (user_id, course_id, batch_id, amount, payment_method, payment_status, transaction_id, notes, total_fee, paid_amount, due_amount, payment_date, tenant_id)
      VALUES 
        ($1, $2, $3, 15000.00, 'upi', 'completed', 'txn_acad_aarav_001', 'Installment 1 of 3 (Online UPI)', 45000.00, 15000.00, 30000.00, NOW() - INTERVAL '32 days', 1),
        ($4, $5, $6, 12000.00, 'razorpay', 'completed', 'txn_acad_diya_001', 'Installment 1 of 3 (Credit Card)', 36000.00, 12000.00, 24000.00, NOW() - INTERVAL '36 days', 1),
        ($7, $2, $3, 45000.00, 'netbanking', 'completed', 'txn_acad_sneha_001', 'Full Tuition Settlement (HDFC Corporate NetBanking)', 45000.00, 45000.00, 0.00, NOW() - INTERVAL '26 days', 1)
      ON CONFLICT (transaction_id) DO NOTHING
    `, [aaravId, courseMap['Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics'], jeeBatchId, diyaId, courseMap['NEET-UG 2026 Elite Biology & Chemistry Masterclass'], neetBatchId, snehaId]);

    // ─────────────────────────────────────────────────────────────
    // 12. COHORT CHATS & REAL-TIME DISCUSSIONS
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣2️⃣ Seeding Live Cohort Chat Messages & Discussions...');

    const chatMessages = [
      { bId: jeeBatchId, uId: physTeacherId, msg: "Good morning everyone! Please ensure you have reviewed yesterday's Snell's law notes before today's live session on Total Internal Reflection." },
      { bId: jeeBatchId, uId: aaravId, msg: "Yes sir, reviewed the derivations! Will we be solving the 2024 JEE Advanced prism deviation problem today?" },
      { bId: jeeBatchId, uId: physTeacherId, msg: "Exactly. We have dedicated the last 30 minutes specifically to that problem and its optical aberrations." },
      { bId: jeeBatchId, uId: snehaId, msg: "Sir, I also wanted to check if the minimum deviation graph condition i = e holds when the prism is immersed in a liquid medium?" },
      { bId: jeeBatchId, uId: physTeacherId, msg: "Excellent question Sneha! Yes, the symmetry condition remains invariant because the refractive index ratio simply shifts to mu_prism / mu_liquid." },
      { bId: neetBatchId, uId: bioTeacherId, msg: "Welcome students! Today's focus is Cell Division. Please keep your NCERT textbooks open at Chapter 10 page 164." },
      { bId: neetBatchId, uId: diyaId, msg: "Ma'am, are questions on the synaptonemal complex frequently asked in the NEET botany paper?" },
      { bId: neetBatchId, uId: bioTeacherId, msg: "Yes Diya, especially matching questions in Section A regarding Zygotene and Pachytene crossing over stages." }
    ];

    for (const cm of chatMessages) {
      await client.query(`
        INSERT INTO batch_chat_messages (batch_id, user_id, message, created_at, is_read, tenant_id)
        VALUES ($1, $2, $3, NOW() - INTERVAL '1 day' + INTERVAL '10 minutes', true, 1)
      `, [cm.bId, cm.uId, cm.msg]);
    }

    // ─────────────────────────────────────────────────────────────
    // 13. BATCH DOUBTS & VERIFIED SOLUTIONS
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣3️⃣ Seeding Interactive Batch Doubts & Verified Teacher Answers...');

    const doubt1Res = await client.query(
      `INSERT INTO batch_doubts (batch_id, student_id, title, description, subject, chapter, status, upvotes, tenant_id)
       VALUES ($1, $2, 'How to resolve tension components in an inclined Atwood machine?', 'When the wedge itself accelerates, should we include pseudo force on both blocks or resolve along the incline?', 'Physics', 'Laws of Motion', 'resolved', 6, 1)
       RETURNING id`,
      [jeeBatchId, aaravId]
    );
    const doubt1Id = doubt1Res.rows[0].id;

    const ans1Res = await client.query(
      `INSERT INTO batch_doubt_answers (doubt_id, user_id, answer_text, is_verified_answer, verified_by, verified_at, tenant_id)
       VALUES ($1, $2, 'Always work in the wedge reference frame! Add a pseudo force m*a_wedge in the backward horizontal direction for both blocks, then resolve components parallel and perpendicular to the incline. This reduces the equations from 4 to 2.', true, $2, CURRENT_TIMESTAMP - INTERVAL '1 day', 1)
       RETURNING id`,
      [doubt1Id, physTeacherId]
    );

    await client.query(
      `UPDATE batch_doubts SET resolved_answer_id = $1, resolved_at = CURRENT_TIMESTAMP - INTERVAL '1 day' WHERE id = $2`,
      [ans1Res.rows[0].id, doubt1Id]
    );

    // Open Doubt in NEET batch
    await client.query(
      `INSERT INTO batch_doubts (batch_id, student_id, title, description, subject, chapter, status, upvotes, tenant_id)
       VALUES ($1, $2, 'Clarification on Calvin Cycle ATP expenditure per Glucose molecule', 'NCERT mentions 18 ATP and 12 NADPH for 1 glucose. Why are 3 ATP consumed per CO2 fixed instead of 2?', 'Biology', 'Photosynthesis in Higher Plants', 'open', 4, 1)`,
      [neetBatchId, diyaId]
    );

    // ─────────────────────────────────────────────────────────────
    // 14. STUDY MATERIALS & ASSIGNMENTS
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣4️⃣ Seeding Downloadable Handbooks, Assignments & Grading...');

    await client.query(`
      INSERT INTO study_materials (title, description, type, file_name, file_url, batch_id, uploaded_by, is_published, download_count, tenant_id)
      VALUES 
        ('JEE Advanced Physics Formula Handbook & Derivation Shortcuts.pdf', 'Complete revision sheet covering kinematics, work-energy, rotational dynamics, and SHM.', 'pdf', 'mechanics-handbook.pdf', '/uploads/mechanics-handbook.pdf', $1, $2, true, 89, 1),
        ('NEET Biology NCERT High-Yield Mindmaps & Diagrammatic Charts.pdf', 'High-yield color mindmaps for cell division, genetics, human physiology, and plant ecology.', 'pdf', 'biology-mindmaps.pdf', '/uploads/biology-mindmaps.pdf', $3, $4, true, 74, 1),
        ('Mathematics Calculus Formula Sheet & Special Integrals.pdf', 'Symmetry properties, gamma functions, and definite integration shortcuts.', 'pdf', 'calculus-shortcuts.pdf', '/uploads/calculus-shortcuts.pdf', $1, $5, true, 62, 1)
    `, [jeeBatchId, physTeacherId, neetBatchId, bioTeacherId, mathsTeacherId]);

    const assignRes = await client.query(
      `INSERT INTO assignments (title, description, batch_id, instructor_id, due_date, max_score, tenant_id)
       VALUES ($1, 'Moment of Inertia and Rotational Equilibrium Problem Set (Questions 1 to 20)', $2, $3, CURRENT_TIMESTAMP + INTERVAL '5 days', 100, 1)
       RETURNING id`,
      ['Rotational Dynamics Assignment 01', jeeBatchId, physTeacherId]
    );
    const assignId = assignRes.rows[0].id;

    await client.query(
      `INSERT INTO assignment_submissions (assignment_id, student_id, content, grade, feedback, submitted_at, graded_at, tenant_id)
       VALUES ($1, $2, 'Submitted comprehensive handwritten solutions with free-body diagrams for questions 1 through 20.', 95.00, 'Outstanding mathematical clarity. Step 4 of question 8 was exceptionally well justified.', CURRENT_TIMESTAMP - INTERVAL '1 day', CURRENT_TIMESTAMP - INTERVAL '12 hours', 1)
       ON CONFLICT (assignment_id, student_id) DO UPDATE
       SET grade = EXCLUDED.grade, feedback = EXCLUDED.feedback`,
      [assignId, aaravId]
    );

    // ─────────────────────────────────────────────────────────────
    // 15. OFFICIAL VERIFIED CERTIFICATES
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣5️⃣ Seeding Official Verified Student Certificates...');

    await client.query(`
      INSERT INTO certificates (tenant_id, student_id, batch_id, assessment_id, certificate_type, title, recipient_name, score, max_score, percentage, grade, code, issued_by, issued_at)
      VALUES 
        (1, $1, $2, $3, 'assessment_pass', 'Certificate of Merit — Botany & Cell Division Diagnostic', 'Diya Patel', 96.00, 100.00, 96.00, 'A+', 'ACAD-CERT-2026-NEET-01', $4, NOW() - INTERVAL '1 day'),
        (1, $5, $6, NULL, 'batch_completion', 'Certificate of Academic Distinction — Ray Optics Masterclass', 'Sneha Reddy', 98.00, 100.00, 98.00, 'A++', 'ACAD-CERT-2026-JEE-02', $7, NOW() - INTERVAL '2 days'),
        (1, $8, $6, NULL, 'batch_completion', 'Certificate of Excellence — JEE Advanced Physics Mastery', 'Aarav Sharma', 95.00, 100.00, 95.00, 'A+', 'ACAD-CERT-2026-JEE-01', $7, NOW() - INTERVAL '3 days')
      ON CONFLICT (code) DO NOTHING
    `, [diyaId, neetBatchId, test2Id, bioTeacherId, snehaId, jeeBatchId, physTeacherId, aaravId]);

    // ─────────────────────────────────────────────────────────────
    // 16. CRM DEMO REQUESTS (INBOUND LEADS PIPELINE)
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣6️⃣ Seeding Inbound Demo Requests & CRM Lead Timeline...');

    const demoLeads = [
      { name: 'Dr. Suresh Chandra (Parent)', email: 'suresh.chandra@gmail.com', phone: '+91 98234 56789', course: 'Target IIT-JEE (Advanced) 2026 - Comprehensive Physics & Mathematics', lang: 'IIT-JEE (Engineering)', timing: 'Morning 10 AM', msg: 'Interested in JEE 2-year classroom program for my son in 11th standard.', status: 'scheduled' },
      { name: 'Meenakshi Sundaram', email: 'meenakshi.s@outlook.com', phone: '+91 97456 12345', course: 'NEET-UG 2026 Elite Biology & Chemistry Masterclass', lang: 'NEET-UG (Medical)', timing: 'Evening 5 PM', msg: 'Looking for intensive NCERT line-by-line doubt clearance batch.', status: 'demo_taken' },
      { name: 'Col. Rajesh Bakshi', email: 'rajesh.bakshi@army.in', phone: '+91 99123 45678', course: 'Class 10 CBSE & Science Olympiad Foundation', lang: 'Foundation & Olympiads', timing: 'Weekend', msg: 'Need admission details for NTSE & Olympiad coaching.', status: 'pending' },
      { name: 'Karthik Ramanathan', email: 'karthik.r@techcorp.io', phone: '+91 98888 77766', course: 'Applied GenAI & Full-Stack Cloud Engineering 2026', lang: 'Computer Science & AI', timing: 'Saturday Afternoon', msg: 'Working software developer wanting to learn production GenAI orchestration.', status: 'approved' }
    ];

    for (const lead of demoLeads) {
      const cId = courseMap[lead.course] || null;
      const lId = languageIdMap[lead.lang] || null;
      await client.query(`
        INSERT INTO demo_requests (full_name, email, phone, course_id, language, language_id, preferred_timing, message, status, tenant_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1)
      `, [lead.name, lead.email, lead.phone, cId, lead.lang, lId, lead.timing, lead.msg, lead.status]);
    }

    // ─────────────────────────────────────────────────────────────
    // 17. PINNED ANNOUNCEMENTS & CAMPUS NOTICES
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣7️⃣ Seeding Pinned Urgent Announcements & Notification Banners...');

    await client.query(`
      INSERT INTO announcements (title, content, is_pinned, priority, instructor_id, tenant_id)
      VALUES 
        ('📢 All India Major Mock Test 01 Scheduled for this Sunday', 'The first full-syllabus CBT mock test will be active this Sunday from 09:00 AM to 12:00 PM IST. Single-device lock and live video proctoring will be enforced.', true, 'urgent', $1, 1),
        ('🚀 High-Definition Recordings & Timestamp Bookmarks Uploaded', 'HD lecture recordings for Ray Optics Lecture 3 and Cell Division are now accessible with indexed chapter bookmarks in your video library.', false, 'normal', $1, 1)
    `, [usersMap['admin@acadynex.com']]);

    await client.query(`
      INSERT INTO batch_announcements (batch_id, title, content, priority, created_by, tenant_id)
      VALUES 
        ($1, 'Special Doubt Clearing Session Tomorrow at 6:30 PM', 'Dr. Vikramaditya Sen will host a 90-minute live doubt resolution clinic on rotational dynamics and moment of inertia numericals.', true, $2, 1)
    `, [jeeBatchId, physTeacherId]);

    // ─────────────────────────────────────────────────────────────
    // 18. REPORT CARDS & PERFORMANCE AUDIT
    // ─────────────────────────────────────────────────────────────
    console.log('1️⃣8️⃣ Seeding Configurable Report Card Template & Auditable Overrides...');

    await client.query(`
      INSERT INTO report_card_overrides (tenant_id, batch_id, student_id, override_score, remarks, computed_percentage_snapshot, computed_grade_snapshot, overridden_by)
      VALUES 
        (1, $1, $2, 94.50, 'Exceptional performance in weekly diagnostic tests and active participation during live classes.', 91.20, 'A', $3)
      ON CONFLICT (tenant_id, batch_id, student_id) DO UPDATE
      SET override_score = EXCLUDED.override_score, remarks = EXCLUDED.remarks
    `, [jeeBatchId, aaravId, physTeacherId]);

    await client.query('COMMIT');

    console.log('\n======================================================');
    console.log('✅ ALL ACADYNEX DUMMY DATA SEEDED SUCCESSFULLY!');
    console.log('======================================================\n');
    console.log('Master Login Credentials (Password for all: Acadynex@2026!):');
    console.log('  👑 Super Administrator: admin@acadynex.com');
    console.log('  🛠️ Academic Sub-Admin:   coordinator@acadynex.com');
    console.log('  👨‍🏫 Physics Faculty:      physics.faculty@acadynex.com');
    console.log('  👩‍🏫 Biology Faculty:      biology.faculty@acadynex.com');
    console.log('  📐 Mathematics Faculty:  maths.faculty@acadynex.com');
    console.log('  🧪 Chemistry Faculty:    chemistry.faculty@acadynex.com');
    console.log('  🤝 Channel Partner:      partner@acadynex.com');
    console.log('  🎓 Student (Paid):       aarav.sharma@student.acadynex.com');
    console.log('  ⚠️ Student (Grace Warn): diya.patel@student.acadynex.com');
    console.log('  🔒 Student (Fee Lock):   rohan.verma@student.acadynex.com');
    console.log('  ⭐ Student (Top Ranker): sneha.reddy@student.acadynex.com');
    console.log('  💻 Student (CS/AI):      arjun.nair@student.acadynex.com');
    console.log('======================================================\n');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ SEED ERROR:', err);
    process.exitCode = 1;
  } finally {
    client.release();
    pool.end();
  }
}

if (require.main === module) {
  runSeed();
}

module.exports = { runSeed };
