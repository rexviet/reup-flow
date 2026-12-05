---
title: Spike video Douyin sang link Shopee
date: 2026-11-27
summary: "Theo luật đăng ký trước, 6/10 video có item Shopee đúng trong top 5, nhưng chỉ đạt khi tính 18 listing thêm sau; mọi lần trượt đều do từ khoá rơi vào any_word của addlivetag, không phải do xếp hạng."
---

# Spike video Douyin sang link Shopee

## What happened

- Đo chiều ngược của plan: từ video Douyin tìm ra sản phẩm, rồi tìm link Shopee VN. Dùng 10 video đã
  có nhãn (Deli 3, JisuLife 2, Xiaomi 3, BFM-045KN 2). Luật xếp hạng và luật chấm đúng được ghi vào
  `data/spikes/reverse-shopee/preregistration.md` trước khi tìm kiếm.
- API detail của Douyin (web) không có neo sản phẩm ở cả 12 video: `anchors` và `promotions` rỗng,
  không có `anchor_info`. Trường có ích bất ngờ là `recommend_chapter_info.chapter_abstract`. Đó là tóm
  tắt do Douyin tạo, ghi tên hãng ngay cả khi mô tả không ghi.
- `gpt-6-luna` (có nhận ảnh) nhận đúng hãng 10/10 với khoảng 0,0004 USD mỗi video. Không bịa tên mẫu.
- Theo luật chính: top 5 đạt 6/10, recall 6/10. Cả 4 lần trượt đều do item đúng không nằm trong tập
  ứng viên. Khi có trong tập, SigLIP xếp nó vào top 2 cả 6/6 lần.
- Lúc đầu ra 4/10. Lý do: danh sách chấm JisuLife chốt từ truy vấn "life 7", nên sót mọi listing ghi
  "Life7" viết liền. Tôi thêm 18 listing theo đúng luật tên, đánh dấu `post_hoc`, và báo cả hai con số.
- Nguyên nhân thật của các lần trượt: `market.php` lặng lẽ nới từ `phrase` sang `all_words` rồi
  `any_word`. 19/30 lần gọi rơi vào `any_word` và trả hàng bán chạy bất kỳ. Bản thử thêm với từ khoá
  ngắn 2–4 từ đưa recall lên 9/10, top 5 của SigLIP lên 7/10. Xếp theo thứ tự addlivetag thì đạt 9/10.
- Xiaomi lặp lại lỗi của phase 1: ảnh chính là banner tối, sản phẩm là đĩa trắng nhỏ, nên SigLIP xếp
  hạng 66 và 37. Thứ tự bán chạy của addlivetag lại đưa nó lên hạng 1.

## Decision

Không viết plan ngay. Khuyến nghị làm tiếp nhưng đổi cách: từ khoá ngắn, bỏ kết quả `any_word`, kết hợp
tín hiệu chữ, thứ hạng addlivetag và SigLIP, rồi đưa top 5 cho người duyệt chọn. Bản từ khoá ngắn chỉ
là hậu kiểm trên đúng 10 video này, nên chưa đủ làm bằng chứng.

## Next steps

Đo lại trên 10–15 video mới thuộc ít nhất 5 sản phẩm **không chọn từ `market.php`**, để đo được độ phủ
thật của kho crawl addlivetag (khoảng 11 triệu item, không phải toàn Shopee). Báo cáo đầy đủ:
`plans/reports/spike-261127-0615-douyin-video-to-shopee.md`.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
