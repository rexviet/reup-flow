---
phase: 5
title: "Web: trang Sản phẩm và trang duyệt"
status: completed
priority: P1
effort: "1.5d"
dependencies: [3]
---

# Phase 5: Web: trang Sản phẩm và trang duyệt

## Goal

Thêm vào dashboard (`services/web`, React + Vite + Tailwind, hash routing) trang gợi ý sản phẩm và trang
duyệt video Douyin ứng viên.

## Files to Create / Modify

- Create: `services/web/src/products/ProductsPage.tsx` (+ `.test.tsx`)
- Create: `services/web/src/products/SuggestionTable.tsx`
- Create: `services/web/src/products/MatchReview.tsx` (+ `.test.tsx`)
- Modify: `services/web/src/App.tsx` (route `#/products`, `#/products/match/<uuid>`; mở rộng
  `routeFromHash` và test của nó)
- Modify: `services/web/src/components/AppShell.tsx` (liên kết "Sản phẩm")
- Modify: `services/web/src/api/client.ts`, `services/web/src/api/types.ts`

## Tasks & Steps

1. **`ProductsPage`:**
   - Ô từ khoá ngách, khoảng giá. Bấm tìm gọi `GET /api/products/suggestions`.
   - Khối tóm tắt ngách: số sản phẩm, số shop, hhi, blueOceanScore, coverage 30 ngày, kèm câu nhắc dữ
     liệu chỉ là phần addlivetag đã thu thập.
   - Ô dán link Shopee gọi `POST /api/products/lookup` và hiện thẻ sản phẩm.
2. **`SuggestionTable`:** cột ảnh, tên (link Shopee), giá, `sold30d`, growth (ghi "chưa đủ dữ liệu" khi
   thiếu), hoa hồng mỗi đơn, điểm; hover hoặc mở rộng thấy thành phần điểm. Mỗi dòng có nút "Tìm video
   Douyin" gọi `POST /api/products/matches` rồi chuyển sang trang duyệt. Dòng nào đã có lần ghép thì hiện
   trạng thái lần gần nhất.
3. **`MatchReview`:**
   - Hỏi lại `GET /api/products/matches/:id` mỗi 3 giây khi `pending`/`running`, dừng khi
     `done`/`failed`.
   - Hiện ảnh chính của sản phẩm cạnh lưới ảnh bìa xếp theo điểm, mỗi ô có điểm, độ dài, lượt like, mô
     tả, link mở video Douyin, ô tick.
   - Nút "Đưa vào localization (N)" gọi `approve`, hiện kết quả từng video và link sang trang chi tiết
     video.
   - `failed` thì hiện `error` nguyên văn và nút "Ghép lại".
4. Lỗi addlivetag (401, 429, 503) hiện nguyên văn, không hiện bảng rỗng như thể không có kết quả.

## Verification

- `pnpm --filter @reup-flow/web test` và `pnpm --filter @reup-flow/web build`.
- Test: `routeFromHash` nhận hai route mới; bảng hiện "chưa đủ dữ liệu" khi growth thiếu; trang duyệt
  ngừng hỏi lại khi `done`; nút duyệt gửi đúng danh sách id đã tick.
- Mở `http://127.0.0.1:5173/#/products` trên trình duyệt, chạy hết luồng với một ngách thật.

## Kết quả (2026-11-27)

Đã làm `services/web/src/products/` (`ProductsPage`, `SuggestionTable`, `MatchReview`, kèm test). Thêm
route `#/products`, `#/products/match/<uuid>`, mục "Sản phẩm" trên thanh điều hướng, và 6 hàm client cho
`/api/products/*`. `CollectionKind` có thêm `'product'` (nhãn "Sản phẩm"), `MediaKind` có thêm
`'product_cover'`. Viết test trước cho route và thanh điều hướng (đỏ), rồi mới viết code.

Lệch so với plan, có lý do:

- **Thêm file `src/products/format.ts`**: định dạng tiền và số (dấu chấm hàng nghìn, không phụ thuộc ICU),
  nhãn trạng thái, `errorText` và `matchBody`. `matchBody` dựng body cho `POST /api/products/matches`: bỏ
  trường null vì schema không nhận null, bỏ link không phải https, và trả null khi thiếu ảnh hoặc tên.
- **Kiểu `Route` chuyển sang `AppShell.tsx`**: `navEntries` nhận route, không nhận `awemeId`. Nhờ vậy mục
  "Sản phẩm" được đánh dấu đúng trang, và App không phải import vòng.
