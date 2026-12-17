import { randomBytes, createHash } from 'node:crypto';
import { getPool } from './db.js';
import { initWorkspaceDb } from './workspaceStore.js';

export const hashToken = value => createHash('sha256').update(value).digest('hex');
export const publicUser = row => ({ employeeId: row.employee_id, name: row.display_name||row.name, legalName:row.name, email: row.login_email, department: row.department, position: row.position, photoVersion:row.photo_version||null, ...(row.is_super_admin ? { isSuperAdmin: true } : {}), ...(row.is_operations_admin ? { isOperationsAdmin: true } : {}) });
const superAdminColumn = "EXISTS (SELECT 1 FROM balicall_admin_roles r WHERE r.employee_id=a.employee_id AND r.role='super_admin') AS is_super_admin, EXISTS (SELECT 1 FROM balicall_operations_admins o WHERE o.employee_id=a.employee_id) AS is_operations_admin";

export async function initAdminDb(client) {
  await client.query(`
    ALTER TABLE balicall_auth_accounts ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS balicall_admin_roles (
      employee_id VARCHAR(32) PRIMARY KEY REFERENCES balicall_auth_accounts(employee_id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role = 'super_admin')
    );
    CREATE TABLE IF NOT EXISTS balicall_operations_admins (
      employee_id VARCHAR(32) PRIMARY KEY REFERENCES balicall_auth_accounts(employee_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS balicall_admin_audit (
      id BIGSERIAL PRIMARY KEY,
      actor_id VARCHAR(32),
      target_id VARCHAR(128) NOT NULL,
      action TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('succeeded', 'no_change', 'denied')),
      previous_value TEXT,
      new_value TEXT,
      reason TEXT,
      occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
    );
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='balicall_admin_audit' AND column_name='target_id' AND character_maximum_length < 128) THEN
        ALTER TABLE balicall_admin_audit ALTER COLUMN target_id TYPE VARCHAR(128);
      END IF;
    END $$;
    ALTER TABLE balicall_admin_audit ADD COLUMN IF NOT EXISTS actor_role_at_event TEXT;
    CREATE OR REPLACE FUNCTION balicall_capture_audit_actor_role() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      NEW.actor_role_at_event := CASE
        WHEN NEW.actor_id IS NULL THEN 'system'
        WHEN EXISTS (SELECT 1 FROM balicall_admin_roles WHERE employee_id=NEW.actor_id) THEN 'super_admin'
        WHEN EXISTS (SELECT 1 FROM balicall_operations_admins WHERE employee_id=NEW.actor_id) THEN 'operations_admin'
        WHEN EXISTS (SELECT 1 FROM balicall_auth_accounts WHERE employee_id=NEW.actor_id) THEN 'employee'
        ELSE NULL END;
      RETURN NEW;
    END;
    $$;
    DROP TRIGGER IF EXISTS balicall_audit_actor_role ON balicall_admin_audit;
    CREATE TRIGGER balicall_audit_actor_role BEFORE INSERT ON balicall_admin_audit
      FOR EACH ROW EXECUTE FUNCTION balicall_capture_audit_actor_role();
    CREATE OR REPLACE VIEW balicall_operations_audit AS
      SELECT ROW_NUMBER() OVER (ORDER BY id) AS id, actor_id, target_id, action, result,
        previous_value, new_value, reason, occurred_at
      FROM balicall_admin_audit
      WHERE actor_role_at_event IN ('employee', 'operations_admin')
        AND action IN ('recording.owner.delete');
    CREATE TABLE IF NOT EXISTS balicall_activation_requests (
      id BIGSERIAL PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      email TEXT NOT NULL UNIQUE CHECK(email = lower(email)),
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
      reviewed_by VARCHAR(32),
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS balicall_observer_sessions (
      observer_id VARCHAR(64) PRIMARY KEY,
      admin_user_id VARCHAR(32) NOT NULL REFERENCES balicall_auth_accounts(employee_id) ON DELETE CASCADE,
      meeting_id VARCHAR(128) NOT NULL,
      access_reason TEXT NOT NULL,
      approval_status VARCHAR(32) NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('approved', 'pending', 'rejected')),
      session_status VARCHAR(32) NOT NULL DEFAULT 'active' CHECK (session_status IN ('active', 'ended', 'revoked', 'expired')),
      token_hash CHAR(64),
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS balicall_observer_sessions_meeting ON balicall_observer_sessions(meeting_id);
    CREATE INDEX IF NOT EXISTS balicall_observer_sessions_admin ON balicall_observer_sessions(admin_user_id);
    CREATE INDEX IF NOT EXISTS balicall_observer_sessions_active ON balicall_observer_sessions(session_status, expires_at);
  `);
}

