import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest } from './api.ts';
import type { ScheduledMeeting } from './ScheduleView';

export function scheduleWindow(schedules: ScheduledMeeting[], now: number) {
  const upcoming: ScheduledMeeting[] = [];
  const expiredCodes = new Set<string>();
  let nextEnd = Infinity;
  for (const item of schedules) {
    if (item.status === 'cancelled') continue;
    const end = Date.parse(item.scheduledEnd);
    if (!Number.isFinite(end)) continue;
    if (end <= now) {
      if (item.roomCode) expiredCodes.add(item.roomCode.trim().toUpperCase());
    } else {
      upcoming.push(item);
      nextEnd = Math.min(nextEnd, end);
    }
  }
  // A rescheduled meeting may reuse the original code.
  for (const item of upcoming) {
    if (item.roomCode) expiredCodes.delete(item.roomCode.trim().toUpperCase());
  }
  return { upcoming, expiredCodes, nextEnd };
}

// Without server events, refresh only the schedule feed, never media/transcripts.
export function useScheduleFeed(enabled = true) {
  const [schedules, setSchedules] = useState<ScheduledMeeting[]>([]);
  const [available, setAvailable] = useState(false);
  const [error, setError] = useState(false);
  const lifecycle = useRef({ controller: null as AbortController | null, generation: 0 });
  const refresh = useCallback(() => {
    if (!enabled) return Promise.resolve();
    const state = lifecycle.current;
    state.controller?.abort();
    const abort = new AbortController();
    state.controller = abort;
    const current = ++state.generation;
    return apiRequest<{ schedules: ScheduledMeeting[] }>('/schedules', { signal: abort.signal }, 10000).then(data => {
      if (!Array.isArray(data.schedules)) throw new Error('Invalid schedule feed');
      if (!abort.signal.aborted && current === state.generation) {
        setSchedules(data.schedules); setAvailable(true); setError(false);
      }
    }).catch(() => {
      if (!abort.signal.aborted && current === state.generation) { setAvailable(false); setError(true); }
    });
  }, [enabled]);
  const update = useCallback((apply: (previous: ScheduledMeeting[]) => ScheduledMeeting[]) => {
    ++lifecycle.current.generation;
    lifecycle.current.controller?.abort();
    setSchedules(apply);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const state = lifecycle.current;
    const refreshVisible = () => { if (document.visibilityState !== 'hidden') void refresh(); };
    void refresh();
    const timer = setInterval(refreshVisible, 30000);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      ++state.generation; state.controller?.abort(); clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [refresh, enabled]);
  const [tick, setTick] = useState(0);
  const { upcoming, expiredCodes, nextEnd } = useMemo(
    () => scheduleWindow(schedules, Date.now()), [schedules, tick]
  );
  useEffect(() => {
    if (!enabled || !Number.isFinite(nextEnd)) return;
    const delay = Math.min(2147483647, Math.max(0, nextEnd - Date.now()));
    const timer = setTimeout(() => setTick(value => value + 1), delay);
    return () => clearTimeout(timer);
  }, [enabled, nextEnd, tick]);
  return { schedules, upcoming, expiredCodes, update, available, error, refresh };
}
