---
title: "Phase 4 worker ghép trên host — claim, chạy bộ ghép trong tiến trình, gửi kết quả"
date: 2026-11-27
summary: "Worker pm2 product-match-worker xong, 135 test xanh, 32 đột biến đỏ; review độc lập tìm ra 2 lỗi thật (gửi lại sau timeout xoá ảnh bìa đã lưu, NaN làm chết vòng lặp) và khoá dưới TMPDIR, đã sửa. Chưa chạy dưới pm2 với downloader thật."
---

# Phase 4 worker ghép trên host — claim, chạy bộ ghép trong tiến trình, gửi kết quả

## What happened

- Docker đang bật nhưng không có container nào chạy. Máy chưa cài pm2. Migration `261126-product-matches`
  chưa áp vào `public`, và phase 3 dặn chỉ áp trong khung bảo trì. Vì vậy bước kiểm `pm2 start` + `curl` của
  phase không làm được trong lần này.
- Chọn chạy bộ ghép ngay trong tiến trình worker (`match_product`), không gọi CLI qua subprocess, để SigLIP
  và OWLv2 chỉ nạp một lần. Ghi chú "dựa vào exit code và dòng stderr cuối" của phase 2 vì thế không áp dụng.
  Thay vào đó, lỗi được phân theo lớp:
  - lỗi của gói gửi nguyên văn;
  - lỗi khác chỉ gửi lớp lỗi và `file:dòng`.
- Settings lấy từ `docker compose config`, như các worker host khác. Gồm `API_KEY`/`REDIS_URL` của `nest`
  và LLM của `worker-agents`, với địa chỉ đổi sang loopback. pm2 chạy thẳng python trong `.venv`.
- Viết `tests/test_worker.py` trước (đỏ vì chưa có module), rồi mới viết `worker.py`. Fake downloader là
  `httpx.MockTransport`, ghi lại mọi request.
- Chạy tiến trình thật với một downloader giả trên `127.0.0.1:3300`:
  - nạp model;
  - claim → ảnh 404 → gửi `error`;
  - claim rỗng mỗi 5 giây;
  - lần chạy thứ hai bị khoá chặn;
  - SIGINT và SIGTERM đều thoát sạch.
  Quét log bằng giá trị thật của key: không thấy (đã thử lệnh quét bằng canary trước). Tắt hết tiến trình
  đã bật.
- Thử 2 link ảnh `cf.shopee.vn` thật trong fixture phase 3: 200 `image/jpeg`, không redirect. Vậy việc
  không theo redirect không chặn nhầm ảnh thật.

## Review độc lập (code-reviewer)

- **Gửi lại sau `ReadTimeout` xoá ảnh bìa của kết quả đã lưu.** Downloader đặt key ảnh theo `claim`, nên
  lần gửi thứ hai ghi đè cùng key. Sau đó `finishMatch` của nó trả false, và `discard()` xoá đúng các ảnh
  mà kết quả đầu đang trỏ tới. Test cũ chỉ thử `ConnectError`, nên không bắt được. Đã sửa: chỉ gửi lại khi
  không kết nối được hoặc downloader trả 5xx; timeout nâng lên 540 giây.
- **NaN làm chết vòng lặp.** httpx mã hoá JSON với `allow_nan=False`, và `rank.py` không chặn cosine NaN.
  Lỗi xảy ra trong `_deliver`, nằm ngoài `try`. Đã sửa: kiểm output trước, gửi `error` rõ ràng, và bọc cả
  bước gửi.
- **Khoá một instance dưới `$TMPDIR`.** pm2 do launchd khởi động và shell có thư mục tạm khác nhau. Đã
  chuyển khoá vào `.venv`.
- Ngoài ra: thêm test cho `main` và cho việc không gửi lại `error` bị từ chối; sửa lý do chỉ có khoảng
  trắng, câu log 409 và chú thích `kill_timeout`.

## Kiểm thử đột biến

32 đột biến chạy trên bản copy trong scratchpad. Hai đột biến sống:

- Bỏ cờ dừng làm test **treo** chứ không đỏ: fake vẫn trả claim rỗng mãi. Đã sửa bằng cách cho fake báo lỗi
  `pytest.fail` (BaseException) khi bị claim quá 20 lần.
- Bỏ kiểm `username` không bị bắt, vì case `user:pw@` đã bị chặn bởi kiểm `password`. Đã thêm case
  `user@`.

Sau khi sửa, cả 32 làm test đỏ.

## Decision

- Worker không gửi lại khi đã gửi đi mà không có trả lời. Yêu cầu đó để lease hết hạn còn an toàn hơn đụng
  ảnh bìa.
- Không sửa downloader và `rank.py` trong phase này (ngoài danh sách file). Đã ghi khuyến nghị trong
  phase-04.

## Next steps

- Phase 6: cài pm2, sau một backup mới thì áp migration vào `public`, rồi chạy
  `pm2 start ecosystem.config.cjs --only reup-product-match-worker` và tạo yêu cầu bằng `curl`. Cần thấy
  `pending → running → done`.
- Downloader: thêm nonce mỗi request vào key ảnh bìa, hoặc cho `discard` bỏ qua key đã lưu.
- `rank.py`: coi cosine không hữu hạn là `None`.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
