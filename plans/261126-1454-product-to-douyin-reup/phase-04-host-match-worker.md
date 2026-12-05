---
phase: 4
title: "Worker ghép trên host"
status: completed
priority: P1
effort: "0.5d"
dependencies: [2, 3]
---

# Phase 4: Worker ghép trên host

## Goal

Một tiến trình pm2 trên Mac lấy yêu cầu ghép từ downloader, chạy bộ ghép Python của phase 2 và gửi kết
quả về. Mỗi lúc chỉ chạy một yêu cầu.

## Files to Create / Modify

- Create: `services/product-match/src/product_match/worker.py`
- Modify: `services/product-match/pyproject.toml` (entry `product-match-worker`)
- Modify: `ecosystem.config.cjs` (app `reup-product-match-worker`, `interpreter` là python trong
  `services/product-match/.venv`)
- Modify: `scripts/start-all.sh` nếu script đó liệt kê từng app pm2
- Create: `services/product-match/tests/test_worker.py`

## Tasks & Steps

1. Vòng lặp: `POST /internal/product-matches/claim` mỗi 5 giây với header `X-Api-Key`; không có việc thì
   ngủ.
2. Có việc: gọi `pipeline.run(product)`, gửi `POST /internal/product-matches/:id/result` kèm `claim`.
   Gặp lỗi thì gửi `error` ngắn gọn (lớp lỗi và thông điệp, không kèm cookie hay URL có token).
3. Nạp model SigLIP một lần lúc khởi động, không nạp lại cho mỗi yêu cầu.
4. Nhận SIGTERM thì làm xong yêu cầu đang chạy hoặc để lease hết hạn, không bỏ dở giữa chừng mà vẫn giữ
   claim.
5. Theo `~/.claude/rules/process-management.md`: một instance duy nhất; khởi động lại không sinh tiến
   trình trùng.

## Verification

- `uv run pytest tests/test_worker.py`: claim rỗng thì ngủ; kết quả gửi đúng `claim`; lỗi pipeline gửi
  `error` và không làm chết vòng lặp.
- `pm2 start ecosystem.config.cjs --only reup-product-match-worker`, tạo một yêu cầu bằng `curl`, thấy
  `product_matches.state` chuyển `pending → running → done`.

## Kết quả (2026-11-27)

Đã làm: `src/product_match/worker.py`, entry `product-match-worker` trong `pyproject.toml`, app pm2
`reup-product-match-worker` trong `ecosystem.config.cjs`, thêm app vào `HOST_APPS` và phần đầu của
`scripts/start-all.sh`. Viết test trước (`tests/test_worker.py`, 45 test), rồi mới viết code. Cả gói
có 135 test xanh, ruff sạch.

Cách làm và lệch so với plan, có lý do:

- **Chạy bộ ghép trong cùng tiến trình** (`match_product`), không gọi CLI qua subprocess. Nhờ vậy
  SigLIP và OWLv2 chỉ nạp một lần, ngay lúc khởi động (`load_models`). Ghi chú của phase 2 (dựa vào exit
  code và dòng stderr cuối) chỉ đúng khi gọi CLI. Ở đây lỗi được bắt theo kiểu:
  - lỗi của gói (cookie, Douyin, LLM, ảnh sản phẩm) gửi nguyên văn;
  - lỗi khác chỉ gửi lớp lỗi và `file:dòng` (`cli._where`), không gửi nội dung, vì nội dung có thể
    chứa link ký hoặc cookie;
  - cắt còn tối đa 500 ký tự.
- **Settings lấy từ `docker compose config`**, theo mẫu `scripts/lib/host-voice-env.mjs`. Gồm
  `API_KEY` và `REDIS_URL` của `nest`, `OPENROUTER_*`/`LOCALIZER_*` của `worker-agents`. Địa chỉ
  container đổi sang cổng loopback Docker publish (`3300`, `6379`). Không bí mật nào nằm trong file,
  trong ecosystem hay trong state pm2 lưu. pm2 chạy thẳng python trong `.venv`, không qua wrapper Node.
- **Ảnh sản phẩm**: chỉ `https` tới `cf.shopee.vn` hoặc `*.susercontent.com`, không port, không
  userinfo. Không theo redirect, phải là `image/*`, tối đa 10 MB. Đã thử 2 link `cf.shopee.vn` thật
  trong fixture phase 3: cả hai trả 200 `image/jpeg`, không redirect.
- **Cookie đọc từ Redis cho mỗi yêu cầu**, nên extension đổi cookie thì không cần khởi động lại worker.
- **Gửi kết quả**:
  - Chỉ gửi lại khi chắc downloader chưa nhận: không kết nối được, hoặc trả 5xx. Tối đa 3 lần, cách
    nhau 10 giây.
  - Hết thời gian chờ đọc thì **không** gửi lại (xem phần review). Timeout gửi kết quả là 540 giây,
    vẫn nằm trong lease.
  - Nhận 409 thì bỏ.
  - Nhận 400/413 thì gửi `error` thay thế một lần, để yêu cầu không phải chờ hết lease rồi tìm lại
    Douyin thêm 2 lần.
