# Bàn duyệt hai danh sách: lưu sub không revoice, một lệnh một revision

**Date**: 2026-12-06 04:00 (Asia/Saigon)
**Severity**: Medium (đụng đường lưu của bàn duyệt, nơi mọi project đang duyệt đi qua)
**Component**: services/localization — `review_bridge/{models,service,server}.py`, `review_bridge/static/{app.js,index.html,styles.css}`
**Status**: Xong phần mã và test. Chưa xem bằng mắt trên Chrome (việc của Phase 7 với project thật). Cờ `LOCALIZATION_SUB_TRACK` vẫn tắt, không dựng lại container.

## Kết quả

Không có hàm lưu sub song song. Lệnh `POST /api/revoice-batch` (`SaveAndRevoice`) mở rộng:

- `edits` (cue giọng) giờ có thể rỗng, thêm `subEdits: [{subId, text, start_ms, end_ms}]` (mặc định rỗng); cả hai rỗng thì 422 ("nothing to save"). Tên trường cũ không đổi nên bàn duyệt cũ và project `voice` chạy y như trước.
- `Service.save_edits(..., sub_edits=())` xử lý cue giọng và dòng sub trong **cùng** một khóa, một CAS (`expectedRevision` + `headETag`), một marker Studio, một lần `prepare`. Chỉ revoice khi có cue giọng đổi và lệch giọng; lưu sub thì không dùng Temporal.
- `Service.edited_sub_cues`: id phải tồn tại, `end_ms <= duration`, không chồng giờ với dòng khác. Dòng bị gõ lại chữ (chữ khác bản đang lưu, sau khi cắt khoảng trắng) được đặt lại `translated`, `reason=None` để `prepare` đo lại; dòng chỉ đổi giờ hoặc gửi lên y nguyên giữ nguyên trạng thái và cờ (đổi giờ không được xóa cờ "suy đoán" hay lý do "contact removed"). Chữ trống thì `unresolved` với lý do "Blank subtitle saved by reviewer" (giống cue giọng), vẫn chặn publish.
- Giới hạn 2 dòng chỉ áp cho chữ **đã gõ lại**: sau `prepare`, dòng nào trong tập chữ đổi mà bị cờ dôi thì `SubEditRefused` (nothing saved). Dòng đang cờ mà lưu y nguyên hoặc chỉ đổi giờ vẫn lưu được và giữ cờ; UI hiện cảnh báo thay vì từ chối. Dùng lại `flag_overflowing_sub_cues` của `prepare`, không có bộ đo thứ hai.
- `SubEditRefused(ValueError)`: các lỗi sub là thông báo tiếng Việt cho người duyệt, server trả 422 kèm đúng thông báo (các 422 khác vẫn là câu chung, không lộ đầu vào).

Giao diện (`caption_mode === "source_sub"` mới đổi, `voice` giữ nguyên chữ và luồng cũ): khu "Phụ đề (theo sub gốc)" có chữ Trung gốc, ô chữ Việt, giờ bắt đầu/kết thúc, cờ "Cần xem lại" kèm lý do và đếm dòng cần xem lại; nút "Lưu phụ đề" (chỉ sub, không revoice); khu "Giọng đọc" là danh sách cue cũ với nhãn "Lời đọc"; nút "Lưu & tạo lại giọng" lưu cả hai trong một lệnh. Chú thích: sửa phụ đề không đổi giọng, sửa lời đọc không đổi phụ đề. `sub_cues` rỗng: "Video này không có phụ đề gốc nên không có phụ đề Việt."

## Điều đáng nhớ

- Lưu sub trong lúc có yêu cầu revoice đang chạy sẽ tạo revision mới làm yêu cầu đó thành `conflict`. Vì vậy UI chặn lưu sub khi còn job treo (cùng cơ chế với nút lưu gộp), và lưu sub thuần không ghi khóa job vào localStorage.
- Test chạy trên project dựng từ hai dòng thật của video 7404760082623319347 (fixture `sub_desk`), không tự dựng chuỗi sub. Cờ dôi dựng bằng đường `prepare` thật.
- Một lần replay cùng `requestId` sau khi lưu sub thuần sẽ gặp 409 (đã lưu rồi, revision đã đổi): đúng với CAS, UI xóa khóa job khi 409.
- Baseline đỏ không phải của phase này: `test_unimported_studio_source_is_not_discarded`.

## Cần xem bằng mắt ở Phase 7

Hai danh sách hiện đúng với project thật (64 dòng, 3 dòng liên hệ bị gỡ phải hiện cờ); gõ dài quá 2 dòng thì thấy thông báo từ chối; lưu sub xong preview đổi chữ còn giọng không đổi; style `sub-N` chỉnh trong Studio sống sót qua lưu sub; project `voice` cũ vẫn là một danh sách.

## Review

Bắt được và đã sửa: so sánh chữ phía client không cắt khoảng trắng (thêm dấu cách cuối sinh một revision rỗng); đổi giờ thuần túy từng xóa cờ không liên quan đến độ dài. Còn lại (không sửa, cùng kiểu với cue giọng): lưu bị từ chối vì dôi dòng để lại vài tệp bất biến chưa dùng trong kho; replay cùng `requestId` sau lưu sub thuần ra 409; lưu từ tab khác có thể làm một revoice đang chờ thành conflict.
