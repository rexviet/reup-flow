---
phase: 5
title: "Dựng project từ sub_cues"
status: completed
priority: P1
effort: "1.5d"
dependencies: [1, 4]
---

# Phase 5: Dựng project từ sub_cues

## Mục tiêu

Caption trong HTML, SRT và manifest của project mới lấy từ `sub_cues`; không còn caption từ chữ giọng; khung che nguồn giữ hành vi như hiện nay; Studio nhận diện `sub-N`; cổng publish xét sub; lưu chỉnh sửa và revoice giữ nguyên `sub_cues`.

## Tệp

Sửa:
- `services/localization/src/localization/activities/review_project.py`: `build_review_project_v2` (thân), `_build` (L379–470) tách phần dùng chung, `project_html` (L97–235).
- `services/localization/src/localization/review_bridge/repository.py`: `prepare` (L103–180): nhận `sub_cues`, truyền cho `project_html` và `srt_document`.
- `services/localization/src/localization/review_bridge/visual.py`: `capture_visual`, `require_visual_only`, `apply_visual` nhận thêm `sub_cues` (mặc định rỗng) và dùng tập định danh `cue-*` (giọng, chế độ `voice`) hoặc `sub-*` (chế độ `source_sub`).
- Nơi gọi `capture_visual`/`require_visual_only` cần truyền `base.sub_cues`: `review_bridge/service.py` (L97–111), `activities/revoice_caption.py` (L286–289), `review_worker/cover_relayout.py` (L47–50), `review_worker/watermark_relayout.py` (L188–191).
- `services/localization/src/localization/review_bridge/service.py::project()`: trả `caption_mode`, `sub_cues`; `mismatch` chỉ áp cho cue giọng.
- `services/localization/src/localization/activities/publish.py` (L155–158): cổng `ready_for_review` xét thêm `manifest.sub_cues`.
- Test: `tests/activities/test_review_project.py`, `tests/review_bridge/test_repository.py` (đang khẳng định `hf-cue-17`, giữ cho `voice`), `tests/review_bridge/test_visual*.py`, `tests/activities/test_publish*.py`, `tests/review_worker/`.

Không sửa: `srt_document` (khớp theo `id/start_ms/end_ms/text_vi` nên dùng được cho `ReviewSubCue`), route `/api/srt` (vẫn trả `manifest.srt`), `layout_captions`.

## Bước

1. `build_review_project_v2(spec, dub, ingest, subtitles, engine, sub_track)`: dựng như `_build` (cue giọng, clip, mix không đổi), thêm: đọc `SourceSubtitleTrack` và `SubtitleScript` từ khóa work, kiểm bộ id phủ đúng và `track.subtitle_key == subtitles` key hiện tại (lệch thì từ chối, Phase 4 khởi động lại nhánh), ghép `ReviewSubCue`, ghi `caption_mode="source_sub"`, `sub_cues`. Track rỗng ⇒ `sub_cues=()`. Hàm `_build` cũ và `build_review_project` giữ nguyên cho `voice`.
2. `project_html`: nhận `sub_cues`, `caption_mode`.
   - `voice`: mã cũ, golden test chụp HTML trước khi sửa và so từng byte.
   - `source_sub`: caption sinh từ `sub_cues` (phần tử `hf-sub-N`/`#sub-N`, class `clip caption`), không sinh từ cue giọng; **ngắt dòng bằng `fit_at_size` như cũ** nhưng khung chỉ cao theo số dòng của chính dòng đó (≤2 dòng nhờ Phase 3, dòng còn dôi được gắn cờ và vẽ nguyên văn, khung phình đúng bằng dòng đó).
   - **Khung che nguồn (`source-mask`) giữ như hiện nay:** phủ liên tục suốt video (khoảng giữa các dòng dùng hộp mặc định), hộp mặc định theo `region` hoặc 80% chiều cao khi `region` rỗng (`review_project.py:121-122,176-198`). Thay duy nhất: các mốc đổi khung lấy từ `sub_cues` thay vì cue giọng. Bỏ sót dòng OCR hay `region` rỗng đều không làm khung che biến mất.
   - Không có sub (`sub_cues == ()`): không sinh caption; khung che và làm mờ watermark như hôm nay.
   - `cue-data` JSON chứa cả `cues` (giọng) và `sub_cues`.
3. `repository.prepare`: mọi bản sửa/revoice mang theo `caption_mode`, `sub_cues` từ manifest nền (`model_copy`); chỉ thay `sub_cues` khi lệnh là lưu sub (Phase 6). Sau relayout hình học, đo lại từng sub cue; dòng không còn vừa 2 dòng được gắn cờ (không tự cắt chữ).
4. `visual.py`: tập định danh phụ thuộc `caption_mode`; style chỉnh trên `sub-N` trong Studio được chụp và áp lại qua mọi lần lưu/revoice/relayout.
5. `publish.py`: `ready_for_review` bị từ chối nếu có `sub_cue` với `status != "translated"` hoặc đang mang cờ dôi dòng, cùng cách xét với cue giọng (`c.status != "translated" or c.overflow_unresolved`).
6. `srt_document(manifest.sub_cues)` cho project `source_sub` (`captions.srt` đúng thứ người xem thấy); `voice` giữ cũ. `final_render.py` đọc `captions.srt` và HTML trong thư mục project nên tự theo.

## Kiểm chứng

- `.venv/bin/python -m pytest tests/activities/test_review_project.py tests/review_bridge tests/review_worker tests/activities -q -k "review_project or visual or publish or relayout or revoice"`.
- Golden: HTML project `voice` (chụp từ `data/review/7404760082623319347/g3/index.html`) không đổi một byte.
- Test hình dạng thật: dựng project từ fixture video thật, khẳng định: mỗi caption có số dòng khớp quy tắc, không có `hf-cue-` trong HTML `source_sub`, khung che phủ cả khoảng giữa các dòng.
- Test bất biến: (a) `sub_cues == ()` ⇒ không có `.caption`, khung che vẫn còn; (b) đổi `text_vi` của cue giọng ⇒ HTML/SRT sub không đổi; (c) `prepare` sau revoice ⇒ `sub_cues` giống hệt; (d) OCR bỏ sót một dòng ⇒ khung che vẫn phủ giờ đó; (e) sub có liên hệ/`unresolved` ⇒ `publish` từ chối `ready_for_review`.
- Test Studio: đặt style trên `sub-N`, lưu sub, lưu giọng, revoice, relayout ⇒ style còn.
- Đo: số cue >2 dòng, chiều cao khung che lớn nhất (mục tiêu: không còn 572–760 px).

## Rủi ro và hoàn tác

- Studio nhận diện phần tử qua `data-hf-id`; HTML mới giữ class và cấu trúc, chỉ đổi id; kiểm ở Phase 7. `scripts/studio-boundary.mjs` hash script Studio, không hash HTML.
- Project cũ đọc bình thường vì `caption_mode` mặc định `voice` và mọi hàm có mặc định cũ.
- Hoàn tác: tắt cờ `sub_track`; mã đọc/ghi trường mới được giữ (xem "Triển khai và hoàn tác").
