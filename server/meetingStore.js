import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// LiveKit ParticipantInfo.disconnectReason (protocol enum). Do not extend a deliberate exit.
const SIGNAL_CLOSE = 9;
const CONNECTION_TIMEOUT = 14;
const NETWORK_GRACE_MS = 120_000;

const HOST_REFRESH_GRACE_MS = 10_000;

function eligibleHost(person) {
  return person && !person.leftAt && !person.kickedAt && !person.isGuest &&
    !person.guestTokenIssued && !person.employeeId.startsWith('GUEST-');
}

// Only automatic substitutions are reversible. Keep the original host across
// multiple disconnects, and restore a deputy's previous co-host privileges.
function assignHost(meeting, next, temporary) {
  const previous = meeting.participants.get(meeting.hostId);
  const substitution = meeting.hostSubstitution;
  const coHosts = new Set(meeting.coHostIds || []);
  const wasCoHost = coHosts.has(next.employeeId);
  coHosts.delete(next.employeeId);
  coHosts.delete(meeting.hostId);
  if (previous) {
    if (substitution?.wasCoHost && !previous.kickedAt && (temporary || next.employeeId === substitution.hostId)) coHosts.add(previous.employeeId);
    previous.role = coHosts.has(previous.employeeId) ? 'co-host' : 'participant';
  }
  if (temporary) {
    meeting.hostSubstitution = { hostId: substitution?.hostId || meeting.hostId, wasCoHost };
  } else {
    delete meeting.hostSubstitution;
    meeting.recentWebhookHostTransfer = null;
  }
  delete meeting.hostVacant;
  delete meeting.hostDisconnectUntil;
  meeting.coHostIds = [...coHosts];
  meeting.hostId = next.employeeId;
  next.role = 'host';
}

function isStale(person) {
  return person.leftAt || (Date.now() - Date.parse(person.lastSeen) >= 45000 &&
    !(person.reconnectUntil > Date.now()));
}

