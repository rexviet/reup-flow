# Phase 02: Module notifications

**Trạng thái:** done (2026-12-06)

## Mục tiêu

Một module trung lập `src/notifications` chứa interface `INotifiable`, phần đọc/ghi Postgres và API cho
web. Cả dashboard (HTTP) lẫn lane dùng được module này.

## File

- Tạo `services/downloader/src/notifications/`:
  - `notifiable.ts`: `INotifiable`, `NotificationDraft`, token DI `NOTIFIABLE`.
  - `notifications.repository.ts`: các truy vấn SQL.
  - `notifications.service.ts`: implement `INotifiable` và các thao tác đọc.
  - `notifications.controller.ts`, `notifications.schemas.ts` (zod).
  - `notifications.module.ts`: export `NOTIFIABLE` và `NotificationsService`.
- Sửa `src/app.module.ts` để import `NotificationsModule`.
- Test trong `services/downloader/test/notifications/`.

## Interface

```ts
export type NotificationTarget =
  | { type: 'video'; awemeId: string }
  | { type: 'channel'; secUserId: string }
  | { type: 'external'; url: string };

export interface NotificationDraft {
  kind: 'attention' | 'channel_new_video';
  dedupeKey: string;
  title: string;
  body: string;
  target: NotificationTarget;
}

export interface INotifiable {
  /** Idempotent theo dedupeKey; trả null khi thông báo đã tồn tại. */
  createNotification(draft: NotificationDraft): Promise<Notification | null>;
}

export const NOTIFIABLE = Symbol('NOTIFIABLE');
```

- Target `external` chỉ chấp nhận URL `https://` trên host `douyin.com` hoặc subdomain của nó. Tái dùng
  cách kiểm host trong `jobs.schemas.ts` (`isAllowedJobUrl`), không viết lại. Lý do: web mở URL này
  trong tab mới, nên không được để một luồng lỗi chèn `javascript:` hay host lạ.
- Luồng tạo thông báo chỉ phụ thuộc vào `NOTIFIABLE`, không phụ thuộc vào `NotificationsService`.

## Repository

| Hàm | SQL chính |
|---|---|
| `insert(draft)` | `INSERT ... ON CONFLICT (dedupe_key) DO NOTHING RETURNING *` |
| `list({ limit, before })` | `WHERE (created_at, id) < ($cursorAt, $cursorId) ORDER BY created_at DESC, id DESC LIMIT $limit + 1` |
| `unreadSummary()` | `SELECT count(*), statement_timestamp()::timestamptz(3) WHERE read_at IS NULL` |
| `readSnapshot(fn)` | chạy `fn` trong một transaction `REPEATABLE READ READ ONLY` trên một client lấy từ pool |
| `markRead(id)` | `UPDATE ... SET read_at = coalesce(read_at, now()) WHERE id = $1 RETURNING id, read_at` (một câu, để hai lời gọi chồng nhau không trả `read_at` null) |
| `markAllRead(asOf)` | `UPDATE ... SET read_at = now() WHERE read_at IS NULL AND created_at <= $asOf` |
| `openAttentionKeys()` | `dedupe_key` của các thông báo `attention` chưa có `resolved_at` |
| `resolve(keys)` | `UPDATE ... SET resolved_at = now(), read_at = coalesce(read_at, now()) WHERE dedupe_key = ANY($1) AND resolved_at IS NULL` |

Cursor là `base64url(created_at ISO + '|' + id)`. Cursor sai định dạng thì trả 400.
Phase 01 lưu `created_at` dạng `timestamptz(3)` (mili giây, đúng độ chính xác của `Date` trong JS), nên
cursor dựng từ `Date` khớp chính xác giá trị trong DB, không sót dòng. Test phân trang vẫn nên có vài dòng
cùng `created_at`.

## API

Đặt dưới `api/notifications` với cùng guard `X-Api-Key` như `api/dashboard`.

| Route | Kết quả |
|---|---|
| `GET /api/notifications?limit=10&before=<cursor>` | `{ items, unread_count, next_cursor, as_of }`; `limit` từ 1 tới 100, mặc định 10; `as_of` là đồng hồ DB lúc đọc |
| `POST /api/notifications/:id/read` | `{ id, read_at }`; 404 khi không có id; gọi lại vẫn 200 |
| `POST /api/notifications/read-all` | body `{ as_of }` (ISO; web gửi lại đúng `as_of` của lần tải danh sách); trả `{ updated }` |

