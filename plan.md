# แผนสถาปัตยกรรมและการพัฒนา: BandBox Web Karaoke

> แอปคาราโอเกะบนเว็บแรงบันดาลใจจาก **JBL BandBox Trio** — แยก 4 แทร็กแบบ **Stem AI** (`Vocals`, `Guitar`, `Drums`, `Others`) ปรับระดับเสียงได้อิสระ **0–100%**, ปรับ **Pitch (±6 semitones)** และ **Tempo (0.75x–1.25x)** แบบเรียลไทม์, ซ้อนเนื้อเพลงคาราโอเกะทับ MV, ตรวจจับคลิปคาราโอเกะอัตโนมัติ, จัดคิวผ่าน QR รองรับ **50–100+ คน**, เก็บไฟล์ถาวรบน **Google Drive 5TB** ผ่าน `Code.gs` แบบ Chunked Resumable Upload, แคชลง **IndexedDB** บน Host Tablet, และระบบประมวลผล AI แบบ **2-Lane Priority + 3-Tier Fallback**

---

## 1. ข้อสรุปทางเทคนิคที่ยืนยันแล้ว

| หัวข้อ | การตั้งค่าที่เลือก | รายละเอียด |
| :--- | :--- | :--- |
| **รูปแบบไฟล์เสียงเริ่มต้น** | **`FLAC`** *(Lossless 100%)* | ปรับเปลี่ยนเป็น `FLAC` / `Opus 256k` / `WAV` ได้ในหน้า Settings พร้อมโหมด **แทนที่ไฟล์เดิม (`replace_existing`)** เพื่อลบไฟล์เวอร์ชันเก่าบน Drive แล้วอัปโหลดไฟล์รูปแบบใหม่แทนที่ |
| **Frontend / Domain** | **Next.js (React, TypeScript, Tailwind)** บน **Vercel** | แยกหน้า Host Tablet (`/host/[roomCode]`) และหน้า Guest มือถือเบาพิเศษ (`/join/[roomCode]`) |
| **Database & Realtime** | **Supabase (Free Tier — 5 GB Egress)** | Host เชื่อม Realtime ตรง 1 Connection; Guest 50–100+ คนดึงคิวผ่าน Vercel Edge Cache (`s-maxage=2`) + พักการดึงเมื่อพับหน้าจอ (`visibilitychange`) เพื่อไม่ให้ชนลิมิต 5GB Egress / 200 Connections / 2M Messages |
| **Storage 5TB** | **Google Drive 5TB + `gas/Code.gs`** | ใช้ Scope เฉพาะ **`drive.file`** (ปลอดภัย ไม่เห็นไฟล์ส่วนตัวอื่น), อัปโหลดแบบ **Resumable Chunked Upload** (ชิ้นละ **8 MiB** = ทวีคูณของ `256 KiB`) ยิง `PUT` ตรงเข้า Google Drive, และออกแบบ `StorageAdapter` เผื่อย้ายไป Cloudflare R2 ในอนาคต |
| **Host Local Cache** | **IndexedDB (Default 5 GB LRU)** | แคชครบทั้ง **4 แทร็กเสียง + เนื้อเพลงซิงค์ + เมทาดาต้า** เพลงเดิมเปิดซ้ำใน 0.1 วิโดยไม่กวน Google Drive หรือ Supabase |
| **โหมด MV vs คาราโอเกะสำเร็จรูป** | **Auto-Detect + สลับเองได้** | ถ้าชื่อคลิปมีคำว่า `คาราโอเกะ / Karaoke / Instrumental / Off Vocal / Backing Track` → เล่นโหมด **`karaoke_direct`** (YouTube ตรง ไม่ต้องแยก AI); ถ้าเป็น MV ปกติ → เล่น YouTube MV แบบ **Mute** ซิงค์เวลากับ 4-Stem Web Audio Mixer + ซ้อนตัวหนังสือคาราโอเกะทับ |
| **JBL BandBox Trio Console** | **4 Stems (0–100%) + Pitch/Tempo** | `Vocals`, `Guitar`, `Drums`, `Others` (`bass+piano+other`), Mute/Solo, VU Meter, Pitch `±6 semitones`, Tempo `0.75x–1.25x`, ปุ่ม `Lock Drums Pitch`, ปุ่มปรับ `Lyrics Offset ±0.1s` |

---

