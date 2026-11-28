/**
 * App Store / Google Play reviewer accounts, in a business of their own.
 *
 *   npx ts-node -r tsconfig-paths/register scripts/seed-review.ts [--remote]
 *
 * Reviewers sit outside Uganda and can't receive our SMS, so they sign in
 * with fixed numbers that the server accepts with REVIEW_OTP instead of a
 * texted code (see REVIEW_PHONES in src/config).
 *
 * They get a separate demo business — "92 CarWash Demo", one branch, code
 * REV — never the real one: an owner or manager account in the real
 * business would show a reviewer real customers' names, numbers and cash,
 * and a reviewer's test booking would ring real workers' phones. The demo
 * business gets a copy of the real one's car types, services, prices and
 * points settings, so booking works exactly as it does for customers.
 *
 * Safe to re-run. Review accounts made by an earlier version of this script
 * (inside the real business) are moved across.
 */
import 'dotenv/config';
import { PoolClient } from 'pg';
import { getPool } from '../src/db';

const REVIEW = {
  client: '+256700900001',
  worker: '+256700900002',
  manager: '+256700900003',
  orgadmin: '+256700900004',
};
const DEMO = { name: '92 CarWash Demo', slug: 'review-demo', branchName: 'Demo Branch', branchCode: 'REV' };
// Kampala, so the branch shows in "near you" lists like a real one.
const DEMO_LAT = 0.347596;
const DEMO_LNG = 32.58252;

const url = process.env.DATABASE_URL || '';
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url) && !process.argv.includes('--remote')) {
  console.error('Refusing: DATABASE_URL is not a local database. Pass --remote to set up review accounts on the hosted server on purpose.');
  process.exit(1);
}

async function columns(c: PoolClient, table: string): Promise<string[]> {
  const r = await c.query(
    `SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND table_schema = 'public' ORDER BY ordinal_position`,
    [table]
  );
  return r.rows.map((x) => x.column_name);
}

/**
 * Copies a table's organisation-wide rows (branch_id NULL, where the column
 * exists) from one org to another. Ids are fresh; `remap` rewrites foreign
 * keys to the copies already made. Returns old id -> new id.
 */
async function copyRows(
  c: PoolClient, table: string, fromOrg: string, toOrg: string,
  remap: Record<string, Map<string, string>> = {}
): Promise<Map<string, string>> {
  const cols = await columns(c, table);
  if (cols.length === 0) return new Map();
  const skip = new Set(['id', 'org_id', 'created_at', 'updated_at', 'updated_by', 'created_by']);
  const keep = cols.filter((k) => !skip.has(k));
  const branchFilter = cols.includes('branch_id') ? ' AND branch_id IS NULL' : '';
  const src = await c.query(`SELECT * FROM ${table} WHERE org_id = $1${branchFilter}`, [fromOrg]);
  const ids = new Map<string, string>();
  for (const row of src.rows) {
    const values = keep.map((k) => (remap[k] ? remap[k].get(row[k]) ?? null : row[k]));
    const list = ['org_id', ...keep];
    const ph = list.map((_, i) => `$${i + 1}`).join(', ');
    const ins = await c.query(
      `INSERT INTO ${table} (${list.join(', ')}) VALUES (${ph}) ON CONFLICT DO NOTHING ${cols.includes('id') ? 'RETURNING id' : ''}`,
      [toOrg, ...values]
    );
    if (row.id && ins.rows[0]?.id) ids.set(row.id, ins.rows[0].id);
  }
  return ids;
}

