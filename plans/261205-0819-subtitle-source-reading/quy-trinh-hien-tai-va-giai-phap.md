# Quy trình dịch lồng hiện tại, vấn đề, chi phí và giải pháp

Ngày 5/12/2026. Bản giải pháp chi tiết nằm ở [plan.md](plan.md).

## 1. Quy trình hiện tại (mỗi video)

| # | Bước | Làm gì | Được gì |
|---|---|---|---|
| 1 | Tải và tách tiếng | Tải video Douyin, tách giọng nói khỏi nhạc nền | Có giọng riêng để nghe; giữ được nhạc gốc khi trộn lại |
| 2 | Nghe ra chữ (STT) | Máy nghe giọng nói, ra câu tiếng Trung kèm giây bắt đầu và kết thúc | Biết ai nói lúc nào |
| 3 | Dò vị trí phụ đề | AI xem khoảng 3% số khung để tìm dải phụ đề cháy trên hình | Biết chỗ phụ đề để đọc và để che khi ghép phụ đề Việt |
| 4 | Đọc cả dải phụ đề | AI đọc dải phụ đề mỗi 0,5 giây cho cả video, rồi thay câu máy nghe bằng chữ trên hình | Sửa được chỗ máy nghe sai |
| 5 | Dò bài hát, đọc lời hát | Tìm đoạn đang hát; AI đọc lời hát trên hình | Bài hát chỉ phụ đề, không lồng tiếng |
| 6 | Đọc lại cho bộ dịch | AI đọc lại các khung quanh từng câu, đưa cho bộ dịch đối chiếu | Bộ dịch có thêm bằng chứng từ hình |
| 7 | Dịch | AI dịch sang tiếng Việt theo số âm tiết vừa khung giờ, xưng hô theo nhân vật; câu hỏng thì sửa một lần | Lời thoại tiếng Việt |
| 8 | Chỉnh lời lồng | AI rút gọn hoặc chỉnh câu cho vừa thời gian | Lời đọc không bị dồn |
| 9 | Đọc lồng tiếng | ZeroTTS giọng ngọc huyền đọc từng câu (không đọc chữ "giết"); trộn với nhạc gốc ở mức gốc | File tiếng lồng |
| 10 | AI duyệt | AI xem bản lồng, ghi lưu ý cần người xem | Danh sách chỗ cần kiểm |
| 11 | Người duyệt | Bạn xem trong Studio hoặc dashboard, sửa, duyệt | Bản chốt |
| 12 | Xuất video | Máy render Windows ghép video cuối | MP4 và SRT |

## 2. Những vấn đề đã gặp

| Vấn đề | Ví dụ thật | Tình trạng |
|---|---|---|
| Máy nghe sai: tên người, tiếng địa phương, tiếng nước ngoài, lúc la hét, lúc hát (máy bịa ra chữ) | 晓彤 nghe thành 小童; 白总 thành 来走; 小娃儿 thành 小婉; lúc hát nghe ra "中文字幕志愿者…" | Đã có bước 4. Nghe lại lần hai cũng không cứu được |
| Đọc sót phụ đề vì phụ đề hiện trễ 0,2–0,3 giây so với tiếng | 可以, 有鸡, 好吧, 这么认真 | Đã sửa (commit `44a52e3`), chưa đưa lên máy chạy |
| Đọc nhầm chữ không phải lời thoại | Nova tập 8 dịch thẻ tên thành "Cậu còn nợ tôi đấy, Long"; Nhu Nhu tập 1 cả tập thành một câu thông báo; thẻ tên 原创音乐人 莫飞, cảnh báo 易受惊人群请谨慎观看, hashtag | Đã sửa phần dòng thông báo cuối video; thẻ tên và hashtag chưa sửa xong |
| Gộp lời hai người thành một câu | "嗯嗯" của người chen ngang nằm chung câu dài | Đã viết phần tách, chưa commit |
| Lồng tiếng đè lên bài hát; nhạc lúc to lúc nhỏ | Nova, "bai nhac 1-1" | Đã sửa bằng quy tắc hát và mức nhạc gốc (video cũ vẫn giữ bản cũ) |
| Chữ "giết" bị nền tảng phạt | Nova EP 1–15 | Đã sửa: lồng tiếng không đọc chữ này |
| **Sửa tới lui** | Nhiều phiên cùng sửa một file; container chạy code chưa commit; cách làm đổi nhiều lần (ưu tiên chữ hình → ưu tiên tiếng → tạm dừng khi lệch → phụ đề luôn đúng) | Cần một bản giải pháp duy nhất và một người làm |

## 3. Chi phí

