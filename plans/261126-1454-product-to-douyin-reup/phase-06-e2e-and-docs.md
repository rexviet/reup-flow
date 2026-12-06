---
phase: 6
title: "Chạy thật đầu cuối và tài liệu"
status: completed
priority: P1
effort: "1d"
dependencies: [4, 5]
---

# Phase 6: Chạy thật đầu cuối và tài liệu

## Goal

Chứng minh luồng chạy thật từ trang Sản phẩm tới bản cuối đã localization, kiểm thử đột biến các bộ
lọc và công thức điểm, rồi ghi tài liệu vận hành.

## Files to Create / Modify

- Modify: `docs/admin-dashboard.md` (mục trang Sản phẩm và trang duyệt)
- Modify: `README.md` (thêm dòng `reup-product-match-worker` vào bảng thành phần)
- Modify: `.env.example` (đã thêm ở phase 3; kiểm lại chú thích)
- Ghi kết quả: mục "Kết quả" cuối file này

## Tasks & Steps

1. **Chạy thật 1:** dán link BFM-045KN, tìm video, duyệt 1 video đúng mẫu, chờ pipeline localization ra
   bản cuối. Ghi thời gian từng bước.
2. **Chạy thật 2:** tìm ngách "máy xay ăn dặm", chọn một gợi ý chưa từng thử, ghép, đếm số video đúng
   trong top 8.
3. Sau 48 giờ mở lại trang duyệt của lần 1, ảnh bìa vẫn hiện.
4. **Kiểm thử đột biến:** lần lượt phá từng bất biến và yêu cầu test đỏ:
   - bỏ ngưỡng `price_min`;
   - tin growth khi `daysTracked < 7`;
   - so claim không cần khớp;
   - mở media `product_cover` ngoài `product-covers/`.
   Mỗi đột biến chỉ được tính khi code thật sự đổi, test thật sự chạy và chạy xong.
5. Quét log của downloader, worker và web trong lúc chạy thật để tìm giá trị bí mật: key addlivetag, key
   OpenRouter, `sessionid`.
6. Cập nhật tài liệu: cách bật worker, biến môi trường, giới hạn dữ liệu addlivetag, điều khoản phi
   thương mại đã chấp nhận, cách đổi commit submodule Douyin_Spider khi chữ ký hỏng.

## Verification

- Đủ mọi Success Criteria trong `plan.md`.
- Bốn đột biến ở bước 4 đều làm test đỏ.

## Kết quả (2026-11-27)

### Sửa hai lỗi phase 4 để lại (viết test trước, test đỏ rồi mới sửa)

- **Key ảnh bìa đụng nhau** (`services/downloader/src/products/matches.service.ts`): key giờ là
  `product-covers/<match>/<upload>/<aweme>.jpg`, với `upload` là một uuid mới cho mỗi lần gọi
  `/result`, không còn là claim. Hai lần gửi cùng claim ghi vào hai thư mục khác nhau, nên lần bị từ chối
  chỉ xoá ảnh của chính nó. Test mới: lần gọi thứ hai cùng claim chen vào lúc lần đầu đang chép ảnh, lần
  đầu nhận 409, và mọi ảnh bìa của kết quả đã nhận vẫn mở được (trước khi sửa: 404). Regex media giữ nguyên
  (đoạn thứ hai vẫn là uuid), nên key cũ vẫn mở được.
- **Cosine không hữu hạn** (`services/product-match/src/product_match/rank.py`): `image_scores` và `rank`
  coi NaN/±inf là thiếu ảnh (`image_score = null`, điểm chỉ còn phần chữ). Test mới ở `test_rank.py` (3
  trường hợp) và `test_pipeline.py`.

### Migration vào DB thật

`bash scripts/apply-migrations.sh` lúc 00:21. Script tự backup và thử restore vào một database tạm trước:
`backups/migrations-20261127-002128-84149.dump` (307.577 byte, `shasum -c` OK). Chỉ áp
`261126-product-matches.sql`, các migration khác đã có nên bỏ qua. `product_matches` và
`product_match_candidates` đã có trong `public`.

### Hàng đợi localization: trước và sau

| | Trước (00:19) | Sau (00:3x) |
|---|---|---|
| `localization_outbox` `held` | 188 | 188 |
| `dispatched` | 31 | 31 |
| `pending` | 0 | 1 (video duyệt ở lần chạy 1) |
| `auto_queue_settings.enabled` | false | false |

Không bật auto queue, không thả video `held` nào.

### Cách chạy

