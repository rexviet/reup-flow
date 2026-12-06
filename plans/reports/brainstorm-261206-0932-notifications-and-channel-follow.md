# Brainstorm: thông báo trên dashboard và follow kênh Douyin

Ngày 2026-12-06, branch `follow-notify` (từ `main` 00b58ce). Thiết kế đã được duyệt.

## Vấn đề và yêu cầu

Hộp "Cần xử lý khẩn cấp" (`services/web/src/dashboard/AttentionList.tsx`) không lưu gì: mỗi lần đọc,
server tính lại từ trạng thái hiện tại (`GET /api/dashboard/attention`), video hết lỗi là biến mất. Người
dùng muốn chuyển nó thành thông báo:

- Dashboard hiện 10 thông báo mới nhất, kèm số thông báo chưa đọc trên toàn bộ (có thể nhiều hơn 10).
- Nút "Xem thêm" mở một màn khác để tải thêm.
- Mỗi thông báo có trạng thái chưa đọc/đã đọc và bấm vào được. Bấm thì mở màn đã gây ra thông báo
  (thường là chi tiết video) và đánh dấu đã đọc nếu chưa.
- Có nút "Đánh dấu tất cả đã đọc".
- Follow kênh Douyin đã tải trước đó. Kênh có video mới thì tạo thông báo; bấm vào mở trang Douyin
  của video.
- Có interface `INotifiable` với hàm `createNotification` để nhiều luồng dùng chung.

## Hiện trạng liên quan

- Các mã attention đến từ nhiều nơi. Downloader (TS) có lỗi tải. Localization (Python/Temporal) có
  run lỗi, `needs_human`, mismatch. Review worker có render lỗi. Các mã `stuck`, `lost` và `retrying`
  không có sự kiện nào, chỉ suy ra được từ trạng thái.
- Bảng `profiles` đã chứa mọi kênh từng tải và đã có công tắc `auto_localize` hiện trong
  `ChannelsPanel`.
- Lane enumerate duyệt toàn bộ kênh. Để follow chỉ cần trang đầu (`fetchUserPostPage(secUserId, 0, n)`).
- Web dùng hash route (`App.tsx`): hiện chỉ có `#/video/<id>` và dashboard.

## Các hướng đã cân nhắc

| Hướng | Ưu | Nhược |
|---|---|---|
| **A. Sweep trong downloader (đã chọn)** | Không sửa Python. Có đủ mọi mã, kể cả `stuck`/`lost`. Dùng lại logic attention có sẵn. Một nơi ghi duy nhất. | Thông báo trễ tối đa một chu kỳ sweep (60 giây). |
| B. Mỗi luồng tự gọi createNotification | Thông báo đến ngay. | Phải làm `INotifiable` cả ở TS lẫn Python và cấp quyền ghi cho role `localization`. Các mã suy ra từ trạng thái vẫn cần sweep. |
| C. Kết hợp A và B | Linh hoạt. | Có hai đường ghi khi chưa cần. Có thể nâng cấp từ A lên sau, vì cùng interface và cùng bảng. |

## Giải pháp đã chốt

### Dữ liệu (migration mới của downloader, có file down)

- **Bảng `notifications`:**
  - Cột: `id uuid`, `kind` (`attention` | `channel_new_video`), `dedupe_key text UNIQUE`, `title`,
    `body`, `target_type` (`video` | `channel` | `external`), `target_ref`, `created_at`,
    `read_at` (null nghĩa là chưa đọc), `resolved_at`.
  - Index `(created_at DESC, id)` để phân trang theo keyset.
  - Partial index `WHERE read_at IS NULL` để đếm số chưa đọc.
- **`profiles` thêm hai cột:**
  - `followed boolean NOT NULL DEFAULT false`.
  - `follow_watermark timestamptz`: `create_time` của video mới nhất đã thấy.
- Cập nhật Drizzle `src/db/schema.ts` cùng lúc; `schema-migration.spec.ts` sẽ bắt mọi lệch.

### `INotifiable`

```ts
interface NotificationDraft {
  kind: 'attention' | 'channel_new_video';
  dedupeKey: string;
  title: string;
  body: string;
  target: { type: 'video'; awemeId: string } | { type: 'channel'; secUserId: string } | { type: 'external'; url: string };
}
interface INotifiable {
  createNotification(draft: NotificationDraft): Promise<Notification | null>;
}
```

- `NotificationService` implement interface này. Lệnh insert dùng `ON CONFLICT (dedupe_key) DO NOTHING`,
  nên gọi nhiều lần cũng chỉ tạo một thông báo; hàm trả `null` khi thông báo đã tồn tại.
- Các luồng nhận `INotifiable` qua DI token, không phụ thuộc vào implementation.
- **AttentionNotifier:**
  - Chạy mỗi 60 giây (env).
  - Dùng lại phần tính attention của dashboard service.
  - Key là `attention:<aweme_id>:<code>:g<generation>` cho video và `job:<job_id>:<code>` cho job tải.
  - Lý do không còn xuất hiện nữa thì thông báo được gán `resolved_at` và `read_at`. Thông báo vẫn nằm
    trong lịch sử nhưng không còn tính vào số chưa đọc.
  - Chạy lại tạo generation mới, nên lỗi mới vẫn tạo thông báo mới.
