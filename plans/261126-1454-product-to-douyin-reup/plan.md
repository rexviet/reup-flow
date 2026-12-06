---
title: "Sản phẩm Shopee → video Douyin → localization (bản gọn)"
description: "Trang gợi ý sản phẩm từ addlivetag, rồi tìm video Douyin khớp sản phẩm bằng từ khoá tiếng Trung và SigLIP, người duyệt chọn video để đưa vào pipeline localization hiện có."
status: completed
priority: P1
effort: "7d"
branch: short
tags: [feature, backend, frontend, database, api, ml]
blockedBy: []
blocks: []
created: 2026-11-26
---

# Sản phẩm Shopee → video Douyin → localization (bản gọn)

## Overview

Trang "Sản phẩm" trên dashboard gợi ý sản phẩm Shopee đáng làm, dựa trên dữ liệu thị trường của
addlivetag. Từ một gợi ý, hoặc từ một link Shopee dán vào, bấm "Tìm video Douyin": một worker trên Mac
nhờ LLM của Localizer tạo từ khoá tiếng Trung, tìm trên Douyin bằng Douyin_Spider, xếp hạng theo
độ khớp chữ trên mô tả video, rồi theo độ giống giữa ảnh bìa và sản phẩm cắt khỏi ảnh chính
(SigLIP-B16), rồi trả về danh sách ứng viên. Người dùng nhìn ảnh bìa, tick các video đúng sản phẩm và
bấm duyệt. Video được đưa vào pipeline tải và localization hiện có qua
`VideosService.enqueueFromUrl`, gom vào một collection riêng của sản phẩm.

Không thêm workflow Temporal hay service mới chạy trong compose. Phần nặng (torch, chữ ký Douyin) chạy
trên host theo mẫu worker pm2 sẵn có, nói chuyện với downloader qua HTTP nội bộ.

## Bằng chứng từ spike (2026-11-26)

| Bước | Kết quả | Script |
|---|---|---|
| Tìm video Douyin theo từ khoá | Cookie đăng nhập, `status_code=0`, 3 trang × 16 video; thư viện lỗi `KeyError` từ trang 2, đã có cách bọc | `scripts/spike-douyin-keyword-search.py` |
| Thông tin sản phẩm | Gọi HTTP thường, Googlebot, AMP, Chrome headless đều bị Shopee chặn; addlivetag trả tên, giá, danh mục, 1 ảnh chính | `scripts/spike-shopee-product-info.py` (chưa chạy thành công), `scripts/spike-addlivetag-market.py` |
| Từ khoá | `小熊 辅食机 BFM-045KN` ra 16 video máy ăn dặm Bear, 6 video đúng mẫu; mã model một mình ra kết quả rác | — |
| So ảnh | SigLIP-B16 với 1 ảnh chính: AUC 1,0, top 6 trúng 6/6, khoảng cách điểm chỉ +0,027 | `scripts/spike-clip-match.py` |
| Gợi ý | `market.php` đủ `sold30d`, `growth`, `commissionRate`, `daysTracked`; nhiễu: phụ kiện rẻ, sản phẩm lạc nhóm, `growth` không tin được khi `daysTracked` nhỏ | `scripts/spike-addlivetag-market.py` |

## Quyết định đã chốt

- Hướng nội dung: chỉ reup video Douyin rồi localization. Faceless bằng AI để sau.
- Chấp nhận rủi ro điều khoản phi thương mại của addlivetag và việc Douyin_Spider không có LICENSE.
- Người dùng duyệt từng video trước khi enqueue; không tự enqueue theo ngưỡng điểm.
- Xếp hạng = khớp chữ + SigLIP-B16 trên ảnh cắt (đo lại ở phase 1, người dùng đã duyệt): bậc chữ trên mô tả
  video (2 = có token mẫu, 1 = chỉ có token hãng, 0 = không có) đứng trước, rồi cosine lớn nhất giữa ảnh bìa
  và các vùng sản phẩm cắt khỏi ảnh chính bằng OWL-ViT v2 (dưới ngưỡng điểm phát hiện thì dùng ảnh gốc).
  Model `ViT-B-16-SigLIP` / `webli`. Trọng số mỗi bậc chữ chỉnh được, vì 3 sản phẩm chưa đủ để chốt.
- Đầu vào: từ khoá ngách (gợi ý) hoặc một link Shopee.
- LLM tạo từ khoá: provider của Localizer (`OPENROUTER_BASE_URL`, `OPENROUTER_API_KEY`, `LOCALIZER_MODEL`).
- Mỗi sản phẩm có một collection riêng, `kind='product'`, `external_id` = item id Shopee.
- Douyin_Spider là git submodule ở `src/Douyin_Spider`, ghim một commit.
- Ảnh bìa ứng viên lưu vào MinIO lúc ghép, không dùng link Douyin có hạn.
- Cookie Douyin dùng chung key Redis `douyin:cookie:current` với parser.

## Không làm

Dashboard thống kê, chạy theo lịch, tạo link affiliate, TikTok Shop, Lazada, faceless, so khung hình
trong video (chỉ so ảnh bìa), lấy đủ bộ ảnh qua trình duyệt.

## Phases

