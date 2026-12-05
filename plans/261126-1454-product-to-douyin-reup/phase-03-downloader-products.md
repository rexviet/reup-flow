---
phase: 3
title: "Downloader: gợi ý, yêu cầu ghép, duyệt"
status: completed
priority: P1
effort: "2d"
dependencies: []
---

# Phase 3: Downloader: gợi ý, yêu cầu ghép, duyệt

## Goal

Thêm module `products` vào downloader (NestJS, drizzle, Postgres): gọi addlivetag phía server, lọc và
chấm điểm gợi ý, quản lý yêu cầu ghép cùng ứng viên, lưu ảnh bìa vào MinIO, và enqueue video đã duyệt
vào collection riêng của sản phẩm.

## Files to Create / Modify

- Create: `services/downloader/src/products/products.module.ts`
- Create: `services/downloader/src/products/addlivetag.client.ts`
- Create: `services/downloader/src/products/suggestions.ts` (lọc + điểm, hàm thuần)
- Create: `services/downloader/src/products/products.controller.ts`
- Create: `services/downloader/src/products/matches.controller.ts` (`/api/products/matches*`)
- Create: `services/downloader/src/products/matches.internal.controller.ts` (`/internal/product-matches*`)
- Create: `services/downloader/src/products/matches.service.ts`
- Create: `services/downloader/src/products/products.schemas.ts` (zod)
- Create: `services/downloader/src/db/product-matches.repository.ts`
- Modify: `services/downloader/src/db/schema.ts` (bảng `product_matches`, `product_match_candidates`)
- Create: `services/downloader/migrations/261126-product-matches.sql` và `.down.sql`
- Modify: `services/downloader/src/config/env.ts` (`ADD_LIVE_TAG_API_KEY`, bắt buộc khi bật module)
- Modify: `services/downloader/src/redaction` (đăng ký `ADD_LIVE_TAG_API_KEY` là bí mật, như
  `DOUYIN_COOKIE_FALLBACK` trong `bootstrap.ts`)
- Modify: `services/downloader/src/dashboard/dashboard.media.ts` (kind `product_cover`)
- Modify: `services/downloader/src/app.module.ts`, `.env.example`, compose env của `nest`
- Create: test unit và integration bên cạnh mỗi file, fixture JSON từ response addlivetag thật

## Tasks & Steps

1. **`addlivetag.client.ts`:** gửi key bằng header `X-API-Key`, timeout 30 giây. Trả lỗi có `status` và
   thông điệp nguyên văn của addlivetag (`error`/`reason` với `market.php`, `message` với các endpoint
   khác). Không log URL có key.
2. **`suggestions.ts`:** hàm thuần nhận response `market.php`, trả danh sách đã lọc và chấm điểm:
   - Lọc: giá ≥ `price_min` (mặc định 100.000), tên chứa mọi token của từ khoá sau khi bỏ dấu.
   - `growth` chỉ được tin khi `daysTracked ≥ 7`; ngược lại coi là thiếu, không phải 0.
   - `commission_per_order = price × commissionRate`.
   - `score = log1p(sold30d) × commission_per_order × (1 + 0,2 × min(growth, 3))`, bỏ thừa số growth
     khi growth thiếu.
   - Mỗi dòng trả kèm các thành phần điểm để giao diện hiện lý do.
3. **`GET /api/products/suggestions?q=&price_min=&price_max=&limit=`:** gọi `market.php` với
   `sort=sold_30d`, `limit=100`, trả khối `market` (số sản phẩm, số shop, hhi, blueOceanScore, coverage)
   cùng danh sách đã chấm điểm.
4. **`POST /api/products/lookup {url | item_id}`:** rút `item_id` từ link (`-i.<shop>.<item>` hoặc
   `/product/<shop>/<item>`); link rút gọn `s.shopee.vn` thì theo redirect trước. Gọi `product-data.php`.
5. **Schema và migration:**
   - `product_matches`: `id` uuid, `item_id`, `shop_id`, `product` jsonb (tên, danh mục, giá, ảnh chính,
     link), `state` (`pending|running|done|failed`), `claim`, `lease_expires_at`, `queries` jsonb,
     `error`, `collection_id`, `created_at`, `updated_at`.
   - `product_match_candidates`: (`match_id`, `aweme_id`) khoá chính, `rank`, `score`, `cover_key`,
     `desc`, `duration_s`, `likes`, `author`, `query`, `approved_at`.
   - `collections.kind` có `CHECK (kind IN ('channel','mix','manual'))` (migration
     `261114-collections.sql`): migration mới thay constraint này bằng bản có thêm `'product'`, file
     `.down.sql` trả lại bản cũ.
   - Backup DB trước khi áp; áp trong khung bảo trì như các migration trước.
6. **API ghép:** `POST /api/products/matches` tạo yêu cầu từ dữ liệu `lookup` hoặc một gợi ý;
   `GET /api/products/matches/:id` trả trạng thái và ứng viên kèm media token của ảnh bìa;
   `GET /api/products/matches?item_id=` liệt kê các lần ghép của một sản phẩm.
