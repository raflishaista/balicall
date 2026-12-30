import pg from 'pg';
import { attributedSpeakerName } from './qwenLiveConfig.js';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Load .env relative to server directory and current directory
const __dbDir = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dbDir, '.env') });
dotenv.config({ path: join(__dbDir, '../.env') });
dotenv.config();

const { Pool } = pg;

let pool = null;
let isConnected = false;
const standbySchedules = new Map();

export function deriveScheduleRoomCode(id = '', roomName = '') {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const seed = `${id}:${roomName}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  let code = '';
  let state = hash >>> 0;
  for (let i = 0; i < 5; i++) {
    code += chars[state % chars.length];
    state = Math.imul(state ^ (i + 17), 2246822519) >>> 0;
  }
  return code;
}

export function getPool() {
  const url = process.env.DATABASE_URL || '';
  if (!pool && url) {
    pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      max: 10,
    });
    pool.on('error', (err) => {
      console.error('[DB] ❌ Unexpected PostgreSQL client error:', err.message);
    });
  }
  return pool;
}

// Attempt initial pool creation if DATABASE_URL is present
getPool();

/**
 * Check if the database connection pool is active and ready
 */
export function isDbConnected() {
  return isConnected;
}

/**
 * Initialize database tables and schema with prefix `balicall_`
 * Does NOT require CREATE DATABASE permission, only table DDL in jds3_db.public.
 */
export async function initDb(customUrl) {
  if (customUrl && !process.env.DATABASE_URL) {
    process.env.DATABASE_URL = customUrl;
  }
  const activePool = getPool();
  if (!activePool) {
    console.log('[DB] ℹ️ Skipping database initialization (no DATABASE_URL configured).');
    return false;
  }

  try {
    const client = await activePool.connect();
    try {
      const res = await client.query('SELECT current_user, current_database(), NOW() as server_time');
      const info = res.rows[0];
      console.log(`[DB] 🟢 Connected to PostgreSQL as "${info.current_user}" on database "${info.current_database}"`);
      console.log(`[DB] 🕒 Server Time: ${info.server_time}`);

      // 1. Create balicall_meetings table
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_meetings (
          id VARCHAR(64) PRIMARY KEY,
          room_name VARCHAR(128) NOT NULL,
          status VARCHAR(32) DEFAULT 'active',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          ended_at TIMESTAMP WITH TIME ZONE,
          duration_seconds INTEGER
        );
      `);
      await client.query(`ALTER TABLE balicall_meetings ADD COLUMN IF NOT EXISTS duration_seconds INTEGER;`);
      await client.query(`ALTER TABLE balicall_meetings
        ADD COLUMN IF NOT EXISTS creator_id VARCHAR(64),
        ADD COLUMN IF NOT EXISTS creator_department VARCHAR(128);`);

      // 2. Create balicall_summaries table
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_summaries (
          id SERIAL PRIMARY KEY,
          meeting_id VARCHAR(64) REFERENCES balicall_meetings(id) ON DELETE CASCADE,
          room_name VARCHAR(128) NOT NULL,
          title TEXT,
          executive_summary TEXT,
          key_discussion_points JSONB,
          decisions JSONB,
          action_items JSONB,
          attendance_summary JSONB,
          provider VARCHAR(64),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      await client.query('ALTER TABLE balicall_summaries ADD COLUMN IF NOT EXISTS source_evidence JSONB');

      // 3. Create balicall_transcripts table (individual dialogue lines)
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_transcripts (
          id VARCHAR(64) PRIMARY KEY,
          meeting_id VARCHAR(64) REFERENCES balicall_meetings(id) ON DELETE CASCADE,
          room_name VARCHAR(128) NOT NULL,
          speaker_id VARCHAR(64),
          speaker_name VARCHAR(128),
          text TEXT NOT NULL,
          timestamp TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      // Batch artifacts stay separate from the original live transcript.
      await client.query(`CREATE TABLE IF NOT EXISTS balicall_post_meeting_batches (
        meeting_id VARCHAR(64) PRIMARY KEY REFERENCES balicall_meetings(id) ON DELETE CASCADE,
        result JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);

      // 4. Create balicall_attendees table (attendance roster)
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_attendees (
          id SERIAL PRIMARY KEY,
          meeting_id VARCHAR(64) REFERENCES balicall_meetings(id) ON DELETE CASCADE,
          employee_id VARCHAR(64) NOT NULL,
          employee_name VARCHAR(128) NOT NULL,
          department VARCHAR(64),
          joined_at TIMESTAMP WITH TIME ZONE,
          left_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT unique_meeting_employee UNIQUE (meeting_id, employee_id)
        );
      `);

      // 5. Create balicall_employees table (authorized employees directory)
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_employees (
          employee_id VARCHAR(32) PRIMARY KEY,
          name VARCHAR(128) NOT NULL,
          email VARCHAR(128) UNIQUE,
          department VARCHAR(64) NOT NULL,
          position VARCHAR(64) NOT NULL,
          status VARCHAR(32) DEFAULT 'active',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      // Seed mock employees if none exist
      await client.query(`
        INSERT INTO balicall_employees (employee_id, name, email, department, position, status)
        VALUES
          ('BT-10492', 'Rafli Aditya', 'rafli.aditya@balitower.co.id', 'NOC & Core Network', 'Network Operations Engineer', 'active'),
          ('BT-10214', 'Budi Santoso', 'budi.santoso@balitower.co.id', 'Field Transmission', 'Transmission Field Specialist', 'active'),
          ('BT-10883', 'Siti Rahma', 'siti.rahma@balitower.co.id', 'Project Management', 'Project Coordinator', 'active'),
          ('BT-10550', 'Agus Pratama', 'agus.pratama@balitower.co.id', 'Fiber Infrastructure', 'Fiber Optic Splicing Lead', 'active'),
          ('BT-10101', 'Eko Prasetyo', 'eko.prasetyo@balitower.co.id', 'Tower Maintenance', 'Site Inspector', 'active'),
          ('BT-10332', 'Dewi Lestari', 'dewi.lestari@balitower.co.id', 'Radio Frequency', 'RF Planning & Optimization', 'active'),
          ('BT-10771', 'Hendra Wijaya', 'hendra.wijaya@balitower.co.id', 'Power & Electrical', 'Power & Genset Technician', 'active'),
          ('BT-10999', 'Linda Kusuma', 'linda.kusuma@balitower.co.id', 'IT Security & NOC', 'Security Operations Analyst', 'active')
        ON CONFLICT (employee_id) DO NOTHING;
      `);

      // 6. Create balicall_schedules table (meeting scheduling & calendar)
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_schedules (
          id VARCHAR(128) PRIMARY KEY,
          room_name VARCHAR(128) NOT NULL,
          room_code VARCHAR(16),
          title VARCHAR(255) NOT NULL,
          description TEXT,
          host_id VARCHAR(64) NOT NULL,
          host_name VARCHAR(128) NOT NULL,
          department VARCHAR(128),
          scheduled_start TIMESTAMP WITH TIME ZONE NOT NULL,
          scheduled_end TIMESTAMP WITH TIME ZONE NOT NULL,
          status VARCHAR(32) DEFAULT 'scheduled',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
      await client.query('ALTER TABLE balicall_schedules ADD COLUMN IF NOT EXISTS room_code VARCHAR(16);');

      // 7. Create performance indexes
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_balicall_summaries_meeting ON balicall_summaries(meeting_id);
        CREATE INDEX IF NOT EXISTS idx_balicall_summaries_room ON balicall_summaries(room_name);
        CREATE INDEX IF NOT EXISTS idx_balicall_transcripts_meeting ON balicall_transcripts(meeting_id);
        CREATE INDEX IF NOT EXISTS idx_balicall_attendees_meeting ON balicall_attendees(meeting_id);
        CREATE INDEX IF NOT EXISTS idx_balicall_employees_dept ON balicall_employees(department);
        CREATE INDEX IF NOT EXISTS idx_balicall_schedules_start ON balicall_schedules(scheduled_start);
        CREATE INDEX IF NOT EXISTS idx_balicall_schedules_room ON balicall_schedules(room_name);
      `);

            // 8. Create balicall_recording_uploads table (uploaded recordings, separate from live meetings)
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_recording_uploads (
          id VARCHAR(64) PRIMARY KEY,
          owner_id VARCHAR(64),
          owner_name VARCHAR(128),
          title VARCHAR(255) NOT NULL,
          original_filename VARCHAR(255),
          file_path TEXT,
          file_size BIGINT,
          language VARCHAR(8) NOT NULL DEFAULT 'id',
          status VARCHAR(32) NOT NULL DEFAULT 'queued',
          stage VARCHAR(32),
          error TEXT,
          worker_job_id VARCHAR(64),
          duration_seconds REAL,
          transcript JSONB,
          summary JSONB,
          provider VARCHAR(64),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          completed_at TIMESTAMP WITH TIME ZONE
        );
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_balicall_recording_uploads_owner ON balicall_recording_uploads(owner_id, created_at DESC);
      `);
      await client.query(`ALTER TABLE balicall_recording_uploads ADD COLUMN IF NOT EXISTS llm_model VARCHAR(64);`);
      await client.query(`ALTER TABLE balicall_recording_uploads ADD COLUMN IF NOT EXISTS stt_model VARCHAR(64);`);
      await client.query(`ALTER TABLE balicall_recording_uploads ADD COLUMN IF NOT EXISTS diarizer VARCHAR(16);`);
      await client.query(`ALTER TABLE balicall_recording_uploads ADD COLUMN IF NOT EXISTS transcription_progress JSONB;`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_meeting_files (
          id VARCHAR(64) PRIMARY KEY,
          meeting_id VARCHAR(128) NOT NULL,
          uploader_id VARCHAR(64),
          uploader_name VARCHAR(128) NOT NULL,
          original_filename VARCHAR(255) NOT NULL,
          mime_type VARCHAR(128),
          file_size BIGINT NOT NULL,
          storage_path TEXT NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
        await client.query(`
        CREATE TABLE IF NOT EXISTS balicall_meeting_recordings (
          egress_id VARCHAR(128) PRIMARY KEY,
          meeting_id VARCHAR(64) NOT NULL,
          room_name VARCHAR(128),
          livekit_room VARCHAR(128),
          storage_provider VARCHAR(16) NOT NULL DEFAULT 'local',
          bucket VARCHAR(128),
          object_key TEXT,
          file_size BIGINT,
          duration_seconds REAL,
          audio_only BOOLEAN NOT NULL DEFAULT FALSE,
          status VARCHAR(32) NOT NULL DEFAULT 'active',
          error TEXT,
          started_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          ended_at TIMESTAMP WITH TIME ZONE,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_balicall_meeting_recordings_meeting
          ON balicall_meeting_recordings(meeting_id, started_at DESC);
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_balicall_meeting_files_meeting ON balicall_meeting_files(meeting_id, created_at ASC);
      `);
      isConnected = true;
      console.log('[DB] ✅ Balicall database schema (employees, meetings, summaries, transcripts, attendees, schedules) verified successfully.');
      return true;
    } finally {
      client.release();
    }
  } catch (err) {
    isConnected = false;
    console.error('[DB] ❌ Database connection / migration error:', err.message);
    if (err.code === '28P01') {
      console.error('[DB] 👉 Tip: Password authentication failed. Check your password in server/.env DATABASE_URL');
    }
    return false;
  }
}

/**
 * Upsert meeting record
 */
export async function saveMeeting(meeting) {
  const activePool = getPool();
  if (!activePool || !isConnected) return null;
  const status = meeting.status || 'active';
  const createdAt = meeting.createdAt || new Date().toISOString();
  const endedAt = meeting.endedAt || (status === 'ended' ? new Date().toISOString() : null);
  let durationSeconds = Number.isFinite(meeting.durationSeconds) ? Math.max(0, Math.round(meeting.durationSeconds)) : null;
  if (durationSeconds === null && endedAt && createdAt) {
    const computed = Math.round((Date.parse(endedAt) - Date.parse(createdAt)) / 1000);
    if (Number.isFinite(computed) && computed >= 0) durationSeconds = computed;
  }
  const query = `
    INSERT INTO balicall_meetings (id, room_name, status, created_at, ended_at, duration_seconds, creator_id, creator_department)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (id) DO UPDATE SET
      creator_id = COALESCE(balicall_meetings.creator_id, EXCLUDED.creator_id),
      creator_department = CASE
        WHEN balicall_meetings.creator_id IS NULL OR balicall_meetings.creator_id = EXCLUDED.creator_id
        THEN COALESCE(balicall_meetings.creator_department, EXCLUDED.creator_department)
        ELSE balicall_meetings.creator_department END,
      status = EXCLUDED.status,
      ended_at = COALESCE(EXCLUDED.ended_at, balicall_meetings.ended_at),
      duration_seconds = COALESCE(EXCLUDED.duration_seconds, balicall_meetings.duration_seconds)
    RETURNING *;
  `;
  try {
    const res = await activePool.query(query, [
      meeting.id,
      meeting.roomName,
      status,
      createdAt,
      endedAt,
      durationSeconds,
      meeting.creatorId || null,
      meeting.creatorId ? meeting.creatorDepartment || null : null,
    ]);
    return res.rows[0];
  } catch (err) {
    console.error(`[DB] ❌ Failed to save meeting ${meeting.id}:`, err.message);
    return null;
  }
}

/**
 * Insert structured AI meeting summary
 */
export async function saveMeetingSummary(meetingId, roomName, summary) {
  const activePool = getPool();
  if (!activePool || !isConnected) return null;
  const query = `
    INSERT INTO balicall_summaries (
      meeting_id,
      room_name,
      title,
      executive_summary,
      key_discussion_points,
      decisions,
      action_items,
      attendance_summary,
      provider,
      source_evidence,
      created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())
    RETURNING *;
  `;

  try {
    const res = await activePool.query(query, [
      meetingId,
      roomName,
      summary.title || `Meeting: ${roomName}`,
      summary.executiveSummary || '',
      JSON.stringify(summary.keyDiscussionPoints || []),
      JSON.stringify(summary.decisions || []),
      JSON.stringify(summary.actionItems || []),
      JSON.stringify(summary.attendanceSummary || []),
      summary.provider || 'AI Secretary',
      summary.sourceEvidence ? JSON.stringify(summary.sourceEvidence) : null,
    ]);
    console.log(`[DB] 💾 Meeting summary persisted for room "${roomName}" (ID: ${res.rows[0].id})`);
    return res.rows[0];
  } catch (err) {
    console.error(`[DB] ❌ Failed to save meeting summary for ${meetingId}:`, err.message);
    return null;
  }
}

/**
 * Batch save dialogue transcripts with deduplication
 */
export async function saveTranscripts(meetingId, roomName, transcripts) {
  const activePool = getPool();
  if (!activePool || !isConnected || !transcripts || transcripts.length === 0) return [];
  
  const client = await activePool.connect();
  try {
    await client.query('BEGIN');
    const insertQuery = `
      INSERT INTO balicall_transcripts (id, meeting_id, room_name, speaker_id, speaker_name, text, timestamp)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (id) DO UPDATE SET speaker_name = EXCLUDED.speaker_name
      WHERE balicall_transcripts.meeting_id = EXCLUDED.meeting_id;
    `;

    for (const t of transcripts) {
      const timestamp = t.timestamp ? new Date(t.timestamp).toISOString() : new Date().toISOString();
      if (t.segments && t.segments.length > 0) {
        for (let idx = 0; idx < t.segments.length; idx++) {
          const seg = t.segments[idx];
          const segId = `${t.id || 'tx'}-seg-${idx}`;
          const speakerLabel = attributedSpeakerName(t.speakerName,seg);
          await client.query(insertQuery, [
            segId,
            meetingId,
            roomName,
            t.speakerId || 'unknown',
            speakerLabel,
            seg.text,
            timestamp,
          ]);
        }
      } else {
        const id = t.id || `tx-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        await client.query(insertQuery, [
          id,
          meetingId,
          roomName,
          t.speakerId || 'unknown',
          t.speakerName || 'Anonymous',
          t.text,
          timestamp,
        ]);
      }
    }
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`[DB] ❌ Failed to save transcripts for ${meetingId}:`, err.message);
    return false;
  } finally {
    client.release();
  }
}

/**
 * Upsert meeting attendees into attendance roster
 */
export async function saveAttendees(meetingId, attendees) {
  const activePool = getPool();
  if (!activePool || !isConnected || !attendees || attendees.length === 0) return [];

  const query = `
    INSERT INTO balicall_attendees (meeting_id, employee_id, employee_name, department, joined_at, left_at)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (meeting_id, employee_id) DO UPDATE SET
      joined_at = EXCLUDED.joined_at,
      left_at = EXCLUDED.left_at,
      department = COALESCE(EXCLUDED.department, balicall_attendees.department);
  `;

  try {
    for (const att of attendees) {
      if (!att.livekitJoinedAt && !att.joinedAt) continue;
      await activePool.query(query, [
        meetingId,
        att.employeeId || att.id,
        att.employeeName || att.name || 'Anonymous',
        att.department || 'General',
        att.livekitJoinedAt || att.joinedAt,
        att.livekitLeftAt || att.leftAt || null,
      ]);
    }
    return true;
  } catch (err) {
    console.error(`[DB] ❌ Failed to save attendees for ${meetingId}:`, err.message);
    return false;
  }
}

/**
 * Retrieve recent saved meeting summaries from PostgreSQL
 */
export async function getMeetingSummaries(limit = 20) {
  const activePool = getPool();
  if (!activePool || !isConnected) return [];

  const query = `
    SELECT 
      s.id,
      s.meeting_id,
      s.room_name,
      s.title,
      s.executive_summary,
      s.key_discussion_points,
      s.decisions,
      s.action_items,
      s.attendance_summary,
      s.provider,
      s.source_evidence,
      (SELECT COUNT(*)::int FROM balicall_transcripts t WHERE t.meeting_id = s.meeting_id) AS transcript_count,
      s.created_at,
      m.created_at as meeting_created_at,
      m.ended_at as meeting_ended_at,
      m.creator_id, m.creator_department,
      m.status as meeting_status
    FROM balicall_summaries s
    LEFT JOIN balicall_meetings m ON s.meeting_id = m.id
    ORDER BY s.created_at DESC
    LIMIT $1;
  `;

  try {
    const res = await activePool.query(query, [limit]);
    if (!res.rows.length) return res.rows;
    const meetingIds = [...new Set(res.rows.map(row => row.meeting_id))];
    const [batches, attendeesRes] = await Promise.all([
      activePool.query('SELECT meeting_id,result FROM balicall_post_meeting_batches WHERE meeting_id = ANY($1::varchar[])', [meetingIds]),
      activePool.query('SELECT meeting_id, employee_id, employee_name, department, joined_at FROM balicall_attendees WHERE meeting_id = ANY($1::varchar[])', [meetingIds]),
    ]);
    const byId = new Map(batches.rows.filter(row => row.result?.status === 'done').map(row => [row.meeting_id, row.result]));
    const attendeesByMeeting = new Map();
    for (const att of attendeesRes.rows) {
      if (!attendeesByMeeting.has(att.meeting_id)) attendeesByMeeting.set(att.meeting_id, []);
      attendeesByMeeting.get(att.meeting_id).push({
        employeeId: att.employee_id,
        joinedAt: att.joined_at,
        employeeName: att.employee_name,
        department: att.department,
      });
    }
    return res.rows.map(row => {
      const enriched = { ...row, attendees: attendeesByMeeting.get(row.meeting_id) || [] };
      return byId.has(row.meeting_id)
        ? batchSummaryRow(byId.get(row.meeting_id).summary, { ...enriched, transcript_count: byId.get(row.meeting_id).transcripts.length })
        : enriched;
    });
  } catch (err) {
    console.error('[DB] ❌ Failed to fetch meeting summaries:', err.message);
    return [];
  }
}

// Check archived recording access without loading summaries or transcripts.
export async function getArchiveAccess(meetingId, employeeId) {
  const activePool = getPool();
  if (!activePool || !isConnected || !employeeId) return null;
  const { rows } = await activePool.query(
    `SELECT m.creator_id, m.creator_department, a.employee_id, a.joined_at
     FROM balicall_meetings m LEFT JOIN balicall_attendees a
       ON a.meeting_id = m.id AND a.employee_id = $2
     WHERE m.id = $1`, [meetingId, employeeId]
  );
  return rows[0] || null;
}

/**
 * Retrieve comprehensive meeting record with summary, transcripts, and attendees
 */
export async function getMeetingDetails(meetingId) {
  const activePool = getPool();
  if (!activePool || !isConnected) return null;

  try {
    const meetingRes = await activePool.query('SELECT * FROM balicall_meetings WHERE id = $1', [meetingId]);
    if (meetingRes.rows.length === 0) return null;

    const summaryRes = await activePool.query('SELECT * FROM balicall_summaries WHERE meeting_id = $1 ORDER BY created_at DESC LIMIT 1', [meetingId]);
    const transcriptsRes = await activePool.query('SELECT * FROM balicall_transcripts WHERE meeting_id = $1 ORDER BY timestamp ASC', [meetingId]);
    const attendeesRes = await activePool.query('SELECT * FROM balicall_attendees WHERE meeting_id = $1 ORDER BY joined_at ASC', [meetingId]);
    const batchRes = await activePool.query('SELECT result FROM balicall_post_meeting_batches WHERE meeting_id = $1', [meetingId]);
    const batch = batchRes.rows[0]?.result;

    return {
      meeting: meetingRes.rows[0],
      summary: batch?.status === 'done' ? batchSummaryRow(batch.summary, summaryRes.rows[0] || {}) : summaryRes.rows[0] || null,
      transcripts: batch?.status === 'done' ? batch.transcripts.map(t => ({ id:t.id, speaker_id:t.speakerId, speaker_name:t.segments?.[0]?.speaker || t.speakerName, text:t.text, timestamp:t.timestamp })) : transcriptsRes.rows,
      ...(batch?.status === 'done' ? { postMeetingBatch: batch, liveTranscripts: transcriptsRes.rows } : {}),
      attendees: attendeesRes.rows,
    };
  } catch (err) {
    console.error(`[DB] ❌ Failed to fetch meeting details for ${meetingId}:`, err.message);
    return null;
  }
}

export async function savePostMeetingBatch(meeting, result) {
  const activePool = getPool();
  if (!activePool || !isConnected) throw new Error('Database batch belum tersedia');
  await saveMeeting(meeting);
  await activePool.query(`INSERT INTO balicall_post_meeting_batches (meeting_id,result) VALUES ($1,$2::jsonb)
    ON CONFLICT (meeting_id) DO UPDATE SET result=EXCLUDED.result,updated_at=NOW()`, [meeting.id, JSON.stringify(result)]);
}

function batchSummaryRow(summary, row) {
  return { ...row, title: summary.title, executive_summary: summary.executiveSummary,
    key_discussion_points: summary.keyDiscussionPoints, decisions: summary.decisions,
    action_items: summary.actionItems, attendance_summary: summary.attendanceSummary,
    source_evidence: summary.sourceEvidence || null,
    provider: summary.provider, created_at: summary.generatedAt, transcript_source: 'qwen-post-meeting' };
}

/**
 * Standard preset list of Bali Tower employees
 */
export const DEFAULT_EMPLOYEE_PRESETS = [
  { employee_id: 'BT-10492', name: 'Rafli Aditya', department: 'NOC & Core Network', position: 'Network Operations Engineer', status: 'active' },
  { employee_id: 'BT-10214', name: 'Budi Santoso', department: 'Field Transmission', position: 'Transmission Field Specialist', status: 'active' },
  { employee_id: 'BT-10883', name: 'Siti Rahma', department: 'Project Management', position: 'Project Coordinator', status: 'active' },
  { employee_id: 'BT-10550', name: 'Agus Pratama', department: 'Fiber Infrastructure', position: 'Fiber Optic Splicing Lead', status: 'active' },
  { employee_id: 'BT-10101', name: 'Eko Prasetyo', department: 'Tower Maintenance', position: 'Site Inspector', status: 'active' },
  { employee_id: 'BT-10332', name: 'Dewi Lestari', department: 'Radio Frequency', position: 'RF Planning & Optimization', status: 'active' },
  { employee_id: 'BT-10771', name: 'Hendra Wijaya', department: 'Power & Electrical', position: 'Power & Genset Technician', status: 'active' },
  { employee_id: 'BT-10999', name: 'Linda Kusuma', department: 'IT Security & NOC', position: 'Security Operations Analyst', status: 'active' },
];

/**
 * Fetch employee details by ID from PostgreSQL
 */
export async function getEmployeeById(employeeId) {
  const activePool = getPool();
  if (!activePool || !isConnected || !employeeId) return null;
  try {
    const res = await activePool.query(
      'SELECT employee_id, name, email, department, position, status FROM balicall_employees WHERE employee_id = $1',
      [employeeId.trim()]
    );
    return res.rows[0] || null;
  } catch (err) {
    console.error(`[DB] ❌ Failed to fetch employee ${employeeId}:`, err.message);
    return null;
  }
}

/**
 * Official Bali Tower Employee ID format: 'BT-' followed by 4 to 6 digits (e.g. BT-10492)
 */
export const EMPLOYEE_ID_REGEX = /^BT-\d{4,6}$/i;

export function isValidEmployeeIdFormat(id) {
  if (!id || typeof id !== 'string') return false;
  return EMPLOYEE_ID_REGEX.test(id.trim());
}

/**
 * Verify whether an employee ID exists and is active in the company database
 */
export async function verifyEmployeeId(employeeId) {
  const cleanId = (employeeId || '').trim();
  if (!cleanId) {
    return { checked: true, valid: false, reason: 'Empty employee ID' };
  }

  // 0. Format Validation Check (Rejects non-ID text such as "ns-12nsunauu")
  if (!isValidEmployeeIdFormat(cleanId)) {
    return {
      checked: true,
      valid: false,
      formatError: true,
      reason: 'Format ID Salah.',
      employee: null,
    };
  }

  // Path 1: Database is connected - check authoritative PostgreSQL balicall_employees table
  const activePool = getPool();
  if (activePool && isConnected) {
    const emp = await getEmployeeById(cleanId);
    if (!emp) {
      return { checked: true, valid: false, reason: 'Employee ID not found in database', employee: null };
    }
    if (emp.status && emp.status.toLowerCase() !== 'active') {
      return { checked: true, valid: false, inactive: true, reason: 'Employee status is inactive', employee: emp };
    }
    return { checked: true, valid: true, employee: emp };
  }

  // Path 2: Standby mode (DB disconnected/offline) - validate against known Bali Tower preset personas
  const match = DEFAULT_EMPLOYEE_PRESETS.find(p => p.employee_id.toUpperCase() === cleanId.toUpperCase());
  if (match) {
    return { checked: false, valid: true, standby: true, employee: match };
  }

  return { checked: false, valid: false, standby: true, reason: 'Employee ID not recognized in standby roster', employee: null };
}

/**
 * Get list of all active registered employees
 */
export async function getAllEmployees() {
  const activePool = getPool();
  if (activePool && isConnected) {
    try {
      const res = await activePool.query(
        'SELECT employee_id, name, email, department, position, status FROM balicall_employees WHERE status = $1 ORDER BY employee_id ASC',
        ['active']
      );
      return res.rows;
    } catch (err) {
      console.error('[DB] ❌ Failed to fetch employees list:', err.message);
    }
  }
  return DEFAULT_EMPLOYEE_PRESETS;
}

/**
 * Create a new scheduled meeting in PostgreSQL or standby store
 */
export async function createSchedule(schedule) {
  const {
    id = `sched-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    roomName,
    roomCode,
    title,
    description = '',
    hostId = '',
    hostName = 'Penyelenggara BaliCall',
    department = 'General',
    scheduledStart,
    scheduledEnd,
  } = schedule;

  const cleanRoomCode = roomCode && /^[A-Za-z0-9]{5}$/.test(String(roomCode).trim())
    ? String(roomCode).trim().toUpperCase()
    : deriveScheduleRoomCode(id, roomName);

  const activePool = getPool();
  if (activePool && isConnected) {
    const query = `
      INSERT INTO balicall_schedules (
        id, room_name, room_code, title, description, host_id, host_name, department,
        scheduled_start, scheduled_end, status, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'scheduled', NOW())
      RETURNING *;
    `;
    try {
      const res = await activePool.query(query, [
        id,
        roomName,
        cleanRoomCode,
        title,
        description,
        hostId,
        hostName,
        department,
        new Date(scheduledStart).toISOString(),
        new Date(scheduledEnd).toISOString(),
      ]);
      const row = res.rows[0];
      return {
        id: row.id,
        roomName: row.room_name,
        roomCode: row.room_code || cleanRoomCode,
        title: row.title,
        description: row.description,
        hostId: row.host_id,
        hostName: row.host_name,
        department: row.department,
        scheduledStart: row.scheduled_start,
        scheduledEnd: row.scheduled_end,
        status: row.status,
        createdAt: row.created_at,
      };
    } catch (err) {
      console.error('[DB] ❌ Failed to insert schedule into PostgreSQL:', err.message);
    }
  }

  // Fallback / Standby in-memory store
  const record = {
    id,
    roomName,
    roomCode: cleanRoomCode,
    title,
    description,
    hostId,
    hostName,
    department,
    scheduledStart: new Date(scheduledStart).toISOString(),
    scheduledEnd: new Date(scheduledEnd).toISOString(),
    status: 'scheduled',
    createdAt: new Date().toISOString(),
  };
  standbySchedules.set(id, record);
  return record;
}

/**
 * Get all upcoming and active scheduled meetings
 */
export async function getUpcomingSchedules() {
  const activePool = getPool();
  if (activePool && isConnected) {
    try {
      const res = await activePool.query(`
        SELECT id, room_name, room_code, title, description, host_id, host_name, department,
               scheduled_start, scheduled_end, status, created_at
        FROM balicall_schedules
        WHERE status NOT IN ('cancelled', 'ended')
          AND scheduled_end >= (NOW() - INTERVAL '2 hours')
        ORDER BY scheduled_start ASC;
      `);
      return res.rows.map(row => ({
        id: row.id,
        roomName: row.room_name,
        roomCode: row.room_code || deriveScheduleRoomCode(row.id, row.room_name),
        title: row.title,
        description: row.description,
        hostId: row.host_id,
        hostName: row.host_name,
        department: row.department,
        scheduledStart: row.scheduled_start,
        scheduledEnd: row.scheduled_end,
        status: row.status,
        createdAt: row.created_at,
      }));
    } catch (err) {
      console.error('[DB] ❌ Failed to fetch schedules from PostgreSQL:', err.message);
    }
  }

  // Standby in-memory store fallback
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  return [...standbySchedules.values()]
    .filter(s => s.status !== 'cancelled' && Date.parse(s.scheduledEnd) >= twoHoursAgo)
    .map(s => ({
      ...s,
      roomCode: s.roomCode || deriveScheduleRoomCode(s.id, s.roomName),
    }))
    .sort((a, b) => Date.parse(a.scheduledStart) - Date.parse(b.scheduledStart));
}

/**
 * Cancel a scheduled meeting
 */
export async function cancelSchedule(id) {
  const activePool = getPool();
  if (activePool && isConnected) {
    try {
      const res = await activePool.query(
        `UPDATE balicall_schedules SET status = 'cancelled' WHERE id = $1 RETURNING *`,
        [id]
      );
      if (res.rows.length > 0) return true;
    } catch (err) {
      console.error(`[DB] ❌ Failed to cancel schedule ${id} in PostgreSQL:`, err.message);
    }
  }

  if (standbySchedules.has(id)) {
    const item = standbySchedules.get(id);
    item.status = 'cancelled';
    return true;
  }
  return false;
}

export async function completeSchedule(id) {
  if (!id) return false;
  const activePool = getPool();
  if (activePool && isConnected) {
    try {
      const res = await activePool.query(
        `UPDATE balicall_schedules SET status = 'ended' WHERE id = $1 AND status != 'cancelled' RETURNING *`,
        [id]
      );
      if (res.rows.length > 0) return true;
    } catch (err) {
      console.error(`[DB] ❌ Failed to complete schedule ${id} in PostgreSQL:`, err.message);
    }
  }

  if (standbySchedules.has(id)) {
    const item = standbySchedules.get(id);
    if (item.status !== 'cancelled') item.status = 'ended';
    return true;
  }
  return false;
}

/**
 * Update/reschedule an existing scheduled meeting
 */
export async function updateSchedule(id, updates = {}) {
  const {
    scheduledStart,
    scheduledEnd,
    title,
    description,
    roomName,
  } = updates;

  const activePool = getPool();
  if (activePool && isConnected) {
    try {
      const query = `
        UPDATE balicall_schedules
        SET scheduled_start = COALESCE($1, scheduled_start),
            scheduled_end = COALESCE($2, scheduled_end),
            title = COALESCE($3, title),
            description = COALESCE($4, description),
            room_name = COALESCE($5, room_name),
            status = 'scheduled'
        WHERE id = $6 AND status != 'cancelled'
        RETURNING *;
      `;
      const res = await activePool.query(query, [
        scheduledStart ? new Date(scheduledStart).toISOString() : null,
        scheduledEnd ? new Date(scheduledEnd).toISOString() : null,
        title || null,
        description !== undefined ? description : null,
        roomName || null,
        id,
      ]);
      if (res.rows.length > 0) {
        const row = res.rows[0];
        return {
          id: row.id,
          roomName: row.room_name,
          roomCode: row.room_code || deriveScheduleRoomCode(row.id, row.room_name),
          title: row.title,
          description: row.description,
          hostId: row.host_id,
          hostName: row.host_name,
          department: row.department,
          scheduledStart: row.scheduled_start,
          scheduledEnd: row.scheduled_end,
          status: row.status,
          createdAt: row.created_at,
        };
      }
    } catch (err) {
      console.error(`[DB] ❌ Failed to update schedule ${id} in PostgreSQL:`, err.message);
    }
  }

  if (standbySchedules.has(id)) {
    const item = standbySchedules.get(id);
    if (item.status === 'cancelled') return null;
    if (scheduledStart) item.scheduledStart = new Date(scheduledStart).toISOString();
    if (scheduledEnd) item.scheduledEnd = new Date(scheduledEnd).toISOString();
    if (title) item.title = title;
    if (description !== undefined) item.description = description;
    if (roomName) item.roomName = roomName;
    if (!item.roomCode) item.roomCode = deriveScheduleRoomCode(item.id, item.roomName);
    item.status = 'scheduled';
    return item;
  }
  return null;
}

export async function saveMeetingFile(file) {
  const activePool = getPool();
  if (!activePool || !isConnected) return null;
  const { rows: [row] } = await activePool.query(
    `INSERT INTO balicall_meeting_files (id, meeting_id, uploader_id, uploader_name, original_filename, mime_type, file_size, storage_path, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, NOW()))
     RETURNING id, meeting_id, uploader_id, uploader_name, original_filename, mime_type, file_size, storage_path, created_at`,
    [
      file.id,
      file.meetingId,
      file.uploaderId || null,
      file.uploaderName,
      file.originalFilename,
      file.mimeType || 'application/octet-stream',
      Number(file.fileSize || 0),
      file.storagePath,
      file.createdAt || null,
    ]
  );
  return row;
}

export async function listMeetingFiles(meetingId) {
  const activePool = getPool();
  if (!activePool || !isConnected) return [];
  const { rows } = await activePool.query(
    `SELECT id, meeting_id, uploader_id, uploader_name, original_filename, mime_type, file_size, created_at
     FROM balicall_meeting_files
     WHERE meeting_id = $1
     ORDER BY created_at ASC`,
    [meetingId]
  );
  return rows.map(row => ({
    id: row.id,
    meetingId: row.meeting_id,
    uploaderId: row.uploader_id,
    uploaderName: row.uploader_name,
    originalFilename: row.original_filename,
    mimeType: row.mime_type || 'application/octet-stream',
    fileSize: Number(row.file_size || 0),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  }));
}

export async function getMeetingFile(meetingId, fileId) {
  const activePool = getPool();
  if (!activePool || !isConnected) return null;
  const { rows: [row] } = await activePool.query(
    `SELECT id, meeting_id, uploader_id, uploader_name, original_filename, mime_type, file_size, storage_path, created_at
     FROM balicall_meeting_files
     WHERE meeting_id = $1 AND id = $2
     LIMIT 1`,
    [meetingId, fileId]
  );
  if (!row) return null;
  return {
    id: row.id,
    meetingId: row.meeting_id,
    uploaderId: row.uploader_id,
    uploaderName: row.uploader_name,
    originalFilename: row.original_filename,
    mimeType: row.mime_type || 'application/octet-stream',
    fileSize: Number(row.file_size || 0),
    storagePath: row.storage_path,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

  export async function saveMeetingRecording(record) {
    const activePool = getPool();
    if (!activePool || !isConnected || !record?.egressId || !record?.meetingId) return null;
    try {
      const { rows: [row] } = await activePool.query(
        `INSERT INTO balicall_meeting_recordings (
          egress_id, meeting_id, room_name, livekit_room, storage_provider,
          bucket, object_key, file_size, duration_seconds, audio_only,
          status, error, started_at, ended_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13::timestamptz, NOW()),$14::timestamptz,NOW())
        ON CONFLICT (egress_id) DO UPDATE SET
          room_name = COALESCE(EXCLUDED.room_name, balicall_meeting_recordings.room_name),
          livekit_room = COALESCE(EXCLUDED.livekit_room, balicall_meeting_recordings.livekit_room),
          storage_provider = COALESCE(EXCLUDED.storage_provider, balicall_meeting_recordings.storage_provider),
          bucket = COALESCE(EXCLUDED.bucket, balicall_meeting_recordings.bucket),
          object_key = COALESCE(EXCLUDED.object_key, balicall_meeting_recordings.object_key),
          file_size = COALESCE(EXCLUDED.file_size, balicall_meeting_recordings.file_size),
          duration_seconds = COALESCE(EXCLUDED.duration_seconds, balicall_meeting_recordings.duration_seconds),
          audio_only = COALESCE(EXCLUDED.audio_only, balicall_meeting_recordings.audio_only),
          status = EXCLUDED.status,
          error = EXCLUDED.error,
          ended_at = COALESCE(EXCLUDED.ended_at, balicall_meeting_recordings.ended_at),
          updated_at = NOW()
        RETURNING *`,
        [
          record.egressId,
          record.meetingId,
          record.roomName || null,
          record.livekitRoom || null,
          record.storageProvider || 'local',
          record.bucket || null,
          record.objectKey || null,
          record.fileSize != null ? Number(record.fileSize) : null,
          record.durationSeconds != null ? Number(record.durationSeconds) : null,
          Boolean(record.audioOnly),
          record.status || 'active',
          record.error || null,
          record.startedAt || null,
          record.endedAt || null,
        ]
      );
      return row || null;
    } catch (err) {
      console.error(`[DB] Failed to save meeting recording ${record.egressId}:`, err.message);
      return null;
    }
  }

  export async function getLatestMeetingRecording(meetingId) {
    const activePool = getPool();
    if (!activePool || !isConnected || !meetingId) return null;
    try {
      const { rows: [row] } = await activePool.query(
        `SELECT * FROM balicall_meeting_recordings
          WHERE meeting_id = $1
          ORDER BY (status = 'completed') DESC, started_at DESC
          LIMIT 1`,
        [meetingId]
      );
      if (!row) return null;
      return {
        egressId: row.egress_id,
        meetingId: row.meeting_id,
        roomName: row.room_name,
        livekitRoom: row.livekit_room,
        storageProvider: row.storage_provider,
        bucket: row.bucket,
        objectKey: row.object_key,
        fileSize: row.file_size !== null ? Number(row.file_size) : null,
        durationSeconds: row.duration_seconds !== null ? Number(row.duration_seconds) : null,
        audioOnly: Boolean(row.audio_only),
        status: row.status,
        error: row.error,
        startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
        endedAt: row.ended_at instanceof Date ? row.ended_at.toISOString() : row.ended_at,
      };
    } catch (err) {
      console.error(`[DB] Failed to load meeting recording ${meetingId}:`, err.message);
      return null;
    }
  }
  export async function listMeetingRecordings(meetingId) {
    const activePool = getPool();
    if (!activePool || !isConnected || !meetingId) return [];
    try {
      const { rows } = await activePool.query(
        `SELECT * FROM balicall_meeting_recordings
          WHERE meeting_id = $1 AND status = 'completed'
          ORDER BY started_at ASC`,
        [meetingId]
      );
      return rows.map(row => ({
        egressId: row.egress_id,
        meetingId: row.meeting_id,
        roomName: row.room_name,
        livekitRoom: row.livekit_room,
        storageProvider: row.storage_provider,
        bucket: row.bucket,
        objectKey: row.object_key,
        fileSize: row.file_size !== null ? Number(row.file_size) : null,
        durationSeconds: row.duration_seconds !== null ? Number(row.duration_seconds) : null,
        audioOnly: Boolean(row.audio_only),
        status: row.status,
        startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
        endedAt: row.ended_at instanceof Date ? row.ended_at.toISOString() : row.ended_at,
      }));
    } catch (err) {
      console.error(`[DB] ❌ Failed to list meeting recordings ${meetingId}:`, err.message);
      return [];
    }
  }

export { pool };

export default {
  pool,
  isDbConnected,
  initDb,
  saveMeeting,
  saveMeetingSummary,
  saveTranscripts,
  saveAttendees,
  getMeetingSummaries,
  getMeetingDetails,
  getEmployeeById,
  verifyEmployeeId,
  getAllEmployees,
  isValidEmployeeIdFormat,
  EMPLOYEE_ID_REGEX,
  DEFAULT_EMPLOYEE_PRESETS,
  createSchedule,
  getUpcomingSchedules,
  cancelSchedule,
  completeSchedule,
  updateSchedule,
  saveMeetingFile,
  listMeetingFiles,
  getMeetingFile,
  saveMeetingRecording,
  getLatestMeetingRecording,
  listMeetingRecordings,
};
