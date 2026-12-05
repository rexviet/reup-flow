# Brainstorm: Collection (bộ phim / kênh) với setting riêng

Status: accepted contract, chờ lập plan.

## Kết quả cần đạt

Có thực thể `collection` (một bộ phim hoặc một kênh). Mỗi video thuộc đúng một collection. Dashboard
lọc và nhóm video theo collection. Mỗi collection có setting riêng:

- độ lệch âm lượng nhạc nền (dB, cộng vào mức tự cân hiện tại);
- màu sub: màu chữ, màu và độ mờ của hộp nền;
- glossary riêng;
- thư mục lưu trên Mac.

Bấm "Lưu vào thư mục" (từng video hoặc hàng loạt) thì worker trên Mac tải bản cuối và SRT từ MinIO
về thư mục của collection.

## Hiện trạng (bằng chứng)

- `profiles` là kênh Douyin nguồn; `videos.sec_user_id` gắn video với kênh
  (`services/downloader/src/db/schema.ts`).
- Glossary đã tách theo kênh: `localization.glossary (channel_id, term_zh)`, trong đó
  `channel_id = sec_user_id` (`starter/outbox_starter.py:305`, `activities/glossary.py`).
- Màu hộp nền là env chung: `COVER_COLOR`, `COVER_OPACITY` (`localization/config.py:153`). Hai
  giá trị này nằm trong edit-spec nên ảnh hưởng hash render. Màu chữ chưa có trong contract.
- Mức nhạc nền tự tính theo `VOICE_UNDER_MUSIC_DB = -0.5`, giới hạn bởi `MAX_MUSIC_GAIN_DB`
  (`activities/assemble_audio.py:53`).
- Tải file hiện là link `?download=1` (`services/web/src/dashboard/VideoDetail.tsx:222`). Trình duyệt
  không ghi được vào đường dẫn tùy ý, còn `nest` chạy trong Docker. Mẫu "dashboard ghi yêu cầu,
  worker trên host xử lý" đã có sẵn ở `studio_open_requests`.

## Ràng buộc

- Setting được chụp vào input của workflow lúc dispatch: replay ra cùng kết quả, mỗi generation giữ
  setting của nó. Đổi setting chỉ áp cho lượt chạy hoặc render sau.
- Field collection không đặt thì lấy env hiện tại. Video chưa thuộc collection nào thì chạy như cũ.
- `videos` không được có `job_id` (F7). Thêm `videos.collection_id` là hợp lệ vì đây là thuộc tính
  của video.
- Migration có file down; backup DB trước khi áp.
- Đường dẫn lưu là đường dẫn trên Mac. Chỉ `reup-review-worker` (vai trò studio, chạy trên Mac) ghi
  file. Đường dẫn phải là tuyệt đối, worker không tự tạo thư mục gốc không tồn tại, và tên file không
  được thoát ra ngoài thư mục (chặn `..`).

## Ngoài phạm vi

- Tự động chép sau khi render (đã chọn chỉ chép khi bấm nút).
- Thư mục lưu trên PC Windows hoặc mỗi máy một đường dẫn.
- Đăng bài theo collection, phân quyền theo collection, đồng bộ hai chiều thư mục với MinIO.

## Quyết định đã chốt

| Vấn đề | Lựa chọn |
|---|---|
| Gắn video vào collection | Tự nhận theo thứ tự: (1) collection chọn tay trong form tải, (2) collection của 合集 nếu video có `mix_info`, (3) collection mặc định của kênh. Video đổi collection được riêng lẻ |
| Tự tạo collection | Gặp `mix_id` hoặc kênh chưa có collection thì tự tạo, tên lấy từ `mix_name` hoặc nickname, setting để trống (dùng env). Khóa duy nhất `(kind, external_id)` với `kind` thuộc `channel`, `mix`, `manual`, nên chạy lại không tạo trùng |
| Máy lưu | Mac |
| Thời điểm lưu | Chỉ khi bấm nút (từng video hoặc hàng loạt) |
| Nhạc nền | Độ lệch dB cộng vào mức tự cân, vẫn chịu `MAX_MUSIC_GAIN_DB` |
| Glossary | Đổi khóa phạm vi từ kênh sang collection; backfill dòng cũ về collection mặc định của kênh |
| Dữ liệu cũ | Mỗi kênh hiện có thành một collection mặc định; video cũ gắn theo kênh |

