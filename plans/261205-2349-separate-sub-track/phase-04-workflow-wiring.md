---
phase: 4
title: "Nối vào workflow"
status: completed
priority: P1
effort: "1.5d"
dependencies: [2, 3]
---

# Phase 4: Nối vào workflow

## Mục tiêu

`VideoLocalizationWorkflow` đọc và dịch sub song song với đường giọng khi run bật `sub_track` và giao project, không đụng tới run đã có lịch sử, không rò activity khi đường giọng lỗi, và dùng activity dựng mới thay vì sửa chữ ký activity cũ.

## Tệp

Sửa:
- `services/localization/src/localization/workflows/video_localization.py`
- `services/localization/src/localization/activities/review_project.py`: thêm activity `build_review_project_v2` (Phase 5 viết thân; phase này khai báo chữ ký và đăng ký).
- `services/localization/src/localization/activities/review_render.py`: ở `review_before_render` (L266–301) `spec` là `LocalizationInput`, nhưng `_verdict`/`_checks` (L322–392) chỉ nhận `EditSpec`. Thêm tham số nội bộ `captions: bool = True` đi qua `_verdict` → `_checks` (chữ ký activity không đổi); `review_before_render` đặt `captions = not spec.sub_track` để bỏ qua `caption_findings` của EditSpec giọng (L387). Kiểm tra "chữ gốc mà khung che còn để lộ" (`spec.cover`) vẫn chạy.
- `services/localization/src/localization/workers/run.py`: đăng ký `build_review_project_v2`.
- `services/localization/tests/workflows/`

**Không sửa:** `layout_captions` (dùng chung với `_rounds`/`legacy_render`), `LOCALIZER_INPUT_STAGES`, `PrepResult`, chữ ký `build_review_project`.

## Bước

1. **Đọc trước khi sửa** (bắt buộc): `video_localization.py` L396–520 (`run`, `_pipeline`, cổng quảng cáo), L507–582 (`_localize`, `_rerun_stage`), L666–720 (`_prepare`), L863–935 (`_review_and_publish`, `_deliver_project`), `activities/review_render.py` quanh L387 và `agents/review_checks.py::caption_findings`. Ghi lại dữ liệu nào đang vào EditSpec ở chế độ project.
2. Thêm `SUB_TRACK_PATCH = "source-sub-track-1"`. Điều kiện chạy: `self._project and spec.sub_track and workflow.patched(SUB_TRACK_PATCH)` (dùng `self._project`, tức `_delivers_project`, chứ **không** dùng `_contextual`, để `_rounds`/`legacy_render` không chạy OCR; cổng đầu vào `spec.sub_track` là công tắc hoàn tác, quyết định xác định trước khi có lịch sử).
3. Thứ tự: sau cổng quảng cáo (video bị loại vì quảng cáo thì không đọc/dịch sub). Khi `prep.subtitles.region is None`: không gọi activity nào, `SubTrack` rỗng. Ngược lại `workflow.start_activity("read_source_subtitles", ...)` ngay khi quảng cáo được duyệt, chạy song song `_localize` và `_dub`; `translate_subtitles` bắt đầu ngay khi đọc xong, không chờ giọng.
4. **Vòng đời nhánh sub:**
   - Hủy cả hai handle trong `except BaseException` cùng chỗ hủy các handle anh em hiện có (`video_localization.py:654-660`, `:707-711`), để đường giọng lỗi không để OCR chạy tiếp.
   - Kiểm `_failed(handle)` giữa các bước giọng để lỗi sub dừng run sớm thay vì sau khi đã tổng hợp giọng.
   - Khi `_localize` chạy lại `detect_subtitles` và `prep.subtitles` đổi (khóa mới), nhánh sub đang chạy đã dùng dải cũ: so `prep.subtitles` hiện tại với `subtitle_key` ghi trong `SourceSubtitleTrack`; lệch thì hủy và đọc/dịch lại (đặt sau `patched`).
5. `_deliver_project`: khi bật nhánh, gọi `build_review_project_v2(spec, dub, prep.ingest, prep.subtitles, engine, sub_track)` với `SubTrack` (khóa nguồn và khóa kịch bản, hoặc rỗng) thay cho `build_review_project`; không bật thì giữ lệnh cũ y nguyên.
6. Chính sách lỗi: sau retry mà đọc hoặc dịch sub vẫn lỗi thì run **thất bại** (`_record_failure`), vì project thiếu sub tệ hơn không giao (câu hỏi mở 4).
7. Truyền `ingest` và hình học khung che vào `translate_subtitles` (đối số của activity, Phase 3).

## Kiểm chứng

- `.venv/bin/python -m pytest tests/workflows -q -k "sub_track or review_project or rounds"`.
- Có sub ⇒ thứ tự `detect_subtitles` → `read_source_subtitles` → `translate_subtitles`, và `translate_subtitles` bắt đầu **trước** khi `synthesize_segments` kết thúc (đối chiếu mốc thời gian trong lịch sử, không chỉ thứ tự).
- `region` rỗng ⇒ không có `read_source_subtitles`/`translate_subtitles`; vẫn gọi `build_review_project_v2` với track rỗng.
- Quảng cáo ⇒ không đọc sub. `sub_track=False` ⇒ lịch sử y hệt hôm nay (so từng sự kiện).
- Đường giọng lỗi giữa chừng ⇒ handle sub bị hủy (kiểm trạng thái hủy trong lịch sử).
- Đường `_rounds` (`delivery_mode` khác hoặc nhà cung cấp không giao project): lịch sử không đổi byte nào, `layout_captions` gọi như cũ.
- Phát lại lịch sử g3 đã chụp (Temporal replay) với code mới: không lỗi non-determinism.

## Rủi ro và hoàn tác

- Non-determinism cho run đang chạy: mọi nhánh mới sau `patched` **và** sau cờ đầu vào; `build_review_project` giữ nguyên chữ ký nên run cũ gọi như trước.
- Chạy song song làm tăng đồng thời OCR: đã giới hạn 4 request ở Phase 2.
- Hoàn tác: đặt `LOCALIZATION_SUB_TRACK` tắt ở starter (run mới về cũ); không gỡ `patched` và không đặt điều kiện `False` trong workflow (làm vỡ replay của run đã ghi lịch sử).
