/**
 * check_admin.js — diagnostic: list admin accounts.
 *
 * Run: node check_admin.js      (reads backend/.env)
 *
 * BUG FIXED HERE:
 * this script used to open its own pg.Client with hard-coded credentials
 * (`postgres`/`postgres`/`language_lms`) that matched neither the production DB
 * name (`edusuite`) nor its user, so it could never connect on a real
 * deployment — it only ever worked on someone's laptop. It now uses the
 * application's own configured pool.
 *
 * It also existed to answer "why can't this admin sign in?", so it reports the
 * fields that actually block login.
 */

require('dotenv').config();
const pool = require('./src/config/database');

async function run() {
  try {
    const { rows } = await pool.query(
      `SELECT id,
              name,
              email,
              role,
              is_active,
              is_suspended,
              suspended_until,
              is_demo,
              demo_expires_at,
              locked_device_id,
              permissions
         FROM users
        WHERE LOWER(role) = 'admin'
        ORDER BY id`
    );

    if (rows.length === 0) {
      console.log('No users with role=admin found.');
      console.log('Create one with: server-scripts/create-admin-user.sh');
      return;
    }

    console.log(`Found ${rows.length} admin account(s):\n`);
    for (const u of rows) {
      const problems = [];
      if (u.is_active === false) problems.push('INACTIVE (is_active=false)');
      if (u.is_suspended) {
        problems.push(
          `SUSPENDED until ${u.suspended_until || 'n/a'}${u.suspended_until && new Date(u.suspended_until) < new Date() ? ' (already expired)' : ''}`
        );
      }
      if (u.is_demo && u.demo_expires_at && new Date(u.demo_expires_at) < new Date()) {
        problems.push('DEMO EXPIRED');
      }
      if (u.locked_device_id) problems.push(`device-locked to ${u.locked_device_id}`);

      console.log(`  #${u.id}  ${u.email}`);
      console.log(`       name=${u.name}  role=${u.role}  active=${u.is_active}  suspended=${u.is_suspended}`);
      if (u.permissions) {
        console.log(`       permissions=${JSON.stringify(u.permissions)}`);
      }
      console.log(
        problems.length ? `       ⚠️  ${problems.join('; ')}` : '       ✅ no login blockers'
      );
      console.log('');
    }
  } catch (err) {
    console.error('Failed to query admins:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

run();