async function main() {
  const pool = getPool();
  const c = await pool.connect();
  try {
    await c.query('BEGIN');

    // The real business whose catalogue is copied: the one new customers
    // join (oldest active), as in phoneAuth.
    const source = (await c.query(
      `SELECT id, name FROM organizations WHERE status = 'active' AND lower(slug) <> $1 ORDER BY created_at ASC LIMIT 1`,
      [DEMO.slug]
    )).rows[0];
    if (!source) throw new Error('No active organisation to copy prices from');

    let demo = (await c.query(`SELECT id FROM organizations WHERE lower(slug) = $1`, [DEMO.slug])).rows[0];
    const fresh = !demo;
    if (!demo) {
      demo = (await c.query(
        `INSERT INTO organizations (name, slug, contact_name, status) VALUES ($1, $2, 'App Review', 'active') RETURNING id`,
        [DEMO.name, DEMO.slug]
      )).rows[0];
    }

    let branch = (await c.query(
      `SELECT id FROM branches WHERE org_id = $1 AND upper(code) = $2`, [demo.id, DEMO.branchCode]
    )).rows[0];
    if (!branch) {
      branch = (await c.query(
        `INSERT INTO branches (org_id, name, code, address, status, latitude, longitude)
         VALUES ($1, $2, $3, 'Kampala (demo for app review)', 'active', $4, $5) RETURNING id`,
        [demo.id, DEMO.branchName, DEMO.branchCode, DEMO_LAT, DEMO_LNG]
      )).rows[0];
    }

    if (fresh) {
      const vc = await copyRows(c, 'vehicle_classes', source.id, demo.id);
      const svc = await copyRows(c, 'services', source.id, demo.id);
      await copyRows(c, 'prices', source.id, demo.id, { vehicle_class_id: vc, service_id: svc });
      for (const t of ['client_points_configs', 'worker_points_configs', 'loyalty_configs', 'dispatch_configs']) {
        await copyRows(c, t, source.id, demo.id);
      }
      console.log(`Created "${DEMO.name}" with ${vc.size} car types and ${svc.size} services copied from "${source.name}".`);
    } else {
      console.log(`"${DEMO.name}" already exists — left as it is.`);
    }

    // Staff: created in the demo business, or moved there if an earlier run
    // put them in the real one.
    const staff = [
      { role: 'orgadmin', name: 'Review Owner', phone: REVIEW.orgadmin, branch: null as string | null },
      { role: 'manager', name: 'Review Manager', phone: REVIEW.manager, branch: branch.id },
      { role: 'worker', name: 'Review Worker', phone: REVIEW.worker, branch: branch.id },
    ];
    for (const s of staff) {
      const moved = await c.query(
        `UPDATE staff_users SET org_id = $1, branch_id = $2, status = 'active' WHERE phone = $3 RETURNING id`,
        [demo.id, s.branch, s.phone]
      );
      if (moved.rowCount === 0) {
        await c.query(
          `INSERT INTO staff_users (org_id, branch_id, role, full_name, username, phone, status, must_change_password)
           VALUES ($1, $2, $3, $4, $5, $6, 'active', false)`,
          [demo.id, s.branch, s.role, s.name, `review_${s.role}`, s.phone]
        );
      }
      console.log(`${s.role.padEnd(8)} ${s.phone}  ${moved.rowCount ? 'in demo business' : 'created'}`);
    }

    // The customer, made in the demo business up front — a number signing up
    // for the first time otherwise joins the real one.
    const cl = await c.query(`UPDATE clients SET org_id = $1 WHERE phone = $2 RETURNING id`, [demo.id, REVIEW.client]);
    if (cl.rowCount === 0) {
      const local = REVIEW.client.replace('+256', '0');
      await c.query(
        `INSERT INTO clients (org_id, full_name, phone, phone_verified, username, email, email_verified, password_hash)
         VALUES ($1, 'Review Customer', $2, true, $3, $4, false, NULL)`,
        [demo.id, REVIEW.client, `u${local}`, `${local}@phone.local`]
      );
    }
    console.log(`client   ${REVIEW.client}  ${cl.rowCount ? 'in demo business' : 'created'}`);

    await c.query('COMMIT');

    console.log(`
Add to the server .env, then restart:
  REVIEW_PHONES=${Object.values(REVIEW).join(',')}
  REVIEW_OTP=<pick 4 digits>

For the review notes:
  Customer  0${REVIEW.client.slice(4)}
  Worker    0${REVIEW.worker.slice(4)}
  Manager   0${REVIEW.manager.slice(4)}
  Owner     0${REVIEW.orgadmin.slice(4)}
  Code for every number: <REVIEW_OTP>
  Branch code to type on the scan screen: ${DEMO.branchCode} (${DEMO.branchName})
`);
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
