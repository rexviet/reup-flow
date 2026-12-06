# Phase 06: Docs và chạy thật end-to-end

## Mục tiêu

Cập nhật tài liệu cho hành vi mới, rồi chạy thật toàn bộ luồng trên stack local trước khi coi là xong.

## Docs

- `docs/admin-dashboard.md`:
  - Đổi mục "Cần xử lý" thành "Thông báo". Giữ bảng mã attention (vẫn là nguồn tạo thông báo).
  - Mô tả đã đọc/chưa đọc, tự resolve, trang `#/notifications` và nút đánh dấu tất cả.
  - Thêm `GET /api/notifications`, `POST /api/notifications/:id/read` và
    `POST /api/notifications/read-all` vào danh sách API.
  - Thêm mục "Follow kênh": công tắc, nhịp poll, watermark, hành vi khi bị chặn.
- `.env.example` và `.env.lite.example`: thêm `NOTIFY_SWEEP_SECONDS`, `FOLLOW_POLL_MINUTES`,
  `FOLLOW_CHANNEL_GAP_SECONDS` và `FOLLOW_PAGE_SIZE` kèm giá trị mặc định.

## Chạy thật

Chạy trên stack lite đang có (`reup-lite`), không dựng stack thứ hai. Database của stack lite là Supabase
(dữ liệu thật). Container `reup-lite-postgres-1` chỉ là client `psql`/`pg_dump`, không phải database.

1. Áp migration bằng `scripts/lite.sh migrate`. Lệnh này tự sao lưu và kiểm tra khôi phục được trước khi
   migrate. Cần người dùng đồng ý trước khi chạy, vì nó ghi lên Supabase.
2. Build lại và khởi động lại chỉ hai service `nest` (downloader) và `web` của stack lite từ code worktree
   này; Temporal, Redis, parser và các service khác giữ nguyên. Ghi lại để trả về code của checkout cũ
   khi xong.
3. Kiểm tra attention: thông báo xuất hiện cho các lỗi đang tồn tại. Bấm một thông báo thì mở đúng trang
   chi tiết video và số chưa đọc giảm.
4. Kiểm tra follow, đặt tạm `FOLLOW_POLL_MINUTES=1`:
   - Bật follow một kênh thật đã tải.
   - Lượt đầu không tạo thông báo.
   - Đặt `follow_watermark` lùi lại trước `create_time` của video mới nhất (thay cho việc đợi kênh đăng
     video mới), đợi một lượt và thấy thông báo.
   - Bấm vào thì mở đúng trang Douyin của video.
5. Kiểm tra "Đánh dấu tất cả đã đọc" và trang "Xem thêm" trên dữ liệu thật.
6. Trả `FOLLOW_POLL_MINUTES` về mặc định và dừng các process đã khởi động.

## Kiểm tra cuối

- Đối chiếu từng tiêu chí nghiệm thu trong `plan.md`, ghi kết quả vào
  `plans/reports/e2e-<date>-notifications-and-channel-follow.md`.
- Review code (spec compliance trước, rồi chất lượng) trước khi mở PR.

## Kết quả (2026-12-06)

Trạng thái: done. Docs và hai file env đã cập nhật, code review đã sửa xong các điểm Medium. Chạy thật
trên `reup-lite`: migration áp sau khi sao lưu và kiểm tra khôi phục, tiêu chí 1, 2, 3, 6, 8 thấy trên
dữ liệu thật; phần còn lại của 3, 4, 5 và tiêu chí 7 dựa vào test tự động. `nest` và `web` đã trả về
image của checkout chính. Chi tiết: [báo cáo e2e](../reports/e2e-261206-notifications-and-channel-follow.md).
