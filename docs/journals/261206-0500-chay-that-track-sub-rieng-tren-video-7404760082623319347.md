# Chạy thật track sub riêng trên video 7404760082623319347 (generation 4)

**Date**: 2026-12-06 05:00 (Asia/Saigon)
**Severity**: Medium (bật cờ `LOCALIZATION_SUB_TRACK` trên stack lite; chỉ triển khai tiến lên)
**Component**: triển khai (`review-bridge`, `localization-starter`, pm2), workflow `VideoLocalizationWorkflow`, bàn duyệt
**Status**: Nghiệm thu đạt trên video thật. Cờ để **bật** trong `.env.lite`.

## Đã triển khai thế nào

1. Dựng lại `review-bridge` và `localization-starter` khi cờ còn tắt (`scripts/lite.sh compose up -d --build review-bridge localization-starter`), rồi `scripts/lite.sh reload` (pm2).
2. Project g3 cũ (`voice`) mở được bằng mã mới: `Service.project` trong container trả `caption_mode=voice`, 23 cue, 0 sub cue.
3. Đặt `LOCALIZATION_SUB_TRACK=true` trong `.env.lite`, recreate riêng `localization-starter` (đã kiểm biến trong container).
4. `rerun` video: generation 4, workflow `video-7404760082623319347-g4`.

## Kết quả đo (g4, 1080x1920, 162,447 s)

| | g3 (project giọng) | g4 (source_sub) |
|---|---|---|
| Dòng sub đọc được | n/a | 65 (63 request vision OCR) |
| Dòng nhãn tay 0–25 s | 13 | 13 `sub_cues` trong cùng khoảng, chữ giống hệt, lệch giờ lớn nhất 213 ms (ngưỡng 250) |
| Caption vẽ ra | 23 cue, 17 vượt 2 dòng | 62 caption (57 hai dòng, 5 một dòng), tối đa 2 dòng; 3 dòng liên hệ bị gỡ, không vẽ |
| Khung che cao nhất | 760 px | 196 px (2 dòng x 94 + 8), nhỏ nhất 103 px; phủ liên tục cả 65 đoạn |
| Dòng chờ duyệt | n/a | 3 `unresolved` ("contact removed": link góc trái x2, kêu gọi theo dõi) |
| Thời gian từ cổng lọc đến `publish` | 289 s | 271 s |
| Đường giọng (`complete_transcript` đến `commit_dub`) | 199 s | 194 s |

- `read_source_subtitles` 71 s và `translate_subtitles` 14 s chạy trong lúc `synthesize_segments` (130 s) đang chạy, xong trước nó; `build_review_project_v2` 42 s so với 49 s của `build_review_project`. Nhánh sub không làm chậm đường giọng.
- Chi phí: 63 request vision cho đọc sub (thêm vào 25 request `source-evidence` của đường giọng). Số request và token của bước dịch không quan sát được: tracing (Langfuse) tắt trên stack lite và activity không ghi token; log chỉ có "65 dòng, 3 gỡ".
- Cỡ khung sub 2 dòng ở 67 px trên video dọc 1080x1920: 196 px (10% chiều cao). Chưa thấy quá to bằng số đo; cần người xem bằng mắt rồi mới quyết có đổi cách tính cỡ chữ theo bề rộng (việc riêng, chưa làm).

## Thao tác trên g4 qua đúng API của bàn duyệt (không thao tác DB)

- Sửa một dòng sub (`subEdits` trong `POST /api/revoice-batch`): `status=saved`, `cueIds=[]`, không có yêu cầu revoice; chỉ dòng 1 đổi, 23 cue giọng giữ nguyên.
- Sửa một cue giọng: `202 accepted`, `cueIds=[2]`, job `completed`; chỉ cue 2 đổi, 65 `sub_cues` giữ nguyên, không còn mismatch.
- SRT: 62 mục, đều từ `sub_cues`, không chứa chữ giọng.

## Điều đáng nhớ

