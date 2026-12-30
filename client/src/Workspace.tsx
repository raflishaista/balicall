import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Activity, ArrowLeft, ArrowRight, AudioLines, BookOpen, Calendar, ChevronRight, ClipboardList, FileText, Home, LayoutDashboard, Loader2, LogIn, Menu, Mic, Plus, Radio, RefreshCw, Search, Settings, ShieldCheck, UserPlus, Users, Video, X } from 'lucide-react';
import { initials } from './presentation';
import { UserAvatar } from './ProfileEditor';
import type { AuthUser } from './AuthGate';
import { ADMIN_SECTIONS, OPERATIONS_ADMIN_SECTIONS, type AdminSection } from './navigation';

export interface WorkspaceHealth {
  livekitStatus?: string;
  sttProvider?: 'browser' | 'server';
  sttConfigured?: boolean;
}

interface RecentMeeting {
  meetingId: string;
  title: string;
  roomName: string;
  endedAt: string;
  transcriptCount: number;
}

export function BrandLogo({ inverse = false }: { inverse?: boolean }) {
  return <img className="brand-logo" src={inverse ? '/brand/balitower-logo-white.png' : '/brand/balitower-logo.png'} alt="BaliTower" />;
}

const adminIcons = {
  overview: LayoutDashboard,
  employees: Users,
  requests: UserPlus,
  meetings: Calendar,
  'live-monitor': Radio,
  recordings: FileText,
  system: Activity,
  audit: ClipboardList,
} satisfies Record<AdminSection, typeof Calendar>;
const adminSections = Object.keys(ADMIN_SECTIONS || {}) as AdminSection[];

