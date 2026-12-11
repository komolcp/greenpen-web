# CLAUDE.md — greenpen-web (repo สาธารณะ)

## ภาพรวม
- หน้าเว็บของ **GreenPen Journal** (PWA) บน GitHub Pages: `index.html` + `api.js` (หลังบ้านในเบราว์เซอร์ คุย Supabase ตรง) + `pa.js` (คำนวณ PA)
- repo ส่วนตัวคู่กัน: `komolcp/greenpen-trading` (EA MT5, SQL `supabase/greenpen/*.sql`, คู่มือ `docs/NEW-SYSTEM.md`, บริบทเต็มใน CLAUDE.md ของ repo นั้น)
- **repo นี้เป็นสาธารณะ** → ห้ามใส่ความลับ (Secret key, EA Token, อีเมล, ข้อมูลเทรด, ผลทดสอบ, โค้ด EA) ลงที่นี่เด็ดขาด

## วิธีทำงาน
- ตอบผู้ใช้เป็นภาษาไทย · ระยะราคาเรียกว่า "จุด" (1 จุด = 0.01)
- push/merge เข้า `main` = เว็บจริงอัปเดตทันที → ทำใน branch + Pull Request และรอผู้ใช้สั่ง "ลงมือทำ" ก่อน merge
- ล็อกอิน Supabase Auth · สิทธิ์ตาม `gp_owners` + RLS · EA ส่งเข้า `rpc/gp_ea` → `gp_mt5_inbox` → `api.js` รวมเข้า `gp_trades` ตอนเปิดแอป
- แก้ schema ต้องแก้ SQL ใน repo ส่วนตัว (`supabase/greenpen/`) ให้ตรงกัน
- ทดสอบ: `node` + mock supabase สำหรับ `api.js` · เปิดหน้าใน Chromium (Playwright) ดู error