- Docker: `postgres`, `redis`, `minio` (+`minio-init`), `nest` (build lại image để có code mới) và `parser`
  (`nest` phụ thuộc). Không chạy `localization-starter`, `worker-*` hay Temporal.
- **pm2 không có trên máy này** (không có trong PATH, không có `~/.pm2`, không có bản nvm nào).
  `scripts/start-all.sh` gọi `pm2` thẳng, không qua `npx`. Không cài pm2. Worker chạy thẳng đúng như app
  pm2 khai báo (`services/product-match/.venv/bin/python .venv/bin/product-match-worker`, cwd gốc repo,
  `PYTHONUNBUFFERED=1`), chạy nền.
- Redis mới khởi động không có cookie Douyin. Đã đẩy cookie từ `~/douyin-cookie.txt` (file của lần chạy
  phase 2) qua đúng đường của extension, `POST /internal/cookie`. `cookie/status`: `present`.
- Web: `pnpm dev` của `services/web`. `services/web/.env.local` đang có `VITE_API_BASE_URL=http://localhost:3000`
  (cũ), nên trang báo "Failed to fetch". Chạy lại với `VITE_API_BASE_URL=` rỗng để đi qua proxy của vite.
  File `.env.local` không sửa.
- Test downloader cần Postgres ở 5432 (nhiều suite gọi cứng), compose publish 5433. Dựng proxy TCP tạm
  5432 → 5433 như phase 3, xong thì tắt.

### Chạy thật 1: BFM-045KN (trên trình duyệt)

