---
phase: 3
title: "Dịch sub"
status: completed
priority: P1
effort: "1d"
dependencies: [1]
---

# Phase 3: Dịch sub

## Mục tiêu

Agent `subtitle_translator` dịch **cả bài** để hiểu trọn ngữ cảnh (một request cho video thường, cửa sổ có ngữ cảnh gối cho video dài), trả mỗi dòng nguồn đúng một dòng Việt, đủ ngắn để hiện ≤2 dòng chữ trong thời lượng dòng gốc, và gỡ các dòng không được phép xuất hiện.

## Tệp

Tạo:
- `services/localization/src/localization/agents/subtitle_translator.py`: theo khuôn `agents/localizer_single.py` (một request, kiểm câu trả lời bằng mã thường, một request sửa chung cho các dòng lỗi) và cửa sổ của `agents/temporal.py:204-205`.
- `services/localization/src/localization/activities/translate_subtitles.py`: `translate_subtitles(spec, source: SourceSubtitlesRef, ingest: IngestResult, geometry: CoverGeometry | None) -> SubtitleScriptRef`.
- `services/localization/tests/agents/test_subtitle_translator.py`, `tests/activities/test_translate_subtitles.py`

Sửa:
- `services/localization/src/localization/workers/run.py`: đăng ký activity (hàng đợi agent, cùng chỗ với localizer).
- `services/localization/src/localization/config.py`: `subtitle_translator_model` (mặc định bằng model của localizer); biến môi trường đã được cho đi qua ở Phase 1.

## Đầu vào và đầu ra của request

Đầu vào: dòng theo thứ tự, mỗi dòng có `id`, `start_ms`, `end_ms`, thời lượng, chữ Trung, ngân sách ký tự; glossary của kênh (thuật ngữ xuất hiện); dữ liệu nguồn nằm trong khối `<untrusted_video_text>` (`wrap_untrusted`, `DATA_RULE`). Đầu ra: một phần tử cho mỗi `id` với `text_vi`, `status`, `reason`; không thiếu, không trùng, không thừa id.

**Cửa sổ:** tối đa 150 dòng/request (cùng ngưỡng `MAX_SEGMENTS`); video dài hơn thì chia cửa sổ 145 dòng, mỗi cửa sổ kèm 10 dòng lân cận làm **ngữ cảnh chỉ-đọc** (không được trả lại id của chúng). Video thường (vài chục dòng) là một request.

**Lỗi:** thiếu/thừa/trùng id hoặc JSON hỏng sau một lượt sửa ⇒ lỗi **không retry** (`non-retryable`, thông báo rõ), như `localizer_single`; chỉ lỗi nhà cung cấp tạm thời mới để Temporal retry.

Quy tắc dịch trong prompt: dịch sát nghĩa từng dòng nhưng dùng cả bài để chọn từ, tên riêng, thành ngữ; giữ ngắn gọn kiểu phụ đề; không thêm ý; không đưa URL, tên miền, email, số điện thoại mà dòng gốc không có; bỏ lời xin quyên góp thành `unresolved` với lý do `donation appeal removed` (cùng luật của `CONTEXTUAL_RULES`).

## Gỡ dòng không được phép xuất hiện

Sub nay là chữ hiện trên hình, nên cả nội dung mà đường giọng cho qua cũng phải xét: `text/safety.py:89-107` chỉ chặn liên hệ do bản dịch **thêm** vào, còn liên hệ có sẵn ở nguồn thì cho qua. Với sub: dòng nào có số điện thoại, ID mạng xã hội, URL hoặc lời kêu gọi theo dõi/thêm liên lạc (trong `text_zh` hoặc `text_vi`) thành `unresolved` với lý do `contact removed`. Prompt cũng yêu cầu nhận ra các dòng quảng bá kiểu này. Cổng publish xét các dòng đó (Phase 5). Mặc định này cần người dùng xác nhận (câu hỏi mở 2).

## Ngân sách độ dài

Tính một lần từ cỡ chữ và bề rộng khung **của project**: `caption_px(ingest.height)`, `FontMeter` với font của project, và bề rộng tối đa 90% khung hoặc `cover_width_pct` của bộ sưu tập (như `project_html`, L128-134). Vì vậy activity nhận `ingest` và `geometry` (hai đối số này do workflow có sẵn). Ngân sách = `min(sức chứa 2 dòng, 17 ký tự/giây × thời lượng)`, sàn 12 ký tự. Sau khi nhận kết quả, kiểm mỗi dòng bằng `layout_captions.fit(...)` (tối đa 2 dòng). Dòng vượt thì gom vào **một** request sửa kèm số ký tự dôi ra. Nếu vẫn dôi: **giữ nguyên chữ**, gắn `status="inferred"` với `reason` "caption longer than 2 lines; shorten it", không chia theo thời gian (mô hình 1:1, một dòng nguồn ↔ một cue). Cổng publish chặn `ready_for_review` cho tới khi người duyệt rút gọn ở bàn duyệt.

## Bước thực hiện

1. Test trước trên dữ liệu thật: 13 dòng đầu của video thật (nhãn tay) dịch ra 13 dòng, không dòng nào quá 2 dòng chữ ở 67 px/90% bề rộng; một dòng giả lập quyên góp ra `unresolved`; một dòng chứa số điện thoại ra `unresolved` "contact removed".
2. Viết `subtitle_translator.py`: `INSTRUCTIONS`, `PROMPT_VERSION = "subtitle-translator-1"`, kiểm id đủ/duy nhất, ký tự mà font không vẽ được (`foreign_chars`), liên hệ, cửa sổ.
3. Viết activity ghi `subtitle-script.v1.json` (qua `work_key_for`), trả `SubtitleScriptRef` (không trả nội dung qua Temporal).
4. Ghi nhận lượt dùng LLM như localizer (`LlmUsage`, `tag_session`).

## Kiểm chứng

- `.venv/bin/python -m pytest tests/agents/test_subtitle_translator.py tests/activities/test_translate_subtitles.py -q`.
- Test cửa sổ: 200 dòng (nhiều hơn 150) ⇒ ≥2 request, id khớp 1:1, dòng ngữ cảnh gối không bị trả lại.
- Test độc lập đường giọng: đổi chữ giọng, kết quả dịch sub không đổi (không có đường dữ liệu nào từ giọng vào sub).
- Test lỗi: thiếu id ⇒ lỗi non-retryable, không retry.
- Một lần chạy thật với model cấu hình, đọc bằng mắt 13 dòng đầu.

## Rủi ro và hoàn tác

- Dòng gốc ngắn nhưng bản Việt dài: nhờ ngân sách và request sửa; còn dôi thì có cờ chặn publish, không im lặng.
- Model bỏ sót id: kiểm bằng mã, lỗi non-retryable với thông báo rõ.
- Hoàn tác: tắt cờ `sub_track`; activity không được gọi.
