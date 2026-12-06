---
title: "Phase 8: Rollout và chạy thật"
status: todo
priority: P1
effort: "0.5d"
dependencies: [1, 2, 3, 4, 5, 6, 7]
---

# Phase 8: Rollout và chạy thật

## Overview

Áp migration trong một khung bảo trì đã dừng mọi service, deploy toàn bộ code mới rồi mới bật lại.
Sau đó chạy thật một video từ đầu đến cuối qua collection có setting khác mặc định, và cập nhật tài liệu.

## Key Insights

- Không có thứ tự deploy an toàn khi service còn chạy. Migration đặt `videos.collection_id` NOT NULL
  (`nest` cũ ghi video thiếu cột, `enumerate.lane.ts:314-318`) và đổi tên cột glossary (worker cũ dùng
  `channel_id`, `activities/glossary.py:33-48`). Code mới thì cần cột mới. <!-- red-team: deploy -->
- Hàng đợi không tự trống: kênh bật `auto_localize` tiếp tục sinh dòng `held`, và trigger
  `auto_queue_row_held` thả ngay một dòng (`261113-sequential-queue.sql:86-89`).

## Implementation Steps

1. Dừng: `localization-starter`, `nest`, `worker-agents`, `worker-media`, `review-bridge` (compose);
   `reup-review-worker` trên Mac (pm2); render worker trên PC Windows. Ghi lại các workflow đang chạy
   trong Temporal; để chúng chạy xong hoặc chấp nhận chúng tiếp tục sau với input cũ (glossary đã map
   khóa cũ, phase 5).
2. Áp migration bằng `scripts/apply-migrations.sh` (tự backup bằng `pg_dump` và thử khôi phục). Kiểm:
   số collection kênh bằng số `profiles`; không còn video thiếu `collection_id`; số dòng glossary trước
   và sau bằng nhau; `SET ROLE localization` đọc được `VIDEO_SQL` mới.
3. Deploy code mới cho mọi thành phần ở bước 1, cùng `web`; đặt `REVIEW_WORKER_EXPORT_ROOT` trên Mac.
   Bật lại theo thứ tự: worker (Docker, Mac, Windows), `review-bridge`, `nest`, `web`, cuối cùng starter.
4. Chạy thật trên kênh `IM-薛珍珠`:
   - Tải lại kênh. 合集 `成名的代价` có đủ 10 video với tập 1–10, kể cả video `7689288513854595771` vốn
     có từ trước (được chuyển từ collection kênh). Video còn lại ở collection kênh, tên `IM-薛珍珠`.
   - Đặt cho collection 合集: màu chữ khác, màu nền khác, độ mờ khác, `bgm_offset_db = -6`, một thư mục
     con, và vài thuật ngữ glossary tự đặt.
   - Localize tập 1, sửa một câu và revoice một câu trong Studio, duyệt, render bản cuối trên Windows,
     bấm "Lưu vào thư mục".
5. Kiểm bằng mắt và bằng số:
   - Màu chữ, màu và độ mờ hộp nền đúng trên bản cuối, sau cả lần sửa trong Studio.
   - Mức nhạc thấp hơn bản không offset (đo LUFS phần nhạc), kể cả đoạn đã revoice.
   - Thuật ngữ tự đặt xuất hiện trong bản dịch.
   - `E01-7689288513854595771.mp4` và `.srt` nằm trong thư mục con dưới thư mục gốc.
   - Một video ngoài 合集 chạy với setting mặc định và chữ vàng.
6. Cập nhật tài liệu: `README.md` (collection, khung bảo trì khi migrate), `docs/admin-dashboard.md`
   (panel, glossary, bộ lọc, nút lưu), `docs/review-companion.md` (worker Mac xử lý `folder_exports`,
   `REVIEW_WORKER_EXPORT_ROOT`), `docs/windows-render-worker.md` (cần cập nhật code trước khi bật lại).

## Todo

- [ ] Dừng service, áp migration, kiểm số liệu và quyền
- [ ] Deploy và bật lại theo thứ tự
- [ ] Chạy thật và kiểm kết quả
- [ ] Cập nhật tài liệu

## Success Criteria

- Mọi tiêu chí trong `plan.md` được kiểm bằng lượt chạy thật, kết quả ghi vào `plans/reports/`.

## Risk Assessment

- Rollback: dừng mọi service như bước 1, áp các file `.down.sql` theo thứ tự ngược, deploy lại code
  cũ, rồi bật lại. Collection, setting và thuật ngữ của collection không phải kênh sẽ mất; backup ở
  bước 2 giữ lại dữ liệu.