7. **API nội bộ:** `POST /internal/product-matches/claim` nhận một yêu cầu `pending` (hoặc `running` đã
   hết lease) bằng `UPDATE ... RETURNING` có `FOR UPDATE SKIP LOCKED`, lease 10 phút.
   `POST /internal/product-matches/:id/result {claim, queries, candidates[] | error}` chỉ nhận khi
   `claim` khớp. Downloader tải từng ảnh bìa (header `Referer: https://www.douyin.com/`, giới hạn 2 MB)
   vào `product-covers/<match_id>/<aweme_id>.jpg` qua storage hiện có. Ảnh tải lỗi thì để `cover_key`
   null.
8. **Media:** thêm kind `product_cover` vào luồng media token; chỉ mở được object có trong
   `product_match_candidates.cover_key`.
9. **Duyệt:** `POST /api/products/matches/:id/approve {aweme_ids[]}`. Lấy hoặc tạo collection
   `kind='product'`, `external_id=item_id`, `name` = tên sản phẩm (cắt 120 ký tự). Với mỗi id gọi
   `VideosService.enqueueFromUrl('https://www.douyin.com/video/<id>', true, collection_id)`, ghi
   `approved_at`. Video đã có trong hệ thống trả trạng thái hiện có, không lỗi cả lô.

## Verification

- `pnpm --filter @reup-flow/downloader test`, `pnpm --filter @reup-flow/downloader test:integration`,
  `pnpm --filter @reup-flow/downloader lint`.
- Test `suggestions.ts` dùng fixture `market.php` thật của "máy xay ăn dặm": dây ron 26.500đ và cối
  28.900đ bị loại; sản phẩm `daysTracked=2` không được cộng điểm growth.
- Test claim: hai worker claim cùng lúc chỉ một bên nhận được, và test phải chứng minh hai lời gọi thật
  sự chồng nhau.
- Test media: token `product_cover` không mở được key ngoài `product-covers/`.
- `curl` thật `GET /api/products/suggestions?q=máy xay ăn dặm` trả danh sách, log không chứa key.

## Kết quả (2026-11-26)

Đã làm module `products` trong downloader, migration `261126-product-matches`, kind media
`product_cover`, env `ADD_LIVE_TAG_API_KEY`. Viết test trước cho từng phần.

Lệch so với plan, có lý do:

- **Cột ứng viên theo đúng output của bộ ghép phase 2** (`pipeline.py`, `rank.py`): thêm `text_tier`,
  `image_score` (null khi ảnh bìa lỗi), `matched_tokens`; `score` là điểm cuối của `rank.py`. Bỏ
  `cover_url` (link có hạn), thay bằng `cover_key`. `product_matches` lưu thêm `tokens` và `crop` cạnh
  `queries`, cùng `attempts`.
- **`attempts`**: claim đếm lần nhận; quá 3 lần mà lease vẫn hết hạn thì yêu cầu chuyển `failed`, không
  lặp mãi khi worker chết giữa chừng.
- **Một yêu cầu mở cho mỗi sản phẩm** (unique index một phần trên `item_id` khi `pending|running`): bấm
  "Tìm" hai lần trả lại yêu cầu đang mở, không tìm Douyin hai lần với cùng cookie.
- **`ADD_LIVE_TAG_API_KEY` không bắt buộc lúc boot**: thiếu key thì các route gợi ý/tra cứu trả 503, như
  `DASHBOARD_MEDIA_SECRET`. Không cần cờ bật module riêng. Key ≥ 16 ký tự để redactor luôn đăng ký được.
- **`cover_key` là object key đầy đủ** (`source/product-covers/<match>/<claim>/<aweme>.jpg`), như ảnh
  watermark, vì downloader chỉ được ghi dưới `source/*`. Có `claim` trong key để một lần gửi muộn hoặc gửi
  lại chỉ ghi và xoá ảnh của chính nó. Ảnh bìa chỉ lưu khi `STORAGE_BACKEND=s3`.
- **`image_url` của yêu cầu ghép chỉ nhận ảnh Shopee** (`cf.shopee.vn`, `*.susercontent.com`), vì worker
  host sẽ tải nó. Phase 4 nên kiểm lại host phía worker.
- **Body JSON tối đa 2 MB** (`configureApp`, mặc định Express là 100 kB): một kết quả đủ cỡ (96–300 ứng
  viên có link ảnh ký và mô tả) vượt 100 kB.
- **`product_matches.collection_id` là `ON DELETE SET NULL`**: xoá được collection sản phẩm, yêu cầu ghép
  chỉ mất liên kết.
- **Migration đăng ký vào `scripts/apply-migrations.sh`** và `scripts/migration-evidence.sql`; test
  `scripts/tests/apply-migrations.test.sh` cập nhật (20 migration, down/up có bảng mới).
- **Token `product_cover` mang `aweme_id`** (khuôn token cũ chỉ nhận id số); key đọc từ
  `product_match_candidates`, chỉ nhận dạng `source/.../product-covers/<uuid>/<aweme>.jpg` không có `..`.
