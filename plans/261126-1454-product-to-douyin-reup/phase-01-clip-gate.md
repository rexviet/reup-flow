---
phase: 1
title: "Kiểm lại SigLIP trên 3 sản phẩm"
status: completed
priority: P1
effort: "0.5d"
dependencies: []
---

# Phase 1: Kiểm lại SigLIP trên 3 sản phẩm

## Goal

Xác nhận SigLIP-B16 với 1 ảnh chính xếp video đúng sản phẩm lên đầu ở ít nhất 2 trong 3 sản phẩm mới,
trước khi viết code thật.

## Bối cảnh

Spike ngày 2026-11-26 chỉ thử 1 sản phẩm (BFM-045KN, 16 video): AUC 1,0, top 6 trúng 6/6, nhưng khoảng
cách điểm giữa video đúng thấp nhất và video sai cao nhất chỉ +0,027. Một sản phẩm chưa đủ để tin.

## Files to Create / Modify

- Dùng lại: `scripts/spike-addlivetag-market.py`, `scripts/spike-douyin-keyword-search.py`,
  `scripts/spike-clip-match.py`
- Ghi kết quả: mục "Kết quả" cuối file này

## Tasks & Steps

1. Chọn 3 sản phẩm từ `market.php` ở 3 ngách khác nhau, có nguồn từ Trung Quốc, giá ≥ 100k,
   `daysTracked ≥ 7`. Gợi ý: máy hút bụi mini, quạt cầm tay, đèn ngủ. Lấy ảnh chính từ `product-data.php`.
2. Với mỗi sản phẩm, tự viết từ khoá tiếng Trung theo dạng thương hiệu + loại sản phẩm, chạy tìm Douyin
   lấy 16–32 video.
3. Dựng tấm ghép ảnh bìa, gán nhãn video đúng mẫu bằng mắt, ghi lại danh sách `--truth`. Người dùng xem
   lại nhãn trước khi chạy bước 4.
4. Chạy `scripts/spike-clip-match.py --models siglip-b16,vit-b-32` cho từng sản phẩm.
5. Ghi bảng kết quả: AUC, số video đúng trong top K, khoảng cách điểm, video sai lọt cao nhất.

## Verification

- Đạt khi: ở ít nhất 2/3 sản phẩm, SigLIP-B16 có AUC ≥ 0,85 và số video đúng trong top 8 ≥ min(4, số
  video đúng).
- Không đạt: dừng plan, báo người dùng, cân nhắc so thêm khung hình giữa video hoặc thêm ảnh thứ hai.

## Kết quả

### Bước 1–3 (2026-11-26): đã xong, chờ người dùng duyệt nhãn

Dữ liệu ở `data/spikes/phase1-gate/` (gitignored): `products/` ảnh chính, `search/` JSON Douyin,
`sheets/` tấm ghép ảnh bìa (ô `#n` = thứ tự trong summary, ô đỏ PRODUCT là ảnh chính).

| Sản phẩm | Item / shop | Giá | Từ khoá | Summary | Tấm ghép |
|---|---|---|---|---|---|
| Máy hút bụi mini để bàn Deli | 24711088926 / DELI OFFICE OFFICIAL STORE, daysTracked 36 | 302.000 | `得力 桌面吸尘器` | `search/20261126-222205-summary.json` | `sheets/deli-desk-vacuum.jpg` |
| Quạt cầm tay JisuLife 7 Mini | 27343919517 / JisuLife Official Store, daysTracked 32 | 469.000 | `几素 手持风扇 Life7` | `search/20261126-222216-summary.json` | `sheets/jisulife-life7-fan.jpg` |
| Đèn ngủ Xiaomi Night Light 3 | 54859376011 / Xiaomi Official Store, daysTracked 15 | 350.000 | `米家 感应夜灯3` | `search/20261126-222228-summary.json` | `sheets/xiaomi-night-light-3.jpg` |

