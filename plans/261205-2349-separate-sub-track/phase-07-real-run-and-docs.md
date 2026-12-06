---
phase: 7
title: "Chạy thật và tài liệu"
status: completed
priority: P1
effort: "0.5d"
dependencies: [6]
---

# Phase 7: Chạy thật và tài liệu

## Mục tiêu

Triển khai đúng thứ tự (tiến lên, không revert), nghiệm thu bằng một lần chạy thật hết đường trên video 7404760082623319347, cập nhật tài liệu, chốt các câu hỏi mở.

## Bước

1. **Triển khai theo thứ tự** (vì bộ đọc manifest nghiêm ngặt): (a) nạp code mọi nơi đọc/ghi mà **chưa** bật cờ: `scripts/lite.sh compose up -d --build review-bridge localization-starter` (`lite.sh reload` chỉ nạp lại pm2, không dựng lại container), rồi `scripts/lite.sh reload`; (b) kiểm bàn duyệt mở được project cũ g3; (c) mới đặt `LOCALIZATION_SUB_TRACK` bật trong `.env.lite` và tạo lại `localization-starter`.
2. **Chạy thật** : `rerun` video qua `POST /api/dashboard/actions` để ra generation mới. Đo và ghi lại:
   - số dòng sub đọc được so với số dòng sub gốc đếm tay; thời điểm đổi dòng so với **nhãn tay** (±250 ms);
   - số `sub_cues`, dòng dài nhất (số dòng chữ), chiều cao khung che lớn nhất;
   - chi phí OCR và LLM (số request, token); thời gian workflow so với g3 (nhánh sub không làm chậm đường giọng).
3. Mở Studio và bàn duyệt; xem hai danh sách; sửa một dòng sub rồi lưu (không revoice); sửa một câu giọng rồi "Lưu & tạo lại giọng"; đổi style một caption `sub-N` trong Studio rồi lưu lại; xác nhận mỗi thao tác chỉ đổi đúng đường của nó.
4. Xuất SRT và một bản render; xem bằng mắt phụ đề đúng thời điểm và khung che đủ che chữ Trung.
5. **Ca không có sub gốc:** tạo clip thử từ video nguồn bằng ffmpeg phủ kín dải sub, chạy qua pipeline (hoặc bước dựng project) và xác nhận: `sub_cues = ()`, không caption, khung che/watermark như hôm nay, bàn duyệt hiện câu giải thích. **Ca `region` rỗng nhưng có chữ** (dải sub lệch tâm hoặc thưa): xác nhận khung che vẫn còn (chữ Trung không lộ).
6. **Không chạy mutation** (quyết định của người dùng: không có bước mutation test trong kế hoạch này; các bất biến vẫn được bảo vệ bằng test thường của từng phase).
7. **Đo cỡ chữ:** ghi chiều cao khung sub 2 dòng ở 67 px; nếu vẫn quá to thì hỏi người dùng về việc riêng đổi cách tính cỡ chữ theo bề rộng.
8. **Tài liệu** (chỉ phần đổi hành vi): `docs/review-companion.md` (cue, bàn duyệt, SRT), `docs/hyperframes-review.md` (manifest, `caption_mode`, triển khai tiến lên), một dòng trong `README.md`, `.env.lite.example` (biến `LOCALIZATION_SUB_TRACK`, `SUBTITLE_TRANSLATOR_MODEL`); thêm một bản ghi hành trình ngắn vào `docs/journals/`.

## Kiểm chứng

- Mọi tiêu chí nghiệm thu 1–8 trong `plan.md` đạt, mỗi mục có bằng chứng ghi lại (lệnh và đầu ra).
- Test hẹp của các phase xanh; một lần chạy rộng `tests/review_bridge tests/review_worker tests/activities tests/workflows tests/agents tests/contracts` ở cuối.
- Không còn tiến trình/container thử nghiệm bỏ lại.

## Rủi ro và hoàn tác

- Chạy thật tốn lượt gọi LLM/OCR: chỉ một video, cache theo hash cho các lần chạy lại.
- Nếu nghiệm thu không đạt: tắt `LOCALIZATION_SUB_TRACK` (run mới về cũ). **Không revert** commit hay xóa trường manifest sau khi đã có project `source_sub` (xem "Triển khai và hoàn tác" trong `plan.md`).
