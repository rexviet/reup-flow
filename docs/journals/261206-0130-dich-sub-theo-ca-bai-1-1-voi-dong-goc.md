# Dịch sub theo cả bài: mỗi dòng gốc ra đúng một dòng Việt

**Date**: 2026-12-06 01:30 (Asia/Saigon)
**Severity**: Low (tính năng mới, chưa nối vào workflow, cờ `sub_track` vẫn tắt)
**Component**: services/localization — `agents/subtitle_translator.py`, `activities/translate_subtitles.py`
**Status**: Xong, đã chạy thật một lần với model cấu hình trên 64 dòng thật của video `7404760082623319347`. Chưa nằm trong workflow (Phase 4).

## Kết quả

Activity `translate_subtitles(spec, source: SourceSubtitlesRef, ingest: IngestResult, geometry: CoverGeometry | None) -> SubtitleScriptRef` đọc track sub gốc đã lưu, dịch cả bài trong một request (hơn 150 dòng thì cửa sổ ≤145 dòng, gối 10 dòng ngữ cảnh chỉ-đọc ở mỗi đầu), ghi `subtitle-script.v1.json` cạnh `source-subtitles.json`, chỉ trả khóa.

Chạy thật (model `SUBTITLE_TRANSLATOR_MODEL`, cùng model localizer, không suy luận): 64 dòng, 2 request (một bản dịch, một lượt sửa), khoảng 9 giây. 61 dịch, 3 gỡ (2 dòng "link ở góc trái", 1 dòng kêu gọi theo dõi), không dòng nào vượt 2 dòng chữ ở 67 px / 90% bề rộng. Glossary của kênh đang rỗng nên lần chạy này không thử được từ điển thật.

## Điều đáng nhớ

- **Dòng liên hệ không bao giờ tới model.** Mã nhận dòng nguồn có số điện thoại, tên miền, "微信/扫码/关注我/点赞关注…" và gỡ trước khi gọi (`contact removed`). Bản dịch có liên hệ hoặc lời kêu gọi theo dõi (tiếng Việt) cũng bị gỡ ở bước cuối, kể cả khi model gắn nhãn "translated". Từ khóa chỉ làm một thứ: chặn `ready_for_review` để người duyệt thấy, nên chấp nhận quét hơi rộng.
- **Lời kêu gọi "thả tim/like" không phải quyên góp.** Lần chạy thật đầu, model gỡ "能不能点个小心心支持鼓励一下" thành `donation appeal removed`. Đã thêm một câu vào prompt (like/share/comment được dịch bình thường); chạy lại thì dòng đó được dịch.
- **Review bắt được hai lỗi thật.** (1) Prompt sửa liệt kê chính dòng cần sửa trong khối "ngữ cảnh, đừng trả lại id" nên model có thể bỏ nó và cả run chết; nay khối ngữ cảnh bỏ các id đang sửa. (2) `UnexpectedModelBehavior` cũng là lỗi của nhà cung cấp (HTTP 200 không có `choices`); vì model chạy ngay trong activity nên không còn retry bên trong như localizer. Nay `ProviderFaults` đổi nó thành `ModelAPIError` (Temporal retry), chỉ còn "model không trả được đúng định dạng sau một lần thử lại" là không retry.
- Dòng dôi vẫn giữ nguyên chữ, gắn `inferred` với lý do "caption longer than 2 lines; shorten it" (nối sau lý do cũ nếu model đã gắn `inferred`); dòng >1000 ký tự (giới hạn của hợp đồng) bị coi là không dùng được và vào lượt sửa.
- Từ điển bị bỏ sau lượt sửa vẫn giữ nguyên chữ của model, không gắn cờ (kế hoạch không nói gì thêm).

## Cần cho Phase 4

- Đăng ký ở queue **`llm`** của worker agents (cùng chỗ với `review_before_render`/`classify_video`, vì request model chạy ngay trong activity, không phải agent bền của Temporal). Không đăng ký ở `io`.
- Gọi với `args=[spec, source_ref, ingest, geometry]`; `geometry` là `CoverGeometry | None` (dataclass đóng băng, qua converter của repo vẫn khứ hồi đúng).
- Lỗi cuối cùng là `ApplicationError` loại `SubtitleTranslationFailed`, `non_retryable`; lỗi nhà cung cấp là `ModelAPIError` (retry). Policy retry nên cho tối đa vài lần; `PermanentProviderError` đã nằm trong danh sách không retry của repo.
- Timeout: một request với 64 dòng mất ~9 s; cửa sổ chạy tuần tự nên video 1.000 dòng cần cỡ 7 cửa sổ x (20-60 s). Heartbeat 30 s có sẵn trong activity.
- Mỗi lần retry dịch lại cả bài (không cache); chi phí một lần cho video 2,7 phút là hai request nhỏ.
