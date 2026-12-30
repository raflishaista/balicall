const MAX_FAILURES = 5;
const WINDOW_MS = 60_000;
const MAX_BUCKETS = 10_000;

function reject(res, milliseconds) {
  const retryAfterSeconds = Math.max(1, Math.ceil(milliseconds / 1000));
  return res.status(429).set('Retry-After', String(retryAfterSeconds)).set('Cache-Control', 'no-store').json({
    code: 'ROOM_CODE_RATE_LIMITED',
    retryAfterSeconds,
    error: `Terlalu banyak percobaan kode rapat. Coba lagi dalam ${retryAfterSeconds} detik.`,
  });
}

// Shared by guest admission and token issuance within a BaliCall server process.
// Never key on the submitted employee ID, room code, or the guest display name.
export function createRoomCodeLimit(now = Date.now) {
  const buckets = new Map();
  let sweepAt = 0;
  return function limitRoomCode(req, res, next) {
    const at = now();
    if (at >= sweepAt) {
      for (const [key, bucket] of buckets) {
        if (bucket.expiresAt <= at) buckets.delete(key);
      }
      sweepAt = at + WINDOW_MS;
    }
    const user = req.auth?.user;
    const key = user?.employeeId && !user.isGuest ? 'employee:' + user.employeeId : 'guest:' + req.ip;
    let bucket = buckets.get(key);
    if (!bucket || bucket.expiresAt <= at) {
      if (!bucket && buckets.size >= MAX_BUCKETS) return reject(res, sweepAt - at);
      bucket = { failures: [], pending: 0, expiresAt: at + WINDOW_MS };
      buckets.set(key, bucket);
    }
    if (bucket.failures.length >= MAX_FAILURES) return reject(res, bucket.expiresAt - at);
    bucket.failures = bucket.failures.filter(time => time > at - WINDOW_MS);
    // Reserve before asynchronous lookups so a burst cannot exceed the budget.
    if (bucket.failures.length + bucket.pending >= MAX_FAILURES) return reject(res, 1000);
    bucket.pending++;
    bucket.expiresAt = at + WINDOW_MS;
    res.once('close', () => {
      bucket.pending--;
      if (res.statusCode === 404 || !res.writableFinished) {
        const finished = now();
        bucket.failures = bucket.failures.filter(time => time > finished - WINDOW_MS);
        bucket.failures.push(finished);
        bucket.expiresAt = finished + WINDOW_MS;
      } else if (!bucket.pending && !bucket.failures.length && buckets.get(key) === bucket) {
        buckets.delete(key);
      }
    });
    next();
  };
}
