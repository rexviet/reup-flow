# Quy tắc dịch và lồng tiếng: Nhu Nhu xuống núi

Áp dụng cho **团宠萌宝，柔柔下山咯**, tập 1–163. Đây là những quyết định người dùng đã
sửa và xác nhận khi kiểm tra tập 1. Đọc hồ sơ này trước mỗi lần xử lý tiếp bộ phim;
không coi việc khởi động một session mới là lý do quay lại mặc định cũ.

## Nguồn và cổng duyệt

- Collection: `4c47492f-8366-42bc-9e88-8940c0c6108e`.
- Tập 1: `7711652432970779710`; bản đã sửa là generation 2. Mở từ
  [dashboard tập 1](http://localhost:5173/#/video/7711652432970779710).
- Đã tải đủ 163 tập trong `/Users/macbook/Downloads/nhu-nhu-xuong-nui/`;
  `download-manifest.json` giữ số tập, ID nguồn, thời lượng và checksum từng file.
- **Chỉ xử lý tập 1 cho đến khi người dùng duyệt rõ ràng.** Tập 2–163 giữ ngoài
  localization outbox. `held` không phải cổng duyệt vì hàng đợi tự động có thể thả nó.
  Yêu cầu ghi nhớ hoặc commit hồ sơ không phải là duyệt tập 1.
- Sau khi được duyệt, áp dụng cùng các quy tắc dưới đây cho tập 2–163. Hồ sơ này là
  hướng dẫn vận hành bắt buộc; không có tính năng tự động mới nào được giả định từ
  việc lưu tài liệu. Phải kiểm tra đầu ra từng tập, không chỉ trạng thái workflow.

## Xác định lời thoại

- Đọc phụ đề thoại Trung thực trong cảnh, kể cả khi nó ở giữa phần dưới của hình.
  Không đọc dòng `影视效果 内容虚构 无不良导向` thành lời thoại.
- Ở tập 1, vùng thoại đúng quanh y=841–909 của hình 720×1280; dòng cảnh báo ở gần
  y=1206. Đây là mẫu đối chiếu, không phải tọa độ ép cứng cho mọi tập.
- Dùng phụ đề nhìn thấy để sửa ASR nghe nhầm; đối chiếu âm thanh và hình ảnh khi
  xác định người nói. Không tự cho rằng một đoạn ASR chỉ có một người nói.
- Tách lượt hỏi/đáp theo người nói và mốc từ. Không để câu của người lớn và bé bị
  gộp rồi dịch đại từ cùng một vai.
- Kiểm tra cả những câu rất ngắn và đoạn cuối file. `柔柔` và `我的柔柔` là hai câu
  khác nhau; không loại câu sau chỉ vì cùng chứa tên Nhu Nhu.

## Nhân vật và xưng hô

| Nhân vật/ngữ cảnh | Cách xưng hô |
|---|---|
| Nhu Nhu, tên 安思柔 | Nhu Nhu / An Tư Nhu; giữ nhất quán giữa các tập |
| Ông áo xám, đeo kính, hỏi bé ở khoảng 1:16 tập 1 | Bé gọi **chú**, xưng **cháu**; không gọi ông là cô |
| Người phụ nữ nói chuyện với bé khoảng 1:47, trước khi nhận ra nhau | **Cô–cháu** theo lượt nói, không đảo thành “cháu phải nói tên tôi” |
| Người phụ nữ ôm bé ở cuối tập 1 | **Mẹ của Nhu Nhu**, được người dùng xác nhận; sau khi nhận ra nhau dùng **mẹ–con** |

Không suy giới tính của nhân vật từ giọng TTS chung của bản lồng. Khi chưa rõ,
đối chiếu cảnh và âm thanh gốc, không tự thay cô/chú hoặc mẹ/con.

Các câu mẫu đã sửa:

- Ông chú: “Cháu đợi ai? Bố mẹ đâu?”
- Bé đáp ông chú: “Cháu đợi người. Nếu chú gọi đúng tên cháu thì cháu mới nói chuyện với chú.”
- Người phụ nữ: “Bé con, cháu tên gì?”
- Bé đáp người phụ nữ: “Cô phải gọi đúng tên cháu trước thì cháu mới nói chuyện với cô.”
- Người mẹ ở câu cuối: `我的柔柔` → **“Nhu Nhu của mẹ!”**

Thông tin mẹ–con cũng được lưu trong ghi chú thuật ngữ `柔柔` của collection, để
Localizer nhận được khi tên này có trong transcript. Khi tên không xuất hiện,
người vận hành vẫn phải cung cấp ngữ cảnh từ hồ sơ này; không giả định glossary
được đưa vào mọi request.

## Giọng Việt

- **Không lồng tiếng cảm thán/âm đệm** như ồ, á, a, ây, ừm, hừ hoặc tiếng suỵt.
  Bỏ các cue chỉ có âm đệm khỏi phụ đề/giọng Việt; giữ âm thanh gốc tự nhiên.
- Nếu âm đệm nằm trong câu có nghĩa, bỏ riêng âm đệm và giữ phần lời thoại.
- Không dùng quy tắc “câu ngắn thì bỏ”: “Được ạ!”, “Sư phụ!”, “Nhu Nhu” vẫn là
  lời thoại có nghĩa và phải giữ.
- Khi sửa caption, phải cập nhật giọng tương ứng và trộn lại audio. Không để
  phụ đề đã đúng nhưng file mixed audio vẫn đọc câu cũ.

## Khung phụ đề Việt

- **Khung Việt luôn ở dưới như bản người dùng chọn.** Không đặt nó chèn lên dải
  phụ đề Trung ở giữa hình. Tọa độ đọc OCR và vị trí hiển thị là hai việc riêng.
- Collection hiện dùng `cover_offset_pct=30`, `cover_height_pct=14`; giữ các thiết
  lập font, màu và chiều rộng hiện tại. Trên hình 720×1280, khung được kẹp tại
  y=1101, cao 179px, tới đáy hình.
- Việc để chữ Trung giữa hình còn nhìn thấy là lựa chọn của người dùng. Không
  tự chuyển khung Việt lên giữa để làm hết cảnh báo tự động về chữ gốc.

## Kiểm tra trước khi giao một tập

1. Đúng tập, đúng thứ tự; file có đủ hình/tiếng và thời lượng, không phải preview.
2. Không có dòng cảnh báo hoặc tiêu đề bị đọc thành lời thoại.
3. Xem lại từng đoạn đổi người nói, đặc biệt câu hỏi và câu đáp của trẻ em.
4. Không có TTS của tiếng cảm thán; các câu ngắn có nghĩa vẫn được giữ.
5. Khung Việt ở dưới, không che thoại Trung giữa hình.
6. Soát vài giây cuối: chữ có trên hình phải có bản dịch, không mất câu vì lọc lặp.
7. Caption và spoken text khớp nhau; clip không tràn slot hoặc bị cắt ở cuối video.
8. Mở đúng revision trong Studio và nghe bản đã trộn lại trước khi báo xong.

Cách lưu/revoice và kiểm tra revision: [Companion review](review-companion.md).
Trạng thái và thao tác duyệt: [Admin dashboard](admin-dashboard.md).
