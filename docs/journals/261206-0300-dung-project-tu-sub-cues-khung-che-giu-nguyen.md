# Dựng project từ sub_cues, khung che giữ nguyên như cũ

**Date**: 2026-12-06 03:00 (Asia/Saigon)
**Severity**: Medium (đụng `project_html`, nơi mọi project giọng đang chạy; một byte lệch là golden đỏ)
**Component**: services/localization — `activities/review_project.py`, `review_bridge/{repository,visual,service}.py`, `activities/publish.py`, `activities/revoice_caption.py`, `review_worker/{cover,watermark}_relayout.py`
**Status**: Xong. Cờ `LOCALIZATION_SUB_TRACK` vẫn tắt, chưa dựng lại container, chưa nạp lại pm2 (Phase 7). Không đổi hợp đồng JSON (`export --check` sạch).

## Kết quả

`build_review_project_v2` giờ có thân thật: đọc `SourceSubtitleTrack` và `SubtitleScript` từ khóa work, từ chối khi `track.subtitle_key` khác băng sub của project, khi số dòng lệch tham chiếu hoặc bản dịch không phủ đúng bộ id, rồi ghi `caption_mode="source_sub"` cùng `sub_cues` (1 dòng nguồn = 1 cue). `SubTrack()` rỗng cho `sub_cues=()`: không có caption, khung che vẫn phủ.

- `project_html(..., caption_mode, sub_cues)`: `voice` giữ mã cũ (golden byte-for-byte); `source_sub` vẽ caption `hf-sub-N`/`#sub-N` từ `sub_cues`, không vẽ cue giọng. Khung che dùng chung mã, chỉ mốc đổi khung lấy từ `sub_cues`. `cue-data` là `{"cues", "sub_cues"}` ở `source_sub` (không ai đọc nó).
- `flag_overflowing_sub_cues`: dòng `translated` không vừa 2 dòng ở khung rộng nhất bị đổi thành `inferred` với lý do "caption longer than 2 lines; shorten it", chữ giữ nguyên. Chạy ở lúc dựng và ở mọi `prepare` (relayout đổi bề rộng khung cũng được đo lại).
- `repository.prepare(..., sub_cues=None)`: mọi revision mang `caption_mode`/`sub_cues` của bản nền; chỉ thay khi truyền `sub_cues`. SRT của `source_sub` là `srt_document(sub_cues)`.
- `visual.py`: `capture_visual`/`require_visual_only(source, ..., cues, sub_cues=())` nhận cả `cue-N` và `sub-N`; bốn nơi gọi (service, revoice, hai relayout) truyền `base.sub_cues`.
- Cổng publish: `ready_for_review` bị từ chối nếu có sub cue `status != "translated"` (dòng liên hệ bị gỡ, dòng dôi, dòng suy đoán).
- `Service.project()` trả thêm `caption_mode` và `sub_cues` (đủ trường `ReviewSubCue`); `mismatch` vẫn chỉ tính cho cue giọng.

- `build_review_project_v2` trả `SubProjectRef {project_key, sub_flags}` (kiểu mới trong `contracts/review_project.py`, chỉ activity mới dùng nên không đụng replay). Workflow nối `sub_flags` vào `reasons`, nên dòng sub bị gỡ/suy đoán/dôi đẩy run sang `needs_human` thay vì để cổng publish từ chối `ready_for_review` (lỗi không retry, run thất bại). Review bắt được điều này: video thật có 3 dòng liên hệ bị gỡ nên rerun sẽ hỏng ngay ở publish. Test workflow `test_a_subtitle_line_that_needs_a_person_hands_the_run_over_for_review`.
- Một từ rộng hơn khung (số/mã dài từ OCR) không còn làm dựng project hay mọi lần lưu sau đó nổ: dòng bị gắn cờ dôi và vẽ trên một dòng (`_fit_caption(..., lenient=True)` chỉ cho `source_sub`; project giọng vẫn nổ như cũ).

## Đo trên dữ liệu thật (video 7404760082623319347, track 64 dòng, 1080x1920)

| | Trước (project giọng g3) | Sau (source_sub) |
|---|---|---|
| Caption quá 2 dòng | 17/23 cue | 0/61 (52 caption 2 dòng, 9 caption 1 dòng; 3 dòng liên hệ bị gỡ, không vẽ) |
| Khung che cao nhất | 760 px | 196 px (= 2 dòng x 94 + 8; hộp mặc định 96 px) |
| Dòng bị cờ dôi | n/a | 0 |
| Khung che | phủ liên tục | phủ liên tục 0 -> 162,447 s (68 đoạn), kể cả khoảng giữa dòng và chỗ OCR sót |

## Điều đáng nhớ

- Golden lấy từ chính HTML thật `data/review/.../g3/index.html` và manifest cũ; `project_html` dựng lại đúng từng byte trước và sau khi sửa. Chụp golden trước khi sửa mới có nghĩa.
- Fixture bản dịch lấy từ R2 (`work/.../g3/r0/subtitle-script.v1.json` và `source-subtitles.json`), không tự dựng chuỗi.
- Giữ sub cue ở tập định danh chung (`cue-N` hợp với `sub-N`) thay vì rẽ nhánh theo `caption_mode` trong `visual.py`: ở `source_sub` HTML không có `cue-N` nên không chụp được gì, ở `voice` `sub_cues` luôn rỗng. Ít nhánh hơn, cùng kết quả.
- `test_unimported_studio_source_is_not_discarded` đỏ từ HEAD và đỏ cùng cách (so sánh `!=` trên HTML thất bại y hệt khi stash thay đổi); không do phase này. `test_helper_rejects_bad_identity_and_reports_stderr` cũng đỏ từ HEAD (thiếu `node`).

## Cần cho Phase 6

- Payload `project()`: `{aweme_id, generation, revision, headETag, duration_ms, cues:[... + mismatch], caption_mode: "voice"|"source_sub", sub_cues:[{id,start_ms,end_ms,text_zh,text_vi,status,reason}]}`.
- Lệnh lưu sub chưa có. `repository.prepare(base, cues, visual, sub_cues=<tuple[ReviewSubCue]>)` là chỗ thay `sub_cues`; nó tự gắn cờ dòng dôi (không tự gỡ cờ). Lệnh lưu sub cần tự kiểm id, `end_ms <= duration`, không chồng lấn.
- Cờ dôi không tự gỡ: lệnh lưu sub cần đặt lại `status="translated"` (và bỏ `reason`) cho dòng người duyệt đã sửa thì `prepare` mới đo lại được.
- Style Studio trên `sub-N` đã sống qua lưu giọng, lưu sub (qua `prepare`), revoice (cùng đường `prepare`) và relayout cover (test trong `tests/review_bridge/test_sub_track_project.py`).