Mỗi từ khoá lấy 32 video (2 trang). Trang 2 của cả ba lần tìm lẫn các video không liên quan giống nhau
(hướng dẫn dùng Douyin, ví dụ `7627923657642116595`, `7642351924520437093`); với đèn ngủ, gần hết trang 2
là loại này.

Nhãn đề xuất (gán bằng mắt theo ảnh bìa, đối chiếu thêm mô tả video):

- Deli: `--truth 2,3,4,5,7,8,12,14,20,21`. Thân tròn dẹt nắp in hình, cùng dòng với ảnh chính. Nếu chỉ
  tính đúng 3 màu trong ảnh chính: `2,7,8,12,20`. Loại: dáng trứng (#1, #11, #16), dáng cao có tay cầm
  (#23, #25, #28–#30), hộp quà, livestream nhiều mẫu (#15).
- JisuLife: `--truth 2,3,5,6,7,9,10,11,12,16`. Đầu quạt tròn có màn hình số, thân gập, mô tả ghi Life7.
  Lưng chừng: #8 (quạt nằm trong túi, mô tả ghi life7). Loại: quạt turbo (#13, #15, #18, #24, #25, #27,
  #32), quạt để bàn khác (#19).
- Xiaomi: `--truth 2,3,6,8,11,12`. Đĩa tròn trắng, mô tả ghi 米家夜灯3. #2 sản phẩm rất nhỏ trong khung.
  Loại: đèn đứng, đèn đầu giường 3 (#1, #4, #7, #9, #13).

Người dùng đã duyệt nhãn đúng như trên (cùng thân khác hình in vẫn tính là đúng).

### Bước 4–5 (2026-11-26): KHÔNG ĐẠT, plan dừng

Lệnh: `spike-clip-match.py --models siglip-b16,vit-b-32`, 1 ảnh chính mỗi sản phẩm, 32 ảnh bìa.
Output thô: `data/spikes/phase1-gate/clip-runs/{deli,jisu,xiaomi}.txt`.

| Sản phẩm | Model | AUC | Đúng trong top 8 (cần) | Khoảng cách điểm | Video sai lọt cao nhất | Đạt |
|---|---|---|---|---|---|---|
| Deli | siglip-b16 | 0,509 | 2/8 (4) | −0,274 | #1 máy hút dáng trứng cùng hãng Deli, hạng 1 | Không |
| Deli | vit-b-32 | 0,641 | 3/8 | −0,206 | #1, hạng 3 | — |
| JisuLife | siglip-b16 | 0,968 | 7/8 (4) | −0,079 | #19 quạt để bàn khác của Jisu, hạng 5 | Có |
| JisuLife | vit-b-32 | 0,964 | 7/8 | −0,065 | #19, hạng 3 | — |
| Xiaomi | siglip-b16 | 0,821 | 3/8 (4) | −0,181 | #13 đèn đầu giường 3 của Mijia, hạng 3 | Không |
| Xiaomi | vit-b-32 | 0,705 | 3/8 | −0,253 | #13, hạng 1 | — |

SigLIP-B16 chỉ đạt ở 1/3 sản phẩm, cần 2/3. Cổng không đạt.

AUC khi bỏ video đệm. Đệm được định nghĩa là video xuất hiện trong kết quả của ít nhất 2 trong 3 lần tìm
không liên quan nhau (hướng dẫn dùng Douyin, v.v.). Deli bỏ 2 video, JisuLife và Xiaomi mỗi bên bỏ 8.
Với Xiaomi đây là cận dưới: trang 2 còn thêm vài video hướng dẫn chỉ có ở lần tìm này.

| Sản phẩm | siglip-b16 AUC / top 8 | vit-b-32 AUC / top 8 |
|---|---|---|
| Deli | 0,460 / 2 | 0,610 / 3 |
| JisuLife | 0,950 / 7 | 0,943 / 7 |
| Xiaomi | 0,778 / 3 | 0,639 / 3 |

Đúng như lo ngại, video đệm làm AUC cao hơn thật, nhưng không đổi kết luận.

Nhận xét:

- Video sai lọt cao đều là mẫu khác **cùng hãng**, cùng màu và cùng kiểu chụp: máy hút dáng trứng Deli,
  đèn đầu giường Mijia, quạt để bàn Jisu. Cách hiểu (dựa trên 3 video lọt, chưa đo riêng): SigLIP bắt được
  "ảnh sản phẩm của hãng này" hơn là đúng mẫu.
- Deli tệ nhất dù ảnh bìa rõ: #7 đúng mẫu shiba màu xanh trong ảnh chính nhưng đứng hạng 26. Ảnh chính là
  banner nền cam, chữ lớn, 3 sản phẩm nhỏ; ảnh chính Xiaomi cũng là banner có khối khuyến mãi chiếm nửa
  ảnh. Ở JisuLife sản phẩm chiếm phần lớn ảnh và kết quả tốt. Giả thuyết (chưa kiểm chứng): banner làm hỏng
  ảnh nhúng. Spike BFM-045KN trước đó cũng dùng banner mà vẫn ổn; lần này không lặp lại được.
- Khoảng cách điểm âm ở cả 3 sản phẩm, kể cả sản phẩm đạt, nên không thể dùng ngưỡng điểm cố định để
  lọc; chỉ dùng được để xếp hạng cho người duyệt.

Hướng đổi cách so khớp, cần người dùng chọn trước khi làm phase 2 (chưa thử cái nào):

1. Cắt vùng sản phẩm khỏi banner trước khi nhúng (phát hiện vật thể hoặc cắt tay), rồi đo lại 3 sản phẩm này.
2. Dùng nhiều ảnh sạch của sản phẩm thay vì 1 ảnh chính. Spike trước thấy thêm 7 ảnh lại kém hơn, nhưng
   đó là trên 1 sản phẩm; addlivetag chỉ trả 1 ảnh nên phải lấy thêm ảnh bằng cách khác.
3. So thêm khung hình giữa video thay vì chỉ ảnh bìa.
4. Bỏ so ảnh khỏi bước quyết định: xếp theo độ khớp chữ (mô tả/hashtag chứa tên mẫu như `life7`, `夜灯3`) và
   chỉ dùng SigLIP để sắp thứ tự phụ. Đã đếm thử: `夜灯3` khớp 6/6 video đúng của Xiaomi và 0 video sai;
   `life7` chỉ khớp 2/10 video đúng của JisuLife và khớp cả #8 (nhãn sai, lưng chừng); Deli không có tên
   mẫu, `得力` khớp 9/10 video đúng nhưng cũng khớp 11 video sai.
   Chữ chỉ giúp được khi người bán ghi tên mẫu.

### Đo lại (2026-11-26): cắt sản phẩm (A) và khớp chữ (B) — ĐẠT

Người dùng chọn thử hai hướng 1 và 4 ở trên, trên đúng 3 sản phẩm, 32 video và nhãn đã duyệt. Quy tắc được
ghi ra trước khi xem kết quả: `data/spikes/phase1-gate/remeasure-preregistration.md`.

- **A, cắt sản phẩm:** OWL-ViT v2 (`google/owlv2-base-patch16-ensemble`) zero-shot với một câu tiếng Anh
  theo loại sản phẩm (`a mini desktop vacuum cleaner`, `a handheld fan`, `a round night light`). Giữ tối
  đa 3 khung có điểm ≥ 0,5 × điểm cao nhất, nới 5%. Điểm ảnh bìa = cosine lớn nhất với các ảnh cắt.
  Script: `scripts/spike-product-crop.py`. Ảnh cắt: `data/spikes/phase1-gate/crops/`.
- **B, khớp chữ:** token lấy tay từ tên sản phẩm Shopee, không chỉnh theo nhãn. Deli: hãng `deli, 得力`,
  không có tên mẫu. JisuLife: hãng `jisulife, 几素`, mẫu `life7, jisulife7, 几素7`. Xiaomi: hãng
  `xiaomi, 小米, 米家, mijia`, mẫu `nightlight3, 夜灯3`. Mô tả video viết thường, bỏ khoảng trắng; chữ =
  2 nếu có token mẫu, 1 nếu chỉ có token hãng, 0 nếu không có.
- **B một mình** = chữ + SigLIP trên ảnh chính gốc. **A+B** (cách được chấm) = chữ + SigLIP trên ảnh cắt.
  Vì điểm SigLIP nằm trong [0, 1], hai cách này xếp theo chữ trước rồi mới theo ảnh.

Chất lượng ảnh cắt (xem bằng mắt): Xiaomi 1 khung sạch, đúng đèn. JisuLife 3 khung, đúng cả 3 quạt.
Deli 3 khung: mẫu xanh ngọc có bàn chải, mẫu shiba xanh, và một khung bao cả nhóm. Mẫu trắng không có khung
riêng. Điểm phát hiện của Deli rất thấp (0,038 so với 0,25–0,50 ở hai sản phẩm kia) nhưng khung vẫn đúng.

Kết quả SigLIP-B16, cả bộ 32 video / khi bỏ video đệm (top 8: đạt được / cần):

| Sản phẩm | Ảnh gốc | A cắt | Chỉ chữ | B chữ + ảnh gốc | A+B chữ + ảnh cắt |
|---|---|---|---|---|---|
| Deli | 0,509 / 0,460, 2/4 | 0,570 / 0,527, 2/4 | 0,700 / 0,675, 6/4 | 0,659 / 0,625, 2/4 | 0,718 / 0,690, 3/4 |
| JisuLife | 0,968 / 0,950, 7/4 ✓ | 0,973 / 0,957, 7/4 ✓ | 0,777 / 0,650, 5/4 | 0,941 / 0,907, 6/4 ✓ | 0,936 / 0,900, 6/4 ✓ |
| Xiaomi | 0,821 / 0,778, 3/4 | 0,901 / 0,884, 5/4 ✓ | 1,000 / 1,000, 6/4 ✓ | 1,000 / 1,000, 6/4 ✓ | 1,000 / 1,000, 6/4 ✓ |
| **Số sản phẩm đạt** | 1/3 | **2/3** | 1/3 | **2/3** | **2/3** |

Ghi chú: ở cột "Chỉ chữ", rất nhiều video cùng điểm. Khi hoà điểm, video xếp theo thứ tự tìm kiếm, mà video
đúng thường nằm đầu kết quả, nên số top 8 trông đẹp hơn thật. Nếu xếp hoà điểm theo chiều ngược lại,
Deli còn 3 và JisuLife còn 2. Kết luận không đổi vì AUC đã trượt ở hai ô này. Kết luận đạt/không đạt giống
nhau dù tính trên cả 32 video hay đã bỏ video đệm; lần sau cần ghi trước là chấm trên tập nào.

Video sai lọt cao nhất khi dùng A+B: Deli #11 (máy hút dáng trứng Deli, hạng 1); JisuLife #8 (mô tả ghi
`life7` nhưng nhãn là sai, hạng 3); Xiaomi #13 (đèn đầu giường Mijia, hạng 7). Bỏ video đệm không đổi kết
quả đạt/không đạt của ô nào. ViT-B-32 để tham khảo: A+B đạt Jisu (0,959) và Xiaomi (1,000), Deli 0,814
(5/4) vẫn trượt. Output đầy đủ: `data/spikes/phase1-gate/clip-runs/remeasure-eval.txt`. Script chấm điểm
(gắn với nhãn này nên không đưa vào `scripts/`): `data/spikes/phase1-gate/eval-remeasure.py`.

**Kết luận:** A, B và A+B đều đạt cổng (2/3). Phase 1 xong. Phase 2 làm **A+B**: xếp theo bậc chữ trước,
rồi theo SigLIP-B16 trên ảnh cắt. Lý do chọn A+B thay vì A hoặc B riêng: đây là cách đã ghi trước để chấm;
nó tốt nhất ở Deli (sản phẩm không cách nào đạt); và khi người bán không ghi tên mẫu, phần ảnh cắt vẫn
đỡ được, như A một mình đã cứu Xiaomi.

Giới hạn cần nói rõ:

- Deli trượt với mọi cách. Mẫu khác cùng hãng (dáng trứng, dáng cao) vẫn lọt top, và tên sản phẩm không có
  mã mẫu để khớp chữ. Người duyệt vẫn là chốt chặn cuối cho loại sản phẩm này.
- Xiaomi đạt nhờ cả hai phần. A một mình đạt (0,901, khi bỏ video đệm là 0,884, sát ngưỡng); chữ `夜灯3`
  đẩy AUC lên 1,0.
- Xếp chữ trước nghĩa là chỉ cần người bán ghi tên mẫu là video vượt mọi bằng chứng ảnh. JisuLife #8 ghi
  `几素life7` nhưng nhãn là sai, và lên hạng 3. Reviewer thử A+B chỉ với token hãng (bỏ token mẫu): vẫn
  đạt 2/3 (JisuLife 0,973, Xiaomi 0,955), và ở JisuLife còn tốt hơn A+B có token mẫu (0,936). Phase 2 nên
  cân nhắc cho bậc mẫu nặng ít hơn thay vì luôn đứng trước. Ở 3 sản phẩm này chưa đủ dữ liệu để chọn.
- Mới có 3 sản phẩm, và kết quả đạt vừa đủ 2/3. Đây là bằng chứng để làm tiếp, chưa chứng minh được độ chính xác.

Phase 2 cần sửa như sau (chưa sửa file phase-02, chờ người viết plan làm):

1. `keywords.py`: LLM trả thêm `model_tokens` (tên/mã mẫu, cả tiếng Trung lẫn Latin, có thể rỗng) và
   `brand_tokens`, bên cạnh `brand_zh`/`category_zh`/`queries`.
2. Thêm bước cắt ảnh chính: OWL-ViT v2 zero-shot, câu tìm là loại sản phẩm bằng tiếng Anh (LLM tạo
   thêm `category_en`). Giữ tối đa 3 khung, ngưỡng 0,5 × điểm cao nhất, nới 5%. Script spike dùng threshold 0,0
   nên luôn trả khung, kể cả khi điểm thấp như Deli (0,038; lần này khung vẫn đúng là do may). Phase 2
   cần một ngưỡng điểm tuyệt đối; dưới ngưỡng thì dùng ảnh gốc. Thư viện đã tự xử lý phần đệm thành
   hình vuông của OWLv2, nên truyền kích thước thật (H, W) là đúng. Thêm `transformers` vào dependency (đã thử với 5.24.1; hàm hậu xử lý tên là
   `post_process_grounded_object_detection`).
3. `rank.py`: điểm = bậc chữ (2 có token mẫu, 1 chỉ có token hãng, 0 không có) cộng max cosine SigLIP-B16
   giữa ảnh bìa và các ảnh cắt. Trả cả `text_tier`, `image_score` và `matched_tokens` cho trang duyệt.
4. Test thêm: chuẩn hoá chữ (viết thường, bỏ khoảng trắng); xếp theo bậc chữ trước, ảnh sau; ảnh cắt rỗng
   thì quay về ảnh gốc. Kiểm thử đột biến: đảo bậc chữ phải làm test đỏ.
5. Verification chạy thật: thêm một sản phẩm trong 3 sản phẩm này (Xiaomi Night Light 3) cạnh BFM-045KN.
6. Theo dõi việc trang 2 bị đệm video hướng dẫn: có thể lọc các video lặp lại qua nhiều từ khoá không
   liên quan, nhưng chưa có trong phạm vi.
7. `plan.md` mục "Quyết định đã chốt" (dòng so ảnh dùng 1 ảnh chính với SigLIP-B16) và sơ đồ luồng (dòng
   `SigLIP-B16: ảnh chính vs ảnh bìa`) cần đổi thành "khớp chữ + SigLIP-B16 trên ảnh cắt".
