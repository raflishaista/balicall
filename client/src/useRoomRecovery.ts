import { useEffect, useRef, useState } from 'react';
import { ConnectionState, DisconnectReason, RoomEvent, type Room } from 'livekit-client';
import { ApiError, apiRequest, meetingPath } from './api.ts';

const delays = [1000, 2000, 4000, 8000, 15000, 30000, 30000];
const recoverable = new Set<DisconnectReason>([
  DisconnectReason.UNKNOWN_REASON, DisconnectReason.SERVER_SHUTDOWN,
  DisconnectReason.STATE_MISMATCH, DisconnectReason.JOIN_FAILURE,
  DisconnectReason.MIGRATION, DisconnectReason.SIGNAL_CLOSE, DisconnectReason.CONNECTION_TIMEOUT,
]);

interface SessionStatus {
  status: string;
  kicked?: boolean;
  canReconnect?: boolean;
  attendanceFinalization?: { reconnectUntil?: number };
}

// Let LiveKit handle transient reconnects. Only retry once its transport has stopped.
export function useRoomRecovery(room: Room, meetingId: string, token: string, url: string, mediaToken: string) {
  const [message, setMessage] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    let timer: number | undefined;
    let attempts = 0;
    let pending = false;
    let stopped = false;
    let checking: AbortController | undefined;
    function reset() {
      window.clearTimeout(timer);
      checking?.abort();
      checking = undefined;
      attempts = 0;
      pending = false;
      setCanRetry(false);
      setMessage('');
    }
    function schedule() {
      window.clearTimeout(timer);
      if (!pending || stopped || checking) return;
      const online = navigator.onLine;
      setCanRetry(online);
      if (!online) {
        setMessage('Internet terputus. Kami akan mencoba menyambung kembali saat jaringan tersedia.');
      } else if (attempts < delays.length) {
        setMessage('Koneksi terputus. Mencoba menyambung kembali ke rapat ini…');
        timer = window.setTimeout(connect, delays[attempts]);
      } else {
        setMessage('Belum bisa tersambung. Periksa jaringan lalu coba lagi.');
      }
    }
    async function connect() {
      if (stopped || !pending || checking || room.state !== ConnectionState.Disconnected) return;
      window.clearTimeout(timer);
      if (!navigator.onLine) return schedule();
      const controller = new AbortController();
      checking = controller;
      attempts++;
      setCanRetry(false);
      setMessage('Memeriksa sesi rapat…');
      try {
        const session = await apiRequest<SessionStatus>(meetingPath(meetingId, 'transcript'), {
          headers: { Authorization: 'Bearer ' + token }, signal: controller.signal,
        }, 5000);
        if (stopped || controller.signal.aborted || !pending) return;
        if (session.status !== 'active' || session.kicked || session.canReconnect === false ||
            (session.attendanceFinalization && !session.attendanceFinalization.reconnectUntil)) {
          pending = false;
          setMessage('Sesi rapat ini tidak lagi tersedia.');
          return;
        }
        setMessage('Menyambungkan kembali…');
        await room.connect(url, mediaToken);
      } catch (error) {
        if (controller.signal.aborted || stopped) return;
        if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) {
          pending = false;
          setMessage('Sesi tidak tersedia. Periksa akses rapat sebelum bergabung lagi.');
        }
      } finally {
        if (checking === controller) {
          checking = undefined;
          if (room.state !== ConnectionState.Disconnected) reset();
          else schedule();
        }
      }
    }
    function onDisconnect(reason?: DisconnectReason) {
      if (reason !== undefined && !recoverable.has(reason)) {
        reset();
        if (reason === DisconnectReason.DUPLICATE_IDENTITY) setMessage('Akun ini terhubung dari perangkat atau tab lain.');
        return;
      }
      pending = true;
      schedule();
    }
    function online() { if (pending) void connect(); }
    retry.current = online;
    room.on(RoomEvent.Disconnected, onDisconnect);
    room.on(RoomEvent.Connected, reset);
    room.on(RoomEvent.Reconnected, reset);
    window.addEventListener('online', online);
    window.addEventListener('offline', schedule);
    return () => {
      stopped = true;
      checking?.abort();
      window.clearTimeout(timer);
      room.off(RoomEvent.Disconnected, onDisconnect);
      room.off(RoomEvent.Connected, reset);
      room.off(RoomEvent.Reconnected, reset);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', schedule);
    };
  }, [room, meetingId, token, url, mediaToken]);
  return { message, retry: canRetry ? () => retry.current() : undefined };
}
