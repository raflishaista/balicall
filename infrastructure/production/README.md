# Panduan Deploy BaliCall — Arsitektur 5 VM

Topologi:
1. **VM PostgreSQL** — Database utama (`5432`)
2. **VM MinIO** — Object Storage rekaman Egress & upload MP3/MP4 (`9000` API, `9001` Console)
3. **VM LiveKit (+ Redis)** — SFU real-time WebRTC (`7880`, `7881`, UDP `50000-60000`, Redis `6379`)
4. **VM Egress** — Worker headless Chrome + encoder MP4/OGG (min. 4 vCPU / 4 GB RAM, disarankan 16 vCPU / 16 GB RAM)
5. **VM BaliCall** — Backend Node.js + Frontend Web (`3001` / reverse proxy `443`)

## Matrix Firewall Port Antar VM

| Sumber | Tujuan | Port | Keterangan |
| :--- | :--- | :--- | :--- |
| VM Egress | VM LiveKit | TCP `7880, 7881, 6379` & UDP `50000–60000` | WebRTC + Redis queue |
| VM Egress | VM MinIO | TCP `9000` | Upload langsung hasil rekaman MP4/OGG |
| VM BaliCall | VM LiveKit | TCP `7880` | RoomService & EgressClient API |
| VM BaliCall | VM MinIO | TCP `9000` | Upload MP3/MP4, HeadObject, & Proxy Streaming |
| VM BaliCall | VM PostgreSQL | TCP `5432` | Database utama |
| VM LiveKit | VM BaliCall | TCP `443` (atau `3001`) | Webhook `/api/livekit/webhook` (`egress_ended`, absensi) |

## Urutan Deploy

1. **VM PostgreSQL**: Pastikan database & user siap.
2. **VM MinIO**: Jalankan `docker compose up -d`. (Bucket `recordings` akan dibuat otomatis oleh BaliCall saat startup/upload pertama, atau bisa dibuat manual di Console `:9001`).
3. **VM LiveKit**: Isi `<IP_VM_LIVEKIT>`, `<REDIS_PASSWORD>`, `<LIVEKIT_API_KEY>`, `<LIVEKIT_API_SECRET>`, dan URL webhook `/api/livekit/webhook` di `livekit.yaml`, lalu jalankan `REDIS_PASSWORD=... docker compose up -d`.
4. **VM Egress**: Isi `config.yaml` dengan Redis & LiveKit yang sama persis, lalu jalankan `docker compose up -d`.
5. **VM BaliCall**: Isi `server/.env`:
   ```env
   DATABASE_URL=postgresql://<user>:<pass>@<IP_VM_POSTGRES>:5432/<db>
   LIVEKIT_URL=wss://<DOMAIN_LIVEKIT>
   LIVEKIT_INTERNAL_URL=ws://<IP_VM_LIVEKIT>:7880
   LIVEKIT_API_KEY=<LIVEKIT_API_KEY>
   LIVEKIT_API_SECRET=<LIVEKIT_API_SECRET>

   MINIO_ENDPOINT=http://<IP_VM_MINIO>:9000
   MINIO_ACCESS_KEY=<MINIO_USER>
   MINIO_SECRET_KEY=<MINIO_PASSWORD>
   MINIO_BUCKET=recordings
   MINIO_REGION=us-east-1
   MINIO_FORCE_PATH_STYLE=true
   ```
   Jalankan `npm run build` lalu start/restart backend BaliCall, dan verifikasi di `GET /api/health` bahwa `storage.provider === "minio"` dan `storage.ready === true`.