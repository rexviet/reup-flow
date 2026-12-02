# Lồng tiếng Nova: tổng kết đêm 01/12 và kế hoạch tiếp theo

Trạng thái: chờ bạn duyệt các mục ở phần 3 và 4.

## 1. Đã xong, đã kiểm tra lại

| Việc | Kết quả |
|---|---|
| Giọng lồng to ngang giọng gốc từng câu | Mặc định trong code (`assemble_audio.voice_gains`); 21 tập Nova đã trộn lại |
| Giọng lồng ngắt theo nhịp diễn viên | Mặc định trong code (`assemble_audio.fit_pauses`): kéo dài chỗ ngừng có sẵn, tối đa 0,4 s (1,5 s khi diễn viên ngắt đúng số đoạn), không bao giờ quá thời lượng câu; 21 tập Nova đã trộn lại |
| Nova 3: 1:18, 1:44, 1:46 (giữ tiếng hát), 2:28 (xoá câu bịa), 2:43–2:55 (xưng hô), 5:31 | Đúng, đã kiểm tra trên dữ liệu thật |
| Xoá câu bịa: Nova 13 0:35, Nova 16 10:52, Nova 22 16:07 | Đã xoá (làm trước khi bạn dặn sửa cùng — sáng nghe lại giúp) |
| Studio | Bản sao của mọi tập đã làm mới; tải lại trang (Cmd+Shift+R) |
| Test | Trộn tiếng 79/79, kiểm tra sau lồng tiếng 14/14 |

## 2. Chặn lỗi lặp lại (đã làm, chỉ ghi chú, không tự sửa)

Bước kiểm tra sau khi lồng tiếng (`review_worker/review_audit.py`) giờ báo thêm:
**hai câu liền nhau (cách < 1,5 s) cùng có một câu giống hệt** — dấu hiệu chỗ không có lời
(chữ trên màn hình, biển hiệu) bị điền bằng câu bên cạnh. Lỗi này hiện ở mục "Lưu ý khi duyệt"
của video mới, để bạn quyết. Trên bộ Nova hiện chỉ còn một chỗ: **Nova 22, 5:19–5:22**.

Đã thử thêm kiểm tra "câu hát đứng lẻ bị lồng giọng" nhưng bỏ: chỉ dựa vào máy nhận hát thì
báo 35 chỗ, phần lớn là lời thoại bạn đã xác nhận (Nova 3 0:08, 3:39, 5:31).

## 3. Cần bạn nghe giúp (mình chưa sửa gì)

Những câu đang được lồng giọng nhưng lời dịch đọc như lời bài hát:

| Tập | Mốc | Câu |
|---|---|---|
| Nova 4 | 1:07 | Bên kia núi có dòng sông, bên kia sông có cây, cây đang đợi ai? |
| Nova 4 | 2:29 | Tự mình tỏa sáng, ước mơ không phải đích đến… (cùng bài với Nova 3 1:46) |
| Nova 9 | 8:04, 8:13 | Đón gió sương muôn dặm… / Che chở một tấc xuân quang. |
| Nova 10 | 2:44, 2:50, 3:08 | Nếu không còn tìm kịch bản để diễn / Còn ai sẽ rơi lệ… / thì lại càng xa chính mình. |
| Nova 18 | 7:10, 7:16 | Các người đều muốn thấy tôi gục ngã… / Nhưng sao tôi phải đáp ứng… |
| Nova 22 | 5:19, 5:22, 5:57 | Nhắm mắt lại, đừng tỉnh giấc… / Chiếc gương thủy tinh… |

Bạn nói câu nào là hát, mình giữ tiếng gốc cho câu đó và ghi nhớ lý do.

## 4. Đề xuất tiếp theo (chờ duyệt)

1. **Nhận lời hát tốt hơn**: thêm tín hiệu thứ ba — lời dịch có vần/nhịp thơ, hoặc câu trùng
   lời một bài đã gặp ở tập khác (Nova 3 1:46 = Nova 4 2:29). Giảm báo nhầm trước khi bật lại
   kiểm tra câu hát đứng lẻ.
2. **Xưng hô theo giới tính người nói**: ghi giới tính từng nhân vật (từ giọng gốc), đưa vào
   bước dịch để chọn ông/bà/cô/anh đúng; câu nào không chắc thì ghi chú cho bạn.
3. **Không cho bước dịch điền câu vào chỗ không có lời**: khi một đoạn gốc chỉ có chữ trên màn
   hình (không có tiếng nói), bước dịch để trống thay vì mượn câu bên cạnh.
4. **Commit code** đêm nay (trộn tiếng + kiểm tra) khi bạn đồng ý.

## 5. Còn treo

- Pillow trên máy thiếu raqm nên 91 test phụ đề không chạy được trên Mac (không liên quan thay
  đổi đêm nay).
- pm2 báo `reup-studio-sshd`, `reup-studio-tunnel` không còn chạy; mình không đụng.
- Docker Desktop bị treo một lần lúc trộn hàng loạt; đã khởi động lại theo đồng ý của bạn.
