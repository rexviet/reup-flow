# Phase 03: AttentionNotifier

**Trạng thái:** done (2026-12-06)

## Mục tiêu

Định kỳ chuyển kết quả attention đang có thành thông báo. Lý do mới tạo thông báo mới, lý do đã hết
thì resolve thông báo cũ. Không sửa code Python hay review worker.

## File

- Tạo `services/downloader/src/dashboard/attention.notifier.ts`.
- Sửa `dashboard.module.ts` (đăng ký provider, import `NotificationsModule`).
- Sửa `src/config/env.ts`: thêm `NOTIFY_SWEEP_SECONDS` (mặc định 60, `0` để tắt).
- Test: `services/downloader/test/dashboard/attention.notifier.spec.ts`.

## Thiết kế

- Đặt trong dashboard module, vì nó dùng `DashboardService.attention()` (đã gom lý do của video và job
  tải). Không đặt trong `src/lanes`, nên không đụng ranh giới HTTP và lane.
- Hàm `sweep()` là hàm thuần có thể gọi trong test; timer chỉ là lớp mỏng gọi `sweep()` bằng
  `setInterval` trong `onModuleInit` và dừng trong `onModuleDestroy`. Không chạy hai lượt chồng nhau:
  nếu lượt trước chưa xong thì bỏ qua tick đó.
- Từ kết quả `attention()`, mỗi lý do sinh ra một draft:

| Nguồn | dedupe_key | title | target |
|---|---|---|---|
| video `item.attention[i]` | `attention:<aweme_id>:<code>:g<generation>` | `reason` của lý do | `{ type: 'video', awemeId }` |
| video, mã `retrying`/`stuck` | `attention:<aweme_id>:<code>:g<generation>:<step>` | `reason` của lý do | `{ type: 'video', awemeId }` |
| video, mã `dirty` | không tạo thông báo | | |
| job tải `jobs[i]` | `attention:job:<job_id>:<status>` | `reason` của job | `{ type: 'channel', secUserId }` |

  `body` là `action` (việc nên làm) cộng tên kênh nếu có.
- (Sửa 2026-12-06) `<step>` là tên activity Temporal đang thử lại hoặc chạy quá lâu (`AttentionItem.step`,
  trường thêm vào response `GET /api/dashboard/attention`, web bỏ qua). Thiếu hoặc rỗng thì dùng `unknown`
  để key vẫn ổn định giữa các lượt. Kẹt hoặc thử lại ở bước khác của cùng generation tạo thông báo mới; hai
  bước cùng kẹt là hai thông báo. Lúc deploy, các thông báo `retrying`/`stuck` đang mở theo key cũ (không có
  bước) được resolve ở lượt sweep đủ nguồn đầu tiên và có thể báo lại một lần theo key mới.
- (Sửa 2026-12-06) `dirty` không tạo thông báo: nó bật trong lúc admin đang sửa trong Studio, nên chỉ là
  nhiễu. Dashboard vẫn hiện `dirty`. Thông báo `dirty` đang mở resolve theo bước resolve thường (key không còn
  được thấy), có test.
- Gọi `createNotification` cho từng draft. `dedupe_key` unique, nên hai instance cùng sweep vẫn an toàn.
- **Resolve:** chỉ chạy khi `sources.postgres === 'ok'` và `sources.temporal === 'ok'`. Lấy
  `openAttentionKeys()`, trừ đi các key vừa thấy, rồi gọi `resolve` với phần còn lại.
- Lỗi trong một lượt được ghi log rồi bỏ qua; lượt sau chạy lại từ đầu.
- (Thêm khi review) `openAttentionKeys()` được đọc **trước** `attention()`: key mà instance khác mở trong
  lúc lượt này đang đọc thì không bị resolve theo góc nhìn cũ hơn.
- (Thêm khi review) `attention()` trả thêm `complete`: `false` khi Temporal liệt kê một workflow nhưng không
  đọc được activity của nó (describe lỗi hoặc quá 1,5 giây). Khi đó lý do `retrying`/`stuck` biến mất
  trong khi `sources.temporal` vẫn là `ok`, nên sweep cũng bỏ bước resolve. Trường này là phần thêm vào
  response `GET /api/dashboard/attention`; web bỏ qua.
- Một draft lỗi (ví dụ thiếu `aweme_id`) chỉ ghi log; các draft khác và bước resolve vẫn chạy.
- Không thêm partial index cho `openAttentionKeys()`: bảng nhỏ (một admin, vài nghìn dòng mỗi năm), quét
  60 giây một lần không đáng kể. Thêm khi bảng lớn lên.

## Các bước (TDD)

1. [x] Test bằng `DashboardService` giả trả attention cố định, và một `INotifiable` thật trên DB test:
   - Hai lượt sweep với cùng input tạo đúng một thông báo cho mỗi lý do.
   - Lý do biến mất ở lượt sau thì thông báo có `resolved_at` và `read_at`.
   - Lượt sau trả `sources.temporal = 'down'` và danh sách rỗng: không resolve gì.
   - Generation mới với cùng mã lỗi tạo thông báo mới.
   - Job tải lỗi tạo thông báo có target `channel`.
   - Hai lượt sweep chồng nhau (lượt đầu bị giữ lại bằng promise chưa resolve): tick thứ hai bị bỏ qua.
2. [x] Viết code cho đến khi xanh.
3. [x] Kiểm tay: tạo một lỗi có thật (ví dụ đánh dấu một run `failed` trên DB test local), đợi một chu kỳ, gọi
   `GET /api/notifications` và thấy thông báo.

## Kiểm tra

- `pnpm --filter downloader test -- test/dashboard/attention.notifier.spec.ts test/env.spec.ts` xanh.

Kết quả (2026-12-06): `jest test/dashboard/attention.notifier test/dashboard/dashboard.service.spec.ts
test/env.spec.ts test/architecture` 120/120 xanh trên `reup-test-pg`; tsc và eslint sạch. Bước kiểm tay
thay bằng `attention.notifier.dashboard.spec.ts`: `DashboardService` và repository thật trên DB scratch
(chỉ Temporal là giả, vì không có Temporal local), một video `failed` thành thông báo trong
`NotificationsService.list`, và tự resolve khi video tải xong. `NOTIFY_SWEEP_SECONDS` có trong
`docker-compose.yml` (stack lite kế thừa) và `.env.example`.

## Rủi ro

`attention()` đọc Temporal mỗi lượt. Với một admin và chu kỳ 60 giây thì tải vẫn tương đương việc để
dashboard mở. Có thể tăng `NOTIFY_SWEEP_SECONDS` nếu thấy nặng.

Giới hạn đã chấp nhận: dedupe theo key, nên một lý do hết rồi quay lại với cùng key (cùng mã, cùng
generation, với `retrying`/`stuck` là cùng bước) vẫn ở trạng thái resolved và không báo lại. (Sửa
2026-12-06: key `retrying`/`stuck` đã có tên bước, `dirty` không còn báo.) Title/body giữ nội dung của lần tạo đầu (số lần thử, số chỗ lệch).

`LOCALIZATION_SUB_TRACK` (2026-12-06): sweep không đổi theo cờ. Với cờ bật, `read_source_subtitles` và
`translate_subtitles` chạy song song với giọng; mỗi activity đang thử lại/chạy quá lâu có một thông báo riêng
theo tên nó, không lặp và không đóng-mở lại giữa các lượt quét dù thứ tự activity đổi. Chứng minh trên DB thật
ở `test/dashboard/attention.notifier.sub-track.spec.ts` (cờ tắt, cờ bật, sub lỗi hẳn thành `run_failed`).
