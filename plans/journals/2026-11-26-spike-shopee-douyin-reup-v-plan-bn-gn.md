---
title: Spike Shopee → Douyin reup và plan bản gọn
date: 2026-11-26
summary: "Kiểm chứng từng bước của luồng sản phẩm Shopee → video Douyin → localization, rồi lập plan 6 phase."
---

# Spike Shopee → Douyin reup và plan bản gọn

## What happened

- Cả bản fork Douyin_TikTok_Download_API lẫn upstream v5 đều không tìm được Douyin. Upstream ghi rằng khách bị chặn bằng `status_code 2483`. Không repo nào có tìm bằng ảnh.
- Douyin_Spider (`cv-cat`, commit `d151f9c`) tìm video được với cookie đã đăng nhập: `/aweme/v1/web/search/item/`, chữ ký `a_bogus` viết bằng Python. Có hai lỗi phải bọc: `builder.auth` và `dy_apis.douyin_api` import vòng nhau, và `KeyError: 'guide_search_words'` xảy ra từ trang 2 dù response tốt.
- Shopee chặn mọi cách ngoài trình duyệt thật đã đăng nhập: HTTP thường ra khung SPA 25KB, `get_pc` trả `90309999`, Googlebot bị 403, headless bị đẩy sang `verify/traffic/error`. Gọi `get_pc` từ tab Chrome đã đăng nhập thì được, kể cả cho sản phẩm khác. Script Playwright chưa chạy thành công lần nào.
- addlivetag (cần `X-API-Key`) trả `market.php` với đủ `sold30d`, `growth`, `commissionRate`, `daysTracked`. Dữ liệu có nhiễu: phụ kiện rẻ, sản phẩm lạc nhóm, growth không tin được khi `daysTracked` nhỏ. `tiktok/find-by-shopee` tìm ra 5 listing BFM-045KN trên TikTok Shop.
- Từ khoá `小熊 辅食机 BFM-045KN` ra 6/16 video đúng mẫu. Mã model một mình (`BFM-045KN`) ra kết quả rác; mã bên Trung Quốc `SJJ-F04Q3` cũng không tốt hơn.
- SigLIP-B16 với 1 ảnh chính (banner) cho AUC 1,0, top 6 trúng 6/6, nhưng khoảng cách điểm chỉ +0,027. Thêm 7 ảnh sạch lại kém hơn, ViT-L/14 kém nhất.

## Decision

Chỉ reup Douyin rồi localization; faceless để sau. Chấp nhận rủi ro điều khoản phi thương mại của addlivetag. Người dùng duyệt từng video trước khi enqueue. Dùng 1 ảnh chính với SigLIP-B16, LLM của Localizer, mỗi sản phẩm một collection `kind='product'`, Douyin_Spider dạng submodule, ảnh bìa lưu MinIO.

## Next steps

Plan `plans/261126-1454-product-to-douyin-reup/`: phase 1 kiểm lại SigLIP trên 3 sản phẩm (cổng dừng), rồi bộ ghép Python, module products của downloader, worker host, trang web, chạy thật đầu cuối.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
