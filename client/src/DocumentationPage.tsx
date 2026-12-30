import { useEffect } from 'react';
import { BookOpen, FileText, Mic2 } from 'lucide-react';
import './DocumentationPage.css';

const contents = [
  ['docs-start', 'Mulai rapat'],
  ['docs-join', 'Bergabung'],
  ['docs-during', 'Saat rapat'],
  ['docs-results', 'Notulen'],
  ['docs-upload', 'Unggah rekaman'],
  ['docs-models', 'Pilih model'],
  ['docs-troubleshooting', 'Kendala umum'],
  ['docs-architecture', 'Arsitektur'],
] as const;

const problems = [
  ['Mikrofon tidak menangkap suara', 'Izinkan mikrofon di browser. Pilih perangkat yang benar di preview atau Lainnya → Perangkat audio & video, dan pastikan mikrofon tidak mute.'],
  ['Tidak dapat masuk ruang rapat', 'Periksa nama ruang dan koneksi jaringan. Jika ada kesalahan token atau sinyal, muat ulang halaman dan coba lagi. Bila berulang, minta pengelola memeriksa API dan LiveKit.'],
  ['Model Server tidak tersedia', 'Gunakan Browser jika opsinya aktif, atau minta pengelola memeriksa layanan STT. Model yang tidak muncul atau dinonaktifkan belum siap dipakai di server itu.'],
  ['Transkrip kosong', 'Buka Transkrip, pastikan mikrofon aktif dan status mendengarkan. Di Lainnya pilih Mulai transkrip atau Coba transkripsi lagi, lalu ucapkan satu kalimat jelas.'],
  ['Notulen gagal dibuat', 'Pastikan transkrip final sudah ada, lalu pilih Coba Buat Notulen Lagi. Transkrip tetap dapat dibaca ketika AI gagal.'],
  ['PDF dari riwayat tidak dapat diunduh', 'Sesi akses rapat mungkin sudah berakhir. Gunakan Salin notulen atau Export JSON; PDF server memerlukan sesi akses yang masih berlaku.'],
] as const;

