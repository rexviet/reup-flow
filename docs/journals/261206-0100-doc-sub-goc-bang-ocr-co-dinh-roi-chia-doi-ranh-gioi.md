# Đọc toàn bộ sub gốc: OCR cố định 2 fps rồi chia đôi ranh giới

**Date**: 2026-12-06 01:00 (Asia/Saigon)
**Severity**: Low (tính năng mới, chưa nối vào workflow, cờ `sub_track` vẫn tắt)
**Component**: services/localization — `read_source_subtitles`, `text/subtitle_lines`
**Status**: Xong và đã chạy thật một lần trên video `7404760082623319347`. Chưa đăng ký vào workflow (Phase 4).

## Kết quả

Activity `read_source_subtitles(spec, subtitles) -> SourceSubtitlesRef` đọc dải sub đã dò, cứ 500 ms một khung trên cả video, gộp các khung cùng chữ thành một dòng, rồi chia đôi hai lần mỗi ranh giới (500 -> 250 -> 125 ms). Không so khác biệt pixel vì nền video luôn chuyển động. `region is None` thì ghi track rỗng và không gọi OCR.

Chạy thật trên video g3 (162,4 giây): 63 request vision, khoảng 58 giây, ra 64 dòng.
- 13 dòng trong 0–25 s khớp **nhãn tay** cả số dòng, chữ lẫn giờ. Lệch nhiều nhất 213 ms (đầu dòng 5, nơi nhãn có khoảng trống 200 ms giữa hai dòng); phần lớn các mốc lệch ≤ 113 ms, tất cả dưới ngưỡng 250 ms.
- Dòng "真没想到" mà `source-evidence` bỏ sót hoàn toàn lại có đủ.
- Số request đúng ước lượng của kế hoạch (~60).

Đọc thô được lưu làm fixture thật: `services/localization/tests/fixtures/sub_track_7404760082623319347/raw_ocr_2fps.json` (491 lần đọc: lưới 500 ms của cả video cộng các khung chia đôi). Test phát lại đúng các mốc đó; hỏi một mốc chưa từng đọc là lỗi, nên thuật toán không thể lén đổi mốc mà vẫn xanh.

## Điều đáng nhớ

- **Con số trong kế hoạch lệch vì lấy từ `source-evidence`.** Kế hoạch ghi "đoạn 0 ra 4 dòng, đoạn 2 ra 6 dòng, đoạn 11 ra 4 dòng". Theo nhãn tay đoạn 0 có 5 dòng (đúng thứ `source-evidence` bỏ sót). Test dựa trên nhãn tay, không dựa vào các con số đó.
- **Hai dòng cách nhau 100–200 ms thành một ranh giới chung.** Lưới 500 ms không thấy được khoảng trống đó, và đọc rõ hơn cũng chỉ chia đôi ra hai bên. Chấp nhận vì sai lệch nằm trong ±250 ms; chỉ khoảng trống nhìn thấy được ở lưới thô mới được giữ.
- **So khớp mờ có giới hạn.** Hai dòng liền kề khác nhau đúng một ký tự trong chuỗi 8 ký tự trở lên (ví dụ "花了我50块钱" và "花了我30块钱") bị coi là một dòng. Chữ lệch một ký tự do OCR rung và chữ khác thật không phân biệt được chỉ bằng chữ. Chưa gặp trong video thật nào.
- `_plain`/`_repeats` chuyển sang `text/subtitle_lines.py`; `complete_transcript` giữ nguyên ngưỡng 0,6 và giữ nguyên hành vi (test cũ của nó xanh). Đường sub dùng ngưỡng 0,8 và chỉ so mờ khi cả hai chuỗi ≥ 6 ký tự.

## Cần cho Phase 4

- Tên activity `read_source_subtitles`, đã đăng ký ở queue `io` cùng `complete_transcript`; chưa nằm trong workflow nên không ảnh hưởng run nào.
- Timeout phải theo độ dài video: ~63 request song song 4 cho video 2,7 phút (khoảng 1 phút); video dài 20 phút cần cỡ vài phút và heartbeat đã có sẵn bên trong activity.
- File ghi ra `work/<id>/g<N>/r0/source-subtitles.json`; mỗi request được cache dưới `source-subtitles-readings/` cùng thư mục. Đã có sẵn bản chạy thật cho g3 của video trên (cache nên chạy lại không tốn thêm OCR).