## Trade-offs

- **Lưu bằng worker trên host theo yêu cầu (đã chọn):** dựa vào giả định worker trên Mac đang chạy.
  Hỏng đầu tiên khi worker tắt: yêu cầu treo ở `pending`, nên dashboard phải hiện trạng thái và lỗi.
- **Tự chép sau render (không chọn):** dựa vào giả định muốn mọi bản cuối đều nằm trên máy. Hỏng
  đầu tiên khi worker tắt lúc render xong, cần quét bù.
- **File System Access API (loại):** setting là handle do trình duyệt cấp, không lưu được dạng
  đường dẫn; đổi trình duyệt là mất.

Cách tốt hơn: không có. Hướng đề xuất chính là hướng được yêu cầu: glossary đã tách theo kênh, nên
collection chỉ là đổi khóa phạm vi; mẫu yêu cầu cho worker trên host đã có ở `studio_open_requests`.

## Tiêu chí nghiệm thu

1. Tạo, sửa, xem danh sách collection trên dashboard; lọc video theo collection.
2. Gắn video vào collection qua form tải; đổi collection của một video. Không chọn tay thì video
   trong 合集 vào collection của 合集 đó, video ngoài 合集 vào collection mặc định của kênh; áp cho cả
   job tải kênh lẫn video lẻ, và chạy lại job không tạo collection trùng.
3. Hai video ở hai collection có màu sub khác nhau thì bản render khác màu tương ứng; độ lệch nhạc
   nền khác nhau thì mức nhạc đo được lệch đúng theo dB đã đặt.
4. Glossary của collection A không xuất hiện khi Localizer chạy video của collection B.
5. Bấm "Lưu vào thư mục" thì bản cuối và SRT nằm đúng trong thư mục của collection trên Mac; dashboard
   hiện trạng thái `pending`, `done`, `failed` kèm lỗi.
6. Sau migration, mỗi kênh cũ có collection mặc định, glossary cũ vẫn dùng được, và video cũ render
   lại ra cùng hash khi setting trùng giá trị env.
7. Có một lượt chạy thật end-to-end một video qua collection có setting khác mặc định.

## Rủi ro còn mở

- Đã xác nhận ngày 2026-11-14 bằng gọi API web Douyin trong Chrome đã đăng nhập (kênh `IM-薛珍珠`,
  video `7689288513854595771`): cả `aweme/detail` (đường `fetch_one_video`) lẫn `aweme/post` (đường
  enumerate) đều mang `mix_info` trên từng item, gồm `mix_id`, `mix_name` và
  `statis.current_episode` / `updated_to_episode`. Trang đầu của kênh có 11 video: 10 video thuộc 合集
  `成名的代价` (`mix_id 7695338683825653823`, tập 1 đến 10) và 1 video không có `mix_info`. Vì vậy cả
  hai nhánh của quy tắc (vào 合集, rơi về kênh) đều có dữ liệu thật để test.
- `parser.client.ts` chuyển nguyên item của Douyin, nên `aweme.mapper.ts` đọc được `mix_info` ngay
  từ trang enumerate: không cần thêm request, không ảnh hưởng ngân sách rate-limit (F1, F2).
- Chưa thử qua parser của repo (Redis local không có cookie). Plan nên lưu fixture thật qua parser
  khi stack chạy, cắt bớt các trường lớn, và giữ `mix_info` thiếu ở một item để test nhánh rơi về kênh.
- Số tập (`current_episode`) có sẵn; có thể dùng để sắp xếp video trong collection phim.
- Kênh reup đăng phim không gom vào 合集 thì video chỉ vào collection của kênh; người dùng chuyển tay.

- Màu chữ phụ đề cần thêm field vào `contracts/edit-spec.schema.json` và review project. Spec cũ thiếu
  field phải giữ hash cũ (giống cách `cover.only_with_captions` đã làm).
- Glossary đang do Localizer tự ghi. Đổi khóa phải giữ nguyên giới hạn ghi theo từng lượt chạy.
