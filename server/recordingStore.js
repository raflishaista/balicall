import { getPool, isDbConnected } from './db.js';

function db() {
  const pool = getPool();
  if (!pool || !isDbConnected()) {
    const error = new Error('Database belum tersedia. Fitur upload rekaman memerlukan PostgreSQL.');
    error.status = 503;
    throw error;
  }
  return pool;
}

export const toApi = (row, { detail = false } = {}) => ({
  id: row.id,
  title: row.title,
  originalFilename: row.original_filename,
  fileSize: row.file_size === null ? null : Number(row.file_size),
  language: row.language,
  llmModel: row.llm_model ?? null,
  sttModel: row.stt_model ?? null,
  status: row.status,
  stage: row.stage,
  error: row.error,
  durationSeconds: row.duration_seconds,
  provider: row.provider,
  ownerId: row.owner_id,
  ownerName: row.owner_name,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
  hasSummary: row.has_summary ?? Boolean(row.summary),
  hasMedia: Boolean(row.file_path),
  diarizer: row.diarizer ?? null,
  ...(detail ? { transcript: row.transcript, summary: row.summary, transcriptionProgress: row.transcription_progress ?? null } : {}),
});

const COLUMNS = {
  status: 'status', stage: 'stage', error: 'error', workerJobId: 'worker_job_id',
  durationSeconds: 'duration_seconds', transcript: 'transcript', summary: 'summary',
  provider: 'provider', filePath: 'file_path', completedAt: 'completed_at', llmModel: 'llm_model',
  transcriptionProgress: 'transcription_progress',
};

export async function createUpload(u) {
  const res = await db().query(
    `INSERT INTO balicall_recording_uploads
       (id, owner_id, owner_name, title, original_filename, file_path, file_size, language, llm_model, stt_model, diarizer, status, stage)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'queued','queued') RETURNING *`,
    [u.id, u.ownerId, u.ownerName, u.title, u.originalFilename, u.filePath, u.fileSize, u.language, u.llmModel, u.sttModel, u.diarizer],
  );
  return toApi(res.rows[0]);
}

// Raw row (includes file_path). Never send this directly to the client; use toApi().
export async function getUploadRow(id) {
  const res = await db().query('SELECT * FROM balicall_recording_uploads WHERE id = $1', [id]);
  return res.rows[0] || null;
}

export async function listUploads(ownerId, limit = 50) {
  const res = await db().query(
    `SELECT id, owner_id, owner_name, title, original_filename, file_size, language, llm_model, stt_model, status, stage,diarizer,
            error, duration_seconds, provider, created_at, updated_at, completed_at,
            (summary IS NOT NULL) AS has_summary
       FROM balicall_recording_uploads
      WHERE ($1::text IS NULL OR owner_id = $1)
      ORDER BY created_at DESC
      LIMIT $2`,
    [ownerId, limit],
  );
  return res.rows.map(row => toApi(row));
}

export async function updateUpload(id, fields, expectedStatuses = null) {
  const sets = [];
  const values = [id];
  for (const [key, value] of Object.entries(fields)) {
    const column = COLUMNS[key]; // whitelist: only known column names reach the SQL text
    if (!column) continue;
    values.push(['transcript', 'summary', 'transcriptionProgress'].includes(key) && value !== null ? JSON.stringify(value) : value);
    sets.push(`${column} = $${values.length}`);
  }
  if (!sets.length) return null;
  sets.push('updated_at = NOW()');
  values.push(expectedStatuses);
  const res = await db().query(
    `UPDATE balicall_recording_uploads SET ${sets.join(', ')}
      WHERE id = $1 AND ($${values.length}::text[] IS NULL OR status = ANY($${values.length}::text[])) RETURNING *`, values);
  return res.rows[0] ? toApi(res.rows[0], { detail: true }) : null;
}

export async function deleteUpload(id, { ownerId = null, actorId = null, stageMediaRemoval }) {
  const client = await db().connect();
  let stagedMedia;
  try {
    await client.query('BEGIN');
    const params = [id, ownerId];
    const { rows: [row] } = await client.query(
      `SELECT file_path, status FROM balicall_recording_uploads
        WHERE id = $1 AND ($2::text IS NULL OR owner_id = $2) FOR UPDATE`, params);
    if (!row || !['done', 'failed'].includes(row.status)) {
      await client.query('ROLLBACK');
      return row
        ? { ok: false, status: 409, error: 'Tunggu hingga pemrosesan selesai sebelum menghapus.' }
        : { ok: false, status: 404, error: 'Rekaman tidak ditemukan.' };
    }
    await client.query('DELETE FROM balicall_recording_uploads WHERE id = $1', [id]);
    if (actorId || ownerId) {
      await client.query(
        `INSERT INTO balicall_admin_audit (actor_id, target_id, action, result, previous_value)
         VALUES ($1, $2, $3, 'succeeded', $4)`,
        [actorId || ownerId, id, actorId ? 'recording.delete' : 'recording.owner.delete', row.status]);
    }
    stagedMedia = await stageMediaRemoval(row.file_path);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    await stagedMedia?.restore().catch(restoreError => {
      console.error('[RECORDING] Failed to restore upload media:', id, restoreError.code);
    });
    throw error;
  } finally {
    client.release();
  }
  let mediaCleanupPending = false;
  await stagedMedia?.remove().catch(error => {
    mediaCleanupPending = true;
    console.error('[RECORDING] Failed to remove staged upload media:', id, error.code);
  });
  return { ok: true, mediaCleanupPending };
}

// Jobs run inside this Node process, so anything still queued/processing at startup was interrupted.
export async function failInterrupted() {
  const result = await db().query(
    `UPDATE balicall_recording_uploads
        SET status = 'failed', updated_at = NOW(),
            error = CASE WHEN transcript IS NOT NULL
                         THEN 'Server dimulai ulang sebelum ringkasan selesai. Coba ringkas ulang.'
                         ELSE 'Server dimulai ulang saat rekaman diproses.' END
      WHERE status IN ('queued', 'processing') RETURNING id, owner_id, title, status, updated_at`);
  return result.rows.map(row => ({ id: row.id, ownerId: row.owner_id, title: row.title,
    status: row.status, updatedAt: row.updated_at }));
}
