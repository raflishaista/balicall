import { useState, useMemo } from 'react';
import { apiRequest } from './api.ts';
import { MeetingDepartmentOptions } from './Workspace';
import {
  Calendar,
  CalendarClock,
  Clock,
  Plus,
  ChevronLeft,
  Check,
  Copy,
  Trash2,
  AlertCircle,
  Users,
  Video,
  Info,
  Sparkles,
  X,
} from 'lucide-react';

import {
  findRoomConflict,
  slugify,
  DURATION_PRESETS,
  formatDateToInput,
  formatTimeToInput,
  calculateEndTime,
  validateScheduleTime,
} from './scheduleValidation';
import { useScheduleForm } from './useScheduleForm';

export interface ScheduledMeeting {
  id: string;
  roomName: string;
  roomCode?: string;
  title: string;
  description?: string;
  hostId: string;
  hostName: string;
  department: string;
  scheduledStart: string;
  scheduledEnd: string;
  status: 'scheduled' | 'cancelled' | 'started';
  createdAt?: string;
}

async function checkRoomAvailability(room: string, start: Date, end: Date, current?: ScheduledMeeting) {
  // Refresh before saving because the background schedule feed may be stale.
  const data = await apiRequest<{ schedules: ScheduledMeeting[] }>('/schedules', {}, 10000)
    .catch(() => null);
  if (!Array.isArray(data?.schedules)) {
    throw new Error('Ketersediaan ruang belum dapat diperiksa. Coba simpan lagi.');
  }
  const conflict = findRoomConflict(data.schedules, room, start, end, current);
  if (conflict) {
    const format = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
    const from = format.format(new Date(conflict.scheduledStart));
    const until = format.format(new Date(conflict.scheduledEnd));
    throw new Error(`Jadwal bentrok. Ruang #${conflict.roomName} sudah dipesan dari ${from} hingga ${until}. Pilih waktu lain.`);
  }
}

interface ScheduleViewProps {
  schedules: ScheduledMeeting[];
  employeeId: string;
  employeeName: string;
  department: string;
  profileDepartment?: string;
  identityLocked?: boolean;
  onBack: () => void;
  onCreateSchedule: (data: {
    title: string;
    roomName: string;
    description: string;
    hostId: string;
    hostName: string;
    department: string;
    scheduledStart: string;
    scheduledEnd: string;
  }) => Promise<ScheduledMeeting | void>;
  onReschedule?: (id: string, updateData: {
    scheduledStart: string;
    scheduledEnd: string;
    title?: string;
    description?: string;
    roomName?: string;
  }) => Promise<void>;
  onCancelSchedule: (id: string) => Promise<void>;
  onJoinRoom: (roomName: string) => void;
}