- **Lọc giá làm phía downloader**: gọi `market.php` với `q`, `sort=sold_30d`, `limit=100` (đã thử thật,
  addlivetag nhận 100), rồi lọc `price_min`/`price_max`. Growth âm không làm giảm điểm (kẹp về 0).
- **File thêm ngoài danh sách**: `src/products/shopee-link.ts` (rút item id, theo link rút gọn chỉ trên
  host Shopee) và `src/products/cover-fetch.ts` (chỉ host `*.douyinpic.com`/`*.byteimg.com`, không theo
  redirect, ≤ 2 MB, phải là `image/*`). `VideosService` được provide lại trong `ProductsModule` thay vì sửa
  exports của `VideosModule`.
- **Web**: `services/web` vẫn có `CollectionKind = 'channel' | 'mix' | 'manual'`; phase 5 cần thêm
  `'product'`.

Kiểm chứng:

- Backup DB trước khi chạy test: `data/backups/reup-before-phase03-products-20261126-231117.dump`
  (`pg_dump -Fc`). Migration chỉ chạy trong schema/database tạm của test; **chưa áp vào `public`**. Áp
  trong khung bảo trì, sau một backup mới.
- `pnpm --filter @reup-flow/downloader test`: 99/101 suite xanh; 2 suite đỏ có sẵn, không liên quan
  (`compose-constraints`: `ZEROTTS_VOICE_ID` của `localization-starter`; `workspace.steps`: 4 activity
  localization mới chưa có bước). Lint và `tsc` sạch. `test:integration` không chạy: cần Douyin và MinIO
  thật, không suite nào chạm code phase này.
- Test claim: hai worker claim cùng lúc qua harness giữ khoá, có kiểm chồng lấn thật; bỏ `SKIP LOCKED` thì
  test đỏ.
- `bash scripts/tests/apply-migrations.test.sh`: PASS (chạy trên database tạm `reup_migration_test_*`; dump
  của các database tạm nằm trong `backups/`, như mọi lần chạy script này).
- Kiểm thử đột biến: 28 đột biến (lọc giá, lọc token, ngưỡng ngày growth, kẹp growth, trọng số, công
  thức điểm, thứ tự, SKIP LOCKED, kiểm claim, attempts, lease hết hạn, unique mở, khuôn key media, `..`,
  giới hạn 2 MB, không theo redirect, host ảnh, che key, host link rút gọn, dọn ảnh khi mất claim, kiểm ứng
  viên khi duyệt, collection khi duyệt, cover_key, cắt tên 120, claim trong key ảnh, host `image_url`). Cả
  28 làm test đỏ (3 cái lúc đầu sống sót, đã thêm test). Bỏ giới hạn body thì test kết quả 300 ứng viên
  nhận 413.
- Chạy thật trên bản build (`dist/main.js`, lanes tắt, key thật): `GET /api/products/suggestions?q=máy xay
  ăn dặm` → 200, 50 gợi ý, giá thấp nhất 149.000đ, BFM-045KN đứng đầu; `POST /api/products/lookup` link
  `/product/299293784/26293993569` → 200. Quét log và response bằng giá trị key thật: không thấy (đã thử
  lệnh quét với một canary trước).

Code review độc lập (subagent code-reviewer) tìm ra và đã sửa, mỗi lỗi kèm test:

- Kết quả đủ cỡ của bộ ghép vượt giới hạn body 100 kB của Express → 413, yêu cầu chết sau 3 lần.
- Hai lần gửi kết quả cùng request (worker gửi lại, hoặc lease hết giữa lúc tải ảnh) ghi chung key ảnh, và
  lần bị từ chối xoá mất ảnh của kết quả đã nhận. Test cũ không bắt được vì worker kia không ghi ảnh.
- Migration chưa có trong `scripts/apply-migrations.sh`, nên đường deploy không áp nó.
- FK `collection_id` không có `ON DELETE` làm collection sản phẩm không bao giờ xoá được.
- Một lỗi bất ngờ giữa lúc duyệt làm mất `approved_at` của các video đã enqueue trước đó: giờ ghi từng video.
- `likes` vượt `integer` gây 500 và chạy lại cả lượt tìm Douyin.
- `image_url` nhận mọi https URL (worker sẽ tải nó).

Không sửa, ghi lại:

- Link rút gọn `s.shopee.vn` mới thử bằng server giả. Cần thử 2–3 link thật; nếu Shopee chuyển tới một dạng
  đường dẫn khác (`/opaanlp/<shop>/<item>`) hay trả trang JS thì thêm dạng đó.
- Yêu cầu hết lease chỉ chuyển `failed` khi có worker gọi claim; không có worker thì nó hiện `running`.
- Duyệt một video đã có trong hệ thống sẽ chuyển nó sang collection sản phẩm (cùng hành vi form nhập tay
  của `enqueueFromUrl`), nên đổi cấu hình render của nó.
- Duyệt chạy tuần tự tối đa 50 lần gọi parser trong một request.