export function WorkspaceSidebar({ view, employeeName, hasSummary, onHome, onLobby, onSummary, onSchedule, onSettings, onDocumentation, adminSection, onAdmin, isGuest = false, authUser }: {
  authUser?: AuthUser|null; isGuest?: boolean;
  view: string; employeeName: string; hasSummary: boolean;
  onHome: () => void; onLobby: () => void; onSummary: () => void; onSchedule?: () => void; onSettings: () => void; onDocumentation: () => void;
  adminSection: AdminSection;
  onAdmin: (section: AdminSection) => void;
}) {
  const isOperationsAdmin = Boolean(authUser?.isOperationsAdmin && !authUser.isSuperAdmin);
  const canAccessAdmin = !isGuest && (authUser?.isSuperAdmin || isOperationsAdmin);
  const inAdmin = view === 'admin' && canAccessAdmin;
  const [menuOpen, setMenuOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  return <aside className="workspace-sidebar" data-menu-open={menuOpen}
    onKeyDown={event => {
      if (menuOpen && event.key === 'Escape') {
        setMenuOpen(false);
        toggleRef.current?.focus();
      }
    }}>
    <div className="sidebar-brand"><BrandLogo /><span>SENTRA WORKSPACE</span>
      <button ref={toggleRef} type="button" className="sidebar-menu-toggle" aria-controls="workspace-menu"
        aria-expanded={menuOpen} onClick={() => setMenuOpen(value => !value)}>
        {menuOpen ? <X size={20} /> : <Menu size={20} />} Menu
      </button>
    </div>
    <div id="workspace-menu" onClick={event => {
      if ((event.target as Element).closest('button')) setMenuOpen(false);
    }}>
    <p className="sidebar-label">{inAdmin ? 'ADMIN' : 'WORKSPACE'}</p>
    {inAdmin ? <nav className="sidebar-navigation" aria-label="Menu Admin">
      {(isOperationsAdmin ? OPERATIONS_ADMIN_SECTIONS : adminSections).map(section => {
        const Icon = adminIcons[section];
        const active = adminSection === section;
        return <button key={section} type="button" className={active ? 'sidebar-link active' : 'sidebar-link'}
          aria-current={active ? 'page' : undefined} onClick={() => onAdmin(section)}>
          <Icon size={19} aria-hidden="true" />
          <span>{ADMIN_SECTIONS[section]}</span>
        </button>;
      })}
      <button type="button" className="sidebar-link sidebar-link--workspace" onClick={onHome}>
        <ArrowLeft size={19} aria-hidden="true" />
        <span>Ke Workspace</span>
      </button>
    </nav> : <nav className="sidebar-navigation" aria-label="Navigasi utama">
      {!isGuest && <button className={view === 'home' ? 'sidebar-link active' : 'sidebar-link'} aria-current={view === 'home' ? 'page' : undefined} onClick={onHome}><Home size={19} /><span>Beranda</span></button>}
      <button type="button" className={view === 'lobby' ? 'sidebar-link active' : 'sidebar-link'}
        aria-current={view === 'lobby' ? 'page' : undefined} onClick={onLobby}>
        <Video size={19} aria-hidden="true" /><span>{isGuest ? 'Gabung rapat' : 'Ruang rapat'}</span>
      </button>
      {!isGuest && <button className={view === 'schedule' ? 'sidebar-link active' : 'sidebar-link'} aria-current={view === 'schedule' ? 'page' : undefined} onClick={onSchedule}><Calendar size={19} /><span>Jadwalkan rapat</span></button>}
      {!isGuest && <button className={view === 'summary' ? 'sidebar-link active' : 'sidebar-link'} aria-current={view === 'summary' ? 'page' : undefined} title="Lihat notulen & riwayat rapat" onClick={onSummary}>
        <FileText size={19} />
        <span>Notulen rapat</span>
        {hasSummary && <span className="sidebar-has-summary-dot" title="Tersedia notulen tersimpan" />}
      </button>}
      <button className={view === 'settings' ? 'sidebar-link active' : 'sidebar-link'} aria-current={view === 'settings' ? 'page' : undefined} onClick={onSettings}><Settings size={19} /><span>Pengaturan</span></button>
      <button type="button" className={view === 'documentation' ? 'sidebar-link active' : 'sidebar-link'} aria-current={view === 'documentation' ? 'page' : undefined} onClick={onDocumentation}><BookOpen size={19} /><span>Dokumentasi</span></button>
      {canAccessAdmin && <button type="button" className="sidebar-link" onClick={() => onAdmin('overview')}><ShieldCheck size={19} aria-hidden="true" /><span>Admin</span></button>}
    </nav>}
    <div className="sidebar-bottom">
      {!inAdmin && <div className="sidebar-note"><AudioLines size={20} /><div><strong>Ruang untuk terhubung.</strong><span>Suara, percakapan, keputusan.</span></div></div>}
      <div className="sidebar-profile"><span className="user-avatar">{authUser&&!isGuest?<UserAvatar user={authUser}/>:initials(employeeName)}</span><div><strong>{employeeName || 'Bali Tower Sentra'}</strong><span>{inAdmin ? (isOperationsAdmin ? 'Admin Operasional' : 'Super Admin') : 'Internal meeting workspace'}</span></div></div>
    </div>
    </div>
  </aside>;
}

function MeetingGuide({ onClose, onStart }: { onClose: () => void; onStart: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key === 'Tab') {
        const buttons = closeRef.current?.closest('[role="dialog"]')?.querySelectorAll<HTMLButtonElement>('button');
        if (!buttons?.length) return;
        if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons[buttons.length - 1].focus(); }
        else if (!event.shiftKey && document.activeElement === buttons[buttons.length - 1]) { event.preventDefault(); buttons[0].focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); previous?.focus(); };
  }, [onClose]);
  return <div className="modal-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="guide-dialog" role="dialog" aria-modal="true" aria-labelledby="guide-title">
      <button ref={closeRef} className="icon-button dialog-close" aria-label="Tutup panduan" onClick={onClose}><X size={20} /></button>
      <span className="feature-icon"><AudioLines size={25} /></span><h2 id="guide-title">Siap untuk rapat berikutnya?</h2><p>Beberapa langkah sederhana agar percakapanmu tercatat.</p>
      <ol className="guide-steps"><li><strong>Siapkan identitas dan ruang</strong><span>Isi nama serta NIK. Bagikan nama ruang yang sama kepada peserta.</span></li><li><strong>Periksa mikrofon</strong><span>Uji input suara, lalu izinkan mikrofon di browser saat masuk rapat.</span></li><li><strong>Perhatikan status transkripsi</strong><span>Status “Mendengarkan” menunjukkan layanan transkrip sedang aktif.</span></li><li><strong>Simpan hasil percakapan</strong><span>Pilih “Selesai & notulen” untuk membuat ringkasan, keputusan, dan tindak lanjut.</span></li></ol>
      <button className="button-primary full-width" onClick={onStart}>Mulai persiapan rapat <ArrowRight size={17} /></button>
    </section>
  </div>;
}

