---
title: "Phase 2 bộ ghép Python — chữ trước, ảnh cắt sau, chạy thật đạt 2/2"
date: 2026-11-26
summary: "Package services/product-match xếp video Douyin theo bậc chữ rồi SigLIP trên ảnh cắt; prompt LLM phải sửa sau lần chạy thật đầu, review tìm ra 2 lỗi crash."
---

# Phase 2 bộ ghép Python — chữ trước, ảnh cắt sau, chạy thật đạt 2/2

## What happened

- Trước khi code, sửa phase-02 và plan.md theo 7 mục trong phần "Kết quả" của phase 1. Cách xếp hạng là
  bậc chữ (mẫu 2, hãng 1, không 0) cộng điểm SigLIP-B16 lớn nhất trên ảnh cắt bằng OWL-ViT v2. Dưới ngưỡng
  điểm phát hiện 0,1 thì dùng ảnh gốc. Trọng số bậc chỉnh được bằng `--model-weight`/`--brand-weight`, vì
  reviewer phase 1 thấy chỉ dùng bậc hãng cũng đạt; 3 sản phẩm chưa đủ để chọn.
- Viết test trước, rồi code `services/product-match/`. LLM dùng đúng env của Localizer: `OPENROUTER_*`,
  `LOCALIZER_MODEL` (bỏ tiền tố `openai:`), `LOCALIZER_REASONING=off` thì gửi `reasoning.enabled=false`.
  Fixture là response Douyin thật của phase 1 (đã cắt còn các trường cần dùng) và một câu trả lời LLM thật.
- Dữ liệu thật cho thấy bài ảnh (`aweme_type` 68) vẫn có `video` với duration 0. Câu "không có `video`"
  trong plan là sai.
- Chạy thật lần đầu với Xiaomi chỉ tìm được 2/6 video đúng đã biết. Lỗi nằm ở từ khoá chứ không ở xếp
  hạng: LLM dùng `小米` thay vì `米家`, và một query toàn chữ Latin ra video báo cáo tài chính. Đã sửa
  prompt (thương hiệu con, token mẫu không kèm tên hãng, ví dụ lấy sản phẩm ngoài bộ đo), thêm validator
  bắt query phải có chữ Hán, và lấy lại fixture LLM.
- Sau khi sửa: Xiaomi có 6/6 video đúng đã biết ở hạng 1–6. BFM-045KN có 3 video đúng đã biết trong top 8,
  5 video còn lại chưa gán nhãn nhưng nhìn tấm ghép thì cùng mẫu. Ở BFM không mô tả nào ghi mã mẫu, nên
  ảnh cắt quyết định thứ tự.
- Code review độc lập (subagent) tìm ra:
  - khung OWLv2 nằm trong phần đệm vuông làm `Image.crop` crash;
  - captcha của Douyin_Spider chỉ hiện "unexpected RuntimeError" và làm mất kết quả đã có;
  - `score=null` trái spec;
  - cosine âm phá thứ tự bậc;
  - token `mi`/`life` khớp quá rộng;
  - thư viện in ra stdout làm hỏng JSON;
  - thiếu test cho CLI.

  Tất cả đã sửa, mỗi lỗi kèm test.
- Kiểm thử đột biến: 31 đột biến, cả 31 làm test đỏ. Kết quả cuối: 90 test xanh, ruff sạch. Quét key và
  cookie thật trong log và output thì không thấy; đã thử trước bằng một file canary để chắc lệnh quét bắt
  được.

## Decision

- Giữ trọng số mặc định đã ghi trước ở phase 1 (A+B, chữ trước), nhưng cho chỉnh được thay vì chốt cứng.
- Trong điểm, `image_score` bị kẹp vào [0, 1] để với trọng số mặc định bậc cao luôn đứng trước. Ảnh bìa lỗi
  thì điểm chỉ còn phần chữ.
- Chưa thêm submodule Douyin_Spider: `.gitmodules` và `src/` nằm ngoài phạm vi file được giao. Đường dẫn
  đọc từ `DOUYIN_SPIDER_DIR`.
- Không chạy Docker để có Redis. Lần chạy thật lấy cookie từ file; phần đọc Redis đã có unit test.

## Next steps

- Thêm submodule `src/Douyin_Spider` ghim `d151f9c` (cần người dùng cho phép), rồi chạy lại một lần với
  Redis thật.
- Phase 4:
  - worker đọc stdout JSON và exit code, lý do lỗi ở dòng stderr cuối;
  - chạy từng tiến trình một với một cookie;
  - timeout dài cho lần tải model đầu.
- Rủi ro còn lại: thư viện gửi request `verify=False`; link ảnh bìa có hạn nên phải lưu vào MinIO ở phase 3.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
