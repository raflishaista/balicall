import { useEffect, useState } from 'react';
import { ApiError } from './api';

export function useRoomCodeCooldown(account?: string) {
  const key = 'balicall:room-code-retry:' + (account || 'guest');
  const [until, setUntil] = useState(() => {
    try {
      const saved = Number(sessionStorage.getItem(key));
      return saved > Date.now() && saved <= Date.now() + 60_000 ? saved : 0;
    } catch { return 0; }
  });
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!until) return;
    const timer = window.setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= until) {
        setUntil(0);
        try { sessionStorage.removeItem(key); } catch { /* Storage is optional. */ }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [until, key]);

  function handleLimit(error: unknown) {
    if (!(error instanceof ApiError) || error.status !== 429 || error.code !== 'ROOM_CODE_RATE_LIMITED') return false;
    const seconds = Number((error.data as { retryAfterSeconds?: number })?.retryAfterSeconds);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) return false;
    const time = Date.now();
    const deadline = time + seconds * 1000;
    setNow(time);
    setUntil(deadline);
    try { sessionStorage.setItem(key, String(deadline)); } catch { /* The server still enforces the limit. */ }
    return true;
  }

  const remaining = Math.ceil((until - now) / 1000);
  return {
    message: remaining > 0 ? `Terlalu banyak percobaan kode rapat. Coba lagi dalam ${remaining} detik.` : '',
    handleLimit,
  };
}