- **Dừng**: SIGINT/SIGTERM đặt cờ dừng. Worker làm xong và gửi yêu cầu đang chạy rồi mới thoát. Tín
  hiệu thứ hai thì thoát ngay, lease tự hết. `kill_timeout` đặt 600 giây, bằng lease. Vì vậy `pm2 stop`
  hoặc `reload` app này có thể chờ vài phút; đã ghi trong phần đầu của `start-all.sh`.
- **Một instance**: pm2 `instances: 1`, `exec_mode: fork`. Thêm khoá `flock` ở
  `services/product-match/.venv/product-match-worker.lock`, nên một lần chạy tay cạnh pm2 sẽ dừng ngay
  lúc khởi động. Không đặt khoá dưới `$TMPDIR`, vì pm2 do launchd khởi động và shell thấy hai thư mục
  tạm khác nhau.
- **Không có heartbeat lease**: downloader không có endpoint gia hạn. Một lượt ghép khoảng 3 phút, lease
  10 phút.
- Log của `httpx` nâng lên WARNING, vì nó in URL mỗi request và link ảnh bìa là link ký.

Kiểm chứng:

- `uv run pytest` (135 test), `uv run ruff check .`, `uv run ruff format --check .`: sạch.
  `node --test scripts/tests/review-studio-request.test.mjs` (đọc ecosystem): 12/12. `bash -n
  scripts/start-all.sh`: sạch.
- Kiểm thử đột biến: 32 đột biến trên một bản copy trong scratchpad, không sửa file thật. Lúc đầu có 2
  đột biến sống:
  - bỏ kiểm cờ dừng: test treo thay vì đỏ;
  - bỏ kiểm `username` trong URL ảnh.
  Đã sửa test cho cả hai: fake downloader báo lỗi khi bị claim quá 20 lần, và thêm case
  `user@cf.shopee.vn`. Sau đó cả 32 làm test đỏ. Script kiểm mỗi đột biến thật sự đổi code và test có
  chạy.
- Chạy tiến trình thật (`.venv/bin/product-match-worker`) với một downloader giả trên `127.0.0.1:3300`:
  - nạp SigLIP và OWLv2 từ cache;
  - claim có `X-Api-Key`;
  - ảnh `susercontent` 404 → gửi `error` "could not download the product image (HTTP 404)";
  - sau đó claim rỗng mỗi 5 giây;
  - lần chạy thứ hai bị khoá chặn (exit 1);
  - SIGINT và SIGTERM đều cho ra "stopped";
  - không có downloader thì log "claim failed: ConnectError" một lần, rồi vẫn chạy.
  Quét log bằng giá trị thật của `API_KEY`, `REDIS_URL`, `OPENROUTER_API_KEY`: không thấy. Đã thử
  lệnh quét bằng một canary trước.
- **Chưa chạy** bước `pm2 start ... --only reup-product-match-worker` + `curl`:
  - máy này chưa cài pm2;
  - Docker không có container nào chạy;
  - migration `261126-product-matches` chưa áp vào `public`. Phase 3 dặn chỉ áp trong khung bảo trì,
    sau một backup mới.
  Bước này dời sang phase 6, cùng lần chạy thật đầu cuối.

Code review độc lập (subagent code-reviewer) tìm ra và đã sửa, mỗi lỗi kèm test:

- Gửi lại kết quả sau `ReadTimeout` có thể **xoá ảnh bìa của kết quả đã lưu**. Lần gửi thứ hai cùng
  claim ghi cùng key ảnh, rồi `discard()` xoá chúng khi `finishMatch` trả false. Worker giờ không gửi
  lại khi đã gửi đi mà không có trả lời.
- Điểm NaN (cosine NaN từ MPS, mà `rank.py` không chặn) làm httpx lỗi lúc mã hoá JSON và **làm chết
  vòng lặp**. Giờ worker kiểm output trước, gửi `error` "number that is not finite". Lỗi lúc gửi cũng
  không còn làm chết vòng lặp.
- Khoá một instance nằm dưới `$TMPDIR`: pm2 do launchd khởi động và một lần chạy tay không thấy khoá của
  nhau.
- Thiếu test chặn gửi lại `error` khi downloader cũng từ chối nó; thiếu test cho `main` (nạp model trước
  khi poll, settings từ compose); lý do chỉ có khoảng trắng; câu log 409 sai nghĩa; chú thích
  `kill_timeout` hứa quá.

Không sửa, ghi lại (ngoài file của phase này):

- Downloader (`matches.service.ts`): key ảnh bìa chỉ có `claim`, nên hai lần gửi cùng claim vẫn đụng
  nhau. Nên thêm nonce mỗi request vào key, hoặc cho `discard` bỏ qua key mà ứng viên đã lưu đang trỏ
  tới. Phía worker đã tránh gửi lại, nên giờ chỉ còn trường hợp hai request chạy chồng do lỗi khác.
- `rank.py`: nên coi cosine không hữu hạn là `None` ngay tại nguồn.
- `cli._fetcher` (ảnh bìa) theo redirect và nhận mọi URL Douyin trả về. Không có gì phản hồi lại ngoài
  điểm ảnh, nên chưa sửa.
