---
title: Đo lại cổng phase 1 — khớp chữ và ảnh cắt đạt
date: 2026-11-26
summary: "Cắt sản phẩm khỏi banner bằng OWL-ViT v2 và xếp theo token tên mẫu trong mô tả đều đưa cổng lên 2/3; phase 2 làm chữ trước, ảnh cắt sau."
---

# Đo lại cổng phase 1 — khớp chữ và ảnh cắt đạt

## What happened

- Sau khi cổng SigLIP trượt (1/3), người dùng chọn thử hai hướng cùng lúc trên đúng 3 sản phẩm và nhãn
  cũ: (A) cắt sản phẩm khỏi banner rồi so ảnh, (B) khớp token hãng/mẫu trong mô tả video.
- Quy tắc ghi ra file trước khi chạy: token lấy tay từ tên Shopee, bậc chữ 2/1/0, ngưỡng khung OWL-ViT,
  cách kết hợp "chữ trước, ảnh sau".
- OWL-ViT v2 zero-shot cắt đúng cả ba sản phẩm, kể cả banner Deli dù điểm phát hiện chỉ 0,038. Mẫu Deli
  màu trắng không có khung riêng.
- Kết quả SigLIP-B16, số sản phẩm đạt: ảnh gốc 1/3, A 2/3, chỉ chữ 1/3, B 2/3, A+B 2/3. Bỏ video đệm không
  đổi kết quả đạt/không đạt của ô nào.
- Ảnh cắt cứu được Xiaomi (AUC 0,821 lên 0,901) nhưng không cứu được Deli. Chữ cho Xiaomi AUC 1,0 vì người
  bán ghi `夜灯3`. Với JisuLife, chữ chỉ đúng một phần: token `life7` ít người ghi, và có một video bị gán nhãn
  sai lại ghi `life7`.
- Lỗi nhỏ khi chạy: transformers 5.x đổi tên hàm hậu xử lý của OWLv2 thành
  `post_process_grounded_object_detection`.

- Code review độc lập: quy tắc được làm đúng như ghi trước, mọi con số khớp với lần chạy lại. Hai lưu ý mức
  trung bình: xếp chữ trước làm một video ghi sai `life7` lên hạng 3 (bản A+B chỉ dùng token hãng vẫn đạt
  2/3, và tốt hơn ở JisuLife); cách "không có khung thì dùng ảnh gốc" không bao giờ chạy vì threshold 0,0.
  Cả hai đã ghi vào file phase.

## Decision

Phase 1 xong. Phase 2 làm A+B: xếp theo bậc chữ trước, rồi theo SigLIP-B16 trên ảnh cắt. Chọn A+B vì đó là
cách đã ghi trước để chấm, vì nó tốt nhất ở Deli, và vì phần ảnh vẫn đỡ được khi người bán không ghi tên
mẫu. Giữ `scripts/spike-product-crop.py`. Script chấm điểm gắn với nhãn nên để cạnh dữ liệu, không đưa vào
`scripts/`.

## Next steps

Sửa phase-02 theo danh sách 7 mục trong "Kết quả" của phase 1: LLM trả `model_tokens`/`brand_tokens`/
`category_en`, thêm bước cắt ảnh, `rank.py` theo bậc chữ, thêm test và kiểm thử đột biến, thêm Xiaomi vào
lần chạy thật, sửa "Quyết định đã chốt" trong plan.md. Deli (không có mã mẫu, nhiều mẫu cùng hãng) vẫn là
trường hợp hỏng đã biết; người duyệt là chốt chặn cuối.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
