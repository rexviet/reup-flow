---
phase: 2
title: "Bộ ghép Python: từ khoá, tìm Douyin, xếp hạng"
status: completed
priority: P1
effort: "1.5d"
dependencies: [1]
---

# Phase 2: Bộ ghép Python: từ khoá, tìm Douyin, xếp hạng

## Goal

Một package Python chạy được độc lập bằng CLI: nhận thông tin sản phẩm (tên, danh mục, giá, URL ảnh
chính), trả JSON gồm từ khoá đã dùng và danh sách video Douyin xếp theo bậc khớp chữ rồi theo điểm
SigLIP-B16 giữa ảnh bìa và sản phẩm cắt khỏi ảnh chính.

Cách xếp hạng lấy từ phase 1 (mục "Đo lại", cách A+B, người dùng đã duyệt): SigLIP trên 1 ảnh chính gốc
chỉ đạt 1/3 sản phẩm; chữ + ảnh cắt đạt 2/3.

## Files to Create / Modify

- Create: `services/product-match/pyproject.toml` (uv; torch, torchvision, open_clip_torch,
  transformers, pillow, httpx, redis, pydantic-settings, cùng các dependency của Douyin_Spider mà phần
  tìm kiếm cần; `blackboxprotobuf` khai `protobuf==3.10`, nên ép `protobuf>=5.27` bằng
  `override-dependencies` của uv, tương đương cài `--no-deps` như README của Douyin_Spider)
- Create: `services/product-match/src/product_match/config.py`
- Create: `services/product-match/src/product_match/keywords.py`
- Create: `services/product-match/src/product_match/douyin_search.py`
- Create: `services/product-match/src/product_match/text_match.py`
- Create: `services/product-match/src/product_match/crop.py`
- Create: `services/product-match/src/product_match/rank.py`
- Create: `services/product-match/src/product_match/pipeline.py`
- Create: `services/product-match/src/product_match/cli.py`
- Create: `services/product-match/tests/` và `tests/fixtures/` (response thật đã lấy trong spike, bỏ
  cookie và mọi định danh tài khoản)
- Modify: `.gitmodules`, thêm submodule `src/Douyin_Spider` ghim commit `d151f9c`

## Tasks & Steps

1. **Submodule:** `git submodule add https://github.com/cv-cat/Douyin_Spider src/Douyin_Spider`, checkout
   `d151f9c`. Đường dẫn đọc từ `DOUYIN_SPIDER_DIR`, mặc định `<repo>/src/Douyin_Spider`.
2. **`keywords.py`:** gọi `POST {OPENROUTER_BASE_URL}/chat/completions` với `LOCALIZER_MODEL` (bỏ tiền tố
   `openai:` như `localization.providers.llm`), tắt reasoning khi `LOCALIZER_REASONING=off`. Prompt yêu
   cầu JSON `{"brand_zh", "category_zh", "category_en", "brand_tokens", "model_tokens", "queries"}`:
   `queries` 2-3 chuỗi theo dạng thương hiệu tiếng Trung + loại sản phẩm, không dùng mã model riêng lẻ;
   `category_en` là loại sản phẩm bằng tiếng Anh, ngắn, dạng `a handheld fan` (câu tìm cho bước cắt);
   `brand_tokens` là tên hãng cả tiếng Trung lẫn Latin; `model_tokens` là tên/mã mẫu cả tiếng Trung lẫn
   Latin, được phép rỗng khi tên sản phẩm không có tên mẫu. `queries` phải có 2-3 chuỗi. Kiểm schema bằng pydantic; trả lời sai schema
   thì hỏi lại 1 lần rồi báo lỗi. Mỗi query phải có chữ Hán (schema từ chối query toàn chữ Latin);
   `brand_zh` là thương hiệu người bán ghi trên Douyin, kể cả thương hiệu con; token mẫu không kèm tên
   hãng, ở dạng ngắn nhất còn gọi đúng mẫu. Ví dụ trong prompt dùng sản phẩm ngoài bộ đo (美的, 苏泊尔).
