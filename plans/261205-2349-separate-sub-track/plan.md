---
title: "Tách track sub Việt khỏi track giọng lồng tiếng"
description: "Sub Việt đi đường sub (OCR toàn bộ sub gốc, dịch theo cửa sổ, căn giờ theo từng dòng sub gốc); giọng đi đường giọng như cũ; video không có sub gốc thì không có sub Việt."
status: completed
priority: P1
effort: 7d
branch: short
tags: [backend, localization, review-project, studio]
blockedBy: []
blocks: []
created: 2026-12-05
---

# Tách track sub Việt khỏi track giọng lồng tiếng

## Vì sao làm

Trong project review hiện nay một cue duy nhất (`ReviewCue.text_vi`) vừa là chữ để đọc, vừa là chữ hiện lên màn hình.
Cue lại bằng đúng một đoạn ASR (4–10 giây, tới 187 ký tự), còn sub gốc trên hình bị ngắt thành dòng 1,3–2,7 giây.
Kết quả đo trên video `7404760082623319347` (g3): 17/23 cue vượt 2 dòng, chiếm 119/162 giây, khung che cao tới 760 px (40% khung hình), cue 0 hiện 6 dòng trong 9,5 giây.

## Kết quả mong muốn (đã chốt với người dùng)

- **Giọng đi đường giọng.** Giọng gốc (STT) → dịch → giọng lồng tiếng. Không đổi.
- **Sub đi đường sub.** Sub gốc trên hình (OCR) → dịch → sub Việt, mỗi dòng sub gốc ra đúng một dòng sub Việt, hiện đúng lúc dòng gốc hiện.
- **Không có sub gốc thì không có sub Việt.** Không dự phòng bằng cách chia chữ giọng.
- **Dịch cả bài một lần cho mỗi đường** để LLM có đủ ngữ cảnh (với video rất dài thì theo cửa sổ có ngữ cảnh gối, xem Phase 3).

## Ràng buộc và phi mục tiêu

Ràng buộc: giữ clip giọng, mã cue, cơ chế revoice, CAS theo `revision`/`headETag` của bàn duyệt; mọi lệnh workflow mới nằm sau `workflow.patched`; chỉ dùng dữ liệu thật làm fixture; **chỉ triển khai tiến lên (forward-only)** vì bộ đọc manifest nghiêm ngặt (xem "Triển khai và hoàn tác").

Ngoài phạm vi:
- Đường giọng (`localizer_single`, `dubber`, `synthesize`, `assemble_audio`, `complete_transcript`) không sửa hành vi. Lưu ý chính xác: `localizer_single` dịch cả transcript trong **một** request khi ≤150 đoạn (`MAX_SEGMENTS`), lớn hơn thì theo cửa sổ 145 đoạn (`agents/temporal.py:204-205`); video g3 có 23 đoạn nên là một request.
- Chế độ `legacy_render`, `_rounds`, `layout_captions`, workflow Vbee.
- Chuyển đổi project cũ: project cũ giữ nguyên hành vi (`caption_mode = "voice"`).
- Cỡ chữ cho video dọc (đang tính theo chiều cao khung: 67 px trên 1080×1920). Chỉ đo lại ở Phase 7 rồi hỏi người dùng.
- **Khung che nguồn không đổi hành vi** (xem quyết định dưới): chỉ chữ caption đổi nguồn.

## Quyết định thiết kế quan trọng

1. **Khung che nguồn giữ nguyên như hiện nay.** Phiên bản đầu của kế hoạch định bỏ khung che khi không có dòng OCR; red-team chỉ ra đó là hồi quy: `region = None` chỉ nghĩa là "chưa định vị được dải sub", không phải "không có sub" (`detect_subtitles.py:150-153`), và mọi dòng OCR bỏ sót sẽ để lộ chữ Trung trong video giao ra. Vì vậy khung che vẫn phủ liên tục như hiện nay (`review_project.py:176-186`, hộp mặc định khi `region` rỗng tại `:121-122`); chỉ **chiều cao** của nó nay bị giới hạn nhờ sub ≤2 dòng. Việc "không có sub gốc thì không có sub Việt" chỉ áp dụng cho **chữ caption**.
2. **Một dòng nguồn ↔ một cue sub (1:1), không chia theo thời gian.** Dòng Việt vẫn dôi sau lượt sửa thì giữ nguyên chữ, gắn cờ cần duyệt, chặn `ready_for_review` (Phase 3 và 5), không dựng thêm caption nào.
3. **Cổng tính năng nằm trong đầu vào run:** `LocalizationInput.sub_track: bool = False` do starter đặt từ `LOCALIZATION_SUB_TRACK`. Tắt cờ = quay về cũ cho run mới, không ảnh hưởng replay của run đã ghi lịch sử.
4. **Không mở rộng activity cũ.** SDK Temporal không chuyển kiểu khi gọi với ít đối số hơn tham số (`video_localization.py:793-794`), nên các đối số mới đi kèm activity mới (`build_review_project_v2`) chứ không thêm tham số tùy chọn vào `build_review_project`.