## 2. ภาพรวมสถาปัตยกรรม (2-Lane Priority + 3-Tier AI Routing)

```text
[มือถือเพื่อน 50-100+ คน สแกน QR]
   │  • GET /api/rooms/[code]/queue  ──► Vercel Edge Cache (s-maxage=2s) ──► Supabase (1 query / 2s รวมทุกเครื่อง!)
   │  • POST /api/rooms/[code]/queue ──► ตรวจลิงก์ซ้ำ + ตรวจว่าเป็นคาราโอเกะอยู่แล้วไหม
   ▼
[Supabase Postgres + 2-Lane Priority Queue]
   ├─► Lane 1 (ด่วน: Top 3-5 เพลงหน้าคิว + กด Play Next ลัดคิว)
   │     ├─ Tier 0: เจอใน IndexedDB หรือ Google Drive 5TB แล้ว ──► ข้าม AI เล่นทันที!
   │     ├─ Tier 1: Tablet WebGPU (เช็กสเปกก่อน: ข้าม iOS/iPadOS อัตโนมัติกันแท็บเด้ง)
   │     ├─ Tier 2: คอมที่บ้าน (NVIDIA GTX 1060 6GB ผ่าน Cloudflare Tunnel — ฟรี!)
   │     └─ Tier 3: Modal.com Cloud GPU (ทำงานเมื่อคอมบ้านปิด — ห้ามรับ Lane 2!)
   │
   └─► Lane 2 (แอบเก็บคลัง: คิวที่ 6+ และเพลงที่เพื่อนกดลบออก)
         └─ รันเฉพาะบน "คอมที่บ้าน (GTX 1060 6GB)" ตอนที่ Lane 1 ว่างเท่านั้น!
            ❌ ห้ามส่งขึ้น Modal Cloud GPU เพื่อไม่ให้เปลืองเครดิตกับเพลงที่โดนลบ
   │
   ▼ (อัปโหลด 4 แทร็กแบบ Chunk 8 MiB ตรงเข้า Drive ผ่าน sessionUrl จาก Code.gs)
[Google Drive 5TB (เฉพาะโฟลเดอร์ KaraokeApp-Cache)]
   │
   ▼ (Host Tablet ใช้ short-lived drive.file token ดึงเงียบๆ เฉพาะ Top 3-5 เพลงหน้าคิว)
[Host Tablet — IndexedDB Cache + Web Audio 4-Stem Mixer + MV Overlay]
```

---

## 3. โครงสร้างไฟล์ของโปรเจกต์

```text
D:\WebApp\WebApp Karaoke\
├── plan.md                         # แผนสถาปัตยกรรมฉบับนี้
├── .env.example                    # ตัวอย่างตัวแปรระบบทั้งหมด
├── .gitignore
├── supabase/
│   └── schema.sql                  # ตาราง songs_cache, rooms, queue_items, background_jobs + RPC claim_next_job + RLS
├── gas/
│   ├── Code.gs                     # Google Apps Script: initResumableUpload (รองรับแทนที่ไฟล์เดิม), getHostToken, deleteFiles
│   ├── appsscript.json             # Manifest scope: drive.file + script.external_request
│   └── README.md                   # คู่มือ Deploy Code.gs
├── worker/                         # Python AI Worker (รันบน GTX 1060 6GB / 12GB และ Modal Cloud GPU)
│   ├── main.py                     # FastAPI server + Lane 1 Urgent + Lane 2 Idle Wishlist Worker
│   ├── stem_separator.py           # Demucs htdemucs_6s -> 4 stems (FLAC / Opus 256k / WAV)
│   ├── lyrics_engine.py            # Waterfall: LRCLIB -> Web Lyrics -> Whisper Forced Alignment บนแทร็ก Vocals
│   ├── drive_uploader.py           # Chunked Resumable Upload (8 MiB = 32 x 256 KiB) ตรงเข้า Google Drive
│   ├── audio_fetcher.py            # รองรับไฟล์อัปโหลด + yt-dlp (ใช้งานส่วนตัว) + ตรวจจับชื่อคลิปคาราโอเกะ
│   ├── modal_app.py                # Modal.com Serverless GPU (ล็อกรับเฉพาะ Lane 1 เท่านั้น)
│   ├── config.py                   # VRAM_PROFILE=6gb|12gb, DEFAULT_AUDIO_FORMAT=flac
│   ├── requirements.txt
│   └── README.md                   # คู่มือติดตั้งเฉพาะ GTX 1060 6GB (sm_61) + Python 3.12 + FFmpeg + Cloudflare Tunnel
└── web/                            # Next.js (App Router, React, TypeScript, Tailwind)
    ├── src/app/                    # หน้า Landing, Host Stage, Guest QR Join และ API Routes
    ├── src/components/             # BandBoxMixer, StagePlayer, QueuePanel, AddSongDialog, QrShareDialog, SettingsDialog
    └── src/lib/                    # StemMixerEngine (signalsmith-stretch), IndexedDB Cache, Drive Chunk Client, LRC Parser, Room Store
```

