# BandBox Karaoke AI Worker (Home PC GTX 1060 6GB / Future 12GB + Auto-Start)

## 1. สภาพแวดล้อมที่ติดตั้งบนเครื่องนี้
* **Python 3.12 Virtualenv:** `D:\WebApp\WebApp Karaoke\worker\.venv`
* **PyTorch CUDA 12.4 (`torch==2.5.1+cu124`):** รองรับการ์ดจอ **NVIDIA GeForce GTX 1060 6GB (Pascal `sm_61`)** เต็มรูปแบบ
* **Model & Temp Cache ทั้งหมดอยู่บนไดรฟ์ `D:`** (`worker\.cache\`) เพื่อไม่ให้กินพื้นที่ไดรฟ์ `C:`
* **Auto-Start บน Windows (วิธีที่ 1):** ลงทะเบียน Task Scheduler ชื่อ **`BandBoxKaraokeWorker`** ให้รันเงียบๆ อัตโนมัติทุกครั้งที่เปิดเข้า Windows (ตอนว่าง Idle กิน GPU **0%**, 0 MB VRAM!)

## 2. การใช้งานประจำวัน
* **เปิดคอมปุ๊บพร้อมใช้ปั๊บ:** ไม่ต้องกดเปิดเอง `http://127.0.0.1:8787/health` จะทำงานเบื้องหลังอัตโนมัติ
* **กดเปิดเองด้วยมือ:** ดับเบิลคลิก `start-worker.bat` (หรือรัน `.\start-worker.ps1 -QuickTunnel` เพื่อทดสอบ Quick Tunnel ชั่วคราว)
* **ปิดการทำงานอัตโนมัติ / หยุด Worker:** รัน `.\uninstall-autostart.ps1`
* **ดู Log การทำงาน:** `worker\logs\worker.log` และ `worker\logs\tunnel.log`

## 3. ตั้งค่า Cloudflare Named Tunnel (ฟรี — ได้ลิงก์คงที่สำหรับ Vercel)
1. ไปที่ [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/) → **Networks → Tunnels → Create a tunnel → Cloudflared**
2. ตั้งชื่อ Tunnel (เช่น `bandbox-home-pc`) → คัดลอก **Token** (หลังคำว่า `--token ...`)
3. ผูก Public Hostname (เช่น `karaoke-worker.yourdomain.com` ชี้ไปที่ `http://localhost:8787`)
4. นำ Token มาวางใน `worker\.env`:
   ```env
   CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...
   ```
5. รัน `.\uninstall-autostart.ps1` แล้ว `.\install-autostart.ps1` (หรือรีสตาร์ทคอม) → Named Tunnel จะออนไลน์อัตโนมัติทุกครั้งที่เปิดเครื่อง!

## 4. เมื่ออัปเกรดเป็นการ์ดจอ 12GB ในอนาคต
แก้ใน `worker\.env` บรรทัดเดียว:
```env
VRAM_PROFILE=12gb
```
ระบบจะขยับ `--segment 16` + Whisper `medium` (`float16`) ให้เร็วขึ้นเกือบ 2 เท่าทันที!

## 5. Deploy Tier 3 — Modal.com Cloud GPU (สำรองตอนปิดคอมที่บ้าน)
```powershell
.\.venv\Scripts\pip.exe install modal
.\.venv\Scripts\modal.exe setup
.\.venv\Scripts\modal.exe deploy modal_app.py
```
> `modal_app.py` ล็อกรับเฉพาะ **Lane 1** (ปฏิเสธ Lane 2 ด้วย HTTP 400) จึงไม่เปลืองเครดิตกับเพลงที่เพื่อนลบคิวครับ
