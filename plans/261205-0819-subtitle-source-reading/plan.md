# Giải pháp: đọc phụ đề gốc một lần, đúng quy tắc, chi phí tối thiểu

Trạng thái: **chờ duyệt**. Chưa sửa gì trên máy chạy thật.

## 1. Mục tiêu

Mỗi câu thoại tiếng Trung được dịch từ đúng nguồn, theo các quy tắc user đã duyệt ngày 3/12:

1. **Phụ đề thoại luôn là câu gốc.** Câu máy nghe được chỉ dùng để biết câu nói ở giây nào.
2. **Chỉ lấy chữ ở chỗ phụ đề thoại.** Thẻ tên, thẻ chức danh, cảnh báo, hashtag, màn hình điện thoại, thẻ thời gian/địa điểm ("几天后", "大理") và dòng dịch phụ (tiếng Anh dưới tiếng Trung) không dịch, không lồng.
3. **Một câu nghe được chứa nhiều dòng phụ đề thì tách ra.** Mỗi dòng là một câu riêng, đúng giây nó hiện.

Có tiếng mà không có phụ đề:
- Tiếng hét, hô, cười: không phụ đề, không lồng.
- Bài hát không có lời trên hình: chỉ phụ đề theo lời nghe được, không lồng.
- Tiếng nói xung quanh: không phụ đề, không lồng.
- Chỉ hỏi user khi không chắc đó là tiếng hét, bài hát hay tiếng nói xung quanh.

**Chi phí:** phần đọc chữ trên hình không được đắt hơn phần dịch và lồng tiếng.

## 2. Hiện trạng và vấn đề

Bốn bước gửi ảnh cho AI đọc, mỗi bước tự đọc lại từ đầu:

| Bước | Làm gì | Nhu Nhu 1–41 | Toàn bộ từ trước tới nay |
|---|---|---|---|
| Dò vị trí phụ đề (`detect_subtitles`) | AI tìm khung chữ trên ~3% số khung | 0,08 USD | 5,39 USD |
| Đọc cả dải mỗi 0,5 giây (`complete_transcript`) | AI đọc mọi khung, 8 khung một lần gửi | 0,27 USD | 2,27 USD |
| Đọc lại từng câu cho bộ dịch (`source_evidence`) | AI đọc lại các khung quanh mỗi câu | 0,09 USD | 3,81 USD |
| Đọc lời bài hát (`read_lyrics`) | AI đọc khung trong lúc hát | (ít) | (không tách riêng) |
| **Dịch, sửa, lồng lời** | | **0,03 USD** | |

- Ba bước đầu chiếm **82,65%** toàn bộ tiền OpenRouter đã tiêu (11,47 / 13,87 USD). Nguồn: `plans/261205-0758-openrouter-cost-audit/report.md`.
- Đo trên 5 tập Nhu Nhu: trong 757 khung đã gửi AI, **48% không có chữ** và **34% lặp y hệt khung trước**. Chỉ 18% có chữ mới.
- AI đọc cả thẻ tên, cảnh báo, hashtag vì nó chỉ thấy một dải ảnh, không biết vị trí từng dòng.
- Bộ dịch nhận cùng một chữ từ hai nguồn (đọc dải + đọc lại), nên dễ lẫn.

## 3. Giải pháp

Thay ba bước đọc hình bằng **một bước duy nhất "Đọc phụ đề gốc"**, chạy trên máy:

1. **Lấy khung:** 2 khung mỗi giây cho cả video (ffmpeg, miễn phí).
2. **Bỏ khung thừa:** máy so phần chữ sáng giữa hai khung liền nhau. Chữ không đổi thì không đọc lại.
3. **Đọc chữ ngay trên máy:** dùng phần mềm đọc chữ Trung miễn phí (RapidOCR, chạy được trong container hiện có). Kết quả gồm từng dòng chữ, **vị trí** của dòng đó và độ tin cậy.
4. **Tìm hàng phụ đề thoại từ chính kết quả đọc:** đó là hàng có chữ xuất hiện ở nhiều khung nhất, cùng độ cao, thường căn giữa. Bước này thay cho bước AI dò vị trí.
5. **Lọc theo quy tắc 2 bằng vị trí:** chỉ giữ dòng nằm ở hàng thoại. Dòng ở góc, ở chỗ khác hoặc dòng dịch phụ bên dưới bị loại.
6. **Ghép thành các dòng phụ đề có thời gian:** dòng giống nhau liên tiếp gộp làm một, có giây bắt đầu và giây kết thúc.
7. **AI chỉ đọc khung khó:** khung có chữ mới mà máy đọc không chắc, gửi theo lô.
8. **Ghép với câu nghe được (quy tắc 1 và 3):** giữ cách ghép hiện có và thêm phần tách câu đã viết (chưa commit).
9. **Bộ dịch dùng luôn các dòng này.** Bỏ bước đọc lại từng câu.

Có tiếng mà không có phụ đề, trong video có phụ đề:
- Câu được đánh dấu là hát: chỉ phụ đề, không lồng. Phần dò bài hát hiện có giữ nguyên.
- Câu còn lại (tiếng hét, cười, tiếng nói xung quanh): không phụ đề, không lồng.
- Những câu bị bỏ được liệt kê trong ghi chú duyệt để user nhìn thấy, không bỏ lặng lẽ.

Video hoàn toàn không có phụ đề cháy thì giữ cách cũ: dịch theo câu nghe được.

