---
title: Thêm video viral vào ứng viên ghép sản phẩm — lượt 最多点赞 và lọc/sắp theo like
date: 2026-11-27
summary: "Bộ ghép tìm thêm 16 video theo 最多点赞 cho mỗi từ khoá. Trang duyệt có thêm ô sắp xếp và ô like tối thiểu, và số like hiện trên ảnh bìa. Chạy thật combo The Ordinary: số video từ 1.000 like tăng từ 21 lên 26. Review độc lập tìm ra 1 rủi ro lease và 6 lỗ hổng nhỏ, đã sửa hết. Like vẫn chưa vào điểm, nên video viral vẫn xếp ở nửa dưới."
---

# Thêm video viral vào ứng viên ghép sản phẩm

## What happened

- Yêu cầu ghép `b5906f46` (The Ordinary) có 58 ứng viên. 22 video có từ 1.000 like (cao nhất 81k), nhưng
  tất cả nằm ở hạng 23–58. Lý do: chúng ở bậc chữ 0 và có SigLIP thấp hơn. Top 15 toàn là tin bán hàng chỉ
  có 1–19 like. Người dùng chọn đúng 2 thay đổi: bộ ghép tìm thêm theo like, và trang duyệt lọc/sắp theo
  like. Không cộng like vào điểm, không bỏ video ít like.
- `douyin_search.py`
  - Thêm `RELEVANCE="0"` và `MOST_LIKED="1"`, theo docstring `search_video_work` ở `douyin_api.py:2664`.
  - `search()` nhận thêm `sort_type`, mặc định là relevance.
- `pipeline.py`
  - Lượt 综合 chạy cho mọi từ khoá trước, sau đó mới tới lượt 最多点赞.
  - Hàm `dedupe` giữ lần xuất hiện đầu tiên.
  - `Options.liked_per_query = 16`; giá trị 0 thì bỏ lượt này.
  - CLI có cờ `--liked-per-query`.
- Trang duyệt `MatchReview`
  - Thêm `viewCandidates` (lọc rồi sắp).
  - Thêm ô **Sắp xếp** và ô **Like tối thiểu**.
  - Huy hiệu `♥ <like>` hiện trên ảnh bìa.
  - Tiêu đề ghi "x / y ứng viên".
  - Có dòng báo video đã tick đang bị lọc ẩn.
- Viết test trước ở cả hai gói và thấy đỏ trước khi viết code: Python lỗi import, web có 4 test đỏ.
- Kết quả cuối: product-match 147 test xanh, `ruff` sạch. Web 227 test xanh, `lint` sạch, `build` xanh.

## Chạy thật

Chạy CLI với cùng 3 từ khoá và token mà yêu cầu `b5906f46` đã lưu, để bỏ qua LLM. Hai lần chạy nối nhau:

| Lần chạy | Ứng viên | Từ 1.000 like | Like cao nhất | Video viral trong top 15 |
|---|---|---|---|---|
| Trước (`--liked-per-query 0`) | 59 | 21 | 81.215 | 0 |
| Sau (mặc định 16) | 65 | 26 | 81.215 | 0 |

- Lượt 最多点赞 thêm 8 video mới. 6 video trong số đó có từ 1.000 like, gồm 14.337, 12.460, 7.908, 7.103,
  5.792 và 1.136.
- 2 video có ở lần trước mà không có ở lần sau. Lượt 综合 không ra đúng một kết quả giữa hai lần chạy.
- Phần lớn 48 kết quả của lượt like trùng với lượt 综合, vì từ khoá đã hẹp.

## Decisions

- **16 video, tức 1 trang, cho mỗi từ khoá.** Mỗi yêu cầu đi từ 6 lên 9 request search. Giữ nhịp 2 giây
  giữa mọi request. Tổng ứng viên tối đa là 3 × 48 = 144, dưới giới hạn `MAX_CANDIDATES = 300`.
- **Không lưu lượt tìm vào ứng viên.** Lưu thì phải thêm cột, tức là phải có migration, nên bỏ. Dạng JSON
  của ứng viên gửi downloader giữ nguyên, và có test chốt bộ trường.
- **Duyệt luôn gửi theo hạng, kể cả video bị lọc ẩn.** Trước đây trang dựa vào việc server trả ứng viên đã
  sắp theo hạng. Khi test đưa đầu vào xáo trộn thì đơn gửi đi sai thứ tự, nên giờ trang tự sắp.

## Review (subagent code-reviewer)

Không có lỗi critical hay high.

- **Medium: vượt lease.** Có 144 ảnh bìa, worker tải 8 ảnh một lúc, mỗi ảnh tối đa 20 giây. Downloader tải
  6 ảnh một lúc, mỗi ảnh tối đa 15 giây. Trường hợp xấu nhất mất khoảng 736 giây, quá lease 600 giây.
  - Sửa: `COVER_DOWNLOADS` lên 16. Trường hợp xấu nhất còn khoảng 560 giây.
  - Cập nhật luôn chú thích cũ ở `worker.py`, chỗ còn ghi "96 covers".
- **Low**, đã sửa hết:
  - Sau khi Douyin chặn, searcher vẫn gửi 1 request cho mỗi lần tìm sau đó. Thêm cờ `_stopped`; có 2 test.
  - Thêm test cho video mà cả hai lượt cùng thấy: video giữ từ khoá của lượt 综合, và mọi video của lượt
    综合 đứng trước video chỉ lượt like thấy.
  - Thêm test cho biên `>=` (một video đúng 1.000 like), cho ô like tối thiểu nhận 0 hoặc số âm, và cho
    đầu vào xáo trộn.
  - Sửa chú thích sai ở hàm approve, và viết lại đoạn docs.
- **Kiểm đột biến**
  - Python: đảo thứ tự hai lượt → test đỏ; truyền cứng `"0"` thay vì `sort_type` → test đỏ.
  - Web: đổi `>=` thành `>`, bỏ tie-break theo hạng, đổi `<= 0` thành `< 0`. Cả 3 đột biến đều làm test đỏ.

## Còn lại

- Video viral vẫn xếp ở hạng 26 trở xuống. Người duyệt phải chọn "Nhiều like nhất" hoặc đặt like tối thiểu
  thì mới thấy chúng ở đầu. Đây là lựa chọn của người dùng.
- Worker `reup-product-match-worker` đang chạy vẫn dùng code cũ. Controller sẽ khởi động lại sau.
- Chưa mở trang duyệt trên trình duyệt thật. Mới chỉ có test component.
