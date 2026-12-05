# Spike: video Douyin → nhận diện sản phẩm → link Shopee VN

Ngày 2026-11-27. Spike chỉ đọc, chưa commit. Script: `scripts/spike-douyin-detail.py`,
`scripts/spike-reverse-shopee.py`. Dữ liệu (gitignored): `data/spikes/reverse-shopee/`.
Luật xếp hạng và luật chấm "đúng" được ghi vào `preregistration.md` trước khi tìm kiếm.

## Kết luận ngắn

- **Theo luật đã đăng ký trước: đạt sát nút, 6/10 có item đúng trong top 5.** Con số này phụ thuộc
  18 listing JisuLife thêm sau (`post_hoc`). Nếu chỉ tính danh sách chấm cố định từ đầu thì 4/10,
  không đạt.
- Cả 4 video trượt đều trượt ở **khâu tìm kiếm**: item đúng không có trong tập ứng viên. Khi item đúng
  có trong tập, SigLIP đưa nó vào top 5 cả 6/6 lần (top 1: 4/6).
- Bản thử thêm sau khi xem kết quả (không phải cổng): bảo LLM viết từ khoá ngắn 2–4 từ, đúng chữ
  người bán VN hay dùng. Recall tăng từ 6/10 lên 9/10 và top 5 của SigLIP lên 7/10. Riêng xếp theo thứ
  tự addlivetag trả về (bán chạy 30 ngày) thì đạt 9/10 top 5. Đây là kết quả hậu kiểm trên đúng 10
  video này, còn phải đo lại trên tập mới.
- API detail của Douyin (web) **không trả neo sản phẩm** cho cả 12 video đã gọi.
- Chi phí khoảng **0,0004 USD LLM + 3 lần gọi addlivetag mỗi video**. Thời gian khoảng 10–40 giây
  mỗi video, phần lớn là tải video và các lần `market.php` bị nới thành `any_word`.

**Khuyến nghị: làm tiếp nhưng đổi cách**. Dùng từ khoá ngắn, bỏ kết quả `any_word`, rồi kết hợp tín
hiệu chữ (thương hiệu/mẫu khớp tiêu đề, thứ hạng addlivetag) với SigLIP. Kết quả luôn đưa người duyệt
chọn, không tự gắn link. Trước khi viết plan, đo lại trên 10–15 video mới thuộc sản phẩm khác.

## Q1. API detail của Douyin có neo sản phẩm không?

Gọi `aweme/v1/web/aweme/detail/` (`DouyinAPI.get_work_info`, Douyin_Spider d151f9c) cho 12 video (10
video thử + 2 ứng viên BFM), mỗi lần cách nhau 5 giây. Không lần nào bị chặn, mất 0,4–1,5 giây mỗi lần.
JSON thô ở `detail/`.

