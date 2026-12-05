---
title: "Phase 3 downloader — gợi ý addlivetag, hàng đợi ghép, duyệt vào collection sản phẩm"
date: 2026-11-26
summary: "Module products trong downloader xong, test xanh và 28 đột biến đỏ; review độc lập tìm ra 3 lỗi chặn (413, xoá nhầm ảnh bìa, migration thiếu trong runner), đã sửa."
---

# Phase 3 downloader — gợi ý addlivetag, hàng đợi ghép, duyệt vào collection sản phẩm

## What happened

- Docker không chạy. Mở Docker Desktop, chỉ bật `postgres` và `redis` của compose. Trước khi chạy test,
  backup DB bằng `pg_dump -Fc` vào `data/backups/reup-before-phase03-products-20261126-231117.dump`.
  Test chỉ tạo schema/database tạm. Migration **chưa** áp vào `public`.
- Postgres compose publish ở 5433, nhưng nhiều suite cũ (`fixedEnv`, spike SKIP LOCKED) gọi cứng 5432.
  Dựng một proxy TCP tạm 5432 → 5433 để cả suite chạy được, xong thì tắt.
- Viết test trước rồi code:
  - `suggestions.ts`, dùng fixture `market.php` thật của "máy xay ăn dặm";
  - client addlivetag và tách link Shopee, test với server HTTP thật trên máy;
  - repository với claim `SKIP LOCKED`, test hai worker bằng harness giữ khoá có kiểm chồng lấn;
  - kind media `product_cover`;
  - e2e qua Nest thật, với FakeParser và kho nhớ dùng chung cho storage và media.
- Fixture `market.php` cho thấy addlivetag đã khớp cụm từ, nên bộ lọc token không loại sản phẩm thật nào.
  Test "ấm đun nước bị loại" đặt trên giả định sai: tên sản phẩm có "(COMBO Máy Xay Ăn Dặm)". Đã đổi sang
  tên sửa tay để test bộ lọc.
- Chạy thật bản build với key thật, lanes tắt:
  - gợi ý cho "máy xay ăn dặm" ra 50 dòng, BFM-045KN đứng đầu, `limit=100` được nhận;
  - tra cứu BFM-045KN bằng link trả đủ tên, giá, danh mục và ảnh;
  - quét log và response bằng giá trị key: không thấy (đã thử lệnh quét với canary trước).
- Kiểm thử đột biến lần đầu: 3/25 sống sót, đều là test có lỗ:
  - `..` ở đầu key vẫn khớp regex;
  - redirect tới IP metadata thất bại vì mạng chứ không vì `redirect: 'manual'`;
  - host lạ cũng thất bại vì mạng.

  Thêm test cho cả ba.
- Code review độc lập tìm ra 3 lỗi chặn:
  - kết quả đủ cỡ (96–300 ứng viên) vượt 100 kB mặc định của Express → 413;
  - key ảnh bìa không có claim, nên lần gửi bị từ chối xoá ảnh của kết quả đã nhận;
  - migration chưa có trong `scripts/apply-migrations.sh`.

  Thêm 4 lỗi nhỏ hơn: FK chặn xoá collection, `approved_at` mất khi lỗi giữa chừng, `likes` tràn
  `integer`, `image_url` tuỳ ý. Đã sửa cả 7, có test. Đột biến lại: 28/28 đỏ.
  `apply-migrations.test.sh` PASS.

## Decision

- Key addlivetag không bắt buộc lúc boot: thiếu key thì route trả 503, như `DASHBOARD_MEDIA_SECRET`.
- Một yêu cầu mở cho mỗi sản phẩm (unique index một phần), để bấm hai lần không tìm Douyin hai lần với
  cùng cookie.
- Claim đếm `attempts`; quá 3 lần mà lease hết hạn thì `failed`.
- Token `product_cover` mang `aweme_id` theo khuôn token cũ. Key đọc từ bảng ứng viên, phải nằm trong
  `product-covers/<uuid>/<uuid>/`.
- Ảnh bìa chỉ tải từ `*.douyinpic.com`/`*.byteimg.com`, không theo redirect, ≤ 2 MB.

## Next steps

- Áp migration vào DB thật trong khung bảo trì bằng `scripts/apply-migrations.sh` (script tự backup).
- Thử 2–3 link rút gọn `s.shopee.vn` thật.
- Phase 4:
  - worker gọi `/internal/product-matches/claim` và `.../result`;
  - kiểm host `image_url` lần nữa phía worker;
  - gửi lại kết quả là an toàn.
- Phase 5: thêm `'product'` vào `CollectionKind` và `'product_cover'` vào `MediaKind` của web.
- Có sẵn từ trước, không liên quan phase này: `compose-constraints` (`ZEROTTS_VOICE_ID`) và
  `workspace.steps` (4 activity localization mới) đang đỏ.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