| # | Phase | Status | Effort | Phụ thuộc |
|---|-------|--------|--------|-----------|
| 1 | [Kiểm lại SigLIP trên 3 sản phẩm](./phase-01-clip-gate.md) | Completed (đạt sau khi đo lại: chữ + ảnh cắt) | 0.5d | — |
| 2 | [Bộ ghép Python: từ khoá, tìm Douyin, xếp hạng](./phase-02-python-matcher.md) | Completed | 1.5d | 1 |
| 3 | [Downloader: gợi ý, yêu cầu ghép, duyệt](./phase-03-downloader-products.md) | Completed (migration chưa áp vào DB thật) | 2d | — |
| 4 | [Worker ghép trên host](./phase-04-host-match-worker.md) | Completed (chưa chạy dưới pm2 với downloader thật) | 0.5d | 2, 3 |
| 5 | [Web: trang Sản phẩm và trang duyệt](./phase-05-web-products.md) | Completed (chưa chạy trên trình duyệt với downloader thật) | 1.5d | 3 |
| 6 | [Chạy thật đầu cuối và tài liệu](./phase-06-e2e-and-docs.md) | Completed (theo quyết định của người dùng 2026-11-27; việc treo: bản cuối localization chờ GPU, kiểm ảnh bìa sau 00:26 29/11) | 1d | 4, 5 |

Script spike đã viết hôm nay (`scripts/spike-*.py`) giữ lại làm công cụ đo cho phase 1. Khi phase 6
xong thì xoá `scripts/spike-shopee-product-info.py`: script này chưa chạy thành công lần nào, và hướng
Playwright đã bị thay bằng addlivetag.

Phase 1 là cổng: nếu SigLIP không xếp được video đúng lên đầu ở ít nhất 2/3 sản phẩm, dừng và đổi cách
so khớp trước khi làm phase 2. Phase 3 không phụ thuộc phase 1 và có thể làm song song.

## Luồng

```
Trang Sản phẩm ──GET /api/products/suggestions?q=──▶ downloader ──▶ addlivetag market.php
      │ (hoặc dán link → POST /api/products/lookup ──▶ product-data.php)
      ▼
"Tìm video Douyin" ──POST /api/products/matches──▶ product_matches (pending)
                                                        │
   worker host ──POST /internal/product-matches/claim───┘
      │ LLM (LOCALIZER_MODEL) → từ khoá tiếng Trung
      │ Douyin_Spider search_video_work (cookie Redis)
      │ khớp chữ (token mẫu/hãng) + SigLIP-B16: ảnh cắt (OWL-ViT v2) vs ảnh bìa
      └──POST /internal/product-matches/:id/result──▶ downloader tải ảnh bìa vào MinIO,
                                                      ghi product_match_candidates (done)
Trang duyệt ◀─GET /api/products/matches/:id── ảnh bìa qua media token
      │ tick video đúng
      └──POST /api/products/matches/:id/approve──▶ collection kind=product
                                                    + VideosService.enqueueFromUrl(localize=true)
```

## Success Criteria

- [x] Nhập "máy xay ăn dặm" trên trang Sản phẩm ra danh sách đã lọc phụ kiện và xếp theo điểm, mỗi dòng
      có giá, `sold30d`, hoa hồng mỗi đơn và lý do điểm. (2026-11-27, trên trình duyệt: 50 gợi ý)
- [ ] Dán link BFM-045KN, bấm tìm, trong vòng 3 phút trang duyệt hiện ít nhất 4 video đúng mẫu trong
      top 8, ảnh bìa vẫn hiện sau 48 giờ. (Đạt phần đầu: 34 giây, 7/8 đúng theo mắt agent. Còn kiểm ảnh
      bìa sau 2026-11-29 00:26 +07.)
- [ ] Duyệt 1 video: video vào collection của sản phẩm, đi hết pipeline localization và có bản cuối.
      (Đã vào collection, tải xong, outbox `pending`. Chặn: URL VoiceStudio/Colab đã chết, chưa chạy
      localization.)
- [x] Không có giá trị bí mật nào (key addlivetag, OpenRouter, cookie) xuất hiện trong log, response hay
      trang web. (Quét có canary, 2026-11-27)
- [x] Test của downloader, web và bộ ghép Python đều xanh; kiểm thử đột biến các bộ lọc và công thức điểm
      làm test đỏ. (Trừ 2 test downloader đỏ có sẵn, không liên quan; 4/4 đột biến bước 4 làm test đỏ sau
      khi thêm 1 test.)

## Rủi ro

| Rủi ro | Ảnh hưởng | Giảm thiểu |
|---|---|---|
| SigLIP không tổng quát ra sản phẩm khác | Trang duyệt đầy video sai | Phase 1 là cổng; người duyệt vẫn là chốt chặn cuối |
| Cookie Douyin hết hạn hoặc bị khoá vì tìm kiếm | Ghép thất bại | Worker báo lỗi rõ trong `product_matches.error`; giãn 2 giây giữa các trang; giới hạn số yêu cầu đồng thời là 1 |
| Douyin đổi chữ ký, Douyin_Spider hỏng | Ghép thất bại | Submodule ghim commit; cập nhật bằng cách đổi commit |
| addlivetag đổi API hoặc hết hạn mức (429) | Trang gợi ý trống | Hiện lỗi nguyên văn trên trang; không giả dữ liệu |
| Ảnh chính là banner nhiều chữ | Điểm so ảnh kém | Spike cho thấy vẫn ổn với BFM-045KN; phase 1 kiểm thêm |
