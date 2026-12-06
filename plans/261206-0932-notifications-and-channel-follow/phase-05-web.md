# Phase 05: Web

**Trạng thái:** done (2026-12-06). Kiểm tra tay trên trình duyệt (tiêu chí 1–4) dời sang phase 06, vì backend có dữ liệu duy nhất là stack lite. Nhật ký: [journal](../journals/2026-12-06-web-notifications-card-notifications-page-and-follow-switch.md).

## Mục tiêu

Thay `AttentionList` bằng thẻ thông báo, thêm trang `#/notifications`, thêm công tắc follow và nút
"Thử lại job" trong ChannelsPanel.

## File

- Sửa `services/web/src/api/types.ts` và `api/client.ts`: kiểu `NotificationItem`, `NotificationsPage`;
  hàm `getNotifications`, `markNotificationRead`, `markAllNotificationsRead`; `ChannelItem.followed`; `setFollowed(secUserId, followed)` đặt cạnh `setAutoLocalize` đang có (cùng gọi `PATCH /api/profiles/:id`).
- Tạo `services/web/src/notifications/`:
  - `useNotifications.ts`: lấy trang đầu theo nhịp poll hiện tại (`usePolling`, tạm dừng khi tab ẩn) và
    tải thêm theo cursor.
  - `NotificationRow.tsx`: một dòng, dùng chung cho thẻ và trang.
  - `NotificationsCard.tsx`: thẻ trên dashboard.
  - `NotificationsPage.tsx`: trang `#/notifications`.
  - `open-notification.ts`: đánh dấu đã đọc rồi điều hướng theo target.
- Sửa `App.tsx` (`routeFromHash`) và kiểu `Route` trong `components/AppShell.tsx`: thêm route
  `#/notifications`, và đọc `#/?channel=<sec_user_id>` cho dashboard. Thêm mục "Thông báo" vào thanh bên
  của `AppShell`, theo cách các route `#/products` và `#/outfit` đang làm.
- Sửa `dashboard/DashboardPage.tsx`: thay `AttentionList` bằng `NotificationsCard`; truyền `channel` từ
  route xuống `ChannelsPanel`.
- Sửa `dashboard/ChannelsPanel.tsx`: công tắc "Follow" cạnh "Tự localize"; nút "Thử lại job" trên dòng
  kênh có job tải lỗi; khi có `channel` thì cuộn tới dòng đó và làm nổi bật.
- Xoá `AttentionList.tsx` và các test chỉ dành cho nó. Giữ `useAttention` và
  `GET /api/dashboard/attention` vì sweep ở phase 03 vẫn dùng phần server; chỉ bỏ hook phía web nếu không
  còn ai gọi.

## Hành vi

- **Thẻ thông báo:**
  - Tiêu đề "Thông báo" và nhãn "N chưa đọc" lấy từ `unread_count`, không đếm trên các dòng đang hiện.
  - Nút "Đánh dấu tất cả đã đọc" (ẩn khi N = 0) và nút "Xem thêm" (link `#/notifications`).
  - Tối đa 10 dòng mới nhất; khi chưa có gì thì hiện "Chưa có thông báo".
- **Một dòng:**
  - Dòng chưa đọc có chấm màu và tiêu đề đậm; dòng đã resolve hiện nhãn nhỏ "đã xử lý".
  - Hiện thời gian tương đối và tên kênh nếu có trong body.
  - Toàn dòng là một nút bấm, dùng được bằng bàn phím.
- **Bấm vào dòng:**
  1. Nếu chưa đọc: cập nhật lạc quan ở UI (dòng thành đã đọc, N giảm 1), gọi `POST .../read`. Gọi lỗi thì
     trả lại trạng thái cũ và hiện thông báo lỗi bằng `ActionNotice`.
  2. Điều hướng:
     - `video`: `#/video/<id>`.
     - `channel`: `#/?channel=<sec_user_id>`.
     - `external`: `window.open(url, '_blank', 'noopener,noreferrer')`. Gọi `open` ngay trong handler
       click, trước khi `await`, để trình duyệt không chặn popup.
- **Đánh dấu tất cả:** gửi lại đúng trường `as_of` mà `GET /api/notifications` trả cho trang đầu đang hiện
  (đồng hồ server, không dùng `new Date()` của trình duyệt), rồi tải lại.
- **Trang `#/notifications`:** cùng tiêu đề, số đếm và nút đánh dấu tất cả. Danh sách có nút "Tải thêm"
  mỗi lần 50, ẩn khi `next_cursor` null. Thêm route này vào thanh bên.

## Các bước (TDD)

Viết test (Vitest + Testing Library, theo `DashboardPage.test.tsx`) trước, với fetch giả trả đúng hình
dạng API ở phase 02:

1. Thẻ hiện 10 dòng và "12 chưa đọc" khi `unread_count` là 12.
2. Bấm dòng chưa đọc gọi `read`, số đếm thành 11, `location.hash` đổi đúng theo từng loại target.
3. Target `external` gọi `window.open` với URL Douyin và `noopener`.
4. API `read` lỗi thì dòng trở lại chưa đọc và có thông báo lỗi.
5. "Đánh dấu tất cả" gửi `as_of` và số đếm về 0 sau khi tải lại.
6. Trang thông báo: "Tải thêm" nối trang tiếp theo, không trùng dòng, nút biến mất ở trang cuối.
7. ChannelsPanel: bật Follow gọi `PATCH /api/profiles/:id` với `{ followed: true }`; `#/?channel=x` làm
   nổi bật dòng x; nút "Thử lại job" gọi đúng API retry job đang có.
8. `routeFromHash` nhận `#/notifications` và `#/?channel=...`.

## Kiểm tra

- [x] `pnpm --filter web test` cho các file trên, `pnpm --filter web lint`, `pnpm --filter web build` xanh (310/310).
- [ ] Mở dashboard bằng trình duyệt, kiểm tra tay các tiêu chí 1 tới 4 của plan (làm ở phase 06).