- **ChannelFollowNotifier:**
  - Chạy mỗi 30 phút (env). Mỗi kênh `followed` gọi một request trang đầu; các kênh cách nhau vài giây.
  - Lần kiểm tra đầu tiên sau khi bật follow chỉ ghi watermark, không tạo thông báo.
  - Những lần sau, mỗi video có `create_time` lớn hơn watermark tạo một thông báo với key
    `new_video:<aweme_id>` và target `https://www.douyin.com/video/<aweme_id>`. Sau đó nâng watermark.
  - Video ghim có `create_time` cũ, nên watermark tự bỏ qua chúng.
  - Kênh bị chặn (cookie) hoặc parser lỗi thì bỏ qua lượt đó và ghi log; watermark giữ nguyên.

### API

- `GET /api/notifications?limit=10&before=<cursor>` trả `{ items, unread_count, next_cursor }`.
- `POST /api/notifications/:id/read`: chỉ cập nhật khi `read_at` đang null, gọi lại không sao.
- `POST /api/notifications/read-all`: đánh dấu mọi thông báo chưa đọc có `created_at` không sau thời
  điểm gọi.
- `POST /api/dashboard/channels/:secUserId/follow` với body `{ followed }`. Bật lại sau khi tắt thì
  watermark bị xoá, để lần đầu chỉ ghi watermark mới.
- `GET /api/dashboard/channels` trả thêm `followed`.

### Giao diện

- **Thẻ "Thông báo"** thay cho `AttentionList`:
  - 10 thông báo mới nhất, nhãn "N chưa đọc" lấy từ `unread_count`.
  - Thông báo chưa đọc có chấm màu và chữ đậm.
  - Có nút "Đánh dấu tất cả đã đọc" và nút "Xem thêm" (mở `#/notifications`).
  - Poll theo nhịp hiện tại của dashboard.
- **Bấm vào thông báo:** đánh dấu đã đọc, rồi điều hướng theo target:
  - `video`: mở `#/video/<id>`.
  - `channel`: mở `#/?channel=<sec_user_id>`, cuộn tới dòng kênh trong ChannelsPanel.
  - `external`: mở trang Douyin ở tab mới.
- **Route `#/notifications`:** danh sách đầy đủ có nút "Tải thêm" (mỗi lần 50), cũng có
  "Đánh dấu tất cả đã đọc".
- **ChannelsPanel:**
  - Thêm công tắc "Follow" cạnh "Tự localize".
  - Thêm nút "Thử lại job" trên dòng kênh có job tải lỗi (chuyển từ hộp cũ sang).
- Các nút gợi ý nhanh trên từng video (Chạy lại/Render lại) bị bỏ khỏi thẻ, vì trang chi tiết video
  đã có các thao tác này.

## Không làm

- Không gửi thông báo ra ngoài (Telegram/Slack/email).
- Không tự tải video mới của kênh follow.
- Không sửa code Python/localization hay review worker.

## Rủi ro

- Sweep mỗi phút đọc Temporal và Postgres giống lúc mở dashboard. Với một admin thì ổn. Khi một nguồn
  không đọc được (attention có dấu `?`), sweep không được resolve thông báo nào, để tránh tự đóng nhầm.
- Lượt sweep đầu tiên sau khi deploy tạo thông báo cho mọi lỗi đang tồn tại. Lần này là chủ ý.
- Request follow dùng chung cookie với enumerate; nhịp 30 phút và giãn cách giữa các kênh giữ tải thấp.
- Hai instance downloader cùng chạy sweep vẫn an toàn nhờ `dedupe_key` unique.

## Tiêu chí nghiệm thu

1. Dashboard hiện tối đa 10 thông báo mới nhất. "N chưa đọc" đúng khi có hơn 10 thông báo chưa đọc.
2. Bấm vào một thông báo chưa đọc: nó thành đã đọc, số đếm giảm 1, và mở đúng màn đích theo target.
3. "Xem thêm" mở `#/notifications`; "Tải thêm" lấy trang kế tiếp, không trùng và không sót.
4. "Đánh dấu tất cả đã đọc" đưa số đếm về 0. Thông báo đến sau lúc bấm vẫn là chưa đọc.
5. Một lý do attention mới tạo đúng một thông báo, kể cả qua nhiều lượt sweep. Khi lý do hết, thông báo
   tự thành đã đọc và có `resolved_at`.
6. Bật follow một kênh: lượt đầu không tạo thông báo. Một video mới đăng sau đó tạo đúng một thông báo,
   và bấm vào mở `https://www.douyin.com/video/<aweme_id>`.
7. Kênh bị chặn khi poll không tạo thông báo sai và không làm hỏng watermark.
8. Kiểm tra end-to-end thật một lần: follow một kênh thật trên stack local và thấy thông báo của một
   video thật.

## Bước tiếp theo

Lập plan triển khai trong `plans/` của worktree `follow-notify`.

## Câu hỏi còn mở

Không còn.
