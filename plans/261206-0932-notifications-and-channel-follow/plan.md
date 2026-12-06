---
title: Thông báo trên dashboard và follow kênh Douyin
status: completed
branch: follow-notify
created: 2026-12-06
brainstorm: ../reports/brainstorm-261206-0932-notifications-and-channel-follow.md
blockedBy: []
blocks: []
---

# Thông báo trên dashboard và follow kênh Douyin

Thay hộp "Cần xử lý khẩn cấp" (tính lại mỗi lần đọc, không lưu gì) bằng thông báo được lưu trong
Postgres, có trạng thái đã đọc/chưa đọc và bấm vào được. Thêm tính năng follow kênh Douyin đã tải: kênh
có video mới thì tạo thông báo. Mọi luồng tạo thông báo đi qua một interface `INotifiable`.

Thiết kế đã duyệt nằm trong [báo cáo brainstorm](../reports/brainstorm-261206-0932-notifications-and-channel-follow.md).

## Tiêu chí nghiệm thu

1. Dashboard hiện tối đa 10 thông báo mới nhất. Nhãn "N chưa đọc" đúng cả khi có hơn 10 thông báo chưa đọc.
2. Bấm vào một thông báo chưa đọc: nó thành đã đọc, số đếm giảm 1, và mở đúng màn đích theo target
   (`video`, `channel` hoặc `external`).
3. "Xem thêm" mở `#/notifications`. "Tải thêm" lấy trang kế tiếp, không trùng và không sót, kể cả khi hai
   thông báo có cùng `created_at`.
4. "Đánh dấu tất cả đã đọc" đưa số đếm về 0. Thông báo tạo sau thời điểm bấm vẫn là chưa đọc.
5. Một lý do attention mới tạo đúng một thông báo, kể cả qua nhiều lượt sweep hoặc hai sweep chạy song
   song. Lý do hết thì thông báo tự có `read_at` và `resolved_at`. Khi một nguồn (Postgres/Temporal)
   không đọc được, sweep không resolve thông báo nào.
6. Bật follow một kênh: lượt poll đầu không tạo thông báo. Video đăng sau đó tạo đúng một thông báo; bấm
   vào mở `https://www.douyin.com/video/<aweme_id>` ở tab mới.
7. Kênh bị chặn hoặc parser lỗi khi poll: không tạo thông báo, watermark giữ nguyên.
8. Chạy thật một lần trên stack local: follow một kênh thật và thấy thông báo của một video thật.

## Các phase

| # | Phase | Phụ thuộc | Trạng thái |
|---|---|---|---|
| 01 | [Schema: bảng `notifications` và cột follow](phase-01-schema.md) | — | done |
| 02 | [Module notifications: `INotifiable`, repository, API](phase-02-notifications-module.md) | 01 | done |
| 03 | [AttentionNotifier: sweep attention thành thông báo](phase-03-attention-notifier.md) | 02 | done |
| 04 | [Follow kênh: công tắc và lane poll](phase-04-channel-follow.md) | 02 | done |
| 05 | [Web: thẻ thông báo, trang thông báo, công tắc follow](phase-05-web.md) | 02, 04 (API) | done |
| 06 | [Docs và chạy thật end-to-end](phase-06-docs-and-e2e.md) | 03, 04, 05 | done |

Phase 03 và 04 độc lập với nhau. Phase 05 có thể làm song song với 03/04 sau khi API ở phase 02 và
trường `followed` ở phase 04 đã chốt.

## Ràng buộc chung

- TDD: mỗi thay đổi hành vi có test đỏ trước rồi mới viết code.
- Ranh giới HTTP và lane của downloader giữ nguyên. `src/notifications` là module trung lập: cả
  dashboard (HTTP) lẫn lane đều import được, và nó không import `src/lanes`.
- Đây là tính năng tự đứng riêng: chỉ chạy test của phần bị chạm, không chạy lại toàn bộ suite cũ hay
  mutation pass.
- Migration có file down và được thêm vào `scripts/apply-migrations.sh`. Sao lưu DB trước khi áp lên
  database thật.
- Chuỗi hiển thị (tiêu đề, nội dung thông báo) do server tạo bằng tiếng Việt, giống attention hiện tại.

## Rủi ro chính

- **Ngân sách request Douyin.** Poll follow dùng chung parser và cookie với lane enumerate. Giảm rủi ro
  bằng một lane duy nhất, nhịp 30 phút, giãn cách giữa các kênh, và bỏ qua lượt khi kênh đang có job
  enumerate.
- **Sweep tự đóng nhầm.** Khi nguồn dữ liệu bị lỗi, attention trả rỗng giả. Sweep phải bỏ bước resolve
  khi `sources` không phải `ok` hết (tiêu chí 5).
- **Lượt sweep đầu tiên sau deploy** tạo thông báo cho mọi lỗi đang tồn tại. Đây là chủ ý.

## `LOCALIZATION_SUB_TRACK`

Kiểm lại sau khi rebase lên main có cờ này (2026-12-06). Thông báo, sweep, follow kênh và web chạy như
nhau khi cờ bật hay tắt: khóa `retrying`/`stuck` theo tên activity nên activity sub chạy song song có khóa
riêng, ổn định giữa các lượt quét; sub lỗi hẳn thành `run_failed`. Hai lỗ đã vá: `stepOf` chưa biết
`read_source_subtitles`, `translate_subtitles`, `build_review_project_v2` (cùng vài activity khác của
upstream), và bước con của thẻ lấy activity mới nhất nên nhảy theo activity sub; giờ lấy bước xa nhất của đường chính, bỏ qua việc chạy bên cạnh (`voice_rate`, activity sub) trừ khi chỉ còn chúng. Test
hai chế độ: `test/dashboard/attention.notifier.sub-track.spec.ts`, `dashboard.stage.spec.ts`. Follow kênh
không chạm localization. Chi tiết: `docs/admin-dashboard.md`.

## Câu hỏi còn mở

Không còn.

## Môi trường test

Không cần dựng stack cho phase 01–05. Test web không cần service nào. Test downloader có đụng DB chạy
trên một Postgres riêng, chỉ dùng cho test, chạy trong RAM:

```bash
docker run -d --name reup-test-pg --rm -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=reup -e POSTGRES_PASSWORD=reup -e POSTGRES_DB=reup_test \
  --tmpfs /var/lib/postgresql/data postgres:17-alpine
export TEST_DATABASE_URL=postgres://reup:reup@localhost:55432/reup_test
```

Không trỏ test vào database của stack lite: đó là Supabase, chứa dữ liệu thật. Dừng `reup-test-pg` khi
xong việc. Phase 06 dùng lại stack lite, chỉ build lại `nest` và `web`.