## Nó đang hoạt động thế nào (bằng chứng đã đọc)

| Điểm | Vị trí | Sự thật |
|---|---|---|
| Dịch giọng | `agents/localizer_single.py` | Một request cho cả transcript (≤150 đoạn), kèm OCR làm bằng chứng đối chiếu. |
| OCR hiện có | `activities/source_evidence.py` (`sample_times`) | Chỉ lấy mẫu trong từng đoạn ASR: ≤8 khung/đoạn, cách nhau ≥700 ms, chỉ giữ thời điểm đầu của mỗi chữ khác nhau, không có thời điểm kết thúc. Không đủ dựng track sub và **không dùng được làm sự thật nền cho giờ**. |
| Vùng sub | `activities/detect_subtitles.py` | Lưới thưa; `region = None` khi không đủ đồng thuận hoặc hộp lệch tâm. |
| Cue = giọng = sub | `activities/review_project.py::_build` (L379–420) | `ReviewCue` từ `script.segments`; `text_vi == spoken_text` lúc đầu. |
| Dựng HTML | `review_project.py::project_html` (L97–235) | Mỗi cue một caption; `fit_at_size` ngắt dòng không giới hạn; khung che phình theo số dòng. |
| Nơi gọi | `project_html`: `_build` và `review_bridge/repository.py::prepare` | Hai nơi. `srt_document` khớp theo `id/start_ms/end_ms/text_vi` nên dùng được cho sub cue. |
| Studio ↔ cue | `review_bridge/visual.py:26,62-64` | Chỉ nhận diện phần tử `cue-{id}`; style lạ bị coi là "sửa nguồn cần import" và chặn lưu. |
| Cổng publish | `activities/publish.py:155-158` | Chỉ xét `manifest.cues` (giọng). |
| Bàn duyệt | `review_bridge/static/app.js`, `service.py::save_edits`, `models.py::mismatch` | Ô "Nội dung phụ đề" chính là văn bản giọng; sửa chữ sẽ revoice. |

## Kiến trúc đích

```mermaid
flowchart LR
  V[video nguồn] --> STT[transcribe STT]
  V --> DS[detect_subtitles: vùng sub]
  STT --> LOC[localizer_single: toàn transcript]
  LOC --> DUB[dub: synthesize, assemble_audio]
  DS -- sub_track bật và region có --> RSS[read_source_subtitles: OCR cả video]
  RSS --> TS[translate_subtitles: cả bài, cửa sổ nếu dài]
  DS -- region rỗng --> NOSUB[track sub rỗng]
  DUB --> BUILD[build_review_project_v2]
  TS --> BUILD
  NOSUB --> BUILD
  BUILD --> PROJ[manifest: cues giọng + sub_cues + caption_mode]
  PROJ --> HTML[HTML: caption từ sub_cues, khung che như cũ]
  PROJ --> DESK[bàn duyệt: Giọng và Phụ đề]
```

## Mô hình dữ liệu

- `SourceSubtitleLine {id, start_ms, end_ms, text_zh}`, `SourceSubtitleTrack {subtitle_key, lines}` (ghi `subtitle_key` của tài liệu vùng sub đã dùng), `SourceSubtitlesRef {key, line_count}`.
- `SubtitleScript {lines: [{id, text_vi, status, reason}]}`, `SubtitleScriptRef {key, version}`; 1:1 với dòng nguồn.
- `SubTrack = {source: SourceSubtitlesRef, script: SubtitleScriptRef} | rỗng`: đối số duy nhất mang cả hai khóa vào `build_review_project_v2` (rỗng khi không có sub; phân biệt với project cũ nhờ activity khác tên).
- `ReviewSubCue {id, start_ms, end_ms, text_zh, text_vi, status, reason}` trong manifest; mã `id` riêng, HTML dùng `hf-sub-N`.
- `ReviewProjectManifest` thêm `caption_mode: Literal["voice","source_sub"] = "voice"` và `sub_cues: tuple[ReviewSubCue, ...] = ()`. `PrepResult` không đổi.

