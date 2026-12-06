# Nối nhánh sub vào workflow, chạy song song với đường giọng

**Date**: 2026-12-06 02:00 (Asia/Saigon)
**Severity**: Medium (đụng `VideoLocalizationWorkflow`, nơi một lệnh sai thứ tự làm vỡ replay của run đang chạy)
**Component**: services/localization — `workflows/video_localization.py`, `activities/review_project.py`, `activities/review_render.py`, `workers/run.py`
**Status**: Xong. Cờ `LOCALIZATION_SUB_TRACK` vẫn tắt, chưa dựng lại container, chưa nạp lại pm2 (triển khai ở Phase 7).

## Kết quả

Khi run có `sub_track` và giao project, workflow đọc rồi dịch sub song song với đường giọng:

- `read_source_subtitles` bắt đầu ngay sau cổng quảng cáo (queue `io`, timeout = 10 phút + nửa độ dài video, heartbeat 2 phút, retry 5 lần). `translate_subtitles` (queue `llm`, 30 phút, 3 lần, `SubtitleTranslationFailed` không retry) bắt đầu đúng lúc đọc xong, không chờ giọng.
- `region` rỗng: không gọi activity nào, `build_review_project_v2` nhận `SubTrack()` rỗng.
- `_deliver_project` chờ track trước khi `layout_captions` (run không có track thì không dàn trang), rồi gọi `build_review_project_v2(spec, dub, ingest, subtitles, engine, sub_track)`. Run không bật nhánh vẫn gọi `build_review_project` y như cũ.
- Lỗi đọc/dịch sau retry làm run thất bại (`_record_failure`); lỗi giọng hoặc huỷ run thì huỷ cả hai handle sub.
- `review_before_render` bỏ `caption_findings` khi `spec.sub_track` (tham số nội bộ `captions`, chữ ký activity không đổi); kiểm tra khung che còn để lộ chữ gốc vẫn chạy.

`build_review_project_v2` mới chỉ có chữ ký, đăng ký ở `io`, kiểm khóa `sub_track` thuộc run, rồi dựng project giọng như cũ. Thân thật (ghi `sub_cues`) là Phase 5.

## Điều đáng nhớ

- **Workflow không được import `asyncio`** (test kiến trúc cấm). Bản đầu dùng `asyncio.ensure_future` để nối đọc -> dịch; test chặn lại. Nay hai handle được giữ trong `self`, và `add_done_callback` trên handle đọc khởi động dịch ngay lúc đọc xong. Callback chạy trên vòng lặp workflow theo thứ tự cố định nên replay vẫn xác định. Đã thêm `localization.activities.cover_geometry` vào allowlist của scanner (module thuần, chỉ dataclass + `math`).
- **Kế hoạch giả định `subtitle_key` đổi khi dò lại sub; thực tế không.** `detect_subtitles` luôn ghi `work_key_for(spec, 0, "subtitles.json")` nên khóa y nguyên, so khóa không bao giờ kích hoạt. Review bắt được điều này. Nay nhánh sub khởi động lại ngay trong `_rerun_stage` sau khi dò lại sub (mọi đường: `_localize` và `_dub_with_regeneration` đều đi qua đó). Test cũ của tôi dùng fake ghi khóa theo vòng nên xanh giả; fake nay ghi cùng khóa như bản thật.
- **Đọc thấy tài liệu sub mất trước khi đường giọng thấy.** Lỗi `ArtifactMissingError` loại `detect_subtitles` của nhánh sub không dừng run ngay: đường giọng sắp gặp đúng lỗi đó và dò lại sub, việc đó khởi động lại nhánh. Chỉ khi lần sửa đã dùng rồi (`_regenerated`) thì lỗi mới thành lỗi cuối. Mọi lỗi sub khác dừng run ở lần kiểm gần nhất (giữa các bước giọng và trong lúc chờ các lô synthesize).
- **Handle bị huỷ kết thúc bằng lỗi chứ không phải `cancelled()`** (TRY_CANCEL), nên `_cancel_sub` gắn callback đọc ngoại lệ để vòng lặp không báo "exception never retrieved".
- **Huỷ activity chỉ thấy được trong lịch sử, không thấy ở worker ngay.** Heartbeat của Temporal bị giãn theo `heartbeat_timeout` và run đã đóng thì server không báo huỷ nữa, nên test kiểm `ACTIVITY_TASK_CANCEL_REQUESTED` trong lịch sử (đúng điều workflow chịu trách nhiệm), không kiểm việc worker bắt được `CancelledError`.
- **Replay có dữ liệu thật.** Lịch sử run thật `video-7404760082623319347-g3` (220 sự kiện, đã giao project bằng `build_review_project`, không bí mật) được lưu thành `tests/replay/real_runs/real-run-delivers-the-voice-project.json` (thư mục riêng, không nằm trong `histories/` vì các họ lịch sử ở đó được phân biệt bằng marker chúng còn thiếu, còn run thật đã mang đủ marker). Có test replay, test đối chứng "đảo thứ tự thì phải vỡ", và test khẳng định nó không có marker `source-sub-track-1` hay bước sub.
- Review không được chấp nhận: "heartbeat không phủ đoạn tải nguồn". Tải đi qua `run_blocking`, vốn tự heartbeat (`activities/ffmpeg.py`).
- `tests/architecture/test_workflow_imports.py::test_real_workflows_import_only_the_allowlist` đã đỏ từ trước vì `pydantic_ai.exceptions.AgentRunError` (có ở HEAD); sau phase này nó chỉ còn đúng vi phạm đó.

## Cần cho Phase 5

- `build_review_project_v2(spec, dub, ingest, subtitles, engine, sub_track: SubTrack) -> ProjectRef` (queue `io`, 45 phút, retry `_retry(3, 10, 120)`). Chỉ gọi khi `spec.sub_track` và `_project`; `SubTrack` có cả hai tham chiếu hoặc không có gì. Thân hiện gọi lại `_build` của giọng.
- `translate_subtitles` đã chạy xong khi tới bước dựng; `layout_captions` vẫn chạy và vẫn dàn chữ giọng (không đụng), nên `EditSpec.captions` vẫn có caption giọng ở chế độ này.
- Test mẫu cho workflow nằm ở `tests/workflows/test_sub_track.py`, fake ở `tests/support/sub_track_fakes.py` (`prep_workers(..., subtitle_activities=...)`).