export async function issueActivationInvite(client, employeeId, { activationOnly = false } = {}) {
  const { rows: [account] } = await client.query(`
    SELECT a.login_email, a.password_hash IS NOT NULL AS activated
    FROM balicall_auth_accounts a JOIN balicall_employees e USING (employee_id)
    WHERE a.employee_id=$1 AND e.status='active' FOR UPDATE OF a
  `, [employeeId]);
  if (!account) throw new Error('Akun karyawan aktif tidak ditemukan.');
  if (activationOnly && account.activated) {
    throw Object.assign(new Error('Akun ini sudah diaktivasi.'), { code: 'ACCOUNT_ALREADY_ACTIVATED' });
  }
  const activationCode = randomBytes(32).toString('base64url');
  await client.query('UPDATE balicall_auth_invites SET used_at=NOW() WHERE employee_id=$1 AND used_at IS NULL', [employeeId]);
  await client.query("INSERT INTO balicall_auth_invites(token_hash,employee_id,expires_at) VALUES($1,$2,NOW()+interval '24 hours')",
    [hashToken(activationCode), employeeId]);
  return { email: account.login_email, employeeId, activationCode, expiresIn: '24 jam' };
}
export async function initAuthDb(pool = getPool()) {
  if (!pool) throw new Error('Login memerlukan PostgreSQL.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TABLE IF NOT EXISTS balicall_auth_accounts (
        employee_id VARCHAR(32) PRIMARY KEY REFERENCES balicall_employees(employee_id),
        login_email TEXT NOT NULL UNIQUE CHECK(login_email=lower(login_email)),
        password_hash TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        password_changed_at TIMESTAMPTZ,
        last_login_at TIMESTAMPTZ
      );
      ALTER TABLE balicall_auth_accounts ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
      ALTER TABLE balicall_auth_accounts ADD COLUMN IF NOT EXISTS portal_id VARCHAR(128);
      ALTER TABLE balicall_auth_accounts ADD COLUMN IF NOT EXISTS auth_source VARCHAR(32) NOT NULL DEFAULT 'local';
      ALTER TABLE balicall_auth_accounts ADD COLUMN IF NOT EXISTS portal_roles JSONB;
      CREATE UNIQUE INDEX IF NOT EXISTS balicall_auth_accounts_portal_id_idx
        ON balicall_auth_accounts(portal_id) WHERE portal_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS balicall_auth_sessions (
        token_hash CHAR(64) PRIMARY KEY,
        employee_id VARCHAR(32) NOT NULL REFERENCES balicall_auth_accounts(employee_id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS balicall_auth_sessions_employee ON balicall_auth_sessions(employee_id);
      CREATE INDEX IF NOT EXISTS balicall_auth_sessions_expiry ON balicall_auth_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS balicall_auth_invites (
        token_hash CHAR(64) PRIMARY KEY,
        employee_id VARCHAR(32) NOT NULL REFERENCES balicall_auth_accounts(employee_id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS balicall_auth_rate_limits (
        bucket_hash CHAR(64) PRIMARY KEY,
        hits INTEGER NOT NULL,
        reset_at TIMESTAMPTZ NOT NULL
      );
      INSERT INTO balicall_auth_accounts(employee_id,login_email)
      SELECT employee_id,lower(trim(email)) FROM balicall_employees
      WHERE status='active' AND email IS NOT NULL AND trim(email) LIKE '%@%'
      ON CONFLICT DO NOTHING;
    `);
    await initAdminDb(client);
    await client.query('COMMIT');
  } catch(error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  await initWorkspaceDb(pool);
}
export class PgAuthStore {
  constructor(pool = getPool()) { this.pool = pool; }
  query(sql, params) {
    if (!this.pool) throw Object.assign(new Error('Layanan login belum tersambung ke database.'), { status: 503 });
    return this.pool.query(sql, params);
  }
  async account(email) {
    const {rows} = await this.query(`SELECT a.*,e.name,e.department,e.position,e.status,p.display_name,p.photo_version,${superAdminColumn} FROM balicall_auth_accounts a JOIN balicall_employees e USING(employee_id) LEFT JOIN balicall_profiles p USING(employee_id) WHERE a.login_email=$1`,[email]);
    return rows[0];
  }
  async session(tokenHash) {
    const {rows} = await this.query(`SELECT a.*,e.name,e.department,e.position,p.display_name,p.photo_version,${superAdminColumn} FROM balicall_auth_sessions s JOIN balicall_auth_accounts a USING(employee_id) JOIN balicall_employees e USING(employee_id) LEFT JOIN balicall_profiles p USING(employee_id) WHERE s.token_hash=$1 AND s.expires_at>NOW() AND e.status='active' AND (a.password_hash IS NOT NULL OR a.portal_id IS NOT NULL)`,[tokenHash]);
    return rows[0] ? publicUser(rows[0]) : null;
  }
  async createSession(tokenHash, employeeId, hours) {
    if (!this.pool) throw Object.assign(new Error('Layanan login belum tersambung ke database.'), { status: 503 });
    await this.query('DELETE FROM balicall_auth_sessions WHERE expires_at<=NOW()');
    const client = typeof this.pool.connect === 'function'
      ? await this.pool.connect()
      : { query: (sql, params) => this.pool.query(sql, params), release() {} };
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`
        INSERT INTO balicall_auth_sessions(token_hash,employee_id,expires_at)
        SELECT $1,e.employee_id,NOW()+$3*interval '1 hour'
        FROM balicall_employees e JOIN balicall_auth_accounts a USING (employee_id)
        WHERE e.employee_id=$2 AND e.status='active' AND (a.password_hash IS NOT NULL OR a.portal_id IS NOT NULL)
        FOR UPDATE OF e
        RETURNING employee_id
      `, [tokenHash, employeeId, hours]);
      if (rows.length === 1) {
        await client.query(`
          UPDATE balicall_auth_accounts SET last_login_at=NOW() WHERE employee_id=$1
        `, [employeeId]);
        await client.query('COMMIT');
        return true;
      }
      await client.query('ROLLBACK');
      return false;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  async hasActiveSession(employeeId, exceptTokenHash = null) {
    await this.query('DELETE FROM balicall_auth_sessions WHERE expires_at<=NOW()');
    const sql = exceptTokenHash
      ? 'SELECT 1 FROM balicall_auth_sessions WHERE employee_id=$1 AND expires_at>NOW() AND token_hash<>$2 LIMIT 1'
      : 'SELECT 1 FROM balicall_auth_sessions WHERE employee_id=$1 AND expires_at>NOW() LIMIT 1';
    const params = exceptTokenHash ? [employeeId, exceptTokenHash] : [employeeId];
    const {rows} = await this.query(sql, params);
    return Boolean(rows[0]);
  }
  async revokeAllForEmployee(employeeId) {
    await this.query('DELETE FROM balicall_auth_sessions WHERE employee_id=$1', [employeeId]);
  }
  async revoke(tokenHash) { await this.query('DELETE FROM balicall_auth_sessions WHERE token_hash=$1',[tokenHash]); }
  async consumeLimit(bucket, max, minutes) {
    // Persistent across API restarts; raw emails/IPs are not stored in these buckets.
    const {rows} = await this.query(`INSERT INTO balicall_auth_rate_limits(bucket_hash,hits,reset_at) VALUES($1,1,NOW()+$2*interval '1 minute')
      ON CONFLICT(bucket_hash) DO UPDATE SET hits=CASE WHEN balicall_auth_rate_limits.reset_at<=NOW() THEN 1 ELSE balicall_auth_rate_limits.hits+1 END,
      reset_at=CASE WHEN balicall_auth_rate_limits.reset_at<=NOW() THEN EXCLUDED.reset_at ELSE balicall_auth_rate_limits.reset_at END RETURNING hits`,[hashToken(bucket),minutes]);
    await this.query("DELETE FROM balicall_auth_rate_limits WHERE reset_at<NOW()-interval '1 day'");
    return rows[0].hits <= max;
  }
  async validInvite(email, tokenHash) {
    const {rows} = await this.query(`SELECT a.employee_id FROM balicall_auth_invites i JOIN balicall_auth_accounts a USING(employee_id) JOIN balicall_employees e USING(employee_id)
      WHERE i.token_hash=$1 AND a.login_email=$2 AND i.used_at IS NULL AND i.expires_at>NOW() AND e.status='active'`,[tokenHash,email]);
    return Boolean(rows[0]);
  }
  async activate(email, tokenHash, passwordHash) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const {rows} = await client.query(`SELECT a.employee_id FROM balicall_auth_invites i JOIN balicall_auth_accounts a USING(employee_id) JOIN balicall_employees e USING(employee_id)
        WHERE i.token_hash=$1 AND a.login_email=$2 AND i.used_at IS NULL AND i.expires_at>NOW() AND e.status='active' FOR UPDATE OF i,a`,[tokenHash,email]);
      if (!rows[0]) { await client.query('ROLLBACK'); return false; }
      const id=rows[0].employee_id;
      await client.query('UPDATE balicall_auth_accounts SET password_hash=$1,password_changed_at=NOW() WHERE employee_id=$2',[passwordHash,id]);
      await client.query('UPDATE balicall_auth_invites SET used_at=NOW() WHERE employee_id=$1 AND used_at IS NULL',[id]);
      await client.query('DELETE FROM balicall_auth_sessions WHERE employee_id=$1',[id]);
      await client.query('COMMIT'); return true;
    } catch(error) { await client.query('ROLLBACK'); throw error; }
    finally {client.release();}
  }
  async invite(employeeId) {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      const invite = await issueActivationInvite(client, employeeId);
      await client.query('COMMIT');
      return invite;
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  }
  async createActivationRequest({ name, email, passwordHash }) {
    const { rows } = await this.query(`
      INSERT INTO balicall_activation_requests(name, email, password_hash, status, reviewed_by, reviewed_at, created_at)
      VALUES ($1, $2, $3, 'pending', NULL, NULL, NOW())
      ON CONFLICT (email) DO UPDATE SET
        name = EXCLUDED.name,
        password_hash = EXCLUDED.password_hash,
        status = 'pending',
        reviewed_by = NULL,
        reviewed_at = NULL,
        created_at = NOW()
      RETURNING id::text AS id, name, email, status, created_at AS "createdAt"
    `, [name, email, passwordHash]);
    return rows[0];
  }
  async upsertPortalAccount(profile, accessDecision = {}) {
    if (!this.pool) throw Object.assign(new Error('Layanan login belum tersambung ke database.'), { status: 503 });
    const client = typeof this.pool.connect === 'function'
      ? await this.pool.connect()
      : { query: (sql, params) => this.pool.query(sql, params), release() {} };
    try {
      await client.query('BEGIN');
      // 1. Check existing account by portal_id or email first so existing employees preserve their employee_id
      const { rows: matchedAccounts } = await client.query(`
        SELECT a.employee_id, a.portal_id, a.password_hash, e.status
        FROM balicall_auth_accounts a
        JOIN balicall_employees e USING (employee_id)
        WHERE a.portal_id = $1 OR a.login_email = $2
        ORDER BY (a.portal_id = $1) DESC
        LIMIT 1
        FOR UPDATE OF a, e
      `, [profile.portalId, profile.email]);

      let targetEmployeeId = matchedAccounts[0]?.employee_id || '';
      if (matchedAccounts[0] && matchedAccounts[0].status !== 'active') {
        await client.query('ROLLBACK');
        return { employee_id: targetEmployeeId, status: matchedAccounts[0].status };
      }

      if (!targetEmployeeId) {
        // Check balicall_employees by email or candidate employeeId
        const { rows: matchedEmp } = await client.query(`
          SELECT e.employee_id, e.status, a.portal_id
          FROM balicall_employees e
          LEFT JOIN balicall_auth_accounts a USING (employee_id)
          WHERE lower(e.email) = $1 OR e.employee_id = $2
          ORDER BY (lower(e.email) = $1) DESC
          LIMIT 1
          FOR UPDATE OF e
        `, [profile.email, profile.employeeId]);

        if (matchedEmp[0]) {
          if (matchedEmp[0].status !== 'active') {
            await client.query('ROLLBACK');
            return { employee_id: matchedEmp[0].employee_id, status: matchedEmp[0].status };
          }
          if (!matchedEmp[0].portal_id || matchedEmp[0].portal_id === profile.portalId) {
            targetEmployeeId = matchedEmp[0].employee_id;
          }
        }
      }

      if (!targetEmployeeId) {
        // Avoid PK collision if candidate employeeId already belongs to another Portal user
        const { rows: taken } = await client.query(
          'SELECT 1 FROM balicall_employees WHERE employee_id = $1',
          [profile.employeeId],
        );
        targetEmployeeId = taken[0]
          ? `PTL-${hashToken(profile.portalId).slice(0, 12).toUpperCase()}`
          : profile.employeeId;
      }

      await client.query(`
        INSERT INTO balicall_employees (employee_id, name, email, department, position, status)
        VALUES ($1, $2, $3, $4, $5, 'active')
        ON CONFLICT (employee_id) DO UPDATE SET
          name = EXCLUDED.name,
          email = EXCLUDED.email,
          department = COALESCE(NULLIF(EXCLUDED.department, 'General'), balicall_employees.department),
          position = COALESCE(NULLIF(EXCLUDED.position, 'Employee'), balicall_employees.position)
      `, [targetEmployeeId, profile.name, profile.email, profile.department, profile.position]);

      await client.query(`
        INSERT INTO balicall_auth_accounts (employee_id, login_email, portal_id, auth_source, portal_roles)
        VALUES ($1, $2, $3, 'portal', $4::jsonb)
        ON CONFLICT (employee_id) DO UPDATE SET
          login_email = EXCLUDED.login_email,
          portal_id = EXCLUDED.portal_id,
          auth_source = CASE WHEN balicall_auth_accounts.password_hash IS NOT NULL THEN 'hybrid' ELSE 'portal' END,
          portal_roles = EXCLUDED.portal_roles
      `, [targetEmployeeId, profile.email, profile.portalId, JSON.stringify(profile.roles || [])]);

      if (accessDecision?.grantSuperAdmin) {
        await client.query(`
          INSERT INTO balicall_admin_roles (employee_id, role)
          VALUES ($1, 'super_admin')
          ON CONFLICT (employee_id) DO NOTHING
        `, [targetEmployeeId]);
      }
      if (accessDecision?.grantOperationsAdmin) {
        await client.query(`
          INSERT INTO balicall_operations_admins (employee_id)
          VALUES ($1)
          ON CONFLICT (employee_id) DO NOTHING
        `, [targetEmployeeId]);
      }

      const { rows } = await client.query(`
        SELECT a.*, e.name, e.department, e.position, e.status, p.display_name, p.photo_version, ${superAdminColumn}
        FROM balicall_auth_accounts a
        JOIN balicall_employees e USING (employee_id)
        LEFT JOIN balicall_profiles p USING (employee_id)
        WHERE a.employee_id = $1
      `, [targetEmployeeId]);

      await client.query('COMMIT');
      return rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
