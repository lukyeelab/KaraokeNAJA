# BandBox Web Karaoke

เว็บแอปคาราโอเกะแรงบันดาลใจจาก **JBL BandBox Trio** — แยกเสียง **Stem AI 4 แทร็ก** (`Vocals`, `Guitar`, `Drums`, `Others`) ปรับระดับเสียง **0–100%**, ปรับ **Pitch (±6 semitones)** และ **Tempo (0.75x–1.25x)** แบบเรียลไทม์, ซ้อนเนื้อเพลงคาราโอเกะทับ MV, จัดคิวผ่าน QR รองรับ **50–100+ คน**, เก็บไฟล์ **FLAC (Lossless 100%)** บน **Google Drive 5TB** ผ่าน `Code.gs`, แคชลง **IndexedDB** บน Host Tablet, และระบบประมวลผล AI **2-Lane + 3-Tier Fallback**

ดูพิมพ์เขียวฉบับเต็มได้ที่ [`plan.md`](./plan.md)

## ทดลองใช้งานทันทีบนเครื่องนี้ (ยังไม่ต้องใส่ API Key ก็เล่น 4 Stems + Pitch + เนื้อเพลงได้!)

```powershell
cd "D:\WebApp\WebApp Karaoke\web"
npm run dev
```

เปิดเบราว์เซอร์ไปที่ `http://localhost:3000`:
1. กด **"เปิดเวทีคาราโอเกะ Host ทันที"**
2. กดปุ่ม **"ทดสอบเพลง 4 Stems ทันที"** เพื่อลองหมุนลด Vocals / Guitar / Drums / Others (0–100%), ปรับ Pitch ±6, Tempo และดูเนื้อเพลงคาราโอเกะซิงค์สดๆ
3. กด **"QR ให้เพื่อนเข้าคิว"** แล้วเปิดลิงก์ `/join/[ROOM]` ในอีกแท็บหรือมือถือเพื่อทดสอบระบบคิว, ลัดคิว (Play Next), และ Lane 2 Wishlist

## ตั้งค่าใช้งานจริงเต็มระบบ (Production Setup)

1. **Supabase (Database + Host Realtime):** รันไฟล์ [`supabase/schema.sql`](./supabase/schema.sql) ใน Supabase SQL Editor
2. **Google Drive 5TB (`Code.gs`):** ทำตาม [`gas/README.md`](./gas/README.md) เพื่อ Deploy [`gas/Code.gs`](./gas/Code.gs) (Scope `drive.file`)
3. **Home PC AI Worker (GTX 1060 6GB / 12GB) + Modal Cloud GPU:** ทำตาม [`worker/README.md`](./worker/README.md)
4. **Deploy Frontend บน Vercel:** นำโฟลเดอร์ `web/` ขึ้น Vercel แล้วตั้ง Environment Variables ตาม [`.env.example`](./.env.example)