**Ngoài phạm vi lần này:** bước đọc lời bài hát (`read_lyrics`) giữ nguyên. Có thể gộp vào cùng nguồn đọc ở lần sau, khi bước mới đã chạy ổn.

## 4. Giai đoạn 0: đo trước khi đổi (cổng quyết định)

Chạy bước đọc mới trên bộ kiểm tra đã biết đáp án. Không tốn tiền AI.

| Bộ kiểm tra | Đáp án lấy từ |
|---|---|
| 6 câu từng bị sót (可以, 谢谢, 好吧…, 可以 晚上…, 有鸡, 这么认真) | Khung hình đã kiểm ngày 3/12 |
| 10 chỗ lệch đã kiểm (thẻ tên, cảnh báo, tên đồng âm, tiếng Hàn, tiếng địa phương, hét, hai người nói) | Khung hình và nghe lại ngày 3/12 |
| 5 tập Nhu Nhu | Kết quả AI đang có, user đã duyệt |
| 1 tập 回声计划 (có dòng tiếng Anh dưới) và 1 tập 许爱丽 (có thẻ tên, hashtag) | Khung hình |

Tiêu chí đạt (tất cả phải đúng):
- Đọc đúng cả 6 câu từng bị sót.
- Không có thẻ tên, cảnh báo, hashtag hay dòng tiếng Anh nào lọt vào lời thoại.
- Trên 5 tập Nhu Nhu, chữ đọc được khớp với kết quả AI hiện tại ít nhất 98% số dòng. Dòng nào lệch thì kiểm khung hình để biết bên nào đúng.
- Có số đo thật: thời gian chạy mỗi tập và số khung còn phải gửi AI.

Nếu không đạt: dùng phương án dự phòng. AI vẫn đọc chữ, nhưng chỉ đọc khung có chữ mới (bước 2) và bỏ bước đọc lại cho bộ dịch. Ước tính tiết kiệm khoảng 70%.

## 5. Các giai đoạn

| # | Việc | Xong khi |
|---|---|---|
| 0 | Đo trên bộ kiểm tra (mục 4) | User xem số đo và chọn bước đọc mới hoặc phương án dự phòng |
| 1 | Viết bước "Đọc phụ đề gốc", test bằng chính các trường hợp thật ở mục 4 | Test qua, các trường hợp thật cho đúng đáp án |
| 2 | Chạy song song trên 5–10 video: cách cũ vẫn chạy thật, cách mới chỉ ghi kết quả để so | User xem bảng so sánh và đồng ý chuyển |
| 3 | Chuyển hẳn: tắt dò vị trí bằng AI, đọc dải bằng AI và đọc lại cho bộ dịch; bộ dịch nhận dòng từ bước mới | Một video chạy trọn vẹn tới "chờ duyệt"; chi phí đọc chữ đo được thấp hơn phần dịch |
| 4 | Dọn code cũ không dùng, cập nhật tài liệu | Test toàn bộ qua (trừ các lỗi đã có từ trước) |

Mỗi giai đoạn dừng lại báo user trước khi sang giai đoạn sau. Không tự chạy lại hàng loạt video.

## 6. Chi phí và thời gian ước tính

Đây là ước tính, giai đoạn 0 sẽ đo thật.
- Đọc chữ trên hình cho Nhu Nhu 41 tập: từ 0,44 USD xuống dưới 0,05 USD.
- Máy chạy thêm khoảng dưới 1 phút cho mỗi video 2 phút (đọc chữ bằng CPU).

## 7. Rủi ro

| Rủi ro | Cách chặn |
|---|---|
| Máy đọc kém với chữ kiểu cách (viết tay, giãn chữ, lời hát) | Độ tin cậy thấp thì gửi AI đọc; lời hát vẫn do bước cũ đọc |
| Hàng phụ đề đổi chỗ giữa video (phụ đề đẩy lên khi có chữ khác ở đáy) | Cho phép nhiều hàng thoại nếu mỗi hàng xuất hiện đủ nhiều khung; có trường hợp thử ở giai đoạn 0 |
| Bỏ nhầm câu thật vì máy đọc sót phụ đề | Câu bị bỏ được liệt kê cho user xem; giai đoạn 2 so với cách cũ |
| Đổi nhiều thứ một lúc làm hỏng video đang chạy | Giai đoạn 2 chạy song song; chuyển hẳn chỉ ở giai đoạn 3, có cờ bật/tắt |

## 8. Việc dở đang có trong máy (chưa commit)

- Tách câu nhiều dòng phụ đề (`complete_transcript.py`): giữ lại, dùng ở bước 8.
- Dặn AI bỏ thẻ tên (`vision_ocr.py`): giữ cho khung khó gửi AI.
- Đổi tên phiên bản bộ nhớ đệm (`source_evidence.py`): bỏ, vì bước đó sẽ bị thay.
- Sửa lời dặn bộ dịch (`localizer_single.py`): thu gọn còn một ý "không tự thêm tên người"; phần còn lại không cần nữa khi bộ dịch chỉ nhận một nguồn.

## 9. Câu hỏi cần user quyết

1. Câu có tiếng mà không có phụ đề, không phải bài hát: bỏ hẳn (không phụ đề, không lồng) nhưng liệt kê trong ghi chú duyệt. Đồng ý không?
2. Video hoàn toàn không có phụ đề cháy: vẫn dịch theo câu nghe được như cũ?
3. Bước đọc lời bài hát để nguyên lần này, gộp sau. Đồng ý không?
