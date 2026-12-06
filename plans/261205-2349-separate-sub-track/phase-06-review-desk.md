---
phase: 6
title: "Bàn duyệt hai danh sách"
status: completed
priority: P2
effort: "1d"
dependencies: [5]
---

# Phase 6: Bàn duyệt hai danh sách

## Mục tiêu

Bàn duyệt (`127.0.0.1:3310`) cho sửa **sub** (chữ và giờ, không revoice) và sửa **giọng** (chữ, revoice như cũ) ở hai danh sách riêng; project cũ giữ giao diện một danh sách.

## Tệp

Sửa:
- `services/localization/src/localization/review_bridge/models.py`: `SubEdit {subId, text, start_ms, end_ms}`; mở rộng lệnh lưu hiện có (`SaveAndRevoice`/`CueEdit`) để mang thêm `subEdits`, thay vì tạo hàm lưu song song.
- `services/localization/src/localization/review_bridge/service.py::save_edits` (L53–123): xử lý cue giọng và sub cue trong **cùng** một revision, một CAS, một marker, một đường gộp style Studio (tái dùng, không chép lại ~60 dòng). Chỉ gọi revoice khi có cue giọng đổi.
- `services/localization/src/localization/review_bridge/server.py`: tái dùng route lưu hiện có; `/api/srt` giữ nguyên.
- `services/localization/src/localization/review_bridge/static/app.js`, `index.html`, `styles.css`
- Test: `tests/review_bridge/test_service.py`, `test_server.py`

## Bước

1. **Đọc trước**: `server.py` (route lưu, L151–158, L278), `service.py::save_edits` và `save_and_revoice` (L53–123, L206–250), `app.js` (L60–145). Chốt dạng lệnh mở rộng trước khi viết.
2. Kiểm tra khi lưu sub: id tồn tại, `end_ms ≤ duration`, không chồng lấn dòng khác. **Giới hạn 2 dòng chỉ áp cho chữ do người duyệt sửa** (dòng được hệ thống cắm cờ dôi dòng mà không bị sửa vẫn lưu được; hiện cảnh báo thay vì từ chối).
3. `app.js`: nếu `project.caption_mode === "source_sub"` thì hai phần: "Phụ đề (theo sub gốc)" với chữ Trung gốc để đối chiếu, ô chữ Việt, giờ bắt đầu/kết thúc, cờ cảnh báo dòng dôi; và "Giọng đọc" như danh sách cue hiện nay ("Giọng đang phát", nút "Lưu & tạo lại giọng"). Nếu `voice` thì giữ nguyên màn hình cũ.
4. Chú thích trên giao diện: sửa phụ đề không đổi giọng; sửa giọng không đổi phụ đề.
5. `sub_cues` rỗng: hiện "Video này không có phụ đề gốc nên không có phụ đề Việt." thay vì danh sách trống.

## Kiểm chứng

- `.venv/bin/python -m pytest tests/review_bridge -q`.
- Test CAS: lưu sub với `expectedRevision` cũ ⇒ 409 như `save_edits` hiện nay.
- Lưu sub không tạo workflow revoice; revoice giọng không đổi `sub_cues`; lưu cả hai trong một lệnh tạo đúng **một** revision.
- Sửa sub thành chữ >2 dòng bị từ chối với thông báo rõ; lưu lại dòng đã gắn cờ mà không sửa chữ thì được.
- Xem bằng mắt trên Chrome với project video thật ở Phase 7.

## Rủi ro và hoàn tác

- Hai thao tác lưu cùng lúc: dùng chung khóa tệp và CAS của `repository.lock`.
- Người dùng quen ô "Nội dung phụ đề" chính là chữ giọng: nhãn mới nói rõ; ghi vào tài liệu ở Phase 7.
- Hoàn tác: nhánh giao diện và trường lệnh mới nằm sau `caption_mode`; project cũ không bị ảnh hưởng.
