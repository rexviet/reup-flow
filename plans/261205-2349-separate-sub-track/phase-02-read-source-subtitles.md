---
phase: 2
title: "Đọc toàn bộ sub gốc"
status: completed
priority: P1
effort: "1.5d"
dependencies: [1]
---

# Phase 2: Đọc toàn bộ sub gốc

## Mục tiêu

Activity `read_source_subtitles` đọc **toàn bộ** sub cháy trên hình của video và trả về các dòng có chữ cùng thời điểm bắt đầu/kết thúc chính xác tới khoảng 125 ms, độc lập với đoạn giọng.

## Vì sao không dùng lại `source_evidence`

`activities/source_evidence.py` chỉ lấy mẫu bên trong từng đoạn ASR (≤8 khung, ≥700 ms, chỉ giữ mốc đầu của mỗi chữ khác nhau, không có thời điểm kết thúc) và gắn kết quả vào đoạn giọng. Nó là bằng chứng đối chiếu cho bản dịch giọng; giữ nguyên cho đường giọng.

## Tệp

Tạo:
- `services/localization/src/localization/activities/read_source_subtitles.py`
- `services/localization/src/localization/text/subtitle_lines.py`: chuẩn hóa chữ (`_plain`), nhận biết "cùng một dòng" (`_repeats`), gộp. **Chuyển** hai hàm đã có ở `activities/complete_transcript.py:56-60,84-93` vào đây và để `complete_transcript` import lại (hành vi giữ nguyên, ngưỡng `SAME_LINE_RATIO = 0.6` là tham số của nó); đường sub dùng ngưỡng riêng, có tên và lý do ghi ngay trong tệp.
- `services/localization/tests/activities/test_read_source_subtitles.py`, `tests/text/test_subtitle_lines.py`

Sửa:
- `services/localization/src/localization/activities/complete_transcript.py`: chỉ đổi import.
- `services/localization/src/localization/workers/run.py`: đăng ký activity (cùng worker và hàng đợi với `localizer_source_evidence`: cần ffmpeg và OCR).

Không sửa `storage/object_store.py`: `work_key_for(spec, round, name)` đã đủ chung (các activity khác chỉ giữ hằng `DOCUMENT_NAME` cục bộ).

## Thuật toán

Không so khác biệt pixel (nền video chuyển động nên mọi khung đều "đổi"). Lấy mẫu OCR cố định rồi tinh chỉnh ranh giới.

1. **Dải đọc**: `subtitle_band(subtitles)`. `subtitles.region is None` ⇒ trả `SourceSubtitleTrack(subtitle_key, lines=())` ngay, không gọi OCR. Nhớ rằng `None` chỉ nghĩa "chưa định vị được dải sub" (`detect_subtitles.py:150-153`), nên **kết quả rỗng ở đây không cho phép bỏ khung che** (Phase 5).
2. **Quét thô** 2 khung/giây (500 ms) toàn video, cắt dải đọc bằng ffmpeg như `source_frame`; gom 8 khung/request `VisionOcr.read_subtitles` (đòi đúng một kết quả cho mỗi mốc), đồng thời tối đa 4 request như `source_evidence`. Lưu **bản đọc thô** vào cache theo hash để làm fixture.
3. **Gộp thô**: dãy khung liên tiếp có chữ "giống nhau" thành một dòng; khung rỗng kết thúc dòng. "Giống nhau": chuẩn hóa NFKC, bỏ khoảng trắng và dấu câu; bằng nhau, hoặc một chuỗi là tiền tố của chuỗi kia (sub gõ chữ dần), hoặc tỉ lệ giống đủ ngưỡng khi cả hai đủ dài (OCR rung). Chữ đại diện là bản dài nhất, thắng bằng số lần xuất hiện.
4. **Tinh chỉnh ranh giới**: mỗi ranh giới giữa hai khung thô khác nhau, đọc thêm tối đa 2 khung bằng cách chia đôi (còn ~125 ms), gộp các khung tinh chỉnh của một vòng vào cùng các request 8 khung. Ranh giới đặt giữa hai khung khác nhau gần nhất.
5. **Làm sạch**: bỏ dòng ngắn hơn 300 ms; dòng cùng chữ cách nhau <300 ms nối thành một; `end_ms` không vượt `duration_ms`; không chồng lấn.
6. **Cache** từng request theo hash `(PROMPT_VERSION, model_id, khóa video, các mốc, dải đọc)`, ghi `source-subtitles.json` bằng `put_json` kèm `subtitle_key` đã dùng, trả `SourceSubtitlesRef`.
7. Heartbeat trong lúc chạy (`background_heartbeat`), timeout theo độ dài video.

## Bước thực hiện

1. Chuyển `_plain`/`_repeats` sang `text/subtitle_lines.py`, chạy lại test hiện có của `complete_transcript` để chắc hành vi không đổi.
2. Viết test gộp trên **`raw_ocr_2fps.json` thật** (Phase 1): đoạn 0 phải ra 4 dòng, đoạn 2 ra 6 dòng, đoạn 11 ra 4 dòng, khớp `labels_0_25s.json` ở phạm vi 0–25 s.
3. Viết bộ chọn khung và tinh chỉnh ranh giới, test bằng OCR điều khiển được nhưng đầu vào lấy từ nhãn tay thật.
4. Viết activity, nối `VisionOcr` thật, chạy trên video 7404760082623319347 (đã có ở R2) để sinh `raw_ocr_2fps.json`.
5. Đăng ký worker.

## Kiểm chứng

- `.venv/bin/python -m pytest tests/text/test_subtitle_lines.py tests/activities/test_read_source_subtitles.py tests/activities -q -k "complete_transcript or subtitle"`.
- So với **nhãn tay**, không phải `source-evidence`: 13 dòng trong 0–25 s (đã gắn nhãn tay, gồm dòng "真没想到" ở 0,3–1,1 s mà `source-evidence` bỏ sót hoàn toàn), thời điểm bắt đầu/kết thúc từng dòng lệch ≤250 ms.
- `region is None` ⇒ không có lệnh gọi OCR nào (test đếm lệnh gọi).

## Rủi ro và hoàn tác

- Chi phí OCR: ~40 request thô + ~20 request tinh chỉnh cho video 2,7 phút; cache theo hash; đo lại ở Phase 7.
- Chữ OCR lỗi ("孩子吃了" vs ASR "孩子吃的"): giữ nguyên, bản dịch dựa vào toàn cảnh (Phase 3), người duyệt sửa ở Phase 6.
- Hai lần OCR của một dòng chỉ có sub (`complete_transcript` và `read_source_subtitles`) có thể ra chữ hơi khác nhau; chấp nhận (câu hỏi mở 6).
- Hoàn tác: tắt cờ `sub_track`; activity không được gọi.
