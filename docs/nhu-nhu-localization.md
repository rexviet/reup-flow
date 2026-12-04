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
- Tập 1 đã được người dùng duyệt. Ngày 2026-12-04 lúc 18:52, người dùng cho phép
  làm tiếp và **tự duyệt để render sau khi đã soát, sửa từng tập**.
  Lúc 21:53 cùng ngày, người dùng đổi mốc hiện tại thành **tới tập 50 trước**;
  sau đó lúc 23:40 mở rộng thành **tới tập 100**; dừng ở 100, chưa xử lý 101–163.
  Quyền này thay yêu cầu dừng ở tập 20 và cổng chờ người dùng duyệt từng tập trước đó.
- Dịch/lồng xong phải kiểm tra lại lời gốc, người nói và người nghe, xưng hô, câu sót,
  âm đệm và câu cuối. Có lỗi thì sửa và tạo lại giọng trước khi duyệt đúng revision.
  Không dùng trạng thái workflow hoàn tất thay cho kiểm tra nội dung.
- Dùng các quy tắc dưới đây cho toàn bộ tập 1–163; kiểm tra file render cuối.
  Quyền tự duyệt/render chỉ áp dụng cho bộ phim này, không cho phép tự đăng video.

## Xác định lời thoại

- Đọc phụ đề thoại Trung thực trong cảnh, kể cả khi nó ở giữa phần dưới của hình.
  Không đọc dòng `影视效果 内容虚构 无不良导向` thành lời thoại.
- Ở tập 1, vùng thoại đúng quanh y=841–909 của hình 720×1280; dòng cảnh báo ở gần
  y=1206. Đây là mẫu đối chiếu, không phải tọa độ ép cứng cho mọi tập.
- Dùng phụ đề nhìn thấy để sửa ASR nghe nhầm; đối chiếu âm thanh và hình ảnh khi
  xác định người nói. Không tự cho rằng một đoạn ASR chỉ có một người nói.
- Chữ giao diện điện thoại, bàn phím hoặc chữ trang trí không phải lời thoại. Tập 15
  có chữ “Ảnh/Chân dung/Toàn cảnh” và ký tự bàn phím bị OCR nhầm: bỏ khỏi sub/giọng.
  Lời máy thực sự được đọc (như đăng ký khóa sinh trắc tập 14) vẫn là lời cần dịch.
- Đoạn ASR ngắn, lạc ngôn ngữ và không có phụ đề khớp cần kiểm tra lại. Tập 19 có
  “Thank you” trên âm thanh không lời; lần nhận dạng ép tiếng Trung trả không có lời.
  Không tự lồng “Cảm ơn”, cũng không coi mọi tiếng Anh là lỗi.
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
| An Cảnh Hiên, người đàn ông mặc vest | Bố của Nhu Nhu, chồng của mẹ bé: tập 13 nói `亲爹`, mẹ gọi anh là `老公`. Vợ chồng dùng **anh–em**; bố–bé dùng **bố–con**. Không dùng mẹ–con giữa hai người lớn |
| Bà tóc bạc đeo kính, áo trắng và ghi trong nhà từ tập 3 | **Bà nội**: nói với bé dùng bà–cháu; mẹ nhắc bà với bé thì nói “con… bà…”, không tự xưng bà |
| Ông tóc bạc có râu, áo gấm tối trong nhà từ tập 3 | **Ông nội**: nói với bé dùng ông–cháu |
| Cảnh Hiên khi được bố mẹ gọi `老三` | Là con trai thứ ba của họ; không dịch bố mẹ gọi con thành “Tam thiếu gia”. Người khác gọi `三少爷` vẫn có thể là “Tam thiếu gia” |
| Trợ lý Tô (`苏助理`), nữ nhân viên trong showroom tập 11 | Nhân viên của Cảnh Hiên; không nhầm với mẹ bé hoặc bảo mẫu Vãn Hinh |
| Đại sư/ông Trần (`陈大师`, `陈老`), thợ may tập 12–13 | Nam thợ may lớn tuổi; không phải ông nội ruột. Mẹ bé gọi ông Trần, xưng tôi; thợ may nói với bé dùng ông–cháu |
| Vãn Hinh (`晚馨`), được giới thiệu tập 9 | Chị bảo mẫu riêng, khác trợ lý Tô |
| Ông Từ (`老徐`), đi cùng ông nội | Người quản gia/đi theo gia đình, không phải bố bé |
| Ông Châu (`老周`, áo đỏ), ông Triệu (`老赵`, áo xanh đậm) từ tập 19 | Bạn ông nội. Phân biệt lời nói đùa giữa người lớn và lời tôn xưng Nhu Nhu theo vai vế đạo môn |
| Người phụ nữ ôm bé ở cuối tập 1 | **Mẹ của Nhu Nhu**, được người dùng xác nhận; sau khi nhận ra nhau dùng **mẹ–con** |