| Trường | Kết quả ở cả 12 video |
|---|---|
| `anchors`, `promotions`, `commerce_config_data` | có trường, **rỗng** |
| `anchor_info`, `commerce_info`, `item_link`, `shop_product_url` | không có trường |
| `select_anchor_expanded_content` | `0` |
| `entertainment_product_info` | chỉ có `market_info.limit_free.in_free=false` (thông tin phim/kịch, không phải hàng) |
| `visual_search_info.is_high_accuracy_ecom` / `is_high_recall_ecom` | `true`: Douyin tự đánh dấu video là "hàng hoá" cho tính năng tìm bằng ảnh của nó, nhưng không kèm id hàng |
| `product_genre_info.product_genre_type` | `2` (thể loại nội dung, không phải hàng) |
| `video_tag` | nhãn ngành, vd `居家/家具家电/猎奇好物`, `亲子/母婴/孕产好物` |
| `recommend_chapter_info.chapter_abstract` | 3/12 video có tóm tắt nội dung do Douyin tạo, vd "得力桌面吸尘器可轻松清洁…" (video Deli #12 có mô tả không ghi hãng, nhưng tóm tắt thì có). **Có ích cho nhận diện.** |

Kể cả video của tài khoản cửa hàng (`得力易拾光专卖店`, `enterprise_verify_reason=店铺账号`) cũng
không có neo. Bản web không trả giỏ hàng. Muốn có thì phải dùng API app, mà repo chưa có. Không đi tiếp
theo hướng neo.

## Bộ thử và danh sách item "đúng"

10 video, dùng lại nhãn đã có: Deli #2, #7, #12 (phase 1, summary 222205); JisuLife #2, #3 (222216);
Xiaomi #3, #6, #8 (222228); BFM-045KN gồm video đã duyệt `7650382380574637154` và ứng viên hạng 3
`7585988820898794798`. Ứng viên hạng 3 được chọn sau khi xem khung hình: cùng máy trắng viền xanh như
ảnh chính (`ref/bfm-sheet.jpg`).

Danh sách đúng (`accepted.json`) được chốt bằng truy vấn "oracle" có tên mẫu (`oracle.txt`):

| Sản phẩm | Số item chấp nhận | Luật |
|---|---|---|
| Deli | 16 | Máy hút bụi để bàn Deli thân tròn dẹt, nắp in hình, cùng thân với ảnh chính, chọn bằng mắt trên `ref/oracle-deli.jpg`. Loại: dáng trứng/vòm cao, dáng vuông, cầm tay ô tô, Nusign NS198 (trụ trơn hồng/trắng/xanh). Chấm theo **dòng sản phẩm**, vì Deli có nhiều mẫu rất giống nhau. |
| JisuLife | 30 + 18 `post_hoc` | Tiêu đề ghi Life 7 / Fan 7 (kể cả listing nhiều mẫu có Life 7). Bỏ chân đế in 3D. 18 listing `post_hoc` ghi "Life7" viết liền, không xuất hiện trong truy vấn oracle "life 7" nên được thêm theo đúng luật tên sau khi pipeline tìm ra chúng. |
| Xiaomi | 1 | `54859376011`, listing duy nhất có tên "Night Light 3". MJYD04YL, Bedside Lamp 2 là mẫu khác. |
| BFM-045KN | 41 | Tiêu đề ghi BFM-045KN, hoặc "BEAR 0.35L" xay + nấu (listing chính hãng Bear VN). Bỏ combo. |

## Kết quả từng video (luật đăng ký trước)

Model LLM: `openai/gpt-6-luna` (LOCALIZER_MODEL, có nhận ảnh). Đầu vào gồm mô tả, tóm tắt chương,
ảnh bìa và 3 khung hình ở 25/50/75%. Tập ứng viên: `market.php` cho 3 từ khoá, `sort=sold_30d`,
`limit=40`, gộp và bỏ trùng. Hạng = hạng của item đúng tốt nhất. "—" = item đúng không có trong tập.

| Video | Sản phẩm | Neo | LLM: hãng / mẫu / loại | Từ khoá | Tập | Hạng SigLIP | Hạng (chỉ danh sách cố định) | Thứ tự addlivetag | Cắt OWLv2 |
|---|---|---|---|---|---|---|---|---|---|
| 7565709737427143946 | Deli | không | Deli / – / máy hút bụi mini để bàn | Deli máy hút bụi để bàn mini; Deli máy hút bụi mini; máy hút bụi để bàn mini hình tròn | 85 | **1** | 1 | 2 | 2 |
| 7649670883263318271 | Deli | không | Deli / – / máy hút bụi mini để bàn | …; máy hút bụi để bàn mini hình thú cầm tay | 85 | **2** | 2 | 2 | 1 |
| 7627336413851208969 | Deli (mô tả không ghi hãng) | không | Deli / – / máy hút bụi mini để bàn | Deli máy hút bụi mini để bàn; Deli máy hút bụi để bàn; … | 66 | **1** | 1 | 1 | 1 |
| 7626955202666450212 | JisuLife | không | JISULIFE / Life7 / quạt cầm tay gấp gọn | JISULIFE quạt cầm tay Life7; JISULIFE quạt cầm tay; quạt mini gấp gọn pin lâu gió mạnh | 98 | **1** | 15 | 1 | 1 |
| 7637834102545588859 | JisuLife | không | JISULIFE / Life7 / quạt cầm tay mini | …; quạt cầm tay mini Life7 màu trắng | 98 | **1** | 14 | 1 | 1 |
| 7513405036181998886 | Xiaomi | không | Xiaomi / Night Light 3 / đèn ngủ cảm biến chuyển động | Xiaomi đèn ngủ cảm biến chuyển động Night Light 3; … | 62 | — | — | — | — |
| 7438879127806938406 | Xiaomi | không | Xiaomi / Night Light 3 / đèn ngủ cảm biến chuyển động | Xiaomi đèn ngủ cảm biến Night Light 3; … | 71 | — | — | — | — |
| 7398413428655688995 | Xiaomi | không | Xiaomi / Night Light 3 / đèn ngủ cảm biến | Xiaomi đèn ngủ cảm biến Night Light 3; … | 70 | — | — | — | — |
| 7650382380574637154 | BFM-045KN | không | Bear / – / máy xay nấu ăn dặm cho bé | Bear máy xay ăn dặm cho bé; Bear máy chế biến thức ăn dặm đa năng; … | 101 | **2** | 2 | 4 | 1 |
| 7585988820898794798 | BFM-045KN | không | Bear / – / máy chế biến thức ăn dặm đa năng | Bear máy chế biến thức ăn dặm cho bé; Bear máy làm thức ăn dặm đa năng; … | 75 | — | — | — | — |

| Cách xếp | Recall (có trong tập) | Top 1 | Top 5 |
|---|---|---|---|
| **SigLIP (cổng)** | 6/10 | 4/10 | **6/10** |
| SigLIP, chỉ danh sách cố định | 6/10 | 2/10 | 4/10 |
| Thứ tự addlivetag | 6/10 | 3/10 | 6/10 |
| SigLIP trên vùng cắt OWLv2 | 6/10 | 5/10 | 6/10 |

**Cổng (≥ 6/10 top 5): đạt sát nút theo luật đã ghi, không đạt nếu bỏ phần `post_hoc`.**

Nhận diện bằng LLM đúng hãng 10/10. Mẫu đúng khi mô tả có tên mẫu (JisuLife Life7, Xiaomi Night Light
3: 5/5). Khi không thấy mẫu thì trả `null` (Deli, Bear), không bịa. Video Deli #12 có mô tả không ghi
hãng nhưng vẫn ra "Deli", nhờ tóm tắt chương và logo trên máy.

## Q3. `market.php` có tìm trên toàn bộ Shopee VN không?

Không. Response nào cũng có `scopeNote: "Crawled data only, not the whole Shopee marketplace"`. Khi
truy vấn bị nới thành `any_word`, tổng số lên tới khoảng 11,2 triệu item, đó là cỡ kho crawl của
addlivetag (Shopee VN lớn hơn nhiều). Cả 4 item tham chiếu đều tìm được bằng từ khoá oracle, nhưng
điều này **bị lệch do cách chọn**: phase 1 chọn chúng từ chính `market.php`. Spike này chưa đo được
tỉ lệ sản phẩm Douyin bất kỳ có mặt trong kho crawl.

Cách khớp của `market.php` (theo `query.matchMode`) là điểm hỏng chính. Nó thử `phrase` trước, rồi
`all_words`, rồi `any_word`, và cứ thế nới ra mà không báo lỗi. Đến `any_word` thì kết quả là hàng
bán chạy bất kỳ: nước mắm, cây lau nhà, ốp điện thoại. Từ khoá dài hoặc có chữ không nằm trong tiêu
đề (`cảm biến chuyển động`, `Night Light 3` không có "đèn ngủ", `máy chế biến` thay cho `máy xay`)
đều rơi vào trường hợp này. 19/30 lần gọi của luật chính rơi vào `any_word`. Lần gọi `any_word` cũng
chậm: 3,7–13,9 giây, so với 0,2–0,5 giây khi khớp được.

## Q4. Xếp hạng

- Khi item đúng có trong tập, SigLIP xếp nó vào top 2 ở cả 6 video. Lỗi top 1 hay gặp: mẫu khác cùng
  hãng, vd Nusign NS198 của Deli (`49209906160`), Jisulife "mẫu mới 2025" (`40185199350`), combo Bear
  có kèm nồi.
- Cắt OWLv2 (truy vấn = loại sản phẩm tiếng Anh do LLM viết) tăng top 1 từ 4 lên 5, top 5 không đổi.
- Bản từ khoá ngắn tìm ra Xiaomi Night Light 3, nhưng SigLIP xếp nó hạng 66 và 37. Lý do: ảnh chính là
  banner tối nhiều chữ, còn video là livestream hoặc cận tay cầm, sản phẩm chỉ là cái đĩa trắng nhỏ
  (`ref/xiaomi-sheet.jpg`). Đây là lỗi giống phase 1. Thứ tự addlivetag (bán chạy 30 ngày trong
  `đèn ngủ Xiaomi`) lại đưa nó lên hạng 1.

## Bản thử thêm sau khi xem kết quả: từ khoá ngắn (không phải cổng)

Chỉ đổi lời dặn LLM: 3 từ khoá ngắn 2–4 từ, đúng chữ người bán hay dùng (`SPIKE_VARIANT=-short`, kết
quả ở `results-short.json`).

| Cách xếp | Recall | Top 1 | Top 5 |
|---|---|---|---|
| SigLIP | 9/10 | 5/10 | 7/10 |
| SigLIP, chỉ danh sách cố định | 9/10 | 3/10 | 6/10 |
| Thứ tự addlivetag | 9/10 | 2/10 | 9/10 |
| Cắt OWLv2 | 9/10 | 5/10 | 7/10 |

Video vẫn trượt là Xiaomi #3: LLM viết `đèn cảm biến Xiaomi`, nhưng tiêu đề listing là "Đèn ngủ Xiaomi
Night Light 3", không có "cảm biến". Từ khoá thứ hai `Xiaomi đèn ngủ 3` bị nới thành `any_word`. Bear
#2 được cứu vì LLM chuyển sang viết `máy xay ăn dặm Bear`.

## Chi phí và thời gian mỗi video

| Bước | Chi phí | Thời gian |
|---|---|---|
| Douyin detail | 1 request (cách 5 giây) | 0,4–1,5 giây |
| Tải video nhỏ nhất + 3 khung hình (ffmpeg) | ~1,5–4 MB | 0,6–29 giây (thường 1–5 giây) |
| LLM `gpt-6-luna` (4 ảnh, ~2.700 token vào, ~90 token ra) | **~0,0004 USD** (0,0039 USD cho 10 video) | 2,2–3,8 giây |
| addlivetag `market.php` ×3 | 3 lần trừ quota | 0,2–0,5 giây/lần khi khớp, 3,7–13,9 giây khi rơi vào `any_word` |
| Tải ảnh ứng viên + SigLIP (MPS) | 60–115 ảnh Shopee | ~2,5 giây/video khi ảnh đã cache (25 giây cho 10 video, gồm tải model) |

## Các kiểu hỏng chính

1. **Từ khoá không khớp chữ trong tiêu đề, addlivetag lặng lẽ nới thành `any_word`.** Đây là nguyên
   nhân của cả 4 lần trượt theo luật chính. Có thể sửa: từ khoá ngắn, bỏ mọi kết quả `any_word`.
2. **Kho crawl không phải toàn Shopee.** Sản phẩm Douyin không nằm trong kho thì không tìm ra được,
   và spike này chưa đo được tỉ lệ đó.
3. **Ảnh chính là banner, sản phẩm nhỏ hoặc trơn** (Xiaomi). SigLIP thua thứ tự bán chạy. Phải có
   tín hiệu chữ đi kèm.
4. **Mẫu khác cùng hãng** chiếm top 1. Ở Deli, ngay cả người chấm cũng phải chấm theo dòng sản phẩm.
   Cần người duyệt chọn trong top 5.
5. **Chấm "đúng" dễ sót** khi cùng mẫu có nhiều cách viết ("Life 7" và "Life7"). Bộ chấm và bộ tìm
   đều cần chuẩn hoá tên mẫu.

## Khuyến nghị: làm tiếp nhưng đổi cách

Plan cần có:

- **Đầu vào:** mô tả, `chapter_abstract`, ảnh bìa và 3 khung hình. Không dựa vào neo.
- **Nhận diện:** 1 lần gọi `LOCALIZER_MODEL` có ảnh. Prompt kiểu từ khoá ngắn, kèm chuẩn hoá tên
  mẫu (bỏ dấu cách, đổi kiểu viết hoa).
- **Tìm kiếm:** `market.php` cho từng từ khoá, **bỏ response có `matchMode=any_word`**. Có thể thêm
  một lượt dự phòng "loại sản phẩm + hãng".
- **Xếp hạng:** kết hợp ① thương hiệu/mẫu khớp tiêu đề, ② thứ hạng addlivetag, ③ SigLIP (có thể dùng
  vùng cắt OWLv2). Trọng số phải đăng ký trước, rồi đo trên tập mới.
- **Đầu ra:** top 5 cho người duyệt chọn. Không tự gắn link.
- **Cổng trước khi viết code:** 10–15 video mới, ít nhất 5 sản phẩm chưa dùng ở đây, và **không chọn
  sản phẩm từ `market.php`** (để đo được độ phủ thật của kho crawl). Đạt khi top 5 ≥ 60% và recall đo
  riêng.

## Câu hỏi còn mở

- Kho crawl của addlivetag phủ bao nhiêu % sản phẩm đang bán trên Douyin? Cần lấy sản phẩm từ nguồn
  khác `market.php` để đo.
- Có nên làm API app của Douyin để lấy giỏ hàng không? Hướng này tốn công và rủi ro bị chặn cao.
- Với Deli, người dùng muốn chấm "đúng" theo dòng sản phẩm hay theo đúng mẫu?