export function ScheduleView({
  schedules,
  employeeId,
  employeeName,
  department,
  profileDepartment,
  identityLocked = false,
  onBack,
  onCreateSchedule,
  onReschedule,
  onCancelSchedule,
  onJoinRoom,
}: ScheduleViewProps) {
  const form = useScheduleForm({ employeeId, employeeName, department });
  const hostId = identityLocked ? employeeId : form.activeHostId;
  const hostName = identityLocked ? employeeName : form.activeHostName;

  const [filterTab, setFilterTab] = useState<'all' | 'today' | 'upcoming'>('all');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Rescheduling state for meeting cards
  const [reschedulingId, setReschedulingId] = useState<string | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState('');
  const [rescheduleStartTime, setRescheduleStartTime] = useState('');
  const [rescheduleEndTime, setRescheduleEndTime] = useState('');
  const [rescheduleDuration, setRescheduleDuration] = useState<number | null>(null);
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);
  const [isRescheduling, setIsRescheduling] = useState(false);

  const handleStartReschedule = (item: ScheduledMeeting) => {
    setReschedulingId(item.id);
    setRescheduleError(null);
    setFormSuccess(null);
    const start = new Date(item.scheduledStart);
    const end = new Date(item.scheduledEnd);
    setRescheduleDate(formatDateToInput(start));
    setRescheduleStartTime(formatTimeToInput(start));
    setRescheduleEndTime(formatTimeToInput(end));
    const diffMins = Math.round((end.getTime() - start.getTime()) / 60000);
    const matchedPreset = DURATION_PRESETS.find(p => p.minutes === diffMins);
    setRescheduleDuration(matchedPreset ? matchedPreset.minutes : null);
  };

  const handleCancelReschedule = () => {
    setReschedulingId(null);
    setRescheduleError(null);
  };

  const handleRescheduleDurationPreset = (minutes: number) => {
    setRescheduleDuration(minutes);
    if (rescheduleStartTime) {
      setRescheduleEndTime(calculateEndTime(rescheduleStartTime, minutes));
    }
  };

  const handleSaveReschedule = async (item: ScheduledMeeting) => {
    setRescheduleError(null);
    const validation = validateScheduleTime(
      rescheduleDate,
      rescheduleStartTime,
      rescheduleEndTime,
      form.currentEpoch
    );

    if (!validation.valid || !validation.startDateTime || !validation.endDateTime) {
      setRescheduleError(validation.error || 'Periksa kembali tanggal dan jam jadwal baru.');
      return;
    }

    setIsRescheduling(true);
    try {
      if (onReschedule) {
        await checkRoomAvailability(item.roomName, validation.startDateTime, validation.endDateTime, item);
        await onReschedule(item.id, {
          scheduledStart: validation.startDateTime.toISOString(),
          scheduledEnd: validation.endDateTime.toISOString(),
        });
      }
      setFormSuccess(`Jadwal rapat "${item.title}" berhasil diubah.`);
      setReschedulingId(null);
    } catch (err) {
      setRescheduleError(err instanceof Error ? err.message : 'Gagal mengubah jadwal rapat.');
    } finally {
      setIsRescheduling(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    if (!form.title.trim()) {
      setFormError('Judul rapat wajib diisi.');
      return;
    }

    if (!form.roomSlug.trim()) {
      setFormError('Nama ruang rapat wajib diisi.');
      return;
    }

    if (!form.validation.valid || !form.validation.startDateTime || !form.validation.endDateTime) {
      setFormError(form.validation.error || 'Periksa kembali tanggal dan waktu rapat.');
      return;
    }

    setIsSubmitting(true);
    try {
      const roomName = slugify(form.roomSlug.trim());
      await checkRoomAvailability(roomName, form.validation.startDateTime, form.validation.endDateTime);
      const created = await onCreateSchedule({
        title: form.title.trim(),
        roomName,
        description: form.description.trim(),
        hostId: hostId.trim(),
        hostName: hostName.trim(),
        department: form.activeDept.trim(),
        scheduledStart: form.validation.startDateTime.toISOString(),
        scheduledEnd: form.validation.endDateTime.toISOString(),
      });

      const codeNotice = created?.roomCode ? ` · Kode Ruang: ${created.roomCode}` : '';
      setFormSuccess(`Jadwal rapat "${form.title.trim()}" berhasil dibuat! Ruang: #${slugify(form.roomSlug.trim())}${codeNotice}`);
      form.resetForm();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal membuat jadwal rapat. Silakan coba lagi.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const copyToClipboard = (sched: ScheduledMeeting) => {
    const start = new Date(sched.scheduledStart);
    const end = new Date(sched.scheduledEnd);
    const isCrossDay = end.toDateString() !== start.toDateString();
    const timeFormatted = isCrossDay
      ? `${start.toLocaleString('id-ID')} - ${end.toLocaleString('id-ID')}`
      : `${start.toLocaleString('id-ID')} - ${end.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}`;
    const codeLine = sched.roomCode ? `\nKode Ruang (5 Digit): ${sched.roomCode}` : '';
    const text = `Rapat BaliCall: ${sched.title}\nRuang: #${sched.roomName}${codeLine}\nWaktu: ${timeFormatted}\nPenyelenggara: ${sched.hostName} (${sched.department})`;
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(sched.id);
      setTimeout(() => setCopiedId(null), 2000);
    });
  };

  // Filtered upcoming schedules
  const filteredSchedules = useMemo(() => {
    const today = new Date(form.currentEpoch).toDateString();
    return schedules.filter(s => {
      if (filterTab === 'today') {
        return new Date(s.scheduledStart).toDateString() === today;
      }
      if (filterTab === 'upcoming') {
        return new Date(s.scheduledStart).getTime() > form.currentEpoch;
      }
      return true;
    });
  }, [schedules, filterTab, form.currentEpoch]);

  return (
    <div className="schedule-page">
      <div className="schedule-header">
        <button className="back-link" onClick={onBack}>
          <ChevronLeft size={16} /> Kembali ke beranda
        </button>
        <div className="schedule-header-title">
          <span className="page-kicker">KALENDER RAPAT</span>
          <h1>Jadwalkan Rapat & Reservasi Ruang</h1>
          <p>Atur agenda pertemuan tim Bali Tower, tentukan rentang waktu, dan siapkan ruang kolaborasi.</p>
        </div>
      </div>

      <div className="schedule-grid">
        {/* Kolom Kiri: Form Buat Jadwal */}
        <section className="surface-card schedule-form-card">
          <header className="card-heading">
            <div>
              <span className="section-kicker">BUAT JADWAL BARU</span>
              <h2>Reservasi Ruang Rapat</h2>
            </div>
            <span className="assistant-symbol">
              <Calendar size={20} />
            </span>
          </header>

          <form onSubmit={handleSubmit} className="schedule-form">
            {formSuccess && (
              <div className="form-success" role="status">
                <Check size={16} />
                <span>{formSuccess}</span>
              </div>
            )}

            <label className="form-field">
              Judul / Topik Pertemuan
              <input
                type="text"
                value={form.title}
                onChange={e => form.handleTitleChange(e.target.value)}
                maxLength={160} placeholder="Contoh: Evaluasi Kinerja Fiber Q4"
                required
              />
            </label>

            <div className="form-grid">
              <label className="form-field">
                Tanggal Rapat
                <input
                  type="date"
                  value={form.date}
                  min={form.todayDateStr}
                  onChange={e => form.handleDateChange(e.target.value)}
                  required
                />
              </label>

              <label className="form-field">
                Nama / Kode Ruang
                <input
                  type="text"
                  value={form.roomSlug}
                  onChange={e => form.handleRoomSlugChange(e.target.value)}
                  maxLength={128} placeholder="Contoh: evaluasi-fiber-q4"
                  required
                />
              </label>
            </div>

            {/* Time frame selector with validation */}
            <div className="time-frame-box">
              <span className="time-frame-label">
                <Clock size={14} /> Rentang Waktu Rapat
              </span>

              <div className="form-grid">
                <label className="form-field">
                  Waktu Mulai
                  <input
                    type="time"
                    value={form.startTime}
                    min={form.isSelectedDateToday ? form.currentHourMinuteStr : undefined}
                    onChange={e => form.handleStartTimeChange(e.target.value)}
                    required
                  />
                </label>

                <label className="form-field">
                  Waktu Selesai
                  <input
                    type="time"
                    value={form.endTime}
                    onChange={e => form.setEndTime(e.target.value)}
                    required
                  />
                </label>
              </div>

              {/* Durasi preset pills */}
              <div className="duration-preset-pills">
                <span className="preset-label">Durasi Cepat:</span>
                {DURATION_PRESETS.map(preset => (
                  <button
                    key={preset.minutes}
                    type="button"
                    className={`preset-pill ${form.durationMinutes === preset.minutes ? 'active' : ''}`}
                    onClick={() => form.handleDurationPreset(preset.minutes)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              {/* Dynamic validation warning or midnight info */}
              {!form.validation.valid ? (
                <div className="time-validation-alert" role="alert">
                  <AlertCircle size={15} />
                  <span>{form.validation.error}</span>
                </div>
              ) : form.validation.crossesMidnight ? (
                <div className="time-midnight-note" role="status">
                  <Info size={14} />
                  <span>Rapat melewati tengah malam (berakhir keesokan harinya).</span>
                </div>
              ) : null}
            </div>

            {identityLocked && <p className="schedule-identity-hint">NIK dan nama penyelenggara mengikuti akun yang sedang masuk.</p>}
            <div className="form-grid">
              <label className="form-field">
                NIK Penyelenggara
                <input
                  type="text"
                  value={hostId}
                  readOnly={identityLocked}
                  onChange={e => form.setActiveHostId(e.target.value)}
                  maxLength={64} placeholder="BT-10492"
                  required
                />
              </label>

              <label className="form-field">
                Nama Penyelenggara
                <input
                  type="text"
                  value={hostName}
                  readOnly={identityLocked}
                  onChange={e => form.setActiveHostName(e.target.value)}
                  maxLength={128} placeholder="Nama lengkap"
                  required
                />
              </label>
            </div>

            <label className="form-field">
              Departemen
              <select
                value={form.activeDept}
                onChange={e => form.setActiveDept(e.target.value)}
                required
              >
                <MeetingDepartmentOptions profile={profileDepartment} current={form.activeDept} required />
              </select>
            </label>

            <label className="form-field">
              Agenda / Catatan (Opsional, maksimal 4.000 karakter)
              <textarea
                value={form.description}
                onChange={e => form.setDescription(e.target.value)}
                maxLength={4000} placeholder="Rangkuman agenda pembahasan atau persiapan peserta..."
                rows={2}
              />
            </label>

            {formError && (
              <div className="form-error" role="alert">
                <AlertCircle size={16} />
                <span>{formError}</span>
              </div>
            )}
            <button
              type="submit"
              className="button-primary full-width schedule-submit"
              disabled={isSubmitting || !form.validation.valid}
            >
              <Plus size={16} />
              {isSubmitting ? 'Menyimpan Jadwal...' : 'Jadwalkan Rapat Sekarang'}
            </button>
          </form>
        </section>

        {/* Kolom Kanan: Daftar Rapat Terjadwal */}
        <section className="surface-card schedule-list-card">
          <header className="card-heading">
            <div>
              <span className="section-kicker">AGENDA MENDATANG</span>
              <h2>Daftar Rapat Terjadwal ({filteredSchedules.length})</h2>
            </div>
            <div className="schedule-filter-tabs">
              <button
                type="button"
                className={`filter-tab ${filterTab === 'all' ? 'active' : ''}`}
                onClick={() => setFilterTab('all')}
              >
                Semua
              </button>
              <button
                type="button"
                className={`filter-tab ${filterTab === 'today' ? 'active' : ''}`}
                onClick={() => setFilterTab('today')}
              >
                Hari Ini
              </button>
              <button
                type="button"
                className={`filter-tab ${filterTab === 'upcoming' ? 'active' : ''}`}
                onClick={() => setFilterTab('upcoming')}
              >
                Mendatang
              </button>
            </div>
          </header>

          <div className="schedule-items-container">
            {filteredSchedules.length === 0 ? (
              <div className="empty-schedules">
                <div className="empty-meetings-icon">
                  <Calendar size={28} />
                </div>
                <h3>Belum ada jadwal rapat mendatang</h3>
                <p>
                  Gunakan formulir di sebelah kiri untuk menentukan waktu, reservasi ruang, dan menjadwalkan rapat tim.
                </p>
              </div>
            ) : (
              filteredSchedules.map(item => {
                const start = new Date(item.scheduledStart);
                const end = new Date(item.scheduledEnd);
                const isToday = start.toDateString() === new Date(form.currentEpoch).toDateString();
                const isCrossDay = end.toDateString() !== start.toDateString();
                const isStartingSoon =
                  start.getTime() - form.currentEpoch <= 15 * 60000 &&
                  end.getTime() >= form.currentEpoch;

                return (
                  <article key={item.id} className={`schedule-card-item ${reschedulingId === item.id ? 'rescheduling-active' : ''}`}>
                    {reschedulingId === item.id ? (
                      <div className="schedule-reschedule-box" role="region" aria-label={`Jadwalkan ulang ${item.title}`}>
                        <div className="reschedule-box-header">
                          <div className="reschedule-box-title">
                            <CalendarClock size={16} />
                            <strong>Jadwalkan Ulang Rapat</strong>
                          </div>
                          <button
                            type="button"
                            className="icon-button dialog-close"
                            onClick={handleCancelReschedule}
                            title="Tutup formulir ubah jadwal"
                            aria-label="Tutup ubah jadwal"
                          >
                            <X size={15} />
                          </button>
                        </div>

                        <p className="reschedule-target-title">
                          Atur ulang waktu untuk: <strong>{item.title}</strong> (<code>#{item.roomName}</code>)
                        </p>

                        {rescheduleError && (
                          <div className="call-error compact-error" role="alert">
                            <AlertCircle size={14} />
                            <span>{rescheduleError}</span>
                          </div>
                        )}

                        <div className="reschedule-fields-grid">
                          <div className="form-group">
                            <label htmlFor={`resched-date-${item.id}`}>Tanggal Baru</label>
                            <input
                              id={`resched-date-${item.id}`}
                              type="date"
                              className="form-input"
                              min={form.todayDateStr}
                              value={rescheduleDate}
                              onChange={e => {
                                setRescheduleDate(e.target.value);
                                setRescheduleError(null);
                              }}
                            />
                          </div>

                          <div className="form-group">
                            <label htmlFor={`resched-start-${item.id}`}>Jam Mulai</label>
                            <input
                              id={`resched-start-${item.id}`}
                              type="time"
                              className="form-input"
                              value={rescheduleStartTime}
                              onChange={e => {
                                setRescheduleStartTime(e.target.value);
                                setRescheduleError(null);
                                if (rescheduleDuration) {
                                  setRescheduleEndTime(calculateEndTime(e.target.value, rescheduleDuration));
                                }
                              }}
                            />
                          </div>

                          <div className="form-group">
                            <label htmlFor={`resched-end-${item.id}`}>Jam Selesai</label>
                            <input
                              id={`resched-end-${item.id}`}
                              type="time"
                              className="form-input"
                              value={rescheduleEndTime}
                              onChange={e => {
                                setRescheduleEndTime(e.target.value);
                                setRescheduleDuration(null);
                                setRescheduleError(null);
                              }}
                            />
                          </div>
                        </div>

                        <div className="reschedule-presets-row">
                          <span className="preset-label">Durasi:</span>
                          <div className="duration-chips">
                            {DURATION_PRESETS.map(preset => (
                              <button
                                key={preset.minutes}
                                type="button"
                                className={`duration-chip-btn ${rescheduleDuration === preset.minutes ? 'active' : ''}`}
                                onClick={() => handleRescheduleDurationPreset(preset.minutes)}
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="reschedule-actions-row">
                          <button
                            type="button"
                            className="button-secondary compact-btn"
                            onClick={handleCancelReschedule}
                            disabled={isRescheduling}
                          >
                            Batal
                          </button>
                          <button
                            type="button"
                            className="button-primary compact-btn"
                            onClick={() => handleSaveReschedule(item)}
                            disabled={isRescheduling}
                          >
                            <Check size={14} />
                            <span>{isRescheduling ? 'Menyimpan...' : 'Simpan Jadwal Baru'}</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="schedule-card-header">
                          <div className="schedule-time-badge">
                            <Calendar size={13} />
                            <span>
                              {isToday
                                ? 'Hari ini'
                                : start.toLocaleDateString('id-ID', {
                                    weekday: 'short',
                                    day: 'numeric',
                                    month: 'short',
                                    year: 'numeric',
                                  })}
                              {', '}
                              {start.toLocaleTimeString('id-ID', {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                              {' - '}
                              {end.toLocaleTimeString('id-ID', {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                              {isCrossDay && ' (+1 hari)'}
                            </span>
                          </div>

                          {isStartingSoon && (
                            <span className="starting-soon-badge">
                              <Sparkles size={12} /> Siap dimulai
                            </span>
                          )}
                        </div>

                        <div className="schedule-card-body">
                          <h3 className="schedule-item-title">{item.title}</h3>
                          <div className="schedule-room-tag">
                            <span>Ruang:</span>
                            <code>#{item.roomName}</code>
                            {item.roomCode && (
                              <>
                                <span>· Kode:</span>
                                <code>{item.roomCode}</code>
                              </>
                            )}
                          </div>

                          {item.description && (
                            <p className="schedule-item-desc">{item.description}</p>
                          )}

                          <div className="schedule-host-info">
                            <Users size={13} />
                            <span>
                              {item.hostName} ({item.hostId}) · {item.department}
                            </span>
                          </div>
                        </div>

                        <div className="schedule-card-actions">
                          <button
                            type="button"
                            className="button-primary compact-btn"
                            onClick={() => onJoinRoom(item.roomCode || item.roomName)}
                            title="Masuk langsung ke ruang rapat ini (dapat dimasuki sebelum jadwal dimulai)"
                          >
                            <Video size={14} />
                            <span>Gabung Sekarang</span>
                          </button>

                          <button
                            type="button"
                            className="button-secondary compact-btn reschedule-schedule-btn"
                            onClick={() => handleStartReschedule(item)}
                            title="Jadwalkan ulang rapat ini"
                            aria-label="Jadwalkan ulang rapat"
                          >
                            <CalendarClock size={14} />
                            <span>Jadwal Ulang</span>
                          </button>

                          <button
                            type="button"
                            className="button-secondary compact-btn"
                            onClick={() => copyToClipboard(item)}
                            title="Salin rincian rapat"
                          >
                            {copiedId === item.id ? <Check size={14} /> : <Copy size={14} />}
                            <span>{copiedId === item.id ? 'Tersalin' : 'Salin Info'}</span>
                          </button>

                          <button
                            type="button"
                            className="icon-button cancel-schedule-btn"
                            onClick={() => onCancelSchedule(item.id)}
                            title="Batalkan jadwal ini"
                            aria-label="Batalkan jadwal"
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </>
                    )}
                  </article>
                );
              })
            )}
          </div>

          <div className="schedule-help-note">
            <Info size={16} />
            <div>
              <strong>Informasi Reservasi Ruang</strong>
              <p>
                Ruang rapat yang dijadwalkan dapat langsung diakses oleh peserta dengan memasukkan kode/nama ruang yang sama di lobi Sentra.
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