Khi vợ/chồng nói với ông bà nội, dùng **con–bố/mẹ** theo người nghe; không dùng em–anh chỉ vì hai vợ chồng đang đứng cạnh nhau. `爸妈，柔柔带回来了` là “Bố mẹ, chúng con đưa Nhu Nhu về rồi”, không phải “Bố mẹ đã đưa Nhu Nhu về rồi”. Bà giới thiệu em trai với Nhu Nhu phải gọi bé là **cháu**; mẹ nói cùng câu thì gọi **con**.

Quan hệ mẹ–con chỉ áp dụng khi mẹ nói với Nhu Nhu hoặc bé nói với mẹ. Khi mẹ kể với Cảnh Hiên về con, “tôi” trong lời Trung là **em**, “bạn” là **anh**; các từ “con bé/thằng bé” nói về người thứ ba không biến người nghe thành con của bà ấy. Ví dụ đầu tập 2: “Cảnh Hiên, hơn năm năm nay ngày nào em cũng gặp ác mộng”; “Nếu không nhờ anh luôn khuyên nhủ, an ủi, em đã chẳng sinh Mộ Hy”.

Tập 31: bố có anh Cả (bác Cả của Nhu Nhu, cùng bác gái làm việc ở thủ đô),
hai con trai của bác học ở Anh và Mỹ. Bố còn có chị Hai (cô của Nhu Nhu); con trai
của cô học đại học ở Trung Hải. **Anh họ con cô vẫn thuộc bên nội của Nhu Nhu**;
không dịch máy móc `表哥` thành “anh họ bên ngoại”. Khi anh họ con cô gọi hai ông bà
là `外公/外婆`, đó là ông bà ngoại **của anh ấy**, đồng thời là ông bà nội của Nhu Nhu.
Xác định vai theo chính người đang nói.

Tập 39: ông thầy thuốc gầy, râu dài, áo xám là **anh họ của bà nội** (`表哥` do bà gọi), khác ông nội ruột của Nhu Nhu. Bà nói với ông ấy dùng **em–anh**. Không lấy quan hệ anh họ của bà gán thành anh họ của bé.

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

Trong cảnh hiệu thuốc tập 17–18, `安董` là chức danh **chủ tịch An** của ông nội, không phải tên “An Đổng”. `安总` là tổng giám đốc/sếp An trong cảnh trợ lý nói với Cảnh Hiên. Giữ tên **An Cảnh Hiên** khi ASR ghi nhầm `安静轩`.

Ở tập 19–20, bé không nhận cách gọi ông với hai bạn ông nội vì vai vế đạo môn; họ chuyển sang tôn xưng **tiểu đạo gia/ngài**. Không áp một cặp đại từ chỉ theo tuổi cho toàn cảnh. `坤道` chỉ nữ đạo sĩ, không phải “Khôn môn”; giữ **Tiên Tông Phiếu Miểu**, đạo nhân **Vũ Nhu** nhất quán. Quan hệ bố–con, ông–cháu trong gia đình vẫn giữ nguyên.

Từ tập 23 có ngoại lệ theo cốt truyện: Nhu Nhu nói gọi **bố/mẹ** sẽ có chuyện không
hay, nên gọi bố là `轩哥` → **anh Hiên**, mẹ là `沫姐` → **chị Mạt**; cả hai đồng ý.
Giữ cách gọi khi lời gốc dùng nó, không máy móc sửa thành bố/mẹ. Quan hệ thật vẫn
là bố–con/mẹ–con; phân biệt câu bé gọi trực tiếp, lời người khác và độc thoại.

Từ tập 26, `五味石` là **đá Ngũ Vị**: các viên đá màu trong hũ nhỏ để tạo vị món ăn,
vật huyền ảo của phim. Không đổi thành hoa hoặc thảo dược; giữ tên khi sư phụ nhắc
lại trong cảnh hồi tưởng tập 29–30.

## Sắc thái cảm xúc

- Đối chiếu nét mặt và tình huống trước khi chọn nghĩa của câu cảm thán. Ở tập 4,
  `哎呦我的心呦` là bà vui sướng, phấn khởi vì cưng cháu (người dùng xác nhận),
  không phải hoảng hốt hoặc đau tim. Bản dịch dùng **“Yêu quá đi mất!”**; không lồng
  các tiếng “ôi chao” lặp lại trước câu. Quy tắc này gắn với cảnh, không ép mọi câu
  nhắc đến tim ở những cảnh khác thành vui sướng.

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