- **Cổng quảng cáo chặn lần chạy đầu.** `classify_video` chấm video này 0,96 (ngưỡng 0,80) nên run kết thúc `skipped_ad` sau 202 s, y như g3 từng cần. Không liên quan đến track sub. Dùng hành động có sẵn `bypass_skip` của dashboard (giữ generation 4, dùng lại STT/ingest từ lịch sử), nên chỉ tốn một lần STT. Kế hoạch ghi "một lần rerun" mà không nhắc cổng này; lần sau chạy video quảng cáo cũng phải bypass.
- **Một lần phát lại tự nhiên.** Run `bypass_skip` là lần reset của cùng workflow nên đi qua đúng đường replay thật: mã mới phát lại lịch sử phần đầu chưa có lệnh sub rồi thêm nhánh sub mà không lỗi non-determinism.
- **Không dùng được Chrome tự động cho bàn duyệt.** Bàn duyệt chỉ nhận `Host`/`Origin` đúng `127.0.0.1:3310` và từ chối điều hướng mà trình duyệt đánh dấu cross-site ("Forbidden origin"); không nới ranh giới này. Mọi thao tác trên bàn duyệt đi qua HTTP với đúng grant, cookie, CSRF như giao diện. Hệ quả: giao diện chưa được xem bằng mắt, và mỗi lần phát grant mới thay session cũ ("Session replaced by another launch"), nên tab bàn duyệt mở tự động trước đó hết hiệu lực; đã gọi lại `open_studio` để có tab mới.
- **Chưa làm được:** đổi style `sub-N` trong Studio (không điều khiển được giao diện Studio một cách đáng tin; chỉ có test `tests/review_bridge/test_sub_track_project.py`) và bản render cuối (worker review trên máy này chạy vai trò `studio`, không có vai trò render; render nằm ở máy Windows). Không duyệt (`approve`) video chỉ để ép render.
- **Ca không có sub gốc chỉ chứng minh ở mức dựng project**, không chạy hết đường: `test_an_empty_track_builds_a_project_without_captions`, `test_a_video_without_a_subtitle_has_no_caption_and_keeps_its_cover` và test mới `test_a_band_that_was_not_located_keeps_the_cover_with_or_without_lines` (`region` rỗng: khung che phủ suốt video, có hay không có dòng).

## Review mã

Không có lỗi Critical hay High (phát lại, manifest cũ, cổng publish, đua lưu, escape, nối biến môi trường đều đúng). Đã sửa: tài liệu triển khai đặt starter sau cùng (starter mới luôn ghi `sub_track`, worker cũ không giải mã được) và câu "dịch cả bài một request" nay nói rõ cửa sổ khi quá 150 dòng. Còn lại, mức Low, chưa sửa: (1) lỗi mất tài liệu dải sub bên nhánh sub chỉ được "tự sửa" nếu đường giọng cũng gặp nó, nếu không run thất bại sau khi đã tốn công giọng; (2) track quá 1000 dòng bị cắt đuôi không cờ; (3) lưu sub thuần retry cùng `requestId` ra 409 dù đã lưu. Review cũng ghi các thay đổi hạ tầng không thuộc tính năng này trong cây làm việc (Temporal 1.10.1 trên volume SQLite đang giữ lịch sử, `review-bridge` vào stack lite): nên tách commit riêng và sao lưu volume Temporal trước khi triển khai.

## Kiểm thử

Test hẹp của nhánh sub (49 test) xanh, cộng test mới cho dải sub chưa định vị. Một lần chạy rộng `tests/review_bridge tests/review_worker tests/activities tests/workflows tests/agents tests/contracts tests/replay`: 1773 đạt, 154 bỏ qua, 6 đỏ, đều không do thay đổi này: năm lỗi nền đã biết ở HEAD, và `tests/agents/test_localizer.py::test_deps_carry_keys_and_numbers_never_video_content` (deps của localizer có thêm `source_video_key` và `collection_id` từ commit `b5a8bf3`; không có thay đổi nào trong `agents/` của cây làm việc).

## Việc người dùng nên xem bằng mắt

Hai danh sách trong bàn duyệt g4 (3 dòng cờ "contact removed" phải hiện); preview: phụ đề đúng nhịp với chữ Trung trên hình và khung che đủ che chữ gốc; sửa dài hơn 2 dòng thì bị từ chối; cỡ chữ sub 2 dòng trên video dọc.