| Bước | Thời điểm (+07) | Kết quả |
|---|---|---|
| Dán link `shopee.vn/product/299293784/26293993569`, Tra cứu | 00:25 | Thẻ sản phẩm: 2.281.000đ, đã bán 420, hoa hồng 119.835đ (6%) |
| Bấm "Tìm video Douyin" | 00:25:20 | Yêu cầu `4e60b707-87f4-4d18-a240-5c27c52d20b9`, `pending` |
| Worker nhận | ngay sau đó | `running` (attempt 1) |
| Xong | 00:25:54 | `done`, 63 ứng viên, 63 ảnh bìa lưu MinIO. **34 giây** |
| Duyệt 1 video (#4, `7650382380574637154`, 0:26) | 00:29:00 | Vào collection `kind=product`, `external_id=26293993569` |
| Video tải xong | trước 00:29:24 | `videos.status=done`, outbox `pending` |
| Localization | — | **Dừng ở "enqueued"** (xem Blocker) |

Từ khoá LLM: `小熊 辅食机 BFM-045KN`, `小熊电器 婴儿辅食机`, `小熊 多功能辅食机 BFM045KN`. Cắt ảnh: 3 vùng
"a baby food maker". Không mô tả nào ghi mã mẫu, nên 48 video đầu đều bậc "chỉ khớp hãng" và ảnh quyết
định thứ tự, giống phase 2. Ảnh bìa đều hiện trên trang duyệt. **Top 8 nhìn bằng mắt: 7/8 đúng mẫu**
(thân trắng, cổ xanh lá, nắp trên như ảnh chính); #3 là máy khác (thân tròn màu kem). Nhãn do agent nhìn
ảnh bìa, người dùng chưa xác nhận.

**Blocker:** backend GPU không tới được. `VOICESTUDIO_URL` trong `.env` là một địa chỉ `trycloudflare.com`
đã chết (DNS không phân giải), và VoiceStudio local `127.0.0.1:3900` không trả lời. Theo ràng buộc, không
khởi tạo hay dừng GPU nào, không chạy `localization-starter`. Video `7650382380574637154` nằm ở outbox
`pending`: khi bật lại stack localization với một URL Colab/Vast mới, starter sẽ dispatch đúng video này
(nó không đi qua hàng `held`). Chưa có bản cuối, nên chưa có gì để chép vào `data/review/`.

### Chạy thật 2: ngách "máy xay ăn dặm" (trên trình duyệt)

Trang Sản phẩm trả 50 gợi ý sau lọc (947 sản phẩm, 360 shop trong dữ liệu addlivetag). Mỗi dòng có giá,
`sold30d`, growth (hoặc "chưa đủ dữ liệu (N ngày)"), hoa hồng mỗi đơn, điểm và "Xem thành phần điểm".
BFM-045KN đứng đầu như phase 3. Chọn một gợi ý chưa từng thử: **Bear QSJ-D02Q1** (0,6L, 654.000đ).

- Yêu cầu `3bdc004f-5065-4508-82de-f461381693cc`: tạo 00:29:56, `done` 00:30:55 (**59 giây**), 80 ứng viên.
- Từ khoá: `小熊 辅食机 QSJ-D02Q1`, `小熊 绞肉机 QSJ-D02Q1`, `Bear 辅食机`. Cắt ảnh: 2 vùng "a baby food blender".
- **Top 8 nhìn bằng mắt: 3 chắc chắn đúng** (#1, #3 có chữ "小熊QSJ-D02Q1切碎机" trên ảnh bìa, #5), **1 có
  thể đúng** (#2, chỉ thấy cối và nắp vàng), 4 sai: #4 và #6 là máy hai cối khác (#6 ghi `QSJ-L02H2`), #7
  và #8 là máy xay thịt inox. Mô tả không ghi mã mẫu nên tất cả đều bậc "chỉ khớp hãng"; đúng một trường
  hợp plan đã lường trước: các mẫu cùng hãng, cùng màu dễ lẫn khi chỉ so ảnh bìa.

### Bước 3: mở lại trang duyệt sau 48 giờ

**Chưa làm được trong phiên này.** Kết quả lần 1 lưu lúc 2026-11-27 00:25:54 +07. Mở lại
`http://127.0.0.1:5173/#/products/match/4e60b707-87f4-4d18-a240-5c27c52d20b9` sau
**2026-11-29 00:26 +07** và kiểm ảnh bìa vẫn hiện. Ảnh nằm trong MinIO (không phải link CDN có hạn), link
xem là link ký mới mỗi lần tải trang.

### Bước 4: kiểm thử đột biến

Script ngoài repo (scratchpad): sửa file thật, kiểm hash file đã đổi, chạy jest với `--json`, chỉ tính khi
có báo cáo đầy đủ, không suite nào lỗi lúc chạy, và có test đỏ; sau đó trả file về và kiểm nội dung khớp bản
gốc.

| Đột biến | Test chạy | Đỏ | Kết quả |
|---|---|---|---|
| Bỏ ngưỡng `price_min` | 39 | 2 | Bị bắt |
| Tin growth khi `daysTracked < 7` | 39 | 1 | Bị bắt |
| So claim không cần khớp (`holds`) | 45 | 3 | Bị bắt |
| Mở media `product_cover` ngoài `product-covers/` | 27 | 0 → 1 | **Lúc đầu sống sót**, đã thêm test |

Đột biến thứ tư thay `product-covers` trong regex bằng một thư mục bất kỳ. Test cũ chỉ thử key có `..` và
key của video gốc, nên không bắt được. Thêm dòng 305 với key đúng dạng nhưng nằm dưới `source/watermarks/`
(`test/dashboard/dashboard.media.e2e-spec.ts`); chạy lại, đột biến làm test đỏ.

Thêm hai đột biến cho hai chỗ sửa: dùng lại claim làm key ảnh bìa (2 test đỏ, gồm test mới); bỏ kiểm số
hữu hạn trong `rank.py` (4 test đỏ).

### Bước 5: quét bí mật

Quét log `nest`, `parser`, worker và dev server web, cùng response của `GET /api/products/matches/:id` (2
yêu cầu), `GET /api/products/matches?limit=100` và `GET /api/products/suggestions`, bằng giá trị thật của
`ADD_LIVE_TAG_API_KEY`, `OPENROUTER_API_KEY` và `sessionid` trong cookie. Trước đó cài một canary vào bản
sao của log worker và response: lệnh quét báo đúng 2 chỗ có canary. Lần quét thật: **không thấy** giá trị
nào. Log và response cũng không có link ảnh ký (`douyinpic`, `x-expires`, `X-Amz-Signature`).
Ghi chú: `VITE_API_KEY` vẫn nằm trong bundle web, rủi ro đã chấp nhận từ trước (xem `docker-compose.yml`).

### Bước 6: tài liệu

- `docs/admin-dashboard.md`: mục "Sản phẩm và video Douyin" (luồng, bật worker, biến môi trường, giới
  hạn dữ liệu addlivetag, điều khoản phi thương mại đã chấp nhận, đổi commit submodule Douyin_Spider);
  mục Vận hành giờ ghi năm tiến trình pm2.
- `README.md`: dòng `reup-product-match-worker` trong bảng thành phần; danh sách tiến trình pm2.
- `.env.example`: chú thích `ADD_LIVE_TAG_API_KEY` thêm yêu cầu tối thiểu 16 ký tự và trỏ tới điều khoản.
- Đã xoá `scripts/spike-shopee-product-info.py`.

### Code review độc lập

Subagent `code-reviewer` xem hai chỗ sửa và test. Không có lỗi chặn. Nó xác nhận:

- không chỗ đọc nào còn giả định claim nằm trong key;
- key cũ vẫn mở được;
- test mới đỏ trên code cũ;
- worker (`allow_nan=False`) và schema downloader (`image_score` nullable, finite) vẫn khớp nhau.

Ba điểm mức thấp, đã sửa cả ba:

- Test cùng claim chỉ kiểm `removed.length > 0`. Giờ test kiểm thêm: còn đúng 3 object, lần bị từ chối xoá
  đúng 3, và thư mục upload của nó khác thư mục của kết quả đã nhận.
- Hằng `COVER_CLAIM` trong test media đổi thành `COVER_UPLOAD`.
- Cosine không hữu hạn bị bỏ mà không có dấu vết, trông giống ảnh bìa tải lỗi. `image_scores` giờ ghi
  một dòng WARNING kèm số lượng. Viết test trước (`test_a_cosine_that_is_not_finite_is_logged`, đỏ),
  rồi mới sửa.

Ghi lại, không sửa: regex media chấp nhận tiền tố bất kỳ trước `product-covers/` (đó là `S3_KEY_PREFIX`),
nên dòng 305 chỉ chứng minh key phải có đoạn `product-covers`. Key luôn do downloader tự ghi vào bảng.

### Kiểm chứng

- `services/product-match`: `uv run pytest` 140 passed; `ruff check` và `ruff format --check` sạch.
- `services/downloader`: chạy toàn bộ `jest` 3 lần. 2 test đỏ có sẵn từ trước và không liên quan
  (`compose-constraints`, `workspace.steps`), giống phase 3. Ngoài ra mỗi lần có 0–2 suite khác đỏ vì
  timeout lúc máy đang tải nặng (load average 11, có phiên khác chạy cùng):
  - `collections.controller` (watermark trả 404);
  - `download.lane` (AbortError);
  - `dashboard.repository` (hook quá 5 giây).
  Phase này không sửa suite nào trong số đó. Chạy riêng thì chúng xanh: `collections` 5/6 lần,
  `download.lane` 2/2, `dashboard.repository` 1/1. `eslint` và `tsc --noEmit` sạch.
- `services/web`: 19 file, 222 test xanh; lint sạch.

### Tiến trình

| Tiến trình | Cách chạy | Trạng thái cuối |
|---|---|---|
| `postgres`, `redis`, `minio`, `nest`, `parser` | `docker compose up -d` | **Vẫn chạy** (stack thường, `127.0.0.1:5433/6379/9000/3300`) |
| `reup-product-match-worker` | chạy thẳng, PID 11676 | Đã dừng bằng SIGINT, log "stopped", không còn yêu cầu mở |
| Vite dev server | `pnpm dev`, `:5173`, PID 23772 rồi chạy lại | Đã dừng |
| Proxy TCP 5432 → 5433 | node, PID 49394 | Đã dừng |

Video `7650382380574637154` vẫn ở outbox `pending`. Lần sau chạy `localization-starter` với GPU sống, nó
sẽ được dispatch.

### Còn lại

- **Blocker:** chạy lại bước cuối của lần 1 khi có URL VoiceStudio (Colab/Vast) mới. Cập nhật
  `VOICESTUDIO_URL`, chạy `scripts/start-all.sh` (cần pm2), chờ bản cuối, chép ngay vào `data/review/`.
- Mở lại trang duyệt lần 1 sau 2026-11-29 00:26 +07 (bước 3).
- Cài pm2 (`npm install -g pm2`) nếu muốn worker ghép chạy dưới `start-all.sh`.
- Sửa `services/web/.env.local`: `VITE_API_BASE_URL` đang trỏ `http://localhost:3000`, làm `pnpm dev` hỏng.
- Người dùng nên xem lại nhãn đúng/sai top 8 do agent gán bằng mắt ở cả hai lần chạy.

### Đóng phase (2026-11-27)

Người dùng quyết định đóng phase ở đây. Hai việc còn treo, không chặn phase:

- Video `7650382380574637154` (BFM-045KN) đang `pending` trong outbox. Khi có URL VoiceStudio mới
  (Colab/Vast), restart starter và các agent; lượt chạy tiếp theo sẽ lấy video này. Khi ra bản cuối,
  copy vào `data/review/`.
- Sau 00:26 ngày 29/11/2026, mở lại `#/products/match/4e60b707-87f4-4d18-a240-5c27c52d20b9` để xác
  nhận ảnh bìa vẫn hiện.