3. **`douyin_search.py`:** import `dy_apis.douyin_api` trước `builder.auth` (hai module import vòng
   nhau). Gọi `search_video_work` theo trang, giãn 2 giây giữa hai lần gọi (cả giữa các trang lẫn giữa
   các query), bọc lỗi `KeyError:
   'guide_search_words'` từ trang 2 bằng cách giữ response gốc như trong spike. Cookie đọc từ Redis key
   `douyin:cookie:current`; cookie thiếu `sessionid` hoặc `s_v_web_id` thì báo lỗi rõ, không gọi Douyin.
   Bỏ trùng `aweme_id` giữa các query; bỏ bài ảnh. Dữ liệu thật cho thấy bài ảnh vẫn có `video` (duration
   0), nên nhận biết bằng `aweme_type == 68`, có `images`, hoặc duration 0.
4. **`text_match.py`:** chuẩn hoá chữ (NFKC, viết thường, bỏ mọi khoảng trắng và ký tự rộng 0) cho cả
   token lẫn mô tả video. Bậc chữ = 2 nếu mô tả chứa một token mẫu, 1 nếu chỉ chứa token hãng, 0 nếu
   không có. Trả cả `matched_tokens`. Bị bỏ: token ngắn hơn 2 ký tự, token không có chữ cái (`3`, `3.0`),
   token toàn chữ Latin ngắn hơn 3 ký tự (`mi` khớp cả `mini`); token mẫu nằm trong một token hãng
   (`life` trong `jisulife`) bị bỏ khỏi bậc mẫu.
5. **`crop.py`:** OWL-ViT v2 (`google/owlv2-base-patch16-ensemble`) zero-shot với câu `category_en`.
   Ảnh được thư viện đệm thành hình vuông, nên khung tính theo cạnh `max(W, H)`. NMS IoU 0,3, giữ tối đa
   3 khung có điểm ≥ 0,5 × điểm cao nhất, nới 5% mỗi cạnh. Thêm ngưỡng điểm tuyệt đối
   (`--crop-min-score`, mặc định 0,1): điểm cao nhất dưới ngưỡng, hoặc không có khung, thì dùng ảnh gốc
   và ghi `crop.fallback=true`. Ở phase 1, Deli có điểm 0,038 (khung lần đó đúng là nhờ may), hai sản
   phẩm kia 0,25–0,50; 0,1 nằm giữa hai nhóm và là ước lượng, chưa đo.
