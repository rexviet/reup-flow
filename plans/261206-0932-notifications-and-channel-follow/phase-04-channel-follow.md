# Phase 04: Follow kênh

**Trạng thái:** done (2026-12-06)

## Mục tiêu

Bật/tắt follow từng kênh đã tải. Một lane duy nhất định kỳ lấy trang đầu của mỗi kênh đang follow và tạo
thông báo cho video mới.

## File

- Sửa `services/downloader/src/dashboard/profiles.controller.ts`: `patchProfileSchema` nhận
  `{ auto_localize?, followed? }`, bắt buộc có ít nhất một trường. Hàm ghi đặt thêm
  `follow_watermark = NULL` khi `followed` chuyển sang `true`.
- Sửa `dashboard.service.ts` và `dashboard.repository.ts`: `channels()` trả thêm `followed`.
- Tạo `services/downloader/src/lanes/channel-follow.lane.ts`.
- Sửa `src/lanes/lanes.module.ts`: thêm một instance vào `LANES`.
- Sửa `src/config/env.ts`: `FOLLOW_POLL_MINUTES` (mặc định 30, `0` để tắt), `FOLLOW_CHANNEL_GAP_SECONDS`
  (mặc định 5), `FOLLOW_PAGE_SIZE` (mặc định 20).
- Test: `test/lanes/channel-follow.lane.spec.ts` và test của profiles controller.

Brainstorm ghi endpoint `POST /api/dashboard/channels/:id/follow`. Plan đổi sang mở rộng
`PATCH /api/profiles/:id` đang dùng cho `auto_localize`, vì cùng một loại công tắc trên cùng một dòng
kênh. Hành vi không đổi.

## Thiết kế lane

- Kế thừa lớp trừu tượng `LaneRunner` giống `ReaperLane` (lane có nhịp cố định, `runOnce` trả `idle`), để `LaneSupervisor` quản lý vòng đời và watchdog. Lane chỉ
  dùng Postgres, parser và `NOTIFIABLE`, nên nằm đúng phía lane của ranh giới.
- Mỗi lượt (mỗi `FOLLOW_POLL_MINUTES`):
  1. Lấy `profiles WHERE followed`, bỏ qua kênh đang có job ở trạng thái `pending` hoặc `enumerating`
     (lượt sau sẽ kiểm lại).
  2. Với mỗi kênh: `parser.fetchUserPostPage(secUserId, 0, FOLLOW_PAGE_SIZE)`. Các kênh cách nhau
     `FOLLOW_CHANNEL_GAP_SECONDS`; sleep huỷ được khi tắt lane.
  3. Map trang bằng `aweme.mapper.ts` đang có; bỏ bài ảnh và item không đọc được `create_time`.
  4. Trang rỗng kèm `has_more` là tín hiệu bị chặn (giống enumerate). Khi đó, hoặc khi parser lỗi: ghi
     log, giữ nguyên watermark, sang kênh tiếp theo.
  5. `follow_watermark IS NULL` (lượt đầu sau khi bật follow): ghi watermark là `create_time` lớn nhất
     của trang, không tạo thông báo.
  6. Ngược lại: mỗi video có `create_time > follow_watermark` tạo draft
     `{ kind: 'channel_new_video', dedupeKey: 'new_video:<aweme_id>', title: 'Video mới từ <nickname>',
     body: <desc rút gọn 120 ký tự>, target: { type: 'external', url: 'https://www.douyin.com/video/<aweme_id>' } }`.
     Sau đó nâng watermark lên `create_time` lớn nhất. Video ghim có `create_time` cũ nên tự bị bỏ qua.
  7. Watermark chỉ được nâng sau khi mọi `createNotification` của kênh đó thành công. Nếu lỗi giữa chừng,
     lượt sau tạo lại; `dedupe_key` chặn thông báo trùng.
- Không tạo job tải hay ghi vào bảng `videos`.

## Các bước (TDD)

1. Test profiles controller: `{ followed: true }` bật follow và xoá watermark; body rỗng thì 400;
   `{ auto_localize }` vẫn chạy như cũ.
2. Test lane với parser giả trả trang theo đúng hình dạng thật (lấy từ `test/fixtures` của enumerate,
   gồm một video ghim có `create_time` cũ ở đầu trang):
   - Lượt đầu chỉ ghi watermark, không có thông báo.
   - Lượt sau có hai video mới thì tạo hai thông báo và watermark bằng `create_time` mới nhất.
   - Video ghim cũ không tạo thông báo.
   - Trang chặn (rỗng kèm `has_more`) và parser ném lỗi: không có thông báo, watermark giữ nguyên, kênh
     tiếp theo vẫn được poll.
   - `createNotification` lỗi ở video thứ hai: watermark giữ nguyên; lượt sau tạo đủ, không trùng.
   - Kênh có job `enumerating` bị bỏ qua.
   - Tắt lane khi đang chờ giữa hai kênh thì dừng ngay.
3. Test `channels()` trả `followed`.
4. Viết code cho đến khi xanh. Chạy lại `test/architecture/http-lane-boundary.spec.ts`.

## Kiểm tra

- `pnpm --filter downloader test -- test/lanes/channel-follow.lane.spec.ts test/dashboard test/architecture` xanh.
- `pnpm --filter downloader lint` xanh (rule `no-restricted-imports`).

Kết quả (2026-12-06): `jest test/lanes/channel-follow* test/lanes/lane.runner.spec.ts
test/lanes/lane.supervisor.spec.ts test/dashboard test/env.spec.ts test/architecture test/notifications`
526/526 xanh trên `reup-test-pg`; tsc và eslint sạch. `lanes.module.spec.ts` (boot `AppModule`, DB
hard-code `localhost:5432`) được chạy qua một bản sao tạm trỏ vào DB test: 7 lane, và 6 khi
`FOLLOW_POLL_MINUTES=0`.

Hợp đồng API cho phase 05:
- `PATCH /api/profiles/:secUserId` body `{ auto_localize?: boolean, followed?: boolean }` (ít nhất một
  trường, nếu không thì 400; 404 khi không có kênh). Trả `{ sec_user_id, auto_localize, followed }` theo
  giá trị đã lưu. Watermark chỉ bị xoá khi `followed` chuyển từ false sang true.
- `GET /api/dashboard/channels`: mỗi item có thêm `followed: boolean`.

Bổ sung sau code review: `LaneRunner.markAlive()` (lane đánh dấu còn sống sau mỗi kênh, cửa sổ stale =
poll + gap + 5 phút), kênh rỗng lấy mốc là thời điểm hiện tại, bỏ ký tự NUL khỏi body, `FOLLOW_POLL_MINUTES=0`
có test riêng (`channel-follow.wiring.spec.ts`), và `src/notifications` được thêm vào override ESLint chặn
import lane. Env cũng có trong `docker-compose.yml` (service nest) và `.env.example`.

## Rủi ro

Poll dùng chung cookie và parser với enumerate. Nhịp 30 phút, một request mỗi kênh và giãn cách 5 giây
giữ tải rất thấp. Nếu cookie bị chặn, lane chỉ ghi log và thử lại ở lượt sau.