- **Trang duyệt không dùng `usePolling`**: hook đó không dừng được. Trang tự đặt `setTimeout` 3 giây khi
  `pending`/`running`, dừng khi `done`/`failed`, dừng khi gặp 404, và thử lại khi gặp lỗi khác.
- **Tải lại một lần trước khi ảnh bìa hết hạn**: khi `done`, trang tải lại 1 phút trước `cover_expires_at`
  sớm nhất. Link ký chỉ sống 10–20 phút, và ảnh tải dần khi cuộn xuống. Nếu link đã hết hạn, ô ảnh hiện như
  "không có ảnh bìa".
- **Ô ứng viên** hiện bậc chữ ("Khớp mẫu", "Chỉ khớp hãng", "Không khớp chữ"), các token khớp, điểm,
  `image_score` ("ảnh bìa lỗi" khi null), độ dài, like, tác giả và từ khoá đã tìm. Đầu trang hiện từ khoá,
  token mẫu, token hãng, cách cắt ảnh, và một câu nhắc: điểm cao chưa chắc là đúng sản phẩm.
- **Duyệt tối đa 50 video một lần**, đúng giới hạn `MAX_APPROVE` của server. Video đã duyệt có ô tick bị khoá
  và link "Đã duyệt" sang trang chi tiết.
- **Trạng thái lần ghép gần nhất của mỗi dòng** lấy từ `GET /api/products/matches?limit=100`, một lần gọi
  cho cả bảng. Sản phẩm có lần ghép cũ hơn 100 yêu cầu gần nhất sẽ không hiện trạng thái.

Kiểm chứng:

- `pnpm --filter @reup-flow/web test`: 19 file, 222 test xanh (trước phase là 190). `lint` sạch. `build`
  (`tsc --noEmit` và `vite build`) xanh.
- Kiểm thử đột biến: 19 đột biến, gồm điều kiện dừng hỏi lại, danh sách id gửi duyệt, dừng khi 404, khoá ô đã
  duyệt, "chưa đủ dữ liệu", lần ghép mới nhất, regex uuid, lọc link https, `shop_id`, tiền tố cover, cờ
  `cancelled`, `clearTimeout`, xoá bảng khi lỗi, lịch tải lại ảnh bìa, giới hạn 50, chỗ hiện lỗi. 18 đột biến
  làm test đỏ (ban đầu có 1 đột biến sống sót, đã thêm test). Đột biến còn lại (`price_min` undefined) tương
  đương với code gốc: `queryString` vốn đã bỏ giá trị undefined.
- **Chưa chạy trên trình duyệt**: không có downloader nào chạy ở `:3300`, và migration `261126-product-matches`
  chưa áp vào `public`. Không bật dev server. Chạy luồng với một ngách thật để dành cho phase 6.

Code review độc lập (subagent code-reviewer): không có lỗi critical hay high, và contract khớp server. Đã sửa:

- Ảnh bìa hết hạn khi trang duyệt còn mở (lịch tải lại nói ở trên).
- Test "lỗi thay vì bảng rỗng" không bao giờ đỏ: lần tìm đầu đã lỗi sẵn. Giờ test tìm thành công trước, rồi
  mới cho lỗi.
- Chưa có test cho việc rời trang và cho câu trả lời chậm đến sau lần tải lại sau duyệt. Đã thêm cả hai.
- Lỗi của nút "Tìm video Douyin" ở thẻ tra cứu lại hiện ở khối gợi ý. Giờ hiện ngay trên thẻ.
- Nút không làm gì khi thiếu tên sản phẩm. Giờ nút bị khoá và có lý do hiện ra.
- Không chặn số video tick vượt 50.
- Ô giá có `step=1000`, nên trình duyệt từ chối giá lẻ.
- Nhãn hệ số growth chưa chính xác.
- Ô lỗi rỗng khi `error` là null.
- `aria-live` cho dòng trạng thái, `aria-describedby` thay cho `title` trên nút bị khoá, và `aria-controls`.

Không sửa, ghi lại:

- addlivetag trả 401 thì trang hiện "HTTP 502: addlivetag: …". Lời của addlivetag vẫn giữ nguyên, nhưng mã
  trạng thái do downloader đổi (`addLiveTagHttpError`). 429 và 503 giữ nguyên mã.
- Lỗi khác 404 được thử lại mỗi 3 giây, kể cả khi tab đang ẩn.