`as_of` để "đánh dấu tất cả" không chạm thông báo tới sau lúc user nhìn thấy danh sách. Giá trị lấy từ
đồng hồ DB (trả trong `GET`), không lấy đồng hồ trình duyệt: đồng hồ máy user chậm thì sẽ sót thông báo đã
thấy (review phase 02). Server vẫn giới hạn `as_of` không vượt `now()`. Cả `as_of` lẫn mốc `now()` đều làm
tròn về mili giây như `created_at`, vì Postgres làm tròn chứ không cắt.

(Sửa 2026-12-06, sau review) `GET` đọc `unreadSummary` rồi `list` trong cùng một `readSnapshot`. Trước đó hai
câu chạy riêng (song song): một dòng commit giữa hai câu được đếm vào `unread_count`, có `created_at <= as_of`
nhưng không có trong `items`, và read-all với `as_of` đó đánh dấu đã đọc một dòng user chưa thấy. Summary
chạy trước vì câu đầu tiên của transaction mới lấy snapshot, và `as_of` dùng `statement_timestamp()` của
chính câu đó (không dùng `now()` là lúc `BEGIN`). Shape response không đổi; `as_of` vẫn là đồng hồ DB, vì web
so `read_at` với nó. Test: `list snapshot` trong `notifications.repository.spec.ts` chèn dòng sau lần đọc
đầu và chặn lần đọc sau bằng một cổng; đỏ 6/6 với code cũ, xanh với code mới.

Còn lại một khe dưới mili giây đã chấp nhận: `created_at` là `now()` của transaction insert, làm tròn mili
giây. Một insert bắt đầu trước snapshot nhưng commit sau nó, hoặc được tạo cùng mili giây với `as_of` sau
snapshot, vẫn có thể có `created_at <= as_of` mà không nằm trong danh sách. Đóng hẳn cần một mốc không phải
thời gian (đổi contract read-all). Review đề xuất `as_of = date_trunc('milliseconds', statement_timestamp()) -
1ms` để đóng trường hợp cùng mili giây. Chưa áp dụng, vì nó phá bất biến đã kiểm "read-all với `as_of` của danh
sách đánh dấu mọi dòng danh sách đã hiện" (test 200 vòng); chờ user quyết. Test "list gives its connection back"
hỏi thẳng backend (không còn read-only / `idle`), vì một BEGIN lồng chỉ cảnh báo: bỏ ROLLBACK thì test đỏ.

Mỗi item gồm: `id`, `kind`, `title`, `body`, `target: { type, ref }`, `created_at`, `read_at`, `resolved_at`.

## Các bước (TDD)

1. [x] Test repository trên schema test thật (`test/support/db.ts`):
   - Insert trùng `dedupe_key` hai lần thì chỉ có một dòng. Hai insert chạy song song cũng chỉ ra một
     dòng; test phải chứng minh hai lời gọi chồng lên nhau, không chỉ gọi bằng `Promise.all`.
   - Phân trang 25 dòng, trong đó vài dòng có cùng `created_at`: đi hết các trang thì không trùng và không
     sót.
   - `markAllRead(asOf)` không chạm dòng có `created_at > asOf`.
   - `resolve` đặt `read_at` cho dòng chưa đọc và giữ nguyên `read_at` của dòng đã đọc.
2. [x] Test service: target `external` với `javascript:`, `http://evil.com` hoặc `https://douyin.com.evil.com`
   bị từ chối.
3. [x] Test controller e2e (theo kiểu `auto-queue.controller.e2e-spec.ts`): thiếu API key thì 401, `limit`
   ngoài khoảng thì 400, cursor hỏng thì 400, `read` gọi hai lần đều 200.
4. [x] Viết code cho đến khi xanh.

## Kiểm tra

- `pnpm --filter downloader test -- test/notifications` xanh.
- `test/architecture/http-lane-boundary.spec.ts` vẫn xanh.

Kết quả (2026-12-06): `jest test/notifications test/architecture/http-lane-boundary.spec.ts` 50/50 xanh
trên `reup-test-pg`; `test/jobs/jobs.schemas.spec.ts` 22/22; `tsc` và `eslint` sạch. Spec architecture
quét thêm `src/notifications` và thêm `notifications.module` vào kiểm tra require-graph.
