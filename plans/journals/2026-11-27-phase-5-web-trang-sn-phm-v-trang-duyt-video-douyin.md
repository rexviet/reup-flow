---
title: Phase 5 web — trang Sản phẩm và trang duyệt video Douyin
date: 2026-11-27
summary: "Trang #/products và #/products/match/<id> xong, 222 test xanh, lint và build sạch, 18/19 đột biến đỏ (1 đột biến tương đương). Review độc lập tìm ra lỗi ảnh bìa hết hạn khi trang duyệt còn mở và 2 test không thể đỏ, đã sửa. Chưa chạy trên trình duyệt với downloader thật."
---

# Phase 5 web — trang Sản phẩm và trang duyệt video Douyin

## What happened

- Thêm `services/web/src/products/` gồm `ProductsPage`, `SuggestionTable`, `MatchReview` và `format.ts`.
  Thêm route `#/products`, `#/products/match/<uuid>`, mục "Sản phẩm" trên thanh điều hướng, và 6 hàm client
  cho `/api/products/*`.
- `CollectionKind` có thêm `'product'`, `MediaKind` có thêm `'product_cover'`, đúng như phase 3 dặn lại.
- Test route và thanh điều hướng viết trước và đỏ trước. Test của hai trang viết trước code của trang.
- Trước phase có 190 test. Sau phase có 222 test xanh; `lint` sạch; `build` (`tsc` và `vite`) xanh.
- Không có downloader nào chạy ở `:3300`, và migration `261126-product-matches` chưa áp vào `public`. Vì vậy
  không chạy luồng trên trình duyệt và không bật dev server.

## Decisions

- **Trang duyệt tự đặt `setTimeout`, không dùng `usePolling`.** Hook đó chỉ hỏi lại đều đặn, không dừng
  được. Trang dừng khi yêu cầu `done`/`failed` hoặc gặp 404, và thử lại khi gặp lỗi khác.
- **`matchBody` bỏ trường null thay vì gửi null.** Schema zod của downloader nhận trường vắng nhưng từ chối
  null ở `category`/`price`/`link`. Hàm cũng bỏ link không phải https.
- **Ô ứng viên hiện lý do xếp hạng.** Mỗi ô có bậc chữ, các token khớp, điểm và `image_score`. Đầu trang có từ
  khoá, token mẫu/hãng, cách cắt ảnh, và câu nhắc "điểm cao chưa chắc đúng sản phẩm". Lý do: phase 1 cho thấy
  xếp chữ trước có thể đẩy video sai lên đầu.
- **`Route` chuyển sang `AppShell`** để thanh điều hướng biết trang hiện tại mà App không phải import vòng.

## Review findings (code-reviewer subagent)

- **Ảnh bìa hết hạn khi trang duyệt còn mở.** Link ký sống 10–20 phút. Hỏi lại dừng ở `done`, còn ảnh tải dần
  khi cuộn, nên ảnh ở cuối danh sách hiện "không có ảnh bìa". Người duyệt có thể bỏ qua video đúng. Sửa: tải
  lại một lần, 1 phút trước `cover_expires_at` sớm nhất.
- **Test "lỗi thay vì bảng rỗng" không thể đỏ**: lần tìm đầu đã lỗi, nên `result` vốn đã null. Lại là bài học
  "test xanh trên một thế giới dễ hơn". Giờ test tìm thành công trước, rồi mới cho lỗi.
- **Không test nào bắt được việc bỏ `cancelled`/`clearTimeout`.** Đã thêm test rời trang, và test câu trả lời
  chậm đến sau lần tải lại sau duyệt. Thêm vào đó là các lỗi nhỏ: chỗ hiện lỗi, nút không làm gì khi thiếu
  tên, giới hạn 50 video, `step=1000` ở ô giá, nhãn growth, ô lỗi rỗng, aria.
- **Bẫy giờ hệ thống**: sau khi thêm lịch tải lại ảnh bìa, test "dừng khi done" phụ thuộc giờ thật. Nếu chạy
  sau giờ hết hạn của fixture, timer 3 giây sẽ bắn. Đã ghim `setSystemTime` trong `beforeEach`.

## Mutation check

- 19 đột biến, 18 làm test đỏ.
- 1 đột biến ban đầu sống sót (lọc link https), đã thêm test.
- 1 đột biến tương đương: `price_min` undefined, vì `queryString` vốn đã bỏ giá trị undefined.

## Next steps

- Phase 6:
  - áp migration trong khung bảo trì;
  - chạy downloader và worker thật;
  - mở `http://127.0.0.1:5173/#/products` với ngách "máy xay ăn dặm";
  - kiểm ảnh bìa sau 48 giờ.
- Còn mở:
  - addlivetag 401 hiện là "HTTP 502: addlivetag: …", vì downloader đổi mã;
  - lỗi khác 404 vẫn được thử lại khi tab đang ẩn.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