export class MeetingStore {
  constructor(filename) {
    this.filename = filename;
    this.meetings = new Map();
    if (existsSync(filename)) this.restore(readFileSync(filename, 'utf8'));
  }
  serialize() {
    return JSON.stringify({ version: 1, meetings: [...this.meetings.values()].map(meeting => ({ ...meeting, participants: [...meeting.participants.values()] })) });
  }
  restore(serialized) {
    const data = JSON.parse(serialized);
    if (data.version !== 1 || !Array.isArray(data.meetings)) throw new Error('Unsupported or corrupted meeting data; restore the data file before starting');
    this.meetings = new Map(data.meetings.map(meeting => {
      if (!meeting.id || !Array.isArray(meeting.transcripts) || !Array.isArray(meeting.participants)) throw new Error('Corrupted meeting record');
      return [meeting.id, {
        ...meeting,
        recording: meeting.recording || {
          egressId: null,
          status: 'idle',
          startedAt: null,
          stoppedAt: null,
          filepath: null,
        },
        participants: new Map(
          meeting.participants.map(participant => [participant.employeeId, participant])
        ),
      }];
    }));
  }
  transact(change) {
    const before = this.serialize();
    try {
      const result = change();
      mkdirSync(dirname(this.filename), { recursive: true });
      const serialized = this.serialize();
      const temporary = `${this.filename}.tmp`;
      writeFileSync(temporary, serialized, { mode: 0o600 });
      try {
        renameSync(temporary, this.filename);
      } catch (renameErr) {
        if (renameErr && (renameErr.code === 'EPERM' || renameErr.code === 'EACCES' || renameErr.code === 'EBUSY')) {
          writeFileSync(this.filename, serialized, { mode: 0o600 });
          try { rmSync(temporary, { force: true }); } catch {}
        } else {
          throw renameErr;
        }
      }
      return result;
    } catch (error) {
      this.restore(before);
      throw error;
    }
  }
  generateUniqueRoomCode() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (let attempt = 0; attempt < 100; attempt++) {
      let code = '';
      for (let i = 0; i < 5; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
      }
      const collision = [...this.meetings.values()].some(m => m.status === 'active' && m.roomCode === code);
      if (!collision) return code;
    }
    return Math.random().toString(36).substring(2, 7).toUpperCase();
  }
  ensureScheduledRoom({ roomName, roomCode, hostId = '', creatorDepartment = '', scheduleId = null, scheduledStart = null, scheduledEnd = null }) {
    return this.transact(() => {
      const cleanRoomName = String(roomName || '').trim();
      const cleanCode = roomCode && /^[A-Za-z0-9]{5}$/.test(String(roomCode).trim())
        ? String(roomCode).trim().toUpperCase()
        : this.generateUniqueRoomCode();
      let meeting = [...this.meetings.values()].find(value => {
        if (value.status !== 'active' || value.attendanceFinalization) return false;
        if (scheduleId && value.scheduleId === scheduleId) return true;
        if (value.roomCode && value.roomCode.toUpperCase() === cleanCode) return true;
        if (cleanRoomName && value.roomName === cleanRoomName) return true;
        return false;
      });
      if (meeting && meeting.participants.size > 0 && [...meeting.participants.values()].every(isStale)) {
        meeting.status = 'ended';
        meeting.endedAt = new Date().toISOString();
        meeting = undefined;
      }
      if (!meeting) {
        const id = randomUUID();
        meeting = {
          id,
          roomName: cleanRoomName || cleanCode,
          roomCode: cleanCode,
          scheduleId,
          scheduledStart,
          scheduledEnd,
          livekitRoom: `meeting-${id}`,
          status: 'active',
          createdAt: new Date().toISOString(),
          endedAt: null,
          hostId: hostId || '',
          // Archive ownership belongs to the organizer, even if a guest joins first.
          creatorId: hostId || null,
          creatorDepartment: hostId ? creatorDepartment.trim() || null : null,
          coHostIds: [],
          participants: new Map(),
          transcripts: [],
          emptyAudioRequests: [],
          summary: null,
          recording: {
            egressId: null,
            status: 'idle',
            startedAt: null,
            stoppedAt: null,
            filepath: null,
          },
        };
        this.meetings.set(id, meeting);
      } else {
        if (!meeting.roomCode) meeting.roomCode = cleanCode;
        if (cleanRoomName && meeting.roomName !== cleanRoomName) meeting.roomName = cleanRoomName;
        if (hostId && !meeting.hostId) meeting.hostId = hostId;
        if (scheduleId) meeting.scheduleId = scheduleId;
        if (scheduledStart) meeting.scheduledStart = scheduledStart;
        if (scheduledEnd) meeting.scheduledEnd = scheduledEnd;
      }
      return meeting;
    });
  }
  join(roomName, participant, { requireExisting = participant.intent === 'join' } = {}) {
    return this.transact(() => {
      const roomCode = participant.roomCode ? String(participant.roomCode).trim().toUpperCase() : null;
      const allowNameLookup = participant.intent !== 'create' && !roomCode;
      let meeting = [...this.meetings.values()].find(value => {
        if (value.status !== 'active' || value.attendanceFinalization) return false;
        if (roomCode && value.roomCode && value.roomCode.toUpperCase() === roomCode) return true;
        if (allowNameLookup && value.roomName === roomName) return true;
        if (participant.intent !== 'create' && value.roomCode && value.roomCode.toUpperCase() === String(roomName).trim().toUpperCase()) return true;
        return false;
      });
      if (meeting && meeting.participants.size > 0 && [...meeting.participants.values()].every(isStale)) {
        meeting.status = 'ended';
        meeting.endedAt = new Date().toISOString();
        meeting = undefined;
      }
      if (!meeting) {
        if (requireExisting) {
          const error = new Error('Ruang rapat belum tersedia. Periksa nama ruang atau minta penyelenggara memulai rapat.');
          error.status = 404;
          throw error;
        }
        const id = randomUUID();
        const code = roomCode && /^[A-Za-z0-9]{5}$/.test(roomCode) ? roomCode : this.generateUniqueRoomCode();

        meeting = {
          id,
          roomName,
          roomCode: code,
          livekitRoom: `meeting-${id}`,
          status: 'active',
          createdAt: new Date().toISOString(),
          endedAt: null,

          // Host utama tidak berubah ketika peserta reconnect.
          hostId: participant.hostId || participant.employeeId,
          creatorId: participant.hostId || participant.employeeId,
          creatorDepartment: (!participant.hostId || participant.hostId === participant.employeeId)
            ? participant.department?.trim() || null : null,
          coHostIds: [],
          waitingRoom: Boolean(participant.waitingRoom),
          waitingUsers: [],
          admittedIds: [],
          screenSharePolicy: 'all',
          chatDisabled: false,
          breakout: null,
          poll: null,
          pollHistory: [],

          participants: new Map(),
          transcripts: [],
          emptyAudioRequests: [],
          summary: null,
          recording: {
            egressId: null,
            status: 'idle',
            startedAt: null,
            stoppedAt: null,
            filepath: null,
          },
        };

        this.meetings.set(id, meeting);
      }
      if (!meeting.roomCode) {
        meeting.roomCode = this.generateUniqueRoomCode();
      }
      if (!meeting.hostId) {
        meeting.hostId = participant.hostId || participant.employeeId;
      }
      if (meeting.creatorId === participant.employeeId && !meeting.creatorDepartment) {
        meeting.creatorDepartment = participant.department?.trim() || null;
      }
      const previous = meeting.participants.get(participant.employeeId);
      meeting.participants.set(participant.employeeId, {
        ...previous,
        ...participant,

        // Role ditentukan oleh data meeting, bukan input peserta.
        role: participant.employeeId === meeting.hostId
          ? 'host'
          : (meeting.coHostIds || []).includes(participant.employeeId)
            ? 'co-host'
            : 'participant',

        joinedAt: previous?.joinedAt || null,
        lastSeen: new Date().toISOString(),
        connected: false,
        leftAt: null,
      });
      this.handleHostJoin(meeting, meeting.participants.get(participant.employeeId));
      return meeting;
    });
    
  }
  get(id) {
    return this.meetings.get(id) || (typeof id === 'string' && id.startsWith('meeting-') ? this.meetings.get(id.replace(/^meeting-/, '')) : undefined);
  }

  setModeratorMute(meetingId, targetId, muted) {
    return this.transact(() => {
      const meeting = this.get(meetingId);
      if (!meeting) {
        const error = new Error('Meeting tidak ditemukan.');
        error.status = 404;
        throw error;
      }

      const target = meeting.participants.get(targetId);
      if (!target || target.leftAt) {
        const error = new Error('Peserta tidak ditemukan atau sudah meninggalkan meeting.');
        error.status = 404;
        throw error;
      }

      target.moderatorMuted = muted;
      target.speakRequestAt = null;

      return target;
    });
  }

  requestToSpeak(meetingId, targetId) {
    return this.transact(() => {
      const meeting = this.get(meetingId);
      if (!meeting || meeting.status !== 'active') {
        const error = new Error('Meeting tidak aktif.');
        error.status = 409;
        throw error;
      }

      const target = meeting.participants.get(targetId);
      if (!target || target.leftAt) {
        const error = new Error('Peserta tidak ditemukan atau sudah meninggalkan meeting.');
        error.status = 404;
        throw error;
      }

      if (!target.moderatorMuted) {
        const error = new Error('Mikrofon peserta tidak sedang dibatasi moderator.');
        error.status = 409;
        throw error;
      }

      target.speakRequestAt = new Date().toISOString();
      return target;
    });
  }
  transferHost(id, actorId, targetId) {
    return this.transact(() => {
      const meeting = this.get(id);
      const fail = (message, status) => { const error = new Error(message); error.status = status; throw error; };
      if (!meeting) fail('Meeting tidak ditemukan.', 404);
      if (meeting.status !== 'active') fail('Meeting sudah berakhir.', 409);
      const actor = meeting.participants.get(actorId);
      if (meeting.hostId !== actorId || !actor || actor.leftAt) fail('Hanya host aktif yang dapat memindahkan host.', 403);
      const target = meeting.participants.get(targetId);
      if (!target || target.leftAt) fail('Peserta tidak ditemukan atau sudah keluar.', 404);
      if (targetId === actorId) fail('Peserta sudah menjadi host.', 400);
      if (!eligibleHost(target) || target.livekitLeftAt) fail('Host harus akun karyawan aktif.', 403);
      assignHost(meeting, target, false);
      return { employeeId: targetId, role: 'host', hostId: targetId, coHostIds: [...meeting.coHostIds] };
    });
  }
  setCoHost(id, actorId, targetId, makeCoHost) {
    return this.transact(() => {
      const meeting = this.get(id);

      if (!meeting) {
        const error = new Error('Meeting tidak ditemukan.');
        error.status = 404;
        throw error;
      }

      if (meeting.status !== 'active') {
        const error = new Error('Meeting sudah berakhir.');
        error.status = 409;
        throw error;
      }

      // Hanya host utama yang boleh mengelola co-host.
      if (actorId !== meeting.hostId) {
        const error = new Error('Hanya host utama yang dapat mengelola co-host.');
        error.status = 403;
        throw error;
      }

      const target = meeting.participants.get(targetId);

      if (!target || target.leftAt) {
        const error = new Error('Peserta tidak ditemukan atau sudah meninggalkan meeting.');
        error.status = 404;
        throw error;
      }

      // Host utama tidak boleh diturunkan menjadi co-host atau peserta.
      if (targetId === meeting.hostId) {
        const error = new Error('Host utama tidak dapat diubah perannya.');
        error.status = 400;
        throw error;
      }

      meeting.coHostIds ||= [];

      if (makeCoHost) {
        if (!eligibleHost(target)) {
          const error = new Error('Co-host harus akun karyawan aktif.');
          error.status = 403;
          throw error;
        }
        // Tambahkan co-host tanpa menduplikasi ID.
        if (!meeting.coHostIds.includes(targetId)) {
          meeting.coHostIds.push(targetId);
        }
      } else {
        // Hapus status co-host.
        meeting.coHostIds = meeting.coHostIds.filter(
          employeeId => employeeId !== targetId
        );
      }

      target.role = makeCoHost ? 'co-host' : 'participant';

      return {
        employeeId: targetId,
        role: target.role,
        coHostIds: [...meeting.coHostIds],
      };
    });
  }
  applyLivekitEvent(event, graceMs) {
    const meeting = [...this.meetings.values()].find(value => value.livekitRoom === event.room?.name);
    if (!meeting) return { ignored: 'unknown-room' };
    const eventMs = Number(event.createdAt) * 1000;
    if (!event.id || !event.room?.sid || !Number.isSafeInteger(eventMs) || eventMs <= 0 || eventMs > Date.now() + 300000) return { ignored: 'invalid-event' };
    if ((meeting.webhookReceipts || []).includes(event.id)) return { meetingId: meeting.id, duplicate: true };
    const participant = meeting.participants.get(event.participant?.identity);
    const pending = meeting.attendanceFinalization;
    // Only a new, signed join by an existing attendee can cancel a network timeout.
    const resumed = event.event === 'participant_joined' && meeting.status === 'active' &&
      pending?.status === 'pending' && pending.reconnectUntil > Date.now() &&
      eventMs >= Date.parse(pending.roomFinishedAt) && !meeting.closingForUploads &&
      participant?.reconnectUntil > Date.now() && !participant.leftAt && !participant.kickedAt &&
      eventMs >= participant.livekitEventMs && !participant.livekitDepartedSids?.includes(event.participant.sid);
    if (meeting.livekitRoomSid && meeting.livekitRoomSid !== event.room.sid && !resumed) return { ignored: 'old-room-instance' };
    const isParticipant = ['participant_joined', 'participant_left'].includes(event.event);
    if (isParticipant && (!participant || !event.participant?.sid)) return { ignored: 'unknown-participant' };
    if (!isParticipant && !['room_started', 'room_finished'].includes(event.event)) return { ignored: 'unhandled-event' };
    return this.transact(() => {
      if (resumed) {
        meeting.livekitRoomSid = event.room.sid;
        delete meeting.attendanceFinalization;
      }
      meeting.livekitRoomSid ||= event.room.sid;
      meeting.webhookReceipts ||= [];
      meeting.webhookReceipts.push(event.id);
      meeting.webhookReceipts = meeting.webhookReceipts.slice(-1000);
      const at = new Date(eventMs).toISOString();
      if (event.event === 'room_finished') {
        if (eventMs < (meeting.livekitLatestJoinMs || 0) || meeting.attendanceFinalization) return { meetingId: meeting.id, ignored: 'stale-room-finish' };
        const final = { status: 'pending', roomFinishedAt: at, runAt: new Date(Date.now() + graceMs).toISOString(), error: null };
        const deadline = Math.max(0, ...[...meeting.participants.values()]
          .filter(person => !person.leftAt && !person.kickedAt)
          .map(person => person.reconnectUntil || 0));
        if (meeting.status === 'active' && deadline > Date.now()) {
          final.reconnectUntil = deadline;
          final.runAt = new Date(Math.max(deadline, Date.parse(final.runAt))).toISOString();
        }
        meeting.attendanceFinalization = final;
        return { meetingId: meeting.id, finalize: true };
      }
      if (isParticipant && !meeting.attendanceFinalization) {
        const sid = event.participant.sid;
        const latest = participant.livekitEventMs || 0;
        if (event.event === 'participant_joined') {
          // A delayed join may fill the first attendance time, but must not undo a later leave.
          participant.livekitJoinedAt = !participant.livekitJoinedAt || at < participant.livekitJoinedAt ? at : participant.livekitJoinedAt;
          if (!participant.joinedAt) { participant.joinedAt = at; meeting.summary = null; }
          if (eventMs < latest || (participant.livekitDepartedSids || []).includes(sid)) return { meetingId: meeting.id, ignored: 'stale-participant-event' };
          participant.livekitParticipantSid = sid;
          participant.livekitLeftAt = null;
          delete participant.reconnectUntil;
          participant.livekitEventMs = eventMs;
          participant.connected = !participant.leftAt;
          participant.lastSeen = at;
          meeting.livekitLatestJoinMs = Math.max(meeting.livekitLatestJoinMs || 0, eventMs);
          this.handleHostJoin(meeting, participant);
          if (meeting.recentWebhookHostTransfer?.previousHostId === participant.employeeId) {
            meeting.recentWebhookHostTransfer = null;
          }
        } else {
          if (eventMs < latest || (participant.livekitParticipantSid && participant.livekitParticipantSid !== sid)) return { meetingId: meeting.id, ignored: 'stale-participant-event' };
          participant.livekitParticipantSid = sid;
          participant.livekitEventMs = eventMs;
          participant.livekitLeftAt = at;
          if ([SIGNAL_CLOSE, CONNECTION_TIMEOUT].includes(event.participant.disconnectReason)) {
            participant.reconnectUntil = Math.min(Date.now(), eventMs) + NETWORK_GRACE_MS;
          } else {
            delete participant.reconnectUntil;
          }
          participant.livekitDepartedSids = [...new Set([...(participant.livekitDepartedSids || []), sid])].slice(-32);
          participant.connected = false;
          participant.lastSeen = at;
          // leftAt is the API authorization boundary; do not reject queued STT just because media disconnected.
          if (!participant.leftAt && participant.employeeId === meeting.hostId && meeting.status === 'active') {
            meeting.recentWebhookHostTransfer = {
              previousHostId: participant.employeeId,
              at: Date.now(),
            };
            // A browser reload also produces participant_left. Explicit API exits bypass this delay.
            meeting.hostDisconnectUntil ??= Date.now() + HOST_REFRESH_GRACE_MS;
          }
        }
      }
      return resumed ? { meetingId: meeting.id, resumed: true } : { meetingId: meeting.id };
    });
  }
  finalizeAttendance(id) {
    return this.transact(() => {
      const meeting = this.get(id);
      const at = meeting.attendanceFinalization.roomFinishedAt;
      for (const participant of meeting.participants.values()) {
        if (participant.joinedAt) {
          participant.livekitLeftAt ||= at;
          participant.leftAt ||= participant.livekitLeftAt;
        }
        participant.connected = false;
      }
      meeting.status = 'ended';
      meeting.endedAt ||= at;
      if (meeting.createdAt && meeting.endedAt) {
        const elapsed = Math.round((Date.parse(meeting.endedAt) - Date.parse(meeting.createdAt)) / 1000);
        if (Number.isFinite(elapsed) && elapsed >= 0) meeting.durationSeconds = elapsed;
      }
      meeting.attendanceFinalization.status = meeting.transcripts.length ? 'processing' : 'skipped';
      return meeting;
    });
  }
  findEntry(meeting, speakerId, requestId) {
    return requestId ? meeting.transcripts.find(entry => entry.speakerId === speakerId && entry.requestId === requestId) : undefined;
  }
  hasEmptyAudioRequest(id, speakerId, requestId) {
    return (this.get(id).emptyAudioRequests || []).some(receipt => receipt.speakerId === speakerId && receipt.requestId === requestId);
  }
  saveEmptyAudioRequest(id, speakerId, requestId) {
    this.transact(() => {
      const meeting = this.get(id);
      meeting.emptyAudioRequests ||= [];
      meeting.emptyAudioRequests.push({ speakerId, requestId });
    });
  }
  append(id, speakerId, text, requestId, segments, sttModel) {
    const existing = this.findEntry(this.get(id), speakerId, requestId);
    if (existing) return existing;
    return this.transact(() => {
      const meeting = this.get(id);
      const speaker = meeting.participants.get(speakerId);
      const entry = { id: randomUUID(), requestId, speakerId, speakerName: speaker.employeeName, text: text.trim(), timestamp: new Date().toISOString() };
      if (segments) entry.segments = structuredClone(segments);
      if (sttModel) entry.sttModel = sttModel;
      meeting.transcripts.push(entry);
      meeting.summary = null;
      speaker.lastSeen = entry.timestamp;
      return entry;
    });
  }
  presence(id, speakerId, connected) {
    return this.transact(() => {
      const meeting = this.get(id);
      const participant = meeting.participants.get(speakerId);
      participant.connected = connected && !participant.livekitLeftAt;
      participant.lastSeen = new Date().toISOString();
      if (connected) participant.joinedAt ||= participant.lastSeen;
      return participant;
    });
  }
  handleHostJoin(meeting, person) {
    if (meeting.status !== 'active' || !eligibleHost(person)) return;
    if (person.employeeId === meeting.hostId) {
      delete meeting.hostVacant;
      delete meeting.hostDisconnectUntil;
    } else if (person.employeeId === meeting.hostSubstitution?.hostId) {
      assignHost(meeting, person, false);
    } else if (meeting.hostVacant) {
      // An employee can arrive after a period with only guests in the room.
      this.electSuccessorHost(meeting, meeting.hostId);
    }
  }
  settleHostDisconnect(id, now = Date.now()) {
    const meeting = this.get(id);
    if (meeting?.status !== 'active' || meeting.attendanceFinalization ||
        !meeting.hostDisconnectUntil || now < meeting.hostDisconnectUntil) return;
    this.transact(() => {
      delete meeting.hostDisconnectUntil;
      const host = meeting.participants.get(meeting.hostId);
      if (host?.livekitLeftAt) this.electSuccessorHost(meeting, meeting.hostId);
    });
  }
  electSuccessorHost(meeting, departingHostId) {
    if (meeting.status !== 'active') return null;
    const now = Date.now();
    const pool = [...meeting.participants.values()].filter(p =>
      p.employeeId !== departingHostId && eligibleHost(p) && !p.livekitLeftAt &&
      (p.connected || now - Date.parse(p.lastSeen || 0) < 45000)
    );
    if (!pool.length) {
      meeting.hostVacant = true;
      return null;
    }

    // Prioritaskan co-host aktif terlebih dahulu jika ada
    const coHosts = pool.filter(p =>
      p.role === 'co-host' || (meeting.coHostIds || []).includes(p.employeeId)
    );

    // Jika ada co-host, pilih di antara co-host; jika tidak, pilih peserta paling awal di pool
    const candidates = coHosts.length ? coHosts : pool;

    candidates.sort((a, b) => {
      const timeA = Date.parse(a.joinedAt || a.lastSeen || 0);
      const timeB = Date.parse(b.joinedAt || b.lastSeen || 0);
      if (timeA !== timeB) return timeA - timeB;
      return a.employeeId.localeCompare(b.employeeId);
    });

    const successor = candidates[0];
    assignHost(meeting, successor, true);
    return successor;
  }
  leave(id, speakerId, endMeeting = false) {
    return this.transact(() => {
      const meeting = this.get(id);
      const participant = meeting.participants.get(speakerId);
      participant.connected = false;
      participant.leftAt = new Date().toISOString();
      participant.lastSeen = participant.leftAt;
      // Pending/reconnecting participants keep their session for a short grace period.
      const recentTransfer = meeting.recentWebhookHostTransfer;
      const wasHostBeforeWebhookDisconnect = Boolean(
        recentTransfer &&
        recentTransfer.previousHostId === speakerId &&
        Date.now() - recentTransfer.at < 60000
      );
      const isManager =
        speakerId === meeting.hostId ||
        (meeting.coHostIds || []).includes(speakerId) ||
        (Boolean(endMeeting) && wasHostBeforeWebhookDisconnect);
      if (endMeeting && isManager) {
        const endedAt = participant?.leftAt || new Date().toISOString();
        meeting.status = 'ended';
        meeting.endedAt = endedAt;
        if (meeting.createdAt) {
          const elapsed = Math.round((Date.parse(endedAt) - Date.parse(meeting.createdAt)) / 1000);
          if (Number.isFinite(elapsed) && elapsed >= 0) meeting.durationSeconds = elapsed;
        }
        meeting.breakout = null;
        meeting.recentWebhookHostTransfer = null;
        for (const person of meeting.participants.values()) {
          person.connected = false;
          if (!person.leftAt) person.leftAt = endedAt;
          person.lastSeen = endedAt;
        }
        return meeting;
      }
      const remaining = [...meeting.participants.values()].some(value => !value.leftAt && Date.now() - Date.parse(value.lastSeen) < 45000);
      if (!remaining) {
        meeting.status = 'ended';
        meeting.endedAt = participant?.leftAt || new Date().toISOString();
        if (meeting.createdAt && meeting.endedAt) {
          const elapsed = Math.round((Date.parse(meeting.endedAt) - Date.parse(meeting.createdAt)) / 1000);
          if (Number.isFinite(elapsed) && elapsed >= 0) meeting.durationSeconds = elapsed;
        }
      } else if (speakerId === meeting.hostId && meeting.status === 'active') {
        delete meeting.hostDisconnectUntil;
        this.electSuccessorHost(meeting, speakerId);
      }
      return meeting;
    });
  }
}
