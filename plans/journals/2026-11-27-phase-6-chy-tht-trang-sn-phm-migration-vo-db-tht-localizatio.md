---
title: "Phase 6: chạy thật trang Sản phẩm, migration vào DB thật, localization bị chặn vì GPU"
date: 2026-11-27
summary: "Ghép BFM-045KN 34 giây 7/8 đúng, ngách mới 3-4/8; migration áp với backup; 4/4 đột biến đỏ sau khi thêm 1 test; bản cuối bị chặn vì URL Colab chết"
---

# Phase 6: chạy thật trang Sản phẩm, migration vào DB thật, localization bị chặn vì GPU

## Chuyện gì đã xảy ra

- Sửa hai lỗi phase 4 để lại, viết test trước:
  - Key ảnh bìa giờ dùng một uuid mới cho mỗi lần gọi `/result`, thay cho claim. Trước đây hai lần gửi cùng
    claim ghi chung key, và lần bị từ chối xoá mất ảnh của lần đã nhận.
  - `rank.py` coi cosine NaN/inf là thiếu ảnh, và ghi một dòng WARNING.
- Áp `261126-product-matches` vào `public` bằng `scripts/apply-migrations.sh`. Backup đã thử restore:
  `backups/migrations-20261127-002128-84149.dump`.
- Chạy thật trên trình duyệt:
  - Ngách "máy xay ăn dặm" ra 50 gợi ý.
  - BFM-045KN: `pending → running → done` trong 34 giây, 63 ứng viên, 7/8 đúng mẫu theo mắt.
  - Bear QSJ-D02Q1 (chưa thử lần nào): 59 giây, khoảng 3–4/8 đúng. Các mẫu cùng hãng, cùng màu dễ lẫn khi
    mô tả không ghi mã.
- Duyệt 1 video. Video vào collection `kind=product` và tải xong. Outbox `pending`, không đi qua `held`.
- Localization dừng ở "enqueued". `VOICESTUDIO_URL` là một địa chỉ trycloudflare đã chết. Không đụng GPU.
- `held=188` và `auto_queue=false`, trước và sau đều vậy.

## Điều bất ngờ

- Đột biến "mở `product_cover` ngoài `product-covers/`" sống sót: test cũ chỉ thử key có `..`. Đã thêm một
  key đúng dạng nhưng nằm ở thư mục khác.
- pm2 không có trên máy (`~/.pm2` cũng không có). Worker chạy thẳng.
- `services/web/.env.local` trỏ API tới `localhost:3000`, nên dev server báo "Failed to fetch".
- Máy tải nặng (load 11) làm 0–2 suite downloader không liên quan timeout ngẫu nhiên. Chạy riêng thì xanh.

## Quyết định

- Không cài pm2 và không sửa `.env.local`: cả hai nằm ngoài phạm vi, ghi lại cho người dùng.
- Không khởi động `localization-starter` khi không có GPU.

## Việc tiếp theo

- Có URL Colab/Vast mới thì chạy stack. Video `7650382380574637154` sẽ được dispatch. Có bản cuối thì chép
  ngay vào `data/review/`.
- Mở lại trang duyệt `4e60b707-…` sau 2026-11-29 00:26 +07.
- Người dùng xem lại nhãn top 8 do agent gán.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