---

## 4. ข้อควรระวังเฉพาะฮาร์ดแวร์และเบราว์เซอร์ (บันทึกไว้ป้องกันบั๊ก)

1. **การ์ดจอปัจจุบัน `NVIDIA GeForce GTX 1060 6GB` (สถาปัตยกรรม Pascal `sm_61`) + Python 3.14 บนเครื่อง:**
   * PyTorch 2.7+ (CUDA 12.8) ตัดการรองรับ Pascal `sm_61` ออกแล้ว และ Python 3.14 ยังไม่มี Wheel สำหรับ PyTorch CUDA 12.4
   * **วิธีติดตั้งที่ถูกต้องสำหรับ Worker บนเครื่องนี้:** ใช้ **Python 3.11 หรือ 3.12** คู่กับ **`torch==2.5.1 torchaudio==2.5.1 --index-url https://download.pytorch.org/whl/cu124`** และตั้ง `VRAM_PROFILE=6gb` (`--segment 8` + คืน VRAM หลัง Demucs ก่อนรัน Whisper)
   * เมื่ออัปเกรดเป็นการ์ดจอ **12GB** ในอนาคต เพียงสลับ `.env` เป็น `VRAM_PROFILE=12gb` (`--segment 16` + ค้างโมเดลใน VRAM)
2. **ห้ามตั้ง `Cross-Origin-Embedder-Policy: require-corp` แบบ Global ใน `next.config.ts`:**
   * เพราะจะบล็อกการโหลด **YouTube IFrame MV** บนหน้า Host Stage
3. **Google Drive Resumable Chunk Size:**
   * ทุก Chunk ยกเว้นชิ้นสุดท้ายต้องเป็นจำนวนเท่าของ **`262,144` bytes (256 KiB)** เท่านั้น (ระบบใช้ชิ้นละ `8 MiB = 32 × 256 KiB`) และห้ามแนบ `Authorization` Header ตอนเบราว์เซอร์ยิง `PUT` ตรงเข้า `sessionUrl`
4. **Modern Web Standards:**
   * ใช้ native `<input type="range">` พร้อมแยกกฎ CSS WebKit/Firefox + fallback `@supports not (opacity: progress(...))`
   * ใช้ native `<dialog>` เปิดด้วย `showModal()` พร้อม `overscroll-behavior: contain` บน `:modal` และ `::backdrop` + light-dismiss fallback สำหรับ Safari

---

## 5. แผนการดำเนินงาน (Phases & Verification)

* [x] **Phase 1 — พิมพ์เขียวและโครงสร้างฐานข้อมูล:** `plan.md`, `supabase/schema.sql`, `.env.example`
* [x] **Phase 2 — Google Drive 5TB Gateway:** `gas/Code.gs` + `gas/appsscript.json` (Resumable Chunked Upload + แทนที่ไฟล์เดิม + Host `drive.file` Token)
* [x] **Phase 3 — Python AI Worker & Modal Cloud GPU:** `worker/` (Demucs 6s → 4 stems FLAC/Opus/WAV + LRCLIB/Whisper Sync + 2-Lane Queue + Modal Lane-1 Guard)
* [x] **Phase 4 — Next.js WebApp (Host Tablet + Guest QR):** Web Audio 4-Stem Mixer (`signalsmith-stretch`), Demo 4-Stem Synthesizer, IndexedDB 5GB LRU Cache, MV + Lyrics Overlay, Edge-cached Guest Queue
* [x] **Phase 5 — ทดสอบอัตโนมัติและ Smoke Test:** Unit Tests (Vitest), Next.js TypeScript Production Build, Python `py_compile`, และ Live HTTP Route Smoke Test