export function HomeDashboard({ codeCooldown, backendHealth, transcriptionUnavailable, recentMeetings, onOpenRecent, onViewAll, employeeName, onCreate, onJoin, onSchedule, upcomingSchedules }: {
  codeCooldown: string; backendHealth: WorkspaceHealth | null; transcriptionUnavailable: boolean; recentMeetings: RecentMeeting[]; onOpenRecent: (id: string) => void; onViewAll: () => void; employeeName: string;
  onCreate: () => void; onJoin: (code?: string) => void; onSchedule?: () => void; upcomingSchedules?: any[];
}) {
  const [query, setQuery] = useState('');
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const codeInput = useRef<HTMLInputElement>(null);
  const invalidCodeMessage = 'Masukkan 5 huruf atau angka tanpa spasi.';
  const [guideOpen, setGuideOpen] = useState(false);
  const closeGuide = useCallback(() => setGuideOpen(false), []);
  const [hour] = useState(() => new Date().getHours());
  const greeting = hour < 11 ? 'Selamat pagi' : hour < 15 ? 'Selamat siang' : hour < 18 ? 'Selamat sore' : 'Selamat malam';
  const searchTerm = query.trim().toLocaleLowerCase('id-ID');
  const recentMatches = recentMeetings.filter(meeting =>
    [meeting.title, meeting.roomName].some(value => value.toLocaleLowerCase('id-ID').includes(searchTerm))
  );
  const ready = backendHealth?.livekitStatus === 'reachable';

  return <div className="dashboard-content">
    <div className="dashboard-heading"><div><p className="page-kicker">BALI TOWER SENTRA</p><h1>{greeting}{employeeName ? ', ' + employeeName.split(' ')[0] : ''}<span className="greeting-dot">.</span></h1><p>Terhubung dengan tim, lanjutkan ide, dan catat setiap keputusan.</p></div><label className="workspace-search"><Search size={17} /><input aria-label="Cari rapat terakhir" placeholder="Cari rapat terakhir..." value={query} onChange={event => setQuery(event.target.value)} /></label></div>

    <section className="dashboard-hero" aria-label="Bali Tower Sentra">
      <img src="/brand/tower-landscape.webp" alt="Menara telekomunikasi BaliTower dengan latar pegunungan Bali" fetchPriority="high" />
      <div className="hero-scrim" /><div className="hero-copy"><span>Bali Tower Sentra</span><h2>Connecting People.<br />Enabling Tomorrow.</h2><p>Kolaborasi yang lebih dekat.<br />Untuk jaringan yang terus terhubung.</p><span className="hero-caption"><span /> INTERNAL MEETING WORKSPACE</span></div>
    </section>

    <div className="quick-actions">
      <button className="quick-action primary" onClick={onCreate}><span className="quick-action-icon"><Plus size={23} /></span><span><strong>Buat rapat</strong><small>Mulai ruang baru untuk tim</small></span><ChevronRight size={17} /></button>
      <button className="quick-action" onClick={() => onJoin()}><span className="quick-action-icon"><LogIn size={22} /></span><span><strong>Gabung rapat</strong><small>Masuk dengan kode ruang</small></span><ChevronRight size={17} /></button>
      <button className="quick-action" onClick={onSchedule}><span className="quick-action-icon"><Calendar size={22} /></span><span><strong>Jadwalkan rapat</strong><small>Atur kalender & ruang masa depan</small></span><ChevronRight size={17} /></button>
      <button className="quick-action" onClick={() => setGuideOpen(true)}><span className="quick-action-icon"><FileText size={21} /></span><span><strong>Panduan rapat</strong><small>Persiapkan suara dan transkrip</small></span><ChevronRight size={17} /></button>
    </div>

    <div className="dashboard-columns">
      <section className="surface-card recent-card"><header className="card-heading"><div><span className="section-kicker">AKTIVITAS TIM</span><h2>Rapat terakhir</h2></div><span className="subtle-tag">Sesi ini</span></header>
        <p className="recent-hint">Maksimal 5 rapat terbaru dengan notulen sejak halaman dibuka. Daftar ini kosong kembali saat Anda memuat ulang halaman atau keluar dari akun.</p>
        {recentMatches.length > 0 ? <div className="recent-list">
          {recentMatches.map(lastMeeting => (
          <button type="button" key={lastMeeting.meetingId} className="recent-meeting" onClick={() => onOpenRecent(lastMeeting.meetingId)}>
          <span className="recent-meeting-icon"><FileText size={23} /></span>
          <span className="recent-details">
            <strong>{lastMeeting.title}</strong>
            <span>#{lastMeeting.roomName}</span>
            <small>{new Date(lastMeeting.endedAt).toLocaleString('id-ID')} · {lastMeeting.transcriptCount} ucapan</small>
            <span className="recent-action">Buka notulen</span>
          </span>
          <ChevronRight size={18} aria-hidden="true" />
          </button>
          ))}
        </div> : <div className="empty-meetings"><span className="empty-meetings-icon"><Users size={29} /></span><h3>{query ? 'Rapat tidak ditemukan' : 'Percakapan berikutnya dimulai di sini'}</h3><p>{query ? 'Coba nama ruang atau judul yang berbeda.' : 'Belum ada rapat selesai di sesi ini. Mulai rapat untuk membuat transkrip dan notulen.'}</p>{!query && <button className="text-action" onClick={onCreate}>Mulai rapat pertama <ArrowRight size={15} /></button>}</div>}
        <button type="button" className="text-action recent-history" onClick={onViewAll}>Lihat semua notulen <ArrowRight size={15} /></button>
        
        {upcomingSchedules && upcomingSchedules.length > 0 && (
          <div className="dashboard-upcoming-widget">
            <div className="upcoming-widget-header">
              <span className="upcoming-widget-title"><Calendar size={14} /> Agenda Rapat Terdekat</span>
              {onSchedule && <button type="button" className="text-action" onClick={onSchedule}>Buka Kalender <ArrowRight size={12} /></button>}
            </div>
            <div className="upcoming-widget-item">
              <div className="upcoming-widget-info">
                <strong>{upcomingSchedules[0].title}</strong>
                <span>#{upcomingSchedules[0].roomName}{upcomingSchedules[0].roomCode ? ` (Kode: ${upcomingSchedules[0].roomCode})` : ''} · {new Date(upcomingSchedules[0].scheduledStart).toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}, {new Date(upcomingSchedules[0].scheduledStart).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })} WIB</span>
              </div>
              <button type="button" className="button-primary compact-btn" onClick={() => onJoin(upcomingSchedules[0].roomCode || upcomingSchedules[0].roomName)}>
                Masuk <ArrowRight size={13} />
              </button>
            </div>
          </div>
        )}

        <form className="quick-join" noValidate onSubmit={event => {
          event.preventDefault();
          if (codeCooldown) return;
          if (!/^[A-Z0-9]{5}$/.test(code)) {
            setCodeError(invalidCodeMessage);
            codeInput.current?.focus();
            return;
          }
          onJoin(code);
        }}>
          <label htmlFor="quick-meeting-code">Sudah punya kode ruang?</label>
          <div>
            <input ref={codeInput} id="quick-meeting-code" value={code} autoCapitalize="characters"
              aria-invalid={!!codeError} aria-describedby={codeCooldown ? 'quick-code-cooldown' : codeError ? 'quick-code-error' : undefined}
              onChange={event => {
                const value = event.target.value.replace(/[a-z]/g, letter => letter.toUpperCase());
                setCode(value);
                setCodeError(/[^A-Z0-9]/.test(value) || value.length > 5 ? invalidCodeMessage : '');
              }} placeholder="5 karakter (contoh K9X2P)" pattern="[A-Z0-9]{5}" required />
            <button className="button-primary" type="submit" disabled={!!codeCooldown}>Gabung <ArrowRight size={15} /></button>
          </div>
          {codeCooldown && <p id="quick-code-cooldown" role="timer">{codeCooldown}</p>}
          {!codeCooldown && codeError && <p id="quick-code-error" role="alert">{codeError}</p>}
        </form>
      </section>

      <section className="surface-card assistant-card"><header className="card-heading"><div><span className="section-kicker">MEETING ASSISTANT</span><h2>Fokus pada percakapan.</h2></div><span className="assistant-symbol"><AudioLines size={23} /></span></header><p className="assistant-intro">Bawa hasil rapat menjadi langkah nyata, tanpa kehilangan konteks.</p>
        <div className="assistant-feature"><span><Mic size={18} /></span><div><strong>Transkrip percakapan</strong><p>Ikuti ucapan peserta selama rapat berlangsung.</p></div></div><div className="assistant-feature"><span><FileText size={18} /></span><div><strong>Notulen setelah rapat</strong><p>Ringkasan, keputusan, dan tindak lanjut dalam satu tempat.</p></div></div>
        <div className={ready && transcriptionUnavailable ? 'connection-card is-limited' : 'connection-card'} role="status">
          <span className={!ready ? 'status-dot offline' : transcriptionUnavailable ? 'status-dot' : 'status-dot online'} />
          <div>
            <strong>{ready ? 'Layanan rapat terhubung' : 'Layanan rapat belum siap'}</strong>
            <p>{!backendHealth ? 'Periksa koneksi backend sebelum mulai'
              : transcriptionUnavailable ? 'Transkripsi server tidak tersedia'
              : backendHealth.sttProvider === 'server' ? 'Transkripsi server tersedia' : 'Transkripsi menggunakan browser'}</p>
          </div>
          <Activity size={17} />
        </div>
      </section>
    </div>
    <footer className="dashboard-footer"><span>Bali Tower Sentra · Internal Meeting & AI Minutes</span><span>Connecting people, one conversation at a time.</span></footer>
    {guideOpen && <MeetingGuide onClose={closeGuide} onStart={() => { setGuideOpen(false); onCreate(); }} />}
  </div>;
}

