---
phase: 1
title: "Hợp đồng dữ liệu, cờ và sự thật nền"
status: completed
priority: P1
effort: "1d"
dependencies: []
---

# Phase 1: Hợp đồng dữ liệu, cờ và sự thật nền

## Mục tiêu

Có các kiểu dữ liệu của track sub, cờ `sub_track`, trường manifest mới (chưa ai ghi), và bộ dữ liệu nền thật của video 7404760082623319347 gồm OCR 2 fps thô cùng nhãn tay cho 0–25 giây. Phase này phải lên **mọi nơi đọc** trước khi bất kỳ nơi nào ghi `source_sub` (xem "Triển khai và hoàn tác" trong `plan.md`).

## Tệp

Tạo:
- `services/localization/src/localization/contracts/source_subtitles.py`: `SourceSubtitleLine`, `SourceSubtitleTrack`, `SourceSubtitlesRef`, `SubtitleScriptLine`, `SubtitleScript`, `SubtitleScriptRef`, `SubTrack`.
- `services/localization/tests/fixtures/sub_track_7404760082623319347/`: `raw_ocr_2fps.json` (đọc thô, chưa gộp, sinh ở Phase 2), `labels_0_25s.json` (nhãn tay; cách làm nằm trong trường `_description` của chính tệp).

Sửa:
- `services/localization/src/localization/contracts/review_project.py`: `ReviewSubCue`, `caption_mode`, `sub_cues`.
- `services/localization/src/localization/contracts/models.py`: `LocalizationInput.sub_track: bool = False`.
- `services/localization/src/localization/contracts/__init__.py`: xuất kiểu mới.
- `services/localization/src/localization/starter/outbox_starter.py` (và nơi dựng `LocalizationInput`): đọc `LOCALIZATION_SUB_TRACK` (mặc định tắt) rồi ghi vào đầu vào.
- `docker-compose.yml` (service `localization-starter`, `worker-agents`): cho đi qua `LOCALIZATION_SUB_TRACK` và `SUBTITLE_TRANSLATOR_MODEL` (các service này chỉ nhận biến liệt kê, ví dụ `LOCALIZER_MODEL` ở `docker-compose.yml:507-524`); `docker-compose.lite.yml` kế thừa qua `extends`.

## Bước

1. `SourceSubtitleLine {id, start_ms, end_ms, text_zh}` với `end_ms > start_ms`, `text_zh` ≤ 500 ký tự, `id` liên tục từ 0. `SourceSubtitleTrack {subtitle_key, lines}`: giữ `subtitle_key` của tài liệu vùng sub đã dùng, dòng sắp theo `start_ms`, không chồng lấn, tối đa 1.000 dòng (Phase 3 xử lý bằng cửa sổ).
2. `SubtitleScriptLine {id, text_vi, status: translated|inferred|unresolved, reason}`: `unresolved` thì `text_vi == ""` và có `reason`; `inferred` thì có `reason` (dùng để gắn cờ dòng còn dôi, xem Phase 3). `SubtitleScript {lines}` phải phủ đúng tập `id` của track nguồn (kiểm ở chỗ ghép).
3. Kiểu tham chiếu truyền qua workflow: `SourceSubtitlesRef {key, line_count}`, `SubtitleScriptRef {key, version}`, `SubTrack {source: SourceSubtitlesRef | None, script: SubtitleScriptRef | None}` (cả hai `None` = track rỗng).
4. `ReviewSubCue {id, start_ms, end_ms, text_zh, text_vi, status, reason}` cùng quy tắc `status/reason` với `ReviewCue`.
5. `ReviewProjectManifest`: `caption_mode: Literal["voice","source_sub"] = "voice"`, `sub_cues: tuple[ReviewSubCue, ...] = ()`; validator: `caption_mode == "voice"` thì `sub_cues` rỗng; `source_sub` thì mã `id` không trùng.
6. **Sự thật nền (không dùng `source-evidence`, vì nó chỉ giữ mốc lấy mẫu `sample_times` và không có `end_ms`):**
   - Trích dải sub (`subtitle_band`) của video 7404760082623319347 mỗi 100 ms trong 0–25 s (ffmpeg), dựng bảng liên hoàn (contact sheet) có nhãn thời gian; xem bằng mắt và ghi `start_ms/end_ms` + chữ Trung cho từng dòng vào `labels_0_25s.json`.
   - Ghi `raw_ocr_2fps.json` từ lần chạy OCR thô thật ở Phase 2 (chưa gộp, mỗi khung một lần đọc) để test gộp chạy trên chuỗi khung liên tiếp đúng hình dạng thật.
   - Không chứa khóa hay URL ký.

## Kiểm chứng

- `cd services/localization && .venv/bin/python -m pytest tests/contracts -q -k "source_subtitles or review_project or localization_input"`.
- Test: manifest cũ (JSON chụp từ `data/review/7404760082623319347/g3/manifest.json`) đọc ra `caption_mode == "voice"`, `sub_cues == ()`.
- Test: `caption_mode="voice"` kèm `sub_cues` khác rỗng bị từ chối; `LocalizationInput` cũ (không có `sub_track`) đọc ra `False`.
- Test: `docker compose config` (lite) cho thấy hai biến mới đi tới `localization-starter` và `worker-agents`.

## Rủi ro và hoàn tác

- Trường mới có mặc định nên đọc được dữ liệu cũ, **nhưng code cũ không đọc được manifest mới** (bộ đọc nghiêm ngặt). Vì vậy phase này phải được triển khai tới mọi tiến trình đọc trước khi bật cờ; không hoàn tác bằng cách xóa trường sau khi đã có project `source_sub`.
- Nhãn tay chỉ phủ 25 giây đầu: đủ cho đoạn 0–2 (13 dòng, đã gắn nhãn: dòng đầu "真没想到" 0,3–1,1 s không có trong `source-evidence`, xác nhận nó không đủ làm sự thật nền); ca nhiều đoạn rỗng tiếng nằm ngoài nhãn, xem Phase 7.