## Triển khai và hoàn tác

`Contract` cấm trường lạ (`contracts/base.py:7`) và `read_manifest` mặc định nghiêm ngặt (`review_project.py:496-501`); bridge, revoice, relayout và publish đều đọc nghiêm ngặt. Hệ quả: code cũ **không đọc được** manifest `source_sub`, nên hoàn tác bằng revert là sai.
- Thứ tự triển khai: (1) Phase 1 (trường mới, chưa ai ghi) lên hết các nơi đọc: worker host (pm2), container `review-bridge` và `localization-starter` (`lite.sh compose up -d --build ...`; `lite.sh reload` chỉ nạp lại pm2); (2) các phase còn lại; (3) cuối cùng mới bật `LOCALIZATION_SUB_TRACK`.
- Hoàn tác = tắt `LOCALIZATION_SUB_TRACK` (run mới về cũ). Mã đọc/ghi trường mới **được giữ lại**; project `source_sub` đã giao vẫn đọc được.

## Các phase

| # | Phase | Mục tiêu | Phụ thuộc |
|---|---|---|---|
| 1 | [Hợp đồng dữ liệu, cờ và sự thật nền](phase-01-contracts-and-fixtures.md) | Kiểu dữ liệu mới, `caption_mode`, cờ `sub_track`, fixture + nhãn tay | không |
| 2 | [Đọc toàn bộ sub gốc](phase-02-read-source-subtitles.md) | OCR cả video, căn giờ từng dòng | 1 |
| 3 | [Dịch sub](phase-03-translate-subtitles.md) | Agent dịch toàn bộ dòng, cửa sổ, kiểm độ dài/liên hệ | 1 |
| 4 | [Nối vào workflow](phase-04-workflow-wiring.md) | Bước mới có `patched`, song song đường giọng, vòng đời | 2, 3 |
| 5 | [Dựng project từ sub_cues](phase-05-project-build.md) | HTML, SRT, Studio `sub-N`, cổng publish | 1, 4 |
| 6 | [Bàn duyệt hai danh sách](phase-06-review-desk.md) | Sửa sub không revoice, sửa giọng revoice như cũ | 5 |
| 7 | [Chạy thật và tài liệu](phase-07-real-run-and-docs.md) | Triển khai đúng thứ tự, nghiệm thu bằng video thật | 6 |

Phase 2 và 3 độc lập (cùng phụ thuộc Phase 1), có thể làm song song.

## Tiêu chí nghiệm thu

1. Video có sub gốc: số `sub_cues` trong 0–25 s bằng số dòng nhãn tay (13, không lệch dòng nào), mỗi dòng Việt ≤2 dòng chữ ở khung ≤90% bề rộng (dòng dôi sau sửa bị gắn cờ, không tính là đạt), thời điểm bắt đầu/kết thúc khớp **nhãn tay** (10 fps) trong ±250 ms.
2. Khung che hành xử như hiện nay (phủ liên tục), chiều cao không còn bị sub dài làm phình quá `max(chiều cao cover, 2 dòng)`.
3. Video không có sub gốc (`region` rỗng): `sub_cues = ()`, HTML không có caption; khung che và làm mờ watermark giữ như hiện nay; bàn duyệt hiện lời giải thích.
4. Sub Việt không lấy từ chữ giọng: đổi chữ giọng thì sub không đổi, và ngược lại (test).
5. Revoice một cue giọng không đổi `sub_cues`; lưu sub không kích hoạt revoice; chỉnh style `sub-N` trong Studio sống sót qua lưu sub, lưu giọng, revoice và relayout.
6. Project cũ (`caption_mode = voice`) mở và vẽ y như trước (golden HTML).
7. Sub có liên hệ (số điện thoại, ID, URL) hoặc bị gỡ (quyên góp) hoặc còn dôi dòng chặn `ready_for_review` (cổng publish xét `sub_cues`).
8. Chạy thật video 7404760082623319347 (rerun, generation mới): hoàn tất, mở được Studio, bàn duyệt hiện hai danh sách, xuất được SRT và một bản render, `read_source_subtitles` + `translate_subtitles` không làm chậm đường giọng.