const meetingDepartments = [
  'General', 'NOC & Core Network', 'Field Transmission', 'Fiber Infrastructure',
  'Project Management', 'IT Operations', 'Tower Maintenance', 'Radio Frequency',
];

export function MeetingDepartmentOptions({ profile, current, required = false }: {
  profile?: string; current: string; required?: boolean;
}) {
  // Keep the account's department available even after selecting a different one.
  const options = new Set(meetingDepartments);
  if (profile?.trim()) options.add(profile);
  if (current.trim()) options.add(current);
  return <>
    <option value="" disabled={required}>Pilih departemen</option>
    {Array.from(options, name => <option key={name} value={name}>{name}</option>)}
  </>;
}

export function LobbyView({
  intent, onIntentChange,
  employeeId, setEmployeeId,
  employeeName, setEmployeeName,
  department, setDepartment, profileDepartment,
  roomName, setRoomName,
  roomCode, setRoomCode, onRegenerateCode,
  isJoining, joinError, codeCooldown, scheduleExpired, onJoin,
  mediaPreview, personas,
  identityLocked = false, isGuest = false,
  waitingRoom = false, setWaitingRoom,
}: {
  intent: 'create' | 'join'; onIntentChange: (intent: 'create' | 'join') => void;
  employeeId: string; setEmployeeId: (value: string) => void; employeeName: string; setEmployeeName: (value: string) => void;
  department: string; profileDepartment?: string; setDepartment: (value: string) => void; roomName: string; setRoomName: (value: string) => void;
  roomCode?: string; setRoomCode?: (value: string) => void; onRegenerateCode?: () => void;
  isJoining: boolean; codeCooldown: string; joinError: string | null; scheduleExpired?: boolean; onJoin: () => void; mediaPreview: ReactNode;
  identityLocked?: boolean; isGuest?: boolean;
  waitingRoom?: boolean; setWaitingRoom?: (value: boolean) => void;
  personas: {id: string; name: string; dept: string}[];
}) {
  return <div className="lobby-page"><div className="lobby-page-heading"><span className="page-kicker">LET'S CONNECT</span><h1>{intent === 'create' ? 'Mulai percakapan baru.' : 'Tim kamu sudah menunggu.'}</h1><p>Siapkan identitas, periksa kamera dan mikrofon, lalu masuk ke ruang rapat.</p></div>
    <div className="lobby-layout"><section className="lobby-preview"><div className="preview-photo" /><div className="preview-heading"><span className="preview-live-dot" /> SIAPKAN RUANG KOLABORASI</div>{mediaPreview}<div className="preview-footer"><Mic size={15} /><span>Gunakan headset untuk suara yang lebih jernih.</span></div></section>
      <section className="lobby-card">
        {!isGuest && (
          <div className="lobby-switch" role="group" aria-label="Pilih aksi rapat">
            <button type="button" aria-pressed={intent === 'create'} disabled={isJoining} onClick={() => onIntentChange('create')}>
              <Plus size={16} aria-hidden="true" />Buat rapat
            </button>
            <button type="button" aria-pressed={intent === 'join'} disabled={isJoining} onClick={() => onIntentChange('join')}>
              <LogIn size={16} aria-hidden="true" />Gabung rapat
            </button>
          </div>
        )}
        <h2>{intent === 'create' ? 'Buat ruang untuk timmu' : 'Gabung ke ruang rapat'}</h2>
        <p className="lobby-intro">{intent === 'create' ? 'Peserta dapat bergabung menggunakan 5 digit kode ruang yang dihasilkan di bawah.' : 'Masukkan 5 digit kode ruang yang dibagikan oleh penyelenggara.'}</p>
        <form onSubmit={event => { event.preventDefault(); onJoin(); }}>
          <div className="form-grid">{!isGuest && <label>NIK / ID pengguna<input autoComplete="username" readOnly={identityLocked} value={employeeId} onChange={event => setEmployeeId(event.target.value)} placeholder="Contoh: BT-10492 atau ID apa saja" required /></label>}<label>Nama lengkap<input autoComplete="name" readOnly={identityLocked} value={employeeName} onChange={event => setEmployeeName(event.target.value)} placeholder="Masukkan nama kamu" required /></label></div>
          {!isGuest && <label className="form-field">Departemen (opsional)
            <select disabled={identityLocked} value={department} onChange={event => setDepartment(event.target.value)}>
              <MeetingDepartmentOptions profile={profileDepartment} current={department} />
            </select>
          </label>}
          {intent === 'create' ? (
            <>
              <label className="form-field">Nama ruang rapat<input readOnly={isGuest} value={roomName} onChange={event => setRoomName(event.target.value)} placeholder="Contoh: koordinasi-jaringan" required /></label>
              <div className="form-field room-access-field">
                <span>Akses ruang rapat</span>
                <div className="room-access-radios" role="radiogroup" aria-label="Akses ruang rapat">
                  <label className={`room-access-radio ${waitingRoom ? 'selected' : ''}`}>
                    <input
                      type="radio"
                      name="roomAccessMode"
                      value="waiting"
                      checked={waitingRoom}
                      onChange={() => setWaitingRoom?.(true)}
                    />
                    <span>Ruang Tunggu</span>
                  </label>
                  <label className={`room-access-radio ${!waitingRoom ? 'selected' : ''}`}>
                    <input
                      type="radio"
                      name="roomAccessMode"
                      value="free"
                      checked={!waitingRoom}
                      onChange={() => setWaitingRoom?.(false)}
                    />
                    <span>Free-to-join</span>
                  </label>
                </div>
              </div>
              <div className="form-field room-code-field">
                <label htmlFor="create-room-code">Kode Ruang Rapat (5 Digit Alfanumerik)</label>
                <div className="room-code-display-wrap">
                  <input
                    id="create-room-code"
                    className="room-code-input"
                    type="text"
                    readOnly
                    value={roomCode || ''}
                    aria-label="Kode ruang rapat otomatis"
                  />
                  {onRegenerateCode && (
                    <button
                      type="button"
                      className="button-ghost room-code-refresh-btn"
                      onClick={onRegenerateCode}
                      title="Acak ulang kode ruang"
                      aria-label="Acak ulang kode ruang"
                    >
                      <RefreshCw size={15} />
                    </button>
                  )}
                </div>
                <span className="field-hint">Bagikan 5 digit kode ini kepada peserta untuk bergabung.</span>
              </div>
            </>
          ) : (
            <label className="form-field" htmlFor="join-room-code">
              Kode ruang rapat (5 digit)
              <input
                id="join-room-code"
                className="room-code-join-input"
                readOnly={isGuest && Boolean(roomCode)}
                value={roomCode ?? roomName}
                onChange={event => {
                  const cleaned = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
                  if (setRoomCode) setRoomCode(cleaned);
                  setRoomName(cleaned);
                }}
                placeholder="Contoh: K9X2P"
                maxLength={5}
                pattern="[A-Za-z0-9]{5}"
                required
              />
              <span className="field-hint">Masukkan 5 digit kode alfanumerik yang dibagikan oleh penyelenggara rapat.</span>
            </label>
          )}
          {intent === 'join' && scheduleExpired && (
            <div className="schedule-expiry-notice" role="status">
              Jadwal rapat ini sudah berakhir. Kamu masih bisa bergabung jika ruang rapat masih aktif.
            </div>
          )}
          <div className="form-note"><AudioLines size={18} /><span>Pilihan perangkat dan status mic/kamera di preview dipakai saat masuk. Preview berhenti sebelum koneksi dimulai. Kamu bisa bergabung dengan kamera atau mikrofon nonaktif.</span></div>
          {codeCooldown && <div className="form-error" role="timer" id="join-code-cooldown">{codeCooldown}</div>}
          {!codeCooldown && joinError && <div className="form-error" role="alert">{joinError}</div>}
          <button className="button-primary full-width lobby-submit" disabled={isJoining || !!codeCooldown} aria-describedby={codeCooldown ? 'join-code-cooldown' : undefined} type="submit" aria-busy={isJoining}>{isJoining ? <><Loader2 className="ui-spinner" size={16} aria-hidden="true" />Menghubungkan...</> : <>{intent === 'create' ? 'Mulai rapat' : 'Gabung rapat'}<ArrowRight size={17} /></>}</button>
        </form>
        {import.meta.env.DEV && !identityLocked && <details className="dev-tools"><summary>Data demo untuk pengujian lokal</summary><div className="persona-list">{personas.map(persona => <button key={persona.id} onClick={() => { setEmployeeId(persona.id); setEmployeeName(persona.name); setDepartment(persona.dept); }}><strong>{persona.name}</strong><span>{persona.id}</span></button>)}</div></details>}
      </section>
    </div>
  </div>;
}