6. **`rank.py`:** nạp `ViT-B-16-SigLIP` / `webli` một lần cho mỗi tiến trình, chạy MPS nếu có. Tải ảnh bìa
   với header `Referer: https://www.douyin.com/`. `image_score` = cosine lớn nhất giữa ảnh bìa và các ảnh
   cắt. Điểm = trọng số của bậc chữ + `image_score`. Trọng số mặc định: mẫu 2, hãng 1, không có 0, tức xếp
   theo chữ trước rồi mới theo ảnh (cách A+B đã ghi trước ở phase 1). Đổi được bằng `--model-weight` và
   `--brand-weight`: reviewer phase 1 thấy chỉ dùng bậc hãng (đặt `--model-weight 1`) cũng đạt 2/3 và tốt
   hơn ở JisuLife, vì một mô tả ghi tên mẫu vẫn có thể là video sai (JisuLife #8). 3 sản phẩm chưa đủ để
   chọn, nên giữ mặc định đã ghi trước và để trọng số chỉnh được. Trong `score`, `image_score` bị kẹp
   vào [0, 1], để với trọng số mặc định bậc cao luôn đứng trước dù cosine âm; hoà điểm thì bậc cao trước,
   rồi `image_score` gốc cao trước. Ảnh bìa tải lỗi thì `image_score=null`, `score` chỉ còn phần chữ,
   xếp sau mọi video cùng điểm có ảnh; không bỏ video. Mỗi ứng viên trả
   `text_tier`, `image_score`, `matched_tokens` cho trang duyệt.
7. **`pipeline.py` + `cli.py`:** `product-match --name ... --category ... --image-url ... [--queries ...]
   [--brand-tokens ...] [--model-tokens ...] [--category-en ...] [--per-query 32] [--duration 0-1]
   [--model-weight 2] [--brand-weight 1] [--crop-min-score 0.1]` in JSON ra stdout: `queries`, `tokens`,
   `crop` (số khung, điểm cao nhất, có dùng ảnh gốc không), `candidates[]` gồm `aweme_id`, `url`,
   `cover_url`, `desc`, `duration_s`, `likes`, `author`, `query`, `score`, `text_tier`, `image_score`,
   `matched_tokens`. LLM chỉ được gọi khi thiếu một trong `--queries`, `--brand-tokens`,
   `--model-tokens`, `--category-en`; giá trị truyền vào thắng giá trị LLM (`--queries`, `--category-en`
   rỗng bị từ chối). `--image-url` nhận cả đường dẫn file. Hợp đồng với worker phase 4: thành công thì
   stdout chỉ có JSON, exit 0 (thư viện in gì cũng bị chuyển sang stderr); lỗi thì exit 1, lý do ở dòng
   stderr cuối, không bao giờ có cookie, key hay nội dung trả lời. Lỗi ngoài dự kiến ghi loại lỗi và
   `file:dòng`. Douyin bắt captcha thì báo rõ; nếu đã có kết quả từ trước thì giữ kết quả đó.
8. **Test** (pytest): parse kết quả tìm kiếm từ fixture thật; bỏ trùng; bọc `KeyError` trang 2; từ chối
   cookie thiếu trường; schema JSON của LLM có `model_tokens`/`brand_tokens`/`category_en` (stub chỉ ở
   biên HTTP, response stub chép từ một lần gọi thật); chuẩn hoá chữ (viết thường, bỏ khoảng trắng); bậc
   chữ trên mô tả thật của phase 1 (`夜灯3`, `life7`); xếp theo bậc chữ trước, ảnh sau; `null` xuống cuối
   bậc của nó; cắt ảnh không có khung hoặc dưới ngưỡng thì quay về ảnh gốc. Kiểm thử đột biến: đảo bậc
   chữ (mẫu ↔ hãng, hoặc bỏ phần chữ khỏi điểm) phải làm test đỏ.

Ngoài phạm vi, chỉ theo dõi: trang 2 thường bị đệm video hướng dẫn dùng Douyin lặp lại qua nhiều từ khoá
không liên quan (phase 1 thấy ở cả 3 lần tìm). Có thể lọc các video lặp qua nhiều lần tìm không liên quan,
nhưng chưa làm ở phase này.

## Verification

- `cd services/product-match && uv run pytest`
- Chạy thật 2 sản phẩm:
  - BFM-045KN: `uv run product-match --name "<tên BFM-045KN>" --category "Máy xay cắt thực phẩm"
    --image-url <ảnh chính>` ra ít nhất 4 trong 6 video đúng đã biết trong top 8.
  - Xiaomi Night Light 3 (item 54859376011, ảnh chính `data/spikes/phase1-gate/products/54859376011.jpg`):
    top 8 có ít nhất 4 video đúng (theo nhãn mô tả `米家夜灯3`/đĩa tròn trắng của phase 1).
- `rg -n "sessionid|OPENROUTER_API_KEY" <log chạy thật>` không ra giá trị bí mật.

## Kết quả (2026-11-26)

Đã làm: package `services/product-match/` (config, keywords, douyin_search, text_match, crop, rank,
pipeline, cli), 90 test, ruff sạch. **Bước 1 (submodule): đã thêm sau, `src/Douyin_Spider` ghim `d151f9c`.** Ghi chú lúc trước: sửa `.gitmodules` và `src/` nằm ngoài
phạm vi file được giao lần này. Cần chạy `git submodule add https://github.com/cv-cat/Douyin_Spider
src/Douyin_Spider` rồi checkout `d151f9c`. Đến lúc đó, `DOUYIN_SPIDER_DIR` phải trỏ tới một bản clone.

Lệch so với plan, có lý do:

- Bài ảnh vẫn có `video` (duration 0, `aweme_type` 68), nên lọc theo type, `images` và duration.
- Giãn 2 giây giữa mọi lần gọi Douyin, kể cả giữa các query, không chỉ giữa các trang.
- Prompt LLM chỉnh sau lần chạy thật đầu tiên. Lần đó LLM dùng hãng mẹ `小米` thay vì `米家`, có một query
  toàn chữ Latin (`Xiaomi Night Light 3` ra video báo cáo tài chính), và chỉ tìm được 2/6 video đúng đã
  biết. Đã thêm 3 quy tắc: thương hiệu con, query phải có chữ Hán (schema kiểm), token mẫu không kèm tên
  hãng. Ví dụ trong prompt là sản phẩm ngoài bộ đo. Fixture trả lời LLM đã lấy lại theo prompt mới.

Kiểm thử đột biến: 31 đột biến, cả 31 làm test đỏ. Script nằm ngoài repo. Gồm đảo trọng số mẫu ↔ hãng, bỏ
phần chữ khỏi điểm, đảo cách gán bậc, bỏ kẹp ảnh, bỏ ngưỡng cắt, giữ bài ảnh, bỏ bọc `KeyError`, chấp nhận
query Latin, bỏ chuyển stdout sang stderr, v.v. Script kiểm tra mỗi đột biến thật sự đổi code và test
chạy hết.

Chạy thật (`LOCALIZER_MODEL=openai/gpt-6-luna`, cookie lấy từ file vì Docker/Redis không chạy; phần đọc
Redis có unit test):

| Sản phẩm | Query LLM | Ảnh cắt | Video đúng trong top 8 | Đạt |
|---|---|---|---|---|
| Xiaomi Night Light 3 | `米家 感应小夜灯 夜灯3`, `小米 小夜灯 Night Light 3`, `米家 夜灯 夜灯3` | 1 khung, điểm 0,199 | 6/6 video đúng đã biết của phase 1 nằm ở hạng 1–6; hạng 7 ghi `米家夜灯3` (chưa gán nhãn) | Có |
| BFM-045KN | `小熊 辅食机 BFM-045KN`, `小熊电器 婴儿辅食机`, `Bear 多功能辅食机` | 3 khung, điểm 0,536 | 3 video đúng đã biết (hạng 2–4); 5 video còn lại chưa có nhãn, xem tấm ghép thì cùng thân trắng viền xanh như ảnh chính | Có (≥ 4) |

Ở BFM-045KN không mô tả nào ghi mã mẫu, nên cả top 8 đều bậc 1 và chỉ ảnh cắt quyết định thứ tự. Ở Xiaomi
thì chữ quyết định. Đây đúng là hai trường hợp phase 1 dự đoán. Quét log và output của các lần chạy bằng giá
trị thật của key và cookie: không thấy. Đã thử trước bằng một file cài sẵn bí mật (canary) để chắc lệnh
quét bắt được.

Code review độc lập (subagent code-reviewer) tìm ra và đã sửa, mỗi lỗi kèm test:

- Khung OWLv2 nằm trong phần đệm làm `Image.crop` lỗi. Giờ kẹp cả 4 cạnh và bỏ khung mỏng hơn 2 px.
- Lỗi captcha của thư viện chỉ hiện "unexpected RuntimeError" và làm mất kết quả đã có. Giờ báo rõ và giữ
  kết quả.
- `score=null` khi ảnh bìa lỗi, trái spec.
- Cosine âm phá thứ tự bậc.
- Token Latin ngắn và token mẫu nằm trong token hãng khớp quá rộng.
- Thư viện in ra stdout làm hỏng JSON.
- Lỗi cấu hình hoặc ảnh lỗi ra traceback nhiều dòng.
- Cookie có `sessionid=` rỗng vẫn được nhận.
- Schema cho phép 1 query.
- Tham số CLI rỗng không bị từ chối.
- Thiếu test cho CLI.

Không sửa, ghi lại:

- Thư viện gửi request với `verify=False`, tức cookie đi qua TLS không kiểm chứng chỉ; đây là rủi ro sẵn có
  của Douyin_Spider.
- stderr có cả log của loguru và Hugging Face. Worker phase 4 nên dựa vào exit code và dòng stderr cuối.
- Link ảnh bìa là link CDN có hạn, nên phase 3 phải lưu ảnh vào MinIO.
- Lần chạy đầu tải model về, nên worker cần timeout dài.
- Không chạy song song nhiều tiến trình với cùng một cookie.