## Cách kiểm chứng

- Mỗi phase chạy test hẹp trước; chỉ mở rộng khi đụng hợp đồng chung; không chạy lại toàn bộ bộ test cũ cho phần tự chứa.
- **Không chạy mutation test** (quyết định của người dùng). Các bất biến mới (`region` rỗng không sinh caption sub, sub không đọc chữ giọng, revoice giữ `sub_cues`, project `voice` không đổi, khung che không biến mất khi OCR sót, liên hệ trong sub chặn publish) được khẳng định bằng test thường ở Phase 3 và 5.
- Fixture có hình dạng thật: OCR 2 fps thô và nhãn tay lấy từ chính video 7404760082623319347, không dùng chuỗi tự dựng và **không** dùng `source-evidence` làm sự thật nền (nó chỉ có mốc lấy mẫu).
- Một lần chạy thật hết đường (Phase 7) mới tính là nghiệm thu.

## Rủi ro chính

| Rủi ro | Hậu quả | Cách giảm |
|---|---|---|
| Phát hiện đổi dòng bằng pixel sai khi nền chuyển động | Cắt sai ranh giới | Không dùng khác biệt pixel: lấy mẫu OCR cố định rồi chia đôi ranh giới (Phase 2). |
| OCR rung | Một dòng bị tách thành nhiều | Gộp theo chuẩn hóa văn bản, dùng chung hàm với `complete_transcript` (Phase 2). |
| Bộ đọc manifest nghiêm ngặt | Hoàn tác bằng revert làm hỏng project | Forward-only, cờ trong đầu vào, thứ tự triển khai (mục trên). |
| Run đang chạy khi triển khai | Phát lại lỗi | Lệnh mới sau `patched`; activity mới thay vì sửa chữ ký; test phát lại. |
| Nhánh sub chạy song song | Rò activity, lỗi phát hiện muộn, vùng sub cũ | Hủy khi đường giọng lỗi, kiểm sớm, khởi động lại khi `subtitle_key` đổi (Phase 4). |
| Liên hệ/quảng bá cháy trong dải sub | Video giao ra quảng cáo bên thứ ba | Gỡ dòng có liên hệ, cổng publish xét sub (Phase 3, 5). |
| Chi phí OCR | Tốn lượt gọi vision | Ước lượng ~40 request thô + ~20 request tinh chỉnh cho video 2,7 phút; cache theo hash; đo ở Phase 7. |

## Câu hỏi mở (cần người dùng quyết, mặc định đã ghi)

1. **Khung che khi video không có sub gốc** (`region` rỗng): mặc định giữ nguyên như hiện nay (vẫn vẽ hộp mặc định). Bạn muốn bỏ khung che trong trường hợp này không? Rủi ro: nếu `detect_subtitles` định vị trượt, chữ Trung sẽ lộ.
2. **Dòng sub chứa liên hệ** (số điện thoại, ID mạng xã hội, URL): mặc định gỡ dòng đó (`unresolved`, lý do "contact removed") và chặn `ready_for_review` để người duyệt thấy. Đúng ý bạn không?
3. **Ngữ cảnh dịch sub:** mặc định chỉ dùng các dòng OCR + glossary (hai đường độc lập). Có đưa thêm transcript giọng làm ngữ cảnh chỉ-đọc không?
4. **Khi dịch/đọc sub lỗi sau retry:** mặc định run thất bại (rerun được). Hay đổi thành `needs_human` kèm lý do?
5. **Cỡ chữ video dọc:** đo lại sau Phase 5; nếu sub 2 dòng vẫn quá to ở 67 px thì có đổi cách tính cỡ chữ theo bề rộng không (việc riêng).
6. **Đoạn chỉ có sub, không có tiếng:** `complete_transcript` biến chữ sub thành đoạn giọng để đọc. Mặc định giữ nguyên (đoạn đó vừa được đọc vừa có sub); chấp nhận rằng hai lần OCR có thể ra chữ hơi khác nhau. Muốn thống nhất một nguồn OCR thì phải sửa đường giọng, ngoài ràng buộc "giọng không đổi".

