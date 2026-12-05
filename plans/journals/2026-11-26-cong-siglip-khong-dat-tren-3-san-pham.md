---
title: Cổng SigLIP không đạt trên 3 sản phẩm
date: 2026-11-26
summary: "Phase 1 của plan Shopee → Douyin: SigLIP-B16 chỉ xếp đúng video lên đầu ở 1/3 sản phẩm, plan dừng chờ chọn cách so khớp khác."
---

# Cổng SigLIP không đạt trên 3 sản phẩm

## What happened

- Chọn 3 sản phẩm từ `market.php`, mỗi cái một ngách, thương hiệu Trung Quốc, giá ≥ 100k, `daysTracked ≥ 7`:
  máy hút bụi để bàn Deli (`得力 桌面吸尘器`), quạt JisuLife 7 (`几素 手持风扇 Life7`), đèn Xiaomi
  Night Light 3 (`米家 感应夜灯3`). Mỗi từ khoá lấy 32 video. Người dùng duyệt nhãn đúng như đề xuất.
- SigLIP-B16 với 1 ảnh chính: JisuLife đạt (AUC 0,968, 7/8 trong top 8); Deli (AUC 0,509, 2/8) và
  Xiaomi (AUC 0,821, 3/8) không đạt. ViT-B-32 không tốt hơn. Cổng cần 2/3, nên plan dừng.
- Trang 2 của mọi lần tìm bị đệm bằng cùng một nhóm video hướng dẫn dùng Douyin. Bỏ chúng đi thì AUC
  còn thấp hơn (Deli 0,460, JisuLife 0,950, Xiaomi 0,778). Kết luận không đổi.
- Video sai lọt cao đều là mẫu khác cùng hãng. Video đúng mẫu shiba của Deli, giống hệt ảnh chính, đứng
  hạng 26/32. Hai sản phẩm trượt có ảnh chính là banner nhiều chữ, sản phẩm nhỏ; sản phẩm đạt thì sản
  phẩm chiếm gần hết ảnh. Banner là nguyên nhân thì mới là giả thuyết.
- Lúc viết kết quả, tôi ghi rằng mô tả video đúng luôn có tên mẫu. Đếm lại thì sai: chỉ Xiaomi (`夜灯3`
  6/6, không lẫn video sai), JisuLife chỉ 2/10, Deli không ghi tên mẫu. Đã sửa trong file phase. Một code-reviewer độc lập đã đối chiếu mọi con số với output thô và không thấy
  sai; các câu diễn giải được ghi lại là giả thuyết.

## Decision

Phase 1 đánh dấu blocked, plan dừng trước phase 2. Kết quả spike BFM-045KN (banner vẫn ổn) không lặp lại
được. Khoảng cách điểm âm ở cả 3 sản phẩm, nên điểm SigLIP chỉ dùng để xếp hạng cho người duyệt, không
dùng làm ngưỡng lọc.

## Next steps

Người dùng chọn một hướng rồi đo lại đúng 3 sản phẩm này với nhãn đã duyệt: cắt vùng sản phẩm khỏi banner,
thêm ảnh sạch, so khung hình giữa video, hoặc lấy khớp chữ làm tín hiệu chính khi có tên mẫu. Dữ liệu và
output thô ở `data/spikes/phase1-gate/`.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
