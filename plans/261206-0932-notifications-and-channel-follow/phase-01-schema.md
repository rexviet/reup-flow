# Phase 01: Schema

**Trạng thái:** done (2026-12-06)

## Mục tiêu

Tạo bảng `notifications` và thêm cột follow vào `profiles`. Migration SQL và Drizzle phải khớp nhau.

## File

- Tạo `services/downloader/migrations/261206-notifications.sql` và `261206-notifications.down.sql`.
- Sửa `services/downloader/src/db/schema.ts`.
- Sửa `scripts/apply-migrations.sh` để thêm migration mới vào cuối danh sách (sau `261203-outfit-node-canvas.sql`).
- Test: `services/downloader/test/db/schema-migration.spec.ts` (đã so SQL với Drizzle theo cả hai chiều).

## Nội dung migration

```sql
BEGIN;

CREATE TABLE notifications (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text        NOT NULL CHECK (kind IN ('attention', 'channel_new_video')),
  -- Một sự kiện chỉ tạo một thông báo; insert dùng ON CONFLICT DO NOTHING.
  dedupe_key   text        NOT NULL UNIQUE,
  title        text        NOT NULL,
  body         text        NOT NULL DEFAULT '',
  target_type  text        NOT NULL CHECK (target_type IN ('video', 'channel', 'external')),
  target_ref   text        NOT NULL,
  created_at   timestamptz(3) NOT NULL DEFAULT now(),  -- mili giây, khớp Date của JS cho cursor
  read_at      timestamptz,
  resolved_at  timestamptz
);

-- Danh sách và phân trang keyset (created_at, id).
CREATE INDEX notifications_recent_idx ON notifications (created_at DESC, id DESC);
-- Đếm số chưa đọc và resolve: chỉ giữ thông báo chưa đọc.
CREATE INDEX notifications_unread_idx ON notifications (created_at) WHERE read_at IS NULL;

ALTER TABLE profiles ADD COLUMN followed boolean NOT NULL DEFAULT false;
-- create_time của video mới nhất đã thấy khi poll; NULL nghĩa là lượt kế tiếp chỉ ghi mốc.
ALTER TABLE profiles ADD COLUMN follow_watermark timestamptz;

COMMIT;
```

- Quyền: chỉ downloader đọc và ghi `notifications`, nên không grant gì cho `localization` (giống các bảng
  `outfit_*`, `product_matches`).
- File down: drop hai cột và bảng.
- Đặt tên bảng không qualify schema, theo quy ước của các migration downloader.

## Các bước

- [x] 1. Thêm bảng và cột vào Drizzle `schema.ts`; chạy `schema-migration.spec.ts`, phải đỏ vì thiếu SQL.
- [x] 2. Viết migration SQL; test xanh, kể cả kiểm partial index (`WHERE read_at IS NULL`) nếu spec có kiểm
   predicate như với `videos_pending_claim_idx`.
- [x] 3. Chạy file down rồi up lại trên schema test để chắc migration đảo ngược được.

## Kiểm tra

- `pnpm --filter downloader test -- test/db/schema-migration.spec.ts` xanh.

## Kết quả

- Thêm mục `261206-notifications.sql` vào `scripts/migration-evidence.sql` (thiếu thì `apply-migrations.sh`
  báo "Unknown migration"), và cập nhật `scripts/tests/apply-migrations.test.sh` (22 → 23, chuỗi down).
- `created_at` dùng `timestamptz(3)` theo góp ý review: cursor keyset ở phase 02 đi qua `Date` (mili giây).
- `schema-migration.spec.ts` 31/31 xanh; down rồi up lại chạy trong spec và trên một DB nháp của
  `reup-test-pg` (evidence trả t/f/t). `apply-migrations.test.sh` chưa chạy vì nó dùng postgres của docker
  compose.

## Rollback

Chạy `261206-notifications.down.sql`. Chưa có dữ liệu nào phụ thuộc bảng này.