## Red Team Review

### Session — 2026-12-06
**Findings:** 32 gốc từ 4 reviewer (8 mỗi người), gộp còn 15 vấn đề riêng biệt; tất cả có bằng chứng `path:line`, đã tự đối chiếu mã cho các điểm chịu lực.
**Mức độ:** 2 Critical và 9 High (đã đối chiếu mã cho các điểm chịu lực), 4 Medium. Đã chấp nhận 14, từ chối 1.

| # | Vấn đề | Mức | Quyết định | Áp dụng ở |
|---|---|---|---|---|
| 1 | Khung che chỉ theo dòng OCR làm lộ chữ Trung khi OCR sót hoặc `region` rỗng | Critical | Accept | plan.md (quyết định 1), Phase 5 |
| 2 | Bộ đọc manifest nghiêm ngặt: revert làm hỏng project, `review-bridge` không được `lite.sh reload` nạp lại | Critical | Accept | plan.md (Triển khai), Phase 1, 7 |
| 3 | `visual.py` chỉ nhận `cue-N`, style `sub-N` làm lưu bị chặn | High | Accept | Phase 5, 6 |
| 4 | Chia dòng dôi theo thời gian mâu thuẫn mô hình 1:1 và quy tắc ≤2 dòng | High | Accept | plan.md (quyết định 2), Phase 3, 5, 6 |
| 5 | Thêm tham số tùy chọn vào activity cũ làm hỏng run đang chạy và đường `_rounds` | High | Accept | plan.md (quyết định 4), Phase 4, 5 |
| 6 | `LOCALIZER_INPUT_STAGES` dùng sai; nhánh sub giữ vùng sub cũ, không hủy khi lỗi, rollback bằng `patched=False` vỡ replay | High | Accept | Phase 4 |
| 7 | Sự thật nền thời gian dựa vào `source-evidence` (chỉ có mốc lấy mẫu, không có `end_ms`); tiêu chí đếm vòng tròn | High | Accept | Phase 1, 2, tiêu chí |
| 8 | Khẳng định "giọng dịch một request" sai với >150 đoạn; sub 1.000 dòng/request vượt giới hạn dự án; không rõ lỗi retry hay không | High | Accept | plan.md, Phase 3 |
| 9 | Liên hệ/quảng bá cháy trong dải sub lọt vào sub; cổng publish không xét `sub_cues` | High | Accept (mặc định, hỏi lại) | Phase 3, 5, câu hỏi mở 2 |
| 10 | EditSpec/reviewer dùng `segment_id` của giọng; đổi sang dòng sub làm sai id | High | Accept: không đụng `layout_captions`, bỏ `caption_findings` giọng ở chế độ `source_sub` | Phase 4 |
| 11 | Hợp đồng mơ hồ: kiểu `Ref`, `caption_mode` không có chỗ mang, allowlist biến môi trường | High | Accept | plan.md (Mô hình dữ liệu), Phase 1, 3 |
| 12 | Cổng nên là `_project` chứ không phải `_contextual` | Medium | Accept | Phase 4 |
| 13 | Phase 2 viết lại hàm gộp dòng đã có ở `complete_transcript`; sửa `object_store.py` thừa | Medium | Accept | Phase 2 |
| 14 | Sửa thừa ở Phase 5/6: `revoice`/`relayout`, biến thể SRT, `save_sub_edits` song song | Medium | Accept | Phase 5, 6 |
| 15 | Để `complete_transcript` lấy chữ từ `source-subtitles.json` | Medium | **Reject**: sửa đường giọng, vi phạm ràng buộc "giọng không đổi"; ghi thành câu hỏi mở 6 | câu hỏi mở 6 |

Khung che theo thời gian chỉnh sửa (khung che bám giờ hiển thị đã sửa): hết đối tượng vì khung che giữ nguyên hành vi liên tục.

### Whole-Plan Consistency Sweep

Đã đọc lại `plan.md` và cả 7 phase sau khi áp dụng; mọi nhắc tới "khung che theo từng dòng", "`save_sub_edits`", "chia theo thời gian", "`LOCALIZER_INPUT_STAGES`", "`PrepResult`", "revert" đã được cập nhật hoặc gỡ ở mọi tệp.
