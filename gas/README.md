# คู่มือติดตั้ง Google Apps Script (`Code.gs`) สำหรับ Google Drive 5TB

1. ไปที่ [script.google.com](https://script.google.com/) ด้วยบัญชี Google ที่มีพื้นที่ **5TB** แล้วสร้างโปรเจกต์ใหม่ชื่อ `BandBox Karaoke Drive Gateway`
2. เปิด **Project Settings (รูปเฟือง)** → ติ๊กเปิด **Show "appsscript.json" manifest file in editor**
3. คัดลอกเนื้อหาจาก [`appsscript.json`](./appsscript.json) และ [`Code.gs`](./Code.gs) ไปวางแทนไฟล์เดิม
4. ในหน้า **Project Settings** → เลื่อนลงมาที่ **Script Properties** → กดเพิ่ม Property:
   * **Property:** `GAS_SHARED_SECRET`
   * **Value:** ตั้งรหัสสุ่มยาวๆ (เช่น 32+ ตัวอักษร) แล้วนำไปใส่ค่าเดียวกันใน `.env` ของ Vercel และ Python Worker
5. กด **Deploy → New deployment → Web app**:
   * **Execute as:** `Me` (บัญชี 5TB ของคุณ)
   * **Who has access:** `Anyone` *(ปลอดภัยเพราะทุกคำสั่งต้องส่ง `GAS_SHARED_SECRET` ผ่าน Backend และจำกัด Scope เฉพาะ `drive.file`)*
6. กด Authorize สิทธิ์ (จะขอสิทธิ์เฉพาะไฟล์ที่แอปสร้างเท่านั้น ไม่แตะไฟล์ส่วนตัวอื่น) แล้วคัดลอก **Web app URL** ไปใส่ใน `GAS_WEBAPP_URL`
