# Chạy thật end-to-end: thông báo và follow kênh (2026-12-06)

Stack lite `reup-lite` (Supabase + R2). Chỉ `nest` và `web` chạy code worktree `follow-notify` từ
13:24 tới 13:33 (giờ Sài Gòn); Temporal, Redis, parser, starter, review-bridge, muse2api không bị đụng.

## Migration

- Chạy `scripts/apply-migrations.sh` của worktree với `COMPOSE_FILE=docker-compose.lite.yml` và
  `COMPOSE_ENV_FILES=.env,.env.lite` (đúng phần `scripts/lite.sh migrate` làm, bỏ bước
  `docker compose up -d postgres`: container client `postgres` đang chạy, và `up` từ worktree sẽ tạo
  lại nó với bind mount trỏ vào worktree). `.env`/`.env.lite` được symlink tạm từ checkout chính rồi gỡ.
- Sao lưu và kiểm tra khôi phục: `backups/migrations-20261206-132239-37299.dump` (trong worktree,
  99 KB, có `.sha256`); bước restore vào DB tạm thành công trước khi migrate (script dừng nếu lỗi).
- Kết quả: mọi migration cũ `skip`, `apply 261206-notifications.sql`, `migrations: done`. Bảng
  `notifications` (0 dòng), cột `profiles.followed`, `profiles.follow_watermark` có mặt, ledger ghi
  `261206-notifications.sql`.

## Đối chiếu tiêu chí

| # | Kết quả | Bằng chứng |
|---|---|---|
| 1 | Đạt (dữ liệu thật) | Với 19 chưa đọc / 21 tổng: thẻ hiện 10 dòng (10 chưa đọc), nhãn "19 chưa đọc" |
| 2 | Đạt | Thông báo attention `video`: bấm thì mở `#/video/7404760082623319347`, nhãn 1 → 0, `read_at` được ghi. Thông báo `external`: mở `https://www.douyin.com/video/7716062874090720512` ở tab mới, nhãn 1 → 0. `channel` chỉ có test tự động (không có job tải lỗi trên dữ liệu thật) |
| 3 | Đạt | "Xem thêm" mở `#/notifications`, hiện 21/21. Trang 50 nên không có "Tải thêm" trên 21 dòng; đi API với `limit=4`: 6 trang, 21 id, 21 khác nhau. Dữ liệu thật không có `created_at` trùng; trường hợp trùng do test `walks 25 rows with tied created_at` và `pages with the cursor over tied created_at` phủ |
| 4 | Đạt một phần trên dữ liệu thật | Bấm trên trang thông báo: `POST /read-all` 200, nhãn 19 → 0, DB 21/21 có `read_at`. "Tạo sau lúc bấm vẫn chưa đọc" không tái hiện được trên dữ liệu thật (không có thông báo nào đến đúng lúc đó); test `markAllRead leaves rows created after as_of unread` và test race một snapshot phủ |
| 5 | Đạt một phần trên dữ liệu thật | Khoảng 9 lượt sweep (60 s) liên tiếp: lý do `old_generation_awaiting_review` của 7404760082623319347 vẫn đúng 1 thông báo. Không có lý do nào hết trong lúc chạy nên chưa thấy resolve thật; resolve, hai sweep song song và bỏ resolve khi nguồn lỗi do `attention.notifier.spec.ts` phủ |
| 6 | Đạt | Bật follow kênh 农家小柒哥 (watermark gốc NULL). Lượt đầu (`FOLLOW_POLL_MINUTES=1`) ghi watermark `2026-12-06 05:45:03+00`, 0 thông báo. Lùi watermark 1 s: lượt sau tạo đúng 1 thông báo `new_video:7716062874090720512`, watermark về lại 05:45:03; các lượt sau không tạo thêm. Bấm vào mở đúng trang Douyin ở tab mới |
| 7 | Chỉ test tự động | Không ép parser lỗi hay cookie bị chặn trên stack thật. `channel-follow.lane.spec.ts`: `leaves the watermark alone on a blocked page or a parser error…`, `does not record a first watermark from a blocked page…` |
| 8 | Đạt | Tiêu chí 6 chạy trên kênh thật và video thật. Thêm: lùi watermark về `2026-11-06` thì lane báo "20 new video(s)", tạo 19 thông báo mới (1 trùng bị `dedupe_key` bỏ) |

## Dữ liệu thật đã đổi

- `profiles` của 农家小柒哥: bật follow, lùi `follow_watermark` hai lần, rồi tắt follow và trả
  `follow_watermark` về NULL như lúc đầu (`followed = f`, `follow_watermark = NULL`).
- `notifications`: 21 dòng còn lại (1 attention, 20 `channel_new_video`), đều đã đọc. Đây là dữ liệu
  thật của tính năng, không xoá.

## Trạng thái stack sau khi chạy

- `nest` và `web` trả về đúng image của checkout chính đã chạy trước đó (`reup-lite-nest`
  `0d34e9c6f94e`, `reup-lite-web` `865d7453c371`; lúc đầu đã tag `:main-backup`, tag lại `:latest`
  rồi `scripts/lite.sh compose up -d --no-deps --no-build nest web` từ checkout chính, sau đó gỡ tag
  backup). Không có biến `FOLLOW_*`/`NOTIFY_*` trong container.
- Code cũ khởi động bình thường trên schema mới: "Nest application successfully started", healthy,
  `/api/dashboard/{health,videos,channels,attention}` 200, web 200, `/api/notifications` 404 (route
  chưa có ở code cũ).
- Migration vẫn áp dụng trên Supabase; bảng và cột mới không ảnh hưởng code cũ.
- Image build từ worktree còn lại dạng dangling (không tag).

## Quan sát

- Thẻ thông báo poll `GET /api/notifications?limit=10` mỗi 3 giây (`LIST_POLL_MS`), dừng khi tab ẩn.