Chỉ tính tiền OpenRouter (AI đọc hình, dịch, duyệt). Nghe ra chữ (bước 2) và render (bước 12) không nằm trong số này. ZeroTTS (bước 9) chạy trên máy nhà.

**Nhu Nhu tập 1–41 (ngày 4/12):**

| Phần | Tiền | Tỉ lệ |
|---|---|---|
| Đọc cả dải phụ đề (bước 4) | 0,272 USD | 57% |
| Đọc lại cho bộ dịch (bước 6) | 0,091 USD | 19% |
| Dò vị trí phụ đề (bước 3) | 0,077 USD | 16% |
| Dịch + sửa câu hỏng (bước 7) | 0,022 USD | 5% |
| Chỉnh lời lồng (bước 8) | 0,008 USD | 2% |
| AI duyệt + phân loại video (bước 10) | 0,008 USD | 1% |
| **Cộng** | **0,478 USD** | Khoảng 0,011 USD mỗi tập |

- **Từ trước tới nay:** ba bước đọc hình (3, 4, 6) chiếm 82,65% tổng tiền đã ghi nhận (11,47 / 13,87 USD).
- **Vì sao đắt:** đo trên 5 tập Nhu Nhu, trong 757 khung gửi AI đọc thì 48% không có chữ và 34% lặp y hệt khung trước. Chỉ 18% có chữ mới. Cùng một chữ còn được đọc lại lần nữa ở bước 6.

## 4. Giải pháp

**Nguyên tắc dịch** (bạn đã duyệt ngày 3/12, mình kiểm trên 122 chỗ lệch thật):
1. Phụ đề thoại luôn là câu gốc để dịch; câu máy nghe chỉ dùng để biết giây.
2. Chỉ lấy chữ ở chỗ phụ đề thoại; bỏ thẻ tên, cảnh báo, hashtag, màn hình điện thoại, dòng dịch phụ.
3. Một câu nghe chứa nhiều dòng phụ đề thì tách ra.
4. Có tiếng mà không có phụ đề: hét, cười, tiếng nói xung quanh thì bỏ; bài hát thì chỉ phụ đề.

**Cách làm rẻ:** gộp ba bước đọc hình (3, 4, 6) thành **một bước "Đọc phụ đề gốc"**, chạy trên máy:
- Lấy 2 khung mỗi giây. Khung không đổi chữ thì bỏ qua (miễn phí).
- Phần mềm đọc chữ Trung chạy trên máy (miễn phí) đọc từng khung, trả về chữ kèm **vị trí** từng dòng.
- Hàng phụ đề thoại là hàng có chữ ở nhiều khung nhất. Chữ ở chỗ khác bị loại theo vị trí, nên quy tắc 2 được làm chắc chắn.
- AI chỉ đọc những khung máy đọc không chắc.
- Bộ dịch dùng luôn chữ này, không đọc lại.

**Ước tính** (giai đoạn 0 sẽ đo thật): tiền đọc hình cho 41 tập Nhu Nhu giảm từ 0,44 USD xuống dưới 0,05 USD, tức thấp hơn phần dịch lồng (0,03 USD) hoặc ngang mức đó.

**Cách làm để không sửa tới lui:**
1. **Giai đoạn 0:** đo trên bộ kiểm tra đã biết đáp án (6 câu từng sót, 10 chỗ lệch đã kiểm, 5 tập Nhu Nhu, 1 tập 回声计划, 1 tập 许爱丽). Có tiêu chí đạt rõ ràng. Không đạt thì dùng phương án dự phòng: AI vẫn đọc, nhưng chỉ đọc khung có chữ mới (ước tính tiết kiệm 70%).
2. **Giai đoạn 1:** viết bước mới, test bằng chính các trường hợp thật.
3. **Giai đoạn 2:** chạy song song trên 5–10 video. Cách cũ vẫn chạy thật, cách mới chỉ ghi kết quả để so.
4. **Giai đoạn 3:** chuyển hẳn, có cờ bật/tắt để quay lại được.
5. **Giai đoạn 4:** dọn code cũ, cập nhật tài liệu.

Mỗi giai đoạn đều dừng lại cho bạn xem trước khi sang bước sau. Chỉ một phiên làm phần này.

## 5. Cần bạn quyết

1. Câu có tiếng mà không có phụ đề, không phải bài hát: bỏ hẳn (không phụ đề, không lồng) nhưng liệt kê trong ghi chú duyệt để bạn thấy. Đồng ý không?
2. Video hoàn toàn không có phụ đề cháy: vẫn dịch theo câu nghe được như cũ?
3. Bước đọc lời bài hát để nguyên lần này, gộp vào sau. Đồng ý không?
4. Duyệt giải pháp này để bắt đầu giai đoạn 0?
