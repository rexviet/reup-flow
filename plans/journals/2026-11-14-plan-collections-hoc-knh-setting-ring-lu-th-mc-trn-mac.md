---
title: "Plan collections: 合集 hoặc kênh, setting riêng, lưu thư mục trên Mac"
date: 2026-11-14
summary: Lập plan 8 phase cho collection; đã xác nhận mix_info có trong dữ liệu Douyin
---

# Plan collections: 合集 hoặc kênh, setting riêng, lưu thư mục trên Mac

## What happened
- Lập plan `plans/261114-0442-collections` (8 phase) từ brainstorm `plans/reports/brainstorm-261114-1114-collections.md`.
- Xác nhận `mix_info` (mix_id, mix_name, statis.current_episode) có trong cả `aweme/detail` lẫn `aweme/post`, gọi qua Chrome đã đăng nhập. Kênh IM-薛珍珠: 10 video thuộc 合集 成名的代价 (tập 1–10), 1 video ngoài 合集.
- Thử qua parser của repo bị chặn: Redis local không có cookie, `DOUYIN_COOKIE_FALLBACK` trống, Douyin trả 400.

## Decision
- Gán collection: chọn tay > 合集 > collection mặc định của kênh; gán lúc insert đầu tiên (upsertMany là DO NOTHING).
- Setting chụp vào `LocalizationInput.collection` lúc dispatch; field tùy chọn vì `extra="forbid"`.
- Màu chữ mặc định thống nhất `#ffff00`; field màu chữ trong EditSpec tùy chọn, bỏ khỏi hash khi None để spec cũ giữ hash.
- Lưu thư mục chỉ khi bấm nút; worker studio trên Mac xử lý `folder_exports`; tên `E{tập:02d}-{id}`; ghi đè qua file tạm rồi đổi tên.

## Next steps
- Chạy `/ak:cook plans/261114-0442-collections/plan.md`.
- Rủi ro cần theo dõi: thứ tự deploy (worker trước starter), migration glossary cần hàng đợi trống, ducking không tuyến tính so với độ lệch dB.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
