# Đọc phụ đề gốc qua một lớp gọi AI thay được (OpenRouter / Muse / Codex)

Trạng thái: **chờ duyệt**. Chưa sửa code chạy thật.

## Mục tiêu

- Bước 2 (đọc cả dải phụ đề, `complete_transcript`) và bước 3 (đọc lại từng câu cho bộ dịch, `source_evidence`) gọi AI qua **một lớp chung**. Đổi nơi gọi bằng một biến cấu hình, không sửa code.
- Mặc định mới cho bước 2 và 3: **Muse** (muse2api), thay OpenRouter. Không làm cách lai với RapidOCR.
- Prompt, cách đọc JSON, bộ nhớ đệm và cách ghép câu giữ nguyên. Chỉ đổi nơi gửi ảnh đi.

Ngoài phạm vi:
- Bước 1 (dò vị trí phụ đề, `detect_subtitles`), bước đọc lời bài hát (`read_lyrics`) và các bước dịch, lồng tiếng vẫn gọi OpenRouter như cũ.
- Sau này muốn chuyển chúng sang lớp mới thì chỉ cần đổi cấu hình.

## Thiết kế

1. **Giao diện `VisionChat`** (`providers/vision_chat.py`):
   - Nhận một prompt và danh sách ảnh kèm thời điểm, trả về câu trả lời dạng chữ.
   - Có `model_id`, ví dụ `muse/muse-chat` hay `openrouter/<model>`. Giá trị này đi vào khóa bộ nhớ đệm, nên kết quả đọc của hai bên không lẫn nhau.
2. **Hai bản cài đặt làm ngay:**
   - `OpenRouterChat`: đúng cách gửi hiện tại (tắt suy luận, tối đa 2500 token).
   - `MuseChat`: gửi tới `/v1/chat/completions` của muse2api với `stream:false` và khóa `MUSE2API_API_KEY`.
     - Lỗi 401, 402 và 403 (cookie hỏng, hết credit) là lỗi dừng hẳn. Lỗi 429, 503 và 504 thì Temporal thử lại.
     - JSON bị cắt cụt (2,9% số lần gọi trong benchmark) đã được xử lý sẵn: phần đọc JSON hiện có báo lỗi tạm thời, nên Temporal gửi lại.
3. **Codex: chỉ chừa chỗ, chưa cài.**
   - Codex là chương trình `codex exec` chạy trên máy host, mà worker đọc phụ đề đang chạy trong Docker. Muốn gọi được thì cần một worker trên host hoặc một cổng HTTP bọc Codex.
   - Khi cần, chỉ việc thêm một lớp `CodexChat` vào cùng giao diện.
4. **`VisionOcr`** giữ nguyên prompt và phần đọc kết quả. `read_subtitles` gọi qua `VisionChat` được chọn.
5. **Cấu hình mới:**
   - `SUBTITLE_READER=openrouter|muse`, mặc định `muse`.
   - Cho Muse: `MUSE2API_BASE_URL`, `MUSE2API_API_KEY`, `MUSE2API_MODEL=muse-chat`.
   - Thiếu khóa Muse thì worker báo lỗi ngay khi khởi động, không đợi tới video đầu tiên.
6. **Chạy muse2api trong compose:**
   - Thêm service `muse2api` vào `docker-compose.yml`, chung mạng với `worker-agents`. Lấy cấu hình y như nhánh `short` nhưng không đặt profile.
   - Dùng volume `muse2api_data` đang chứa tài khoản bạn đã nạp.
   - Thay container tạm `muse2api-spike` bằng service này.
   - Kiểm tra URL hiện chỉ cho http với địa chỉ IP nằm trong danh sách cho phép, nên sẽ cho phép thêm tên service nội bộ `muse2api`.
   - `MUSE2API_API_KEY` và `MUSE2API_ADMIN_KEY` thêm vào `.env`. **Bạn tự thêm**, vì mình không đọc hay sửa `.env`.

## Giới hạn cần biết

- Mỗi tài khoản muse.ai chỉ đọc một lần gọi một lúc, khoảng 10 giây cho 8 khung. Tính ra một tập 1 phút mất khoảng 2–3 phút đọc phụ đề. Nhiều video chạy cùng lúc thì phải xếp hàng.
- Cookie hết hạn thì bước 2 và 3 dừng với lỗi rõ ràng, cho tới khi nạp lại cookie. muse2api tự gia hạn phiên mỗi 6 giờ.
- Bộ nhớ đệm hiện có đang theo model OpenRouter. Video đã đọc trước đây sẽ được đọc lại bằng Muse nếu chạy lại.

## Các bước

1. Thêm `VisionChat`, `OpenRouterChat` và `MuseChat`, kèm test giả lập cho từng loại lỗi và cho JSON bị cắt.
2. Cho `VisionOcr.read_subtitles` dùng `VisionChat`. Sửa `registry.py` và `config.py`.
3. Thêm service muse2api vào compose và cập nhật `.env.example`.
4. Chạy test của localization: `uv run zsh -c 'pytest …'`.
5. Build lại `worker-agents`, khởi động muse2api từ compose và dừng `muse2api-spike`. Chạy thử 1 tập Nhu Nhu đã duyệt, so chữ đọc được với kết quả cũ.

Hoàn tác: đặt `SUBTITLE_READER=openrouter` rồi khởi động lại worker.

## Tiêu chí xong

- Test đều qua.
- Tập chạy thử đọc toàn bộ phụ đề qua Muse, không có lần gọi OpenRouter nào ở bước 2 và 3.
- Chữ đọc được khớp với kết quả cũ ở mức tương đương benchmark (khoảng 94% trở lên), và mình kiểm các dòng lệch.
- Đổi `SUBTITLE_READER=openrouter` thì chạy lại y như trước.