export function DocumentationPage() {
  useEffect(() => {
    const followSection = () => {
      const id = window.location.hash.slice(1);
      if (!contents.some(([key]) => key === id)) return;
      const target = document.getElementById(id);
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    };
    const frame = window.requestAnimationFrame(followSection);
    window.addEventListener('hashchange', followSection);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('hashchange', followSection);
    };
  }, []);

  const asset = import.meta.env.BASE_URL + 'docs/assets/';
  return <div className="documentation-page">
    <header className="documentation-heading">
      <img className="documentation-logo" src={asset + 'balitower-logo.png'} alt="Bali Tower" />
      <span className="page-kicker"><BookOpen size={14} /> PANDUAN BALICALL</span>
      <h1>Dokumentasi</h1>
      <p>Ikuti langkah dari persiapan perangkat sampai hasil rapat. Nama tombol di bawah sesuai tampilan aplikasi agar mudah ditemukan.</p>
    </header>

    <nav className="documentation-toc" aria-label="Isi dokumentasi">
      <strong>Di halaman ini</strong>
      <div>{contents.map(([id, label]) => <a key={id} href={'#' + id}>{label}</a>)}</div>
    </nav>

    <section className="documentation-section" aria-labelledby="docs-start">
      <div className="documentation-section-heading"><h2 id="docs-start" tabIndex={-1}>1. Mulai rapat</h2><span>Untuk penyelenggara</span></div>
      <p>Siapkan nama ruang yang mudah dibagikan dan uji mikrofon sebelum mengundang peserta. Kamera boleh dimatikan jika hanya perlu suara.</p>
      <ol className="documentation-steps">
        <li>Buka <strong>Ruang rapat</strong> di menu, lalu pilih <strong>Buat rapat</strong>. Isi identitas dan <strong>Nama ruang rapat</strong>, misalnya <code>rapat-noc-senin</code>.</li>
        <li>Di <strong>Preview lokal</strong>, pilih mikrofon dan kamera. Jalankan tes mikrofon; izinkan akses saat browser memintanya.</li>
        <li>Di <strong>Layanan transkripsi</strong>, pilih opsi yang aktif. Jika hanya <strong>Server</strong> yang tersedia, gunakan opsi itu dan pilih model jika menunya muncul. Lihat <a href="#docs-models">panduan pemilihan model</a>.</li>
        <li>Jika beberapa orang berbicara melalui satu mikrofon, aktifkan <strong>Mode Mikrofon Ruang Rapat</strong> hanya bila opsinya tersedia.</li>
        <li>Tekan <strong>Mulai rapat</strong>, lalu bagikan nama ruang kepada peserta.</li>
      </ol>
      <div className="documentation-callout"><strong>Hasil yang diharapkan</strong><p>Ruang terbuka dan kontrol mikrofon/kamera terlihat. Kamu dapat membuka panel Transkrip. Jika izin mikrofon ditolak, perbaiki izin browser dahulu.</p></div>
    </section>

    <section className="documentation-section" aria-labelledby="docs-join">
      <div className="documentation-section-heading"><h2 id="docs-join" tabIndex={-1}>2. Bergabung dari perangkat lain</h2><span>Untuk peserta</span></div>
      <ol className="documentation-steps">
        <li>Buka alamat BaliCall yang sama melalui <strong>HTTPS</strong>. Di menu <strong>Ruang rapat</strong>, pilih <strong>Gabung rapat</strong>. Alamat HTTP dengan IP jaringan tidak dapat mengakses mikrofon/kamera pada browser; localhost hanya berlaku untuk PC itu sendiri.</li>
        <li>Isi identitas dan masukkan <strong>Kode / nama ruang</strong> persis seperti yang dibagikan penyelenggara.</li>
        <li>Periksa mikrofon dan kamera di preview, lalu tekan <strong>Gabung rapat</strong>.</li>
      </ol>
      <div className="documentation-callout"><strong>Dua perangkat di satu ruangan</strong><p>Gunakan headset atau matikan mikrofon dan speaker salah satu perangkat agar tidak bergema. Label peserta mengikuti akun/perangkat; pemisahan beberapa suara dari satu mikrofon memerlukan mode ruang rapat dan layanan diarization yang siap.</p></div>
    </section>

    <section className="documentation-section" aria-labelledby="docs-during">
      <div className="documentation-section-heading"><h2 id="docs-during" tabIndex={-1}>3. Saat rapat berlangsung</h2><span>Kontrol utama</span></div>
      <div className="documentation-table-wrap"><table><thead><tr><th>Kebutuhan</th><th>Langkah</th><th>Hasil yang diperiksa</th></tr></thead><tbody>
        <tr><td>Bicara atau berhenti sementara</td><td>Pilih <strong>Mikrofon</strong> / <strong>Aktifkan mic</strong>.</td><td>Ikon mute berubah; peserta lain mendengar saat aktif.</td></tr>
        <tr><td>Melihat ucapan</td><td>Pilih <strong>Chat/Transkrip</strong>. Jika berhenti, buka <strong>Lainnya → Mulai transkrip</strong>.</td><td>Teks sementara bisa berubah. Teks final menjadi dasar notulen.</td></tr>
        <tr><td>Ganti perangkat</td><td>Buka <strong>Lainnya → Perangkat audio &amp; video</strong>.</td><td>Mikrofon/kamera yang dipakai sesuai pilihan.</td></tr>
        <tr><td>Berbagi tampilan</td><td>Pilih <strong>Bagikan layar</strong>, lalu layar atau jendela di dialog browser.</td><td>Tampilan terlihat oleh peserta.</td></tr>
        <tr><td>Merekam video</td><td>Penyelenggara atau cohost pilih <strong>Rekaman</strong>, lalu <strong>Hentikan</strong>.</td><td>Status rekaman aktif; fitur memerlukan layanan perekaman server.</td></tr>
      </tbody></table></div>
      <p className="documentation-after-table">Jika label pembicara perlu diperbaiki, lakukan saat transkrip ruang rapat masih terbuka: tombol edit hanya muncul untuk segmen diarization tertentu dan pengguna yang berhak. Pilih <strong>Keluar</strong> jika hanya ingin meninggalkan ruang. Penyelenggara dapat memilih <strong>Selesai &amp; notulen</strong> untuk menutup rapat dan memulai pembuatan hasil.</p>
    </section>

    <section className="documentation-section" aria-labelledby="docs-results">
      <div className="documentation-section-heading"><h2 id="docs-results" tabIndex={-1}>4. Baca dan bagikan hasil</h2><span>Setelah rapat</span></div>
      <ol className="documentation-steps">
        <li>Penyelenggara memilih <strong>Selesai &amp; notulen</strong>. Tunggu potongan audio terakhir diproses dan AI menyusun hasil.</li>
        <li>Buka <strong>Notulen rapat</strong> dari sidebar, pilih rapat dari riwayat, lalu baca ringkasan, keputusan, tindak lanjut, dan transkrip.</li>
        <li>Periksa isi dan label pembicara sebelum membagikan hasil. Halaman notulen menampilkan transkrip untuk dibaca, tetapi tidak menyediakan tombol edit nama pembicara setelah rapat.</li>
        <li>Pilih <strong>Salin notulen</strong>, <strong>Export JSON</strong>, atau <strong>Export PDF</strong> sesuai kebutuhan.</li>
      </ol>
      <div className="documentation-callout"><strong>Jika hasil belum muncul</strong><p>Halaman dapat menunggu teks final sebelum membuat notulen. Jika AI gagal, pilih <strong>Coba Buat Notulen Lagi</strong>. Periksa hasil sebelum dipakai sebagai catatan rapat resmi.</p></div>
    </section>

    <section className="documentation-section" aria-labelledby="docs-upload">
      <div className="documentation-section-heading"><h2 id="docs-upload" tabIndex={-1}>5. Proses rekaman yang sudah ada</h2><span>Terpisah dari rapat live</span></div>
      <p>Jika rapat sudah direkam sebagai MP4, MP3, atau M4A, buka <strong>Notulen rapat → Unggah Rekaman</strong> bila tersedia untuk akunmu. Proses ini mengekstrak audio lalu membuat transkrip dan notulen dari file menggunakan worker server (seperti Qwen3-ASR 1.7B dan Nemotron-3), bukan mikrofon live.</p>
      <ol className="documentation-steps">
        <li>Pilih file <strong>.mp4</strong>, <strong>.mp3</strong>, atau <strong>.m4a</strong> sesuai batas ukuran pada formulir.</li>
        <li>Isi judul, pilih bahasa Indonesia atau English, lalu pilih model dan pemisah pembicara jika menunya muncul.</li>
        <li>Tekan <strong>Unggah &amp; proses</strong>. Jangan tutup halaman sampai unggahan selesai.</li>
        <li>Pantau <strong>Daftar Rekaman</strong> dan pilih item ketika proses selesai.</li>
      </ol>
    </section>

    <section className="documentation-section" aria-labelledby="docs-models">
      <div className="documentation-section-heading"><h2 id="docs-models" tabIndex={-1}>6. Memilih transkripsi</h2><span>Tergantung kesiapan server</span></div>
      <p>Di panel transkrip saat rapat, buka <strong>Opsi</strong>, lalu pilih <strong>Bahasa Indonesia</strong> atau <strong>English</strong> pada menu <strong>Bahasa</strong>. Belum ada pilihan bahasa campuran. Jika bahasa terkunci, periksa dukungan model yang dipilih.</p>
      <p>Periksa pilihan yang aktif di ruang rapat. Jika tersedia, <strong>Otomatis</strong> memilih layanan sesuai browser dan konfigurasi. <strong>Browser</strong> memakai pengenalan suara perangkat. Untuk <strong>Server</strong>, pilih model yang tersedia jika diminta. Abaikan opsi yang dinonaktifkan di Pengaturan.</p>
      <div className="documentation-table-wrap"><table><thead><tr><th>Pilihan</th><th>Kegunaan</th><th>Periksa dahulu</th></tr></thead><tbody>
        <tr><td>Otomatis</td><td>Memilih transkripsi sesuai kesiapan browser atau default server.</td><td>Izin mikrofon diberikan di browser.</td></tr>
        <tr><td>Browser (Web Speech API)</td><td>Transkripsi ringan per perangkat pada browser berbasis Chromium.</td><td>Izin mikrofon dan dukungan Web Speech API di browser.</td></tr>
        <tr><td>Qwen3-ASR 1.7B · Live (Server)</td><td>Menyalin ucapan langsung dari mikrofon tiap peserta dalam bahasa yang dipilih.</td><td>Status worker Qwen 1.7B Live aktif di server.</td></tr>
        <tr><td>Qwen3-ASR 1.7B + Nemotron-3 (Unggah Rekaman)</td><td>Qwen3-ASR menyalin rekaman MP4, MP3, atau M4A. Nemotron-3 memisahkan pembicara jika diaktifkan.</td><td>Worker Qwen 1.7B unggahan dan diarizer Nemotron-3 siap.</td></tr>
      </tbody></table></div>
      <p className="documentation-after-table">Pada rapat live per perangkat, nama pembicara otomatis mengikuti identitas peserta. Untuk rekaman yang diunggah dengan pemisah pembicara Nemotron-3, label “Pembicara 1/2” berlaku dalam satu berkas rekaman dan perlu ditinjau saat suara bertumpuk.</p>
    </section>

    <section className="documentation-section" aria-labelledby="docs-troubleshooting">
      <div className="documentation-section-heading"><h2 id="docs-troubleshooting" tabIndex={-1}>7. Jika ada kendala</h2><span>Pemeriksaan cepat</span></div>
      <div className="documentation-table-wrap"><table><thead><tr><th>Gejala</th><th>Yang dicoba</th></tr></thead><tbody>{problems.map(([problem, fix]) => <tr key={problem}><td><strong>{problem}</strong></td><td>{fix}</td></tr>)}</tbody></table></div>
      <p className="documentation-after-table">Jika berulang, catat waktu, nama ruang, model terpilih, dan pesan kesalahan. Jangan membagikan token akses atau kunci API.</p>
    </section>

    <section className="documentation-section" aria-labelledby="docs-architecture">
      <div className="documentation-section-heading"><h2 id="docs-architecture" tabIndex={-1}>Arsitektur dan status fitur</h2><span>Untuk pembaca teknis</span></div>
      <p>Browser memakai Express API untuk akses dan data rapat. LiveKit membawa audio/video antarperangkat; worker STT mengubah audio menjadi teks, PostgreSQL dan MinIO menyimpan metadata serta berkas rekaman, dan LLM menyusun notulen dari transkrip final.</p>
      <figure className="documentation-figure"><img src={asset + 'architecture.svg'} alt="Diagram arsitektur BaliCall: browser, Express API, LiveKit, Egress, PostgreSQL, worker STT, dan LLM." /><figcaption>Alur komponen BaliCall.</figcaption></figure>
      <div className="documentation-planned-box">
        <h3>Pemrosesan batch rekaman &amp; diarisasi pembicara</h3>
        <p>Untuk berkas rekaman rapat atau audio ruang, pipeline batch server memisahkan jalur audio, menentukan giliran bicara menggunakan Nemotron-3, dan mengubah ucapan menjadi teks menggunakan Qwen3-ASR 1.7B sebelum menyusun notulen AI.</p>
        <figure className="documentation-figure"><img src={asset + 'batch-flow.svg'} alt="Alur rekaman audio seluruh peserta, Nemotron, Qwen ASR, transkrip batch, dan notulen." /><figcaption>Alur batch dari rekaman audio hingga transkrip dan notulen.</figcaption></figure>
      </div>
      <p className="documentation-caption"><Mic2 size={15} /> Kesiapan server deploy perlu diuji pada lingkungan rapat; panduan ini bukan sertifikasi produksi.</p>
    </section>
    <footer className="documentation-footer"><FileText size={15} /> Panduan BaliCall · Diperbarui 30 Desember 2026</footer>
  </div>;
}
