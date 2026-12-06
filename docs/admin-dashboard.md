# Admin dashboard

Một trang trong `services/web` cho một admin trên máy này: mỗi video là một dòng, đi qua các
giai đoạn từ tải tới phát hành. Mở `http://localhost:5173`; chi tiết một video ở
`#/video/<aweme_id>`. Dữ liệu ghép từ bảng của downloader, `localization.*`, Temporal (chỉ đọc)
và heartbeat của worker review trên máy ([review-companion](review-companion.md#render-bản-cuối-trên-máy-reup-review-worker)).
API: `GET /api/dashboard/{videos,videos/:awemeId,attention,channels,health,render-cost}`,
`POST /api/dashboard/actions`, `POST /api/dashboard/media-links`, `GET /api/dashboard/media/:token`,
`GET /api/notifications`, `POST /api/notifications/:id/read`, `POST /api/notifications/read-all`
(xem [Thông báo](#thông-báo)) và `PATCH /api/profiles/:secUserId` (công tắc `auto_localize`,
`followed` của kênh).

Giao diện là theme tối (token màu, font Inter và JetBrains Mono nằm trong `services/web/tailwind.config.js`;
font được đóng gói bằng npm, icon là SVG nội tuyến nên không tải gì từ CDN). Thanh bên chỉ có các route
thật: bảng điều khiển, thông báo, sản phẩm, đổi trang phục và video (hoặc bản ghép sản phẩm) đang mở.

Ô **Đã render** ở thanh sức khỏe hiện tổng thời lượng các video đã có bản render cuối (`hh:mm`, mỗi
video tính một lần dù render nhiều generation) và chi phí LLM trung bình cho mỗi phút đó. Chi phí là
mọi request trong `localization.llm_calls` của các video ấy, tính cả các lần chạy lại và các run
không tới được bản render; di chuột vào ô để xem tổng tiền.

## Giai đoạn

Mỗi video luôn được tính trên **generation hiện tại**: số lớn nhất trong generation của outbox,
của `localization.runs` và của workflow đang mở trong Temporal. Canary và chạy lại tạo generation
mới mà outbox không biết (ví dụ video đang ở g7 rồi canary tạo g8), nên chỉ đọc outbox sẽ báo sai.
Dòng `runs` (workflow đã kết thúc) thắng workflow mở nếu hai nguồn đọc lệch nhau.

| Giai đoạn | Ý nghĩa |
|---|---|
| Chờ tải (`download_queued`) | video `pending`: đã liệt kê, chưa lane tải nào nhận |
| Đang tải / Tải lỗi | một lane đang tải video (`downloading`); hoặc tải thất bại |
| Đang giữ (`held`) | tải xong nhưng chưa được đưa vào localization (kênh tắt "Tự localize"); cũng là video chưa từng vào hàng đợi |
| Chờ chạy (`queued`) | outbox `pending`, hoặc đã gửi mà chưa thấy workflow |
| Đang localize | workflow mở trong Temporal; kèm bước con: chuẩn bị, dịch, lồng tiếng, kiểm tra. Nhiều activity chạy cùng lúc thì lấy bước xa nhất của đường chính, bỏ qua việc chạy bên cạnh (`voice_rate`, activity sub) trừ khi chỉ còn chúng. Activity lạ hiện "không rõ" |
| Gửi lỗi / Chạy lỗi | outbox `rejected` hoặc `dead`; run `failed` hoặc kết thúc không hợp lệ |
| Bỏ qua | quảng cáo hoặc không có video |
| Chờ duyệt | run `ready_for_review` hoặc `needs_human`, chưa có quyết định |
| Đã trả về | admin trả lại để sửa tiếp |
| Chờ render / Đang render / Render lỗi | đã duyệt một revision; worker review trên máy dựng và render đúng revision đó |
| Đã render | có MP4 và SRT của revision đã duyệt trong MinIO |
| Đã đăng | admin đánh dấu đã đăng (kèm platform và link) |

Danh sách pipeline luôn hiện dạng lưới ảnh, với mọi bộ lọc: mỗi video là một thẻ với ảnh (kèm mô tả,
collection và tập, id, generation, thời lượng), nhãn giai đoạn và cảnh báo (cue lệch, cần xử lý) ở góc
phải trên, ô chọn ở góc trái trên dùng cho thanh thao tác hàng loạt, và ô "Chọn cả trang" phía trên
lưới; bấm vào thẻ để mở chi tiết. Video đã render hoặc đã đăng dùng ảnh của bản render cuối, các video
khác (và bản render chưa có ảnh) dùng thumbnail của video gốc. Ảnh bản render là một khung hình lấy ở giây thứ 1 của MP4 cuối, rộng
480 px, do worker review trên máy tạo ngay sau khi render và lưu cạnh video (`<revision>.mp4` thành
`<revision>.jpg`, không có cột nào trong database); dashboard lấy ảnh qua link ký loại `poster`. Video
chưa có ảnh hiện ô "Chưa có ảnh"; "Render lại" tạo ảnh mới. Tạo ảnh lỗi không làm hỏng render. Mỗi lần
khởi động, worker cũng thử tạo bù ảnh cho các video đã render trước đó, nhưng việc này cần đọc `output/`
và policy MinIO của tài khoản `localization` chỉ được ghi ở đó, nên mặc định nó dừng với một cảnh báo; chỉ
có tác dụng khi bạn chủ động cấp `s3:GetObject` trên `output/*` cho tài khoản này.

Dấu `?` cạnh giai đoạn nghĩa là một nguồn cần để quyết định (Temporal hoặc Postgres) không đọc
được, giai đoạn chỉ là phỏng đoán tốt nhất. Video đã qua bước tải khi đó không bị hiện là "rảnh".

## Thông báo

Thẻ "Thông báo" trên bảng điều khiển thay hộp "Cần xử lý" cũ. Thông báo được lưu trong bảng
`notifications` (migration `261206-notifications`), có trạng thái đã đọc/chưa đọc, mới nhất trước.
Thẻ hiện tối đa 10 thông báo, nhãn "N chưa đọc" đếm mọi thông báo chưa đọc (kể cả ngoài 10 cái đó),
và tự làm mới theo nhịp danh sách (3 giây, dừng khi tab ẩn).

- **Bấm một thông báo** đánh dấu nó đã đọc rồi mở đích: `video` mở `#/video/<aweme_id>`, `channel`
  mở `#/?channel=<sec_user_id>` (bảng "Kênh" cuộn tới và tô sáng kênh đó), `external` mở trang
  Douyin của video ở tab mới (server chỉ lưu URL `https` trên `douyin.com`). Với `video`/`channel`,
  đọc không lưu được thì thông báo ở lại kèm lỗi, không chuyển trang; `external` luôn mở tab ngay
  (trình duyệt chặn popup mở sau một `await`).
- **Xem thêm** mở `#/notifications`: toàn bộ thông báo, 50 cái mỗi trang, nút "Tải thêm" lấy trang kế
  tiếp. Phân trang theo cặp `(created_at, id)` nên không trùng, không sót kể cả khi hai thông báo cùng
  thời điểm.
- **Đánh dấu tất cả đã đọc** (ở cả thẻ và trang) chỉ đánh dấu những thông báo tạo tới thời điểm danh
  sách được đọc: thông báo đến sau đó vẫn chưa đọc.

Có hai nguồn tạo thông báo, cùng đi qua interface `INotifiable` (`services/downloader/src/notifications`).
Mỗi sự kiện có một `dedupe_key` duy nhất, nên một sự kiện chỉ tạo một thông báo dù được báo nhiều lần.
Khóa được giữ mãi, kể cả sau khi thông báo đã resolve: một lý do hết rồi quay lại với cùng khóa **không**
báo lại (ví dụ job tải bị chặn, admin thử lại cùng job, job bị chặn lần nữa; hay `mismatch` xuất hiện lại
trong cùng generation), và tiêu đề, nội dung giữ chữ của lần tạo đầu. Bảng `notifications` không được
dọn tự động.

**Attention.** Downloader chạy một lượt quét mỗi `NOTIFY_SWEEP_SECONDS` giây (mặc định 60, `0` là tắt),
đọc cùng kết quả với `GET /api/dashboard/attention` và tạo một thông báo cho mỗi lý do mới (bảng dưới),
cộng một thông báo cho job tải mới nhất của một kênh khi nó `blocked` hoặc `failed` (khóa
`attention:job:<job_id>:<status>`, bấm vào mở kênh). Khóa của lý do video là
`attention:<aweme_id>:<mã>:g<generation>` (`gnone` khi chưa có generation), với `retrying`/`stuck`
thêm `:<bước>` (`unknown` khi không rõ bước; bước khác trong cùng generation thì báo lại, cùng bước
lặp lại thì không). Lý do biến mất thì thông báo tự có `resolved_at` và `read_at`. Lượt quét bỏ bước resolve khi
Postgres hoặc Temporal không đọc được (hay activity của một workflow đang mở không đọc được), vì lúc đó
attention trông như rỗng. Hai lượt quét chạy song song (nhiều instance) vẫn chỉ tạo một thông báo. Lượt
quét đầu sau khi bật tạo thông báo cho mọi lỗi đang tồn tại.

Với `LOCALIZATION_SUB_TRACK=true`, run `review_project` đọc sub gốc (`read_source_subtitles`, thuộc bước
chuẩn bị) và dịch nó (`translate_subtitles`, thuộc bước dịch) song song với đường giọng, rồi dựng project bằng
`build_review_project_v2` (bước kiểm tra). Bước con của thẻ theo đường giọng, không theo activity sub, nên
không nhảy qua lại khi activity sub bắt đầu sau hay đi trước giọng; chỉ khi chỉ còn activity sub chạy (giữa hai
activity giọng, hoặc lúc run chờ sub trước khi dàn chữ) thì thẻ hiện bước của activity sub. Thông báo không đổi theo cờ:
`retrying`/`stuck` khóa theo tên activity, nên activity sub đang thử lại hay chạy quá lâu có thông báo riêng
của nó. Sub lỗi hẳn thì run ghi `failed` và thành `run_failed` như mọi lỗi activity khác; dòng sub cần người
xem làm run thành `needs_human`.

| Mã | Khi nào |
|---|---|
| `download_failed` | tải thất bại |
| `dispatch_failed` | đầu vào bị từ chối (`rejected`): chạy lại không giúp, kiểm tra file gốc |
| `dispatch_dead` | gửi sang localization thất bại nhiều lần |
| `run_failed` | lần chạy localization thất bại |
| `render_failed` | render bản cuối thất bại |
| `needs_human` | pipeline đánh dấu cần người xem |
| `mismatch` | còn cue lời đọc lệch phụ đề (khi chờ duyệt hoặc đã trả về) |
| `dirty` | project Studio có thay đổi chưa lưu. Chỉ hiện trên thẻ video, **không** tạo thông báo (nó kéo dài suốt lúc admin đang sửa trong Studio) |
| `retrying` | một activity đang thử lại lần thứ 2 trở lên. Khóa thông báo kèm tên bước |
| `stuck` | một activity chạy quá `DASHBOARD_STUCK_MINUTES` (mặc định 30). Khóa thông báo kèm tên bước |
| `lost` | đã gửi hơn 10 phút, Temporal không có workflow và chưa có run |
| `old_generation_awaiting_review` | một generation cũ có project vẫn chờ duyệt, auto-open có thể mở nhầm |

**Video mới từ kênh đang follow:** xem [Follow kênh](#follow-kênh).

API (header `X-Api-Key` như mọi route khác):

| Route | Ý nghĩa |
|---|---|
| `GET /api/notifications?limit=&before=` | `limit` 1–100 (mặc định 10), `before` là `next_cursor` của trang trước. Trả `items`, `unread_count`, `next_cursor` (null ở trang cuối) và `as_of` (đồng hồ Postgres lúc đọc). Số đếm, `as_of` và `items` đọc trong cùng một snapshot |
| `POST /api/notifications/:id/read` | đánh dấu một thông báo đã đọc (giữ `read_at` cũ nếu đã đọc); id không phải UUID trả 400, id không tồn tại trả 404 |
| `POST /api/notifications/read-all` | body `{"as_of": "<ISO>"}`, gửi lại `as_of` của lần đọc danh sách; chỉ đánh dấu thông báo có `created_at <= as_of` (không vượt quá `now()` của database). Body sai hoặc thừa trường trả 400. Trả `updated` |

## Follow kênh

Mỗi kênh trong bảng "Kênh" có công tắc **Follow** (`PATCH /api/profiles/:secUserId` với
`{"followed": true|false}`). Lane `channel-follow` của downloader, cứ mỗi `FOLLOW_POLL_MINUTES` phút
(mặc định 30, `0` là tắt lane), đọc trang đầu (`FOLLOW_PAGE_SIZE` video, mặc định 20) của từng kênh đang
follow, cách nhau `FOLLOW_CHANNEL_GAP_SECONDS` giây (mặc định 5). Mỗi video mới tạo một thông báo
"Video mới từ <kênh>" (khóa `new_video:<aweme_id>`); bấm vào mở `https://www.douyin.com/video/<aweme_id>`
ở tab mới. Lane chỉ ghi thông báo và watermark: không tạo job, không thêm dòng `videos`.

- **Watermark** (`profiles.follow_watermark`) là `create_time` của video mới nhất đã thấy. Lượt poll đầu
  sau khi bật follow chỉ ghi watermark và không báo gì, nên bật follow không đổ cả kho video cũ lên
  dashboard. Video ghim giữ `create_time` cũ nên không bao giờ vượt watermark. Watermark chỉ tiến khi
  mọi thông báo của lượt đó đã lưu.
- Bật follow cho kênh đang tắt follow đặt watermark về rỗng: lượt kế tiếp lại chỉ ghi mốc. Gửi
  `followed: true` cho kênh đang follow thì giữ watermark.
- **Bị chặn hoặc lỗi:** trang trả rỗng mà vẫn báo còn trang (cookie bị từ chối) hoặc parser lỗi thì
  kênh đó không tạo thông báo, watermark giữ nguyên, lượt sau thử lại; lane đi tiếp kênh kế.
- Poll dùng chung parser và cookie với lane enumerate, tức chung ngân sách request Douyin. Một kênh
  đang có job enumerate `pending` hoặc đang chạy thì bị bỏ qua tới lượt sau. Giữ nhịp poll thưa.
- Lỗi poll chỉ ghi log, không tạo thông báo. Bài chỉ có ảnh bị bỏ qua. Kênh chưa có video nào lấy giờ
  hiện tại làm mốc, nên video đầu tiên sau đó vẫn được báo.
- Lane chỉ chạy khi `LANES_ENABLED=true` (mặc định); lượt quét attention chạy ở mọi instance `nest`.
  Giá trị ngoài khoảng cho phép (`NOTIFY_SWEEP_SECONDS` 0–86400, `FOLLOW_POLL_MINUTES` 0–1440,
  `FOLLOW_CHANNEL_GAP_SECONDS` 0–3600, `FOLLOW_PAGE_SIZE` 1–50) làm `nest` không khởi động.

## Thao tác

Mọi thao tác đi qua `POST /api/dashboard/actions` (tối đa 100 video, trả `done` và `skipped` kèm lý
do từng video). Mỗi video một transaction, điều kiện được kiểm lại ở server.

| Thao tác | Điều kiện |
|---|---|
| Tải lại | video đang ở "Tải lỗi" (`videos.status = failed`); đặt lại về chờ tải với số lần thử mới, lane tải tự nhặt. Thanh thao tác hàng loạt chỉ hiện các nút hợp với giai đoạn của video đã chọn |
| Đưa vào localization | outbox đang `held` (chỉ đường này chuyển `held` sang `pending`) |
| Chạy tiếp từ bước lỗi | outbox `dispatched`, run của generation hiện tại ghi `failed`, không còn workflow mở, không đang render. Giữ nguyên generation và các bước đã xong: dashboard chỉ đặt dòng outbox về `pending`, starter thấy workflow `video-<id>-g<n>` đã `FAILED` thì reset nó về bước lỗi (Temporal chạy lại từ đó, các bước trước lấy kết quả từ lịch sử). Chỉ dùng được khi run lỗi ở một activity; lỗi trong code workflow phải "Chạy lại" |
| Chạy tiếp, bỏ qua lọc | Video ở "Bỏ qua" vì một bộ lọc cho phép bỏ qua (hiện chỉ `skipped_ad`, danh sách `BYPASSABLE_SKIPS` ở dashboard và starter), outbox `dispatched`, không còn workflow mở, Temporal đọc được. Giữ nguyên generation: dashboard đặt outbox về `pending` kèm `bypass_skips = true`; starter thấy workflow đã `COMPLETED` thì reset nó về bước lọc (activity trong `SKIP_CHECKS`), xoá dòng run bị bỏ qua; bước lọc đọc cờ và cho video đi tiếp. Các bước đã chuẩn bị (tách nhạc, nhận diện lời thoại, phụ đề) lấy từ lịch sử, không chạy lại. Không áp dụng cho `skipped_no_video` (bài chỉ có hình): bước kiểm tra đó nằm trước điểm reset. "Chạy lại" tạo generation mới với cờ tắt |
| Chạy lại | outbox `dispatched` hoặc `dead`, không còn workflow mở nào (kể cả canary), Temporal đọc được, không đang render. Tạo generation mới (hiện tại + 1) cho cả run. Không chạy lại `rejected`. Có ở "Đã trả về": bỏ bản đang sửa dở và dịch lại từ đầu; muốn giữ bản đó thì dùng "Mở Studio" |
| Duyệt | một video mỗi lần, đúng revision admin đang xem, chưa có thay đổi chưa lưu, đã xác nhận nếu còn mismatch, không đang render |
| Trả về | đang chờ duyệt, chưa đăng, không đang render; xóa dòng render của generation này |
| Render lại | render đang `failed` hoặc `rendered` |
| Đánh dấu / bỏ đánh dấu đã đăng | video đã render; đánh dấu chỉ có hiệu lực một lần, giữ platform và link cũ |
| Mở Studio | ghi yêu cầu, worker trên máy mở Studio |

Duyệt gắn với revision: nếu một revision mới được lưu trước khi worker render xong, render báo bản
đã đổi sau khi duyệt thay vì dựng bản chưa duyệt.

## Badge sức khỏe

Thanh trên cùng, poll 10 giây: Postgres, Redis, cookie Douyin, Temporal, MinIO, VoiceStudio, tám
hàng đợi Temporal (`stt`, `tts`, `ingest`, `media`, `render`, `llm`, `io`, `workflows`, đo bằng poller còn
tươi), worker review trên máy (heartbeat; quá 2 phút là `down`) và đĩa (dưới 20 GB `degraded`, dưới
5 GB `down`). VoiceStudio và đĩa lấy từ heartbeat của worker review, không phải từ container.
Tắt `reup-voice-worker` thì `stt` và `tts` đỏ; tắt VoiceStudio thì badge VoiceStudio đỏ (khi worker
review còn chạy). Tắt worker review thì badge worker đỏ, còn VoiceStudio và đĩa chuyển `unknown` vì
số liệu cũ không được hiện như sự thật.
Badge chỉ đọc heartbeat tên `review-worker` (worker trên Mac). Một máy render Windows
([windows-render-worker](windows-render-worker.md)) ghi heartbeat riêng tên `render-worker-win`,
chưa hiện trên dashboard; xem bằng `select name, seen_at from localization.host_workers`.

## Giới hạn

- Không hủy một run localization (dùng Temporal UI); downloader giữ Temporal chỉ đọc.
- "Chạy lại" luôn là một generation mới chạy từ đầu; muốn giữ các bước đã xong thì dùng "Chạy tiếp từ bước lỗi" (chỉ cho run đã lỗi ở một activity). Reset chạy lại cả các activity chạy song song với bước lỗi mà xong sau nó.
- Nút **Mở Studio** chỉ mở Studio trên máy chạy dashboard và thay Studio đang mở (có sao lưu).
- Một người dùng; không có đăng nhập riêng. Phát hành ở MVP là đánh dấu tay.
- Media (video gốc, bản cuối, SRT) phát và tải qua link ký HMAC ngắn hạn, cần `DASHBOARD_MEDIA_SECRET`
  (tối thiểu 32 ký tự); thiếu khóa thì media trả 503. Các bản render theo revision được giữ
  trong MinIO, không dọn tự động.

## Truy cập từ xa

Mọi cổng host bind `127.0.0.1`. Để xem từ ngoài, dùng cloudflared tunnel:

- Tunnel **chỉ** trỏ tới `http://localhost:5173` (nginx của web, proxy `/api` và `/internal`).
- Không bao giờ tunnel: 3300 (API), 3002 (Studio), 3310 (review-bridge), 5433 (Postgres), 6379
  (Redis), 9000/9001 (MinIO), 7233/8233 (Temporal), 3100 (Langfuse).
- Bật Cloudflare Access cho hostname **trước** khi mở tunnel: `VITE_API_KEY` nằm trong bundle của
  web, nên bất kỳ ai tới được trang đều dùng được API. Điều này chỉ an toàn khi các cổng khác đã
  bind loopback.
- Qua tunnel, nút Mở Studio vẫn mở Studio trên máy host, không phải trên máy đang xem.

## Sản phẩm và video Douyin (`#/products`)

Trang **Sản phẩm** gợi ý sản phẩm Shopee đáng làm, rồi tìm video Douyin của đúng sản phẩm đó để đưa
vào localization. API: `GET /api/products/suggestions`, `POST /api/products/lookup`,
`POST|GET /api/products/matches`, `GET /api/products/matches/:id`,
`POST /api/products/matches/:id/approve`; worker dùng `POST /internal/product-matches/claim` và
`POST /internal/product-matches/:id/result`.

1. Nhập một ngách (ví dụ "máy xay ăn dặm"), có thể kèm khoảng giá. Downloader gọi `market.php` của
   addlivetag (tối đa 100 sản phẩm, xếp theo bán 30 ngày), bỏ sản phẩm dưới giá sàn và sản phẩm không
   chứa đủ các từ của từ khoá, rồi chấm điểm theo hoa hồng mỗi đơn, `sold30d` và growth. Bấm "Xem thành
   phần điểm" để xem lý do. Hoặc dán link Shopee vào ô **Tra cứu** (`product-data.php`).
2. Bấm **Tìm video Douyin**. Downloader tạo một yêu cầu ghép (`pending`). Mỗi sản phẩm chỉ có một yêu
   cầu mở; bấm lại thì trả yêu cầu đang mở.
3. Worker host `reup-product-match-worker` nhận yêu cầu (`running`). Nó nhờ LLM của Localizer tạo 3 từ
   khoá tiếng Trung, tìm trên Douyin bằng Douyin_Spider và cookie trong Redis, rồi xếp hạng. Mỗi từ khoá
   tìm 2 lượt: 32 video theo 综合 (liên quan) và thêm 16 video theo 最多点赞 (nhiều like nhất) để không
   sót video viral. Video trùng giữ lượt tìm đầu tiên. Like không vào điểm. Bậc chữ trên mô tả đứng
   trước: khớp mã mẫu, rồi chỉ khớp hãng, rồi không khớp. Trong cùng bậc thì xếp theo độ giống SigLIP
   giữa ảnh bìa và vùng sản phẩm cắt khỏi ảnh chính. Downloader lưu ảnh bìa vào MinIO và chuyển yêu cầu
   sang `done` (hoặc `failed` kèm lỗi).
4. Trang duyệt `#/products/match/<id>` tự tải lại mỗi 3 giây tới khi xong. Số like hiện trên từng ảnh
   bìa. Ô **Sắp xếp** (Mặc định theo điểm / Nhiều like nhất) và ô **Like tối thiểu** chỉ đổi cách xem:
   video đã tick mà bị lọc ẩn vẫn được đưa vào. Nhìn ảnh bìa, tick video đúng sản phẩm (tối đa 50 một
   lần) rồi bấm **Đưa vào localization**. Video vào collection riêng của sản phẩm (`kind='product'`) và
   vào pipeline với `localize=true`: tải xong thì hàng outbox là `pending`, không vào hàng `held`. Điểm
   cao chưa chắc là đúng sản phẩm, người duyệt là chốt chặn cuối.

Chạy thật ngày 2026-11-27 (máy này, trước khi có lượt 最多点赞): yêu cầu BFM-045KN xong sau 34 giây với
63 ứng viên, yêu cầu QSJ-D02Q1 xong sau 59 giây với 80 ứng viên. Cùng ngày, chạy CLI cho combo The
Ordinary với cùng từ khoá: chỉ lượt 综合 cho 59 ứng viên, 21 video từ 1.000 like; thêm lượt 最多点赞 cho
65 ứng viên, 26 video từ 1.000 like.

### Bật worker ghép

Một lần: `cd services/product-match && uv sync`, và `git submodule update --init src/Douyin_Spider`.
Sau đó `scripts/start-all.sh` chạy worker dưới pm2 cùng các worker host khác. Chỉ chạy riêng worker này:
`pm2 start ecosystem.config.cjs --only reup-product-match-worker`. Không có pm2 thì chạy thẳng
`services/product-match/.venv/bin/product-match-worker` từ gốc repo. Khoá `flock` chặn instance thứ
hai. `pm2 stop` hoặc `reload` app này có thể chờ tới 10 phút, vì worker làm xong yêu cầu đang chạy rồi
mới thoát.

Worker không đọc file `.env`. Nó lấy cấu hình qua `docker compose config`: `API_KEY` và `REDIS_URL` của
`nest`, `OPENROUTER_BASE_URL`, `OPENROUTER_API_KEY`, `LOCALIZER_MODEL`, `LOCALIZER_REASONING` của
`worker-agents`. Vì vậy `nest` và Redis phải đang chạy. Cookie Douyin đọc từ key Redis
`douyin:cookie:current` cho mỗi yêu cầu. Extension đẩy cookie qua `POST /internal/cookie`, nên đổi cookie
không cần khởi động lại worker. Lần đầu worker tải SigLIP (`ViT-B-16-SigLIP`) và OWLv2 về cache của
Hugging Face.

Biến môi trường của downloader: `ADD_LIVE_TAG_API_KEY` (tối thiểu 16 ký tự, để bộ che log đăng ký được).
Thiếu biến này thì route gợi ý và tra cứu trả 503, các phần khác vẫn chạy. Key chỉ đi trong header
`X-API-Key` từ server, không tới trình duyệt. Ảnh bìa chỉ được lưu khi `STORAGE_BACKEND=s3`, và chỉ mở
qua link ký của `DASHBOARD_MEDIA_SECRET`.

### Giới hạn

- **Dữ liệu addlivetag** chỉ là phần addlivetag đã thu thập về ngách đó, không phải toàn bộ Shopee. Mỗi
  lần tìm lấy tối đa 100 sản phẩm. Growth chỉ được tính khi sản phẩm đã theo dõi từ 7 ngày; dưới mức đó
  trang ghi "chưa đủ dữ liệu". Growth âm không làm giảm điểm. Tra cứu link chỉ trả 1 ảnh chính. Khi
  addlivetag trả 429 hoặc hết hạn mức, trang hiện nguyên văn lỗi, không có dữ liệu giả.
- **Điều khoản**: dữ liệu addlivetag có điều khoản phi thương mại, và Douyin_Spider không có LICENSE.
  Người dùng đã chấp nhận cả hai rủi ro này khi duyệt plan (2026-11-26).
- Mỗi lúc worker chỉ chạy một yêu cầu với một cookie, và giãn 2 giây giữa các lần gọi Douyin. Một yêu cầu
  có lease 10 phút. Sau 3 lần nhận mà vẫn không xong thì yêu cầu chuyển `failed`, nhưng chỉ khi còn worker
  gọi claim. Không có worker thì yêu cầu vẫn hiện `running`.
- Duyệt một video đã có trong hệ thống sẽ chuyển nó sang collection của sản phẩm.

### Douyin_Spider hỏng khi Douyin đổi chữ ký

`src/Douyin_Spider` là git submodule, ghim một commit (hiện tại `d151f9c`). Khi tìm kiếm lỗi chữ ký
(`product_matches.error` ghi lỗi Douyin, cookie vẫn còn hạn), đổi sang một commit mới hơn:

```bash
cd src/Douyin_Spider && git fetch origin && git checkout <commit>
cd ../.. && git add src/Douyin_Spider
pm2 reload reup-product-match-worker   # hoặc dừng rồi chạy lại worker
```

Rồi thử lại một sản phẩm đã biết kết quả (BFM-045KN) trước khi commit con trỏ submodule mới.

## Đổi trang phục (`#/outfit`)

Tab **Đổi trang phục** dựng từng bước một video nhảy có đổi trang phục, trên một canvas node (kéo thả,
nối dây). Bạn tải lên một ảnh nhân vật, N ảnh trang phục (theo thứ tự mặc, tối đa 20) và, nếu muốn,
một ảnh nền. Đoạn nhảy đầu giữ nguyên trang phục gốc của nhân vật; mỗi trang phục sau là một đoạn mới,
nên N trang phục cho N+1 đoạn. Khung hình ở điểm cắt của một đoạn là đầu vào của đoạn sau, nên dáng người
được nối tiếp. Cuối cùng các đoạn được ghép bằng cắt thẳng hoặc chớp trắng. Tool này độc lập với pipeline
reup: chỉ dùng chung dashboard, API NestJS, Postgres, storage và kiểu worker trên host.

Ai làm gì:

- `nest` giữ bốn bảng `outfit_projects`, `outfit_nodes`, `outfit_edges`, `outfit_jobs` (migration
  `261202-outfit-projects.sql` rồi `261203-outfit-node-canvas.sql`), API `api/dashboard/outfit/*`, luật
  nối dây, file trong storage và link ký (`POST /api/dashboard/media-links/outfit`, cần
  `DASHBOARD_MEDIA_SECRET`).
- `reup-outfit-worker` (pm2 trên host) nhận job qua `internal/outfit-jobs/*`, gọi nhà cung cấp ảnh và
  video, cắt khung và ghép bằng ffmpeg. Mỗi lúc một job, một instance. Worker chỉ đọc `kind` và `input`
  của job, không biết gì về canvas.
- `muse2api` (service compose, profile `outfit`) là nhà cung cấp đầu tiên: cổng OpenAI-compatible tới
  muse.ai, đăng nhập bằng cookie của tài khoản muse.ai.

### Các loại node

| Node | Ô đầu vào (bên trái) | Làm gì |
|---|---|---|
| **Ảnh nhân vật**, **Ảnh outfit**, **Ảnh background** | không có | ảnh đã tải lên; thêm từ thanh công cụ thì chọn file ngay |
| **Gen ảnh** | `Nhân vật / frame` (bắt buộc), `Outfit`, `Background` (không bắt buộc) | sửa ảnh bằng nhà cung cấp ảnh; **START** khi ô đầu nối từ Ảnh nhân vật, **SWAP** khi nối từ Cắt frame hoặc Gen ảnh |
| **Gen video** | `Ảnh` (một Gen ảnh) | biến ảnh thành video nhảy |
| **Cắt frame** | `Video` (một Gen video) | chọn điểm cắt; worker cắt đúng khung đó ra ảnh (miễn phí) |
| **Ghép video** | `Clip` (2 trở lên, có thứ tự) | ghép các clip; clip từ Cắt frame bị cắt ở điểm cắt, clip từ Gen video dùng cả video |

Luật nối dây: mỗi ô nhận đúng loại node ghi trong bảng, ô thường chỉ một dây, không nối vào chính nó và
không tạo vòng. Canvas không vẽ dây sai luật và báo lý do ở đầu trang; server cũng từ chối (400 hoặc 409),
nên không có cách nào lách. Kéo từ chấm bên phải của một node vào một ô bên trái của node khác để nối;
chọn dây hoặc node rồi bấm Delete để gỡ, hoặc bấm ✕ trên node. Kéo node để xếp lại; vị trí được lưu ngay.
Nút **Sắp xếp lại** trên thanh công cụ xếp mọi node từ trái sang phải theo dây nối: mỗi node nằm bên phải
mọi node nó cần, ảnh tải lên nằm ngay cột trước node dùng nó, rồi canvas thu vừa khung. Nút chỉ đổi vị trí
(lưu ngay, không hỏi), không reset gì. Mỗi node xử lý (Gen ảnh, Gen video, Cắt frame, Ghép video) có nhãn
**Bước N** theo thứ tự chạy được suy ra từ dây nối; node ảnh tải lên không có số. Tên node ("Gen ảnh 2") vẫn đếm từ trái sang phải, nên sau khi
sắp xếp lại tên có thể đổi; số Bước chỉ đổi khi dây nối đổi.

### Các bước trên tab

1. **Tạo dự án.** Nhập tên, chọn ảnh nhân vật, các ảnh trang phục (nút mũi tên để đổi thứ tự) và ảnh nền
   nếu có. Dự án mở ra trên canvas với chuỗi đã nối sẵn, mỗi đoạn một cột từ trái sang phải (tên node
   đếm từ 1): Gen ảnh 1 là START từ ảnh nhân vật (và ảnh nền nếu có), giữ trang phục gốc → Gen video 1 →
   Cắt frame 1; Gen ảnh k+1 là SWAP (khung cắt của đoạn trước + outfit k) → Gen video k+1 → Cắt frame
   k+1 (đoạn cuối không có Cắt frame); một node Ghép video nhận các Cắt frame rồi video cuối. Trong mỗi
   cột, Gen ảnh ở trên, Gen video ở giữa, Cắt frame ở dưới; ảnh outfit k nằm phía trên cột của đoạn k,
   ngay bên trái Gen ảnh k+1 mà nó nối vào; ảnh nhân vật (và ảnh nền phía trên nó) ở ngoài cùng bên
   trái, Ghép video ở ngoài cùng bên phải. Cách xếp này chỉ áp dụng cho dự án tạo mới; dự án cũ giữ vị
   trí cũ (bấm **Sắp xếp lại** nếu muốn).
2. **Gen ảnh.** Bấm **Chạy** trên node. Mỗi lần chạy là một biến thể trong dải ảnh nhỏ của node (bấm vào
   ảnh để mở cỡ thật). Bấm **Dùng bản này** ở biến thể muốn dùng; đó là thứ chảy xuống các node sau.
3. **Gen video.** **Chạy**, xem, rồi **Dùng bản này**. Nên so khung đầu của video với ảnh: video phải bắt
   đầu đúng từ ảnh đó.
4. **Cắt frame.** **Chọn điểm cắt**, kéo thanh trượt hoặc dùng **◀ 1 khung** / **1 khung ▶**, rồi
   **Đặt điểm cắt tại đây**. Nên chọn khung có dáng rõ, thấy cả chân. Khung cắt xong là đầu vào SWAP của
   đoạn sau.
5. Lặp lại 2 đến 4 cho từng đoạn, theo thứ tự.
6. **Ghép video.** Chọn **Cắt thẳng** hoặc **Chớp trắng**, bấm **Chạy**. Đổi thứ tự clip bằng mũi tên
   trên node. Mỗi lần ghép là một biến thể có **Tải mp4**; **Dùng bản này** đánh dấu bản cuối. Video ra
   là 24 fps, cỡ theo đoạn đầu, tiếng là track im lặng stereo 48 kHz (tiếng gốc của các clip bị bỏ).
   Chớp trắng ngắn hơn cắt thẳng 0,25 giây ở mỗi chỗ nối.

Có thể thêm node từ thanh công cụ trên canvas và nối lại tuỳ ý, ví dụ thêm một Gen video thứ hai cho cùng
một ảnh, hay đưa một Gen video qua Cắt frame để cắt bớt đoạn cuối.

**Prompt.** Gen ảnh và Gen video có prompt riêng từng node, sửa bằng **Sửa prompt**. **Prompt mặc định**
điền prompt hợp với cách nối hiện tại: START_ORIGINAL (giữ nguyên trang phục gốc, dáng đứng trung tính,
khung 9:16) khi Gen ảnh chỉ nối Ảnh nhân vật, START khi có thêm Ảnh outfit, SWAP (chỉ đổi trang phục, giữ
nguyên thế chân, vị trí và cỡ người trong khung của ảnh đầu) khi nối từ một khung cắt, DANCE cho Gen video
(mở đầu bằng yêu cầu "ảnh là khung đầu chính xác của video" để chỗ nối không nhảy dáng). Bản `_BG` được
dùng khi Gen ảnh START có dây nối từ Ảnh background, và cho SWAP và DANCE khi dự án có node Ảnh background
(nối hay chưa). Nối lại dây **không** tự đổi prompt: một Gen ảnh thêm từ thanh công cụ
mang prompt SWAP, nên nếu nối nó vào Ảnh nhân vật thì bấm **Prompt mặc định** trước khi Chạy.

**Đổi lựa chọn và reset.** Khi đầu ra của một node đổi (chọn biến thể khác, đổi hay bỏ điểm cắt), mọi
node phía sau nó mất bản đã chọn (Cắt frame mất cả điểm cắt) và job đang mở của chúng bị huỷ. Khi đầu vào
của một node đổi (nối, gỡ hay đổi thứ tự dây vào nó), chính node đó cũng bị reset, rồi mọi thứ phía sau.
Xoá một node cũng reset mọi node nó nối vào và mọi thứ phía sau. Sửa prompt hay kéo node không reset gì. Lịch sử job vẫn giữ. Trước khi gửi, trang liệt kê những node sẽ
bị xoá kết quả và chờ bạn xác nhận; bấm **Hủy** thì không gì được gửi. Biến thể tạo từ đầu vào cũ bị đánh
dấu và không chọn được nữa; hãy Chạy lại. Không xoá được node đang có job chờ hoặc đang chạy (huỷ job
trước).

**Chi phí.** Chỉ nút **Chạy** trên Gen ảnh và Gen video gọi trả phí tới muse.ai, mỗi lần bấm một lần.
Không có nút chạy cả chuỗi; mỗi node chỉ có một job mở tại một lúc (bấm đúp không gửi hai lần). Worker
không tự gửi lại một generation đã trả phí. Video có task id được lưu ngay sau khi gửi, nên nếu worker chết
giữa chừng thì lần nhận lại sẽ chờ tiếp đúng task đó. Cắt khung và ghép chạy trên máy, không tốn phí.

### Chạy muse2api và nạp cookie

1. Trong `.env`, đặt `MUSE2API_API_KEY` và `MUSE2API_ADMIN_KEY`, mỗi cái tạo bằng `openssl rand -hex 24`.
   Đặt cả hai trước lần khởi động đầu: để trống thì muse2api tự sinh key mà worker không đọc được.
2. Lấy submodule một lần: `git submodule update --init src/muse2api`.
3. Khởi động: `docker compose up -d muse2api` (stack lite: `scripts/lite.sh compose up -d muse2api`).
   Cổng `127.0.0.1:18610`. Container khỏe khi Chromium bên trong đã chạy; `/readyz` chỉ báo `ready` sau
   khi có tài khoản.
4. Đăng nhập muse.ai trong trình duyệt, xuất cookie của muse.ai bằng một extension (JSON của
   Cookie-Editor hoặc EditThisCookie, hoặc file `cookies.txt`), lưu ra **ngoài** repo, rồi:

   ```bash
   node scripts/muse2api-import-cookies.mjs <file-cookie> --label main
   ```

   Lệnh in id tài khoản (`acc_...`) và chỉ in **tên** cookie, không in giá trị. Xoá file cookie sau khi
   nạp: đó là một phiên đăng nhập còn sống.
5. Khi phiên muse.ai hết hạn, job báo lỗi kiểu `upstream_auth_failed` và trang gợi ý nạp lại cookie.
   Xuất cookie mới rồi chạy `node scripts/muse2api-import-cookies.mjs <file-cookie> --replace <acc_id>`.
   Không cần khởi động lại muse2api hay worker.

Cookie nằm dạng chữ thường trong volume Docker `muse2api_data`, ngoài cây làm việc. Key của muse2api
chỉ nằm trong môi trường của worker, không vào bundle web và không vào `nest`.

### Biến `.env`

| Biến | Dùng ở | Ý nghĩa |
|---|---|---|
| `MUSE2API_API_KEY` | muse2api, worker | key gọi cổng; có giá trị thì `start-all.sh` mới chạy `reup-outfit-worker` |
| `MUSE2API_ADMIN_KEY` | muse2api, script nạp cookie | key của `/admin/*`; trống thì dùng luôn API key |
| `OUTFIT_DEFAULT_IMAGE_PROVIDER`, `OUTFIT_DEFAULT_VIDEO_PROVIDER` | `nest`, worker | nhà cung cấp của dự án mới (mặc định `muse2api`); dự án giữ lựa chọn riêng |
| `OUTFIT_UPLOAD_MAX_BYTES` | `nest` | cỡ tối đa của một ảnh tải lên (mặc định 20 MB). nginx của `web` cho mỗi lần tạo dự án tối đa 450 MB |

Worker không đọc `.env` trực tiếp mà đọc qua `docker compose --profile outfit config` (như các worker
host khác): `API_KEY` và cổng của `nest`, `MUSE2API_API_KEY` và cổng của `muse2api`.
`MUSE2API_BASE_URL` và `MUSE2API_API_KEY` trong môi trường của tiến trình được ưu tiên hơn.

### Chạy `reup-outfit-worker`

Một lần: `cd services/localization && uv sync`. Sau đó `scripts/start-all.sh start` (hoặc
`scripts/lite.sh start` cho stack lite) chạy worker cùng các worker host khác, nếu `.env` có
`MUSE2API_API_KEY`. Chỉ chạy riêng worker này trên stack lite:

```bash
COMPOSE_FILE=docker-compose.lite.yml COMPOSE_ENV_FILES=.env,.env.lite \
  pm2 start ecosystem.config.cjs --only reup-outfit-worker --update-env
```

Bỏ hai biến đầu với stack đầy đủ. Thiếu chúng trên stack lite thì worker đọc nhầm cấu hình của stack đầy
đủ. Worker log `polling http://127.0.0.1:3300 every 5 s` khi sẵn sàng (`pm2 logs reup-outfit-worker`).
Một khoá chặn instance thứ hai. `pm2 stop` hoặc `reload` chờ job đang chạy xong (tối đa 30 phút, bằng
lease); Ctrl-C lần hai thì thoát ngay và job được nhận lại sau khi hết lease (tối đa 3 lần). Thứ tự
deploy khi đổi code: `nest` trước, worker sau. Đổi `nginx.conf` thì build lại `web`.

### Thêm một nhà cung cấp

1. Trong `services/localization/src/localization/outfit/`, viết một lớp theo protocol `ImageProvider`
   và/hoặc `VideoProvider` trong `providers.py`. Lỗi đáng thử lại là `TransientProviderError`, lỗi
   không đáng thử lại là `PermanentProviderError`. Một provider video gọi `on_submitted(task_id)` ngay
   khi đã gửi một task trả phí, và có `resume(task_id)` để chờ tiếp task đó mà không gửi lại.
2. Thêm cấu hình của nó vào `OutfitSettings` (`settings.py`) và đăng ký tên trong `IMAGE_PROVIDERS` /
   `VIDEO_PROVIDERS` của `registry.py`. Các hàm bước (`steps.py`) và vòng lặp worker không cần sửa.
3. Đặt `OUTFIT_DEFAULT_*_PROVIDER` bằng tên mới (dự án đã có thì đổi qua `PATCH
   /api/dashboard/outfit/projects/:id`; tab không còn ô chọn nhà cung cấp), rồi reload worker. Tên lạ
   hoặc thiếu cấu hình thì worker báo lỗi ngay khi khởi động, không đợi tới job đầu.

### Chạy thật ngày 2026-12-03

Hai lần chạy trên stack lite, tài khoản muse.ai `main`, nhân vật áo len đỏ, 2 trang phục
(`outfit-02.png`, `outfit-03.png`), không ảnh nền. Mỗi lần gọi trả phí chạy đúng một lần, không lỗi.

**Canvas node** (bản hiện tại): 3 Gen ảnh và 3 Gen video, tổng 6 lần gọi trả phí. Theo log của worker,
ảnh mất 43 đến 49 giây, video 82 đến 98 giây, cắt khung 2 giây, ghép 5 giây. Cả ba video đều 8,04 giây
720x1280 24 fps. Cắt ở khung 60 (2,5 giây) của Cắt frame 1 và Cắt frame 2; bản ghép cắt thẳng dài 13,04
giây (2,5 + 2,5 + 8,04), chớp trắng 12,54 giây. Kết quả:

- Gen ảnh 1 (START_ORIGINAL) giữ đúng áo len đỏ và quần jean gốc.
- Khung đầu của video 1 và video 2 giống hệt ảnh của nó, nên chỗ nối thứ nhất liền dáng (dang tay, đứng
  thẳng). Video 3 bắt đầu đúng dáng (dang tay, một chân co) nhưng người nhỏ hơn và lùi trong khung, nên
  chỗ nối thứ hai hơi giật về cỡ người. Vẫn nên so khung đầu và Chạy lại Gen video khi lệch nhiều.
- Ảnh SWAP giữ dáng tay và thế chân của khung cắt, giữ phông studio; cỡ người xê dịch chút ít.

**Danh sách cũ** (trước canvas, cùng ngày): 5 lần gọi trả phí, video 1 là 8 giây 704x1248, video 2 là
**10 giây** 720x1280. muse.ai không trả cố định 8 giây 720x1280; thời lượng và cỡ thật được đo bằng ffprobe
và bước ghép chuẩn hoá theo đoạn đầu, nên vẫn ghép đúng. Lần đó video 2 bắt đầu ở dáng tay buông dù ảnh
SWAP dang tay; prompt DANCE hiện tại thêm yêu cầu "khung đầu chính xác" vì vậy.

Chung cho cả hai: ảnh sửa ra nhỏ (498x885 WEBP) mà video từ ảnh đó vẫn nét. Dấu mờ hay logo trong ảnh
trang phục có thể bị chép sang ảnh ra (dấu ✦ ở góc `outfit-03.png` bị chép trong lần thử 2026-12-02, hai
lần này thì không); nên dùng ảnh trang phục sạch.

## Vận hành

`scripts/start-all.sh` khởi động Docker và các tiến trình pm2 (`reup-voice-worker`,
`reup-ingest-worker`, `reup-review-auto-open`, `reup-review-worker`, `reup-product-match-worker`, và
`reup-outfit-worker` khi `.env` có `MUSE2API_API_KEY`). Đổi code `nest` hoặc `web` thì build lại image
(`docker compose up -d --build --no-deps nest web`). Chi tiết worker review, Chrome và render:
[review-companion](review-companion.md). Màn hình Workspace 2D đã gỡ; xem
[agent-workspace](agent-workspace.md).

## Tách nhạc trên GPU (`reup-ingest-worker`)

Bước `ingest` (Demucs tách giọng khỏi nhạc) chạy ở một worker pm2 trên máy, queue `ingest`, dùng GPU
Apple (MPS). Trong container nó chỉ có CPU của máy ảo Docker (5 nhân, chia với mọi việc khác), và một
video 6,6 phút từng mất hơn 16 phút; trên host đo được khoảng 2,3 đến 2,6 lần nhanh hơn CPU host, kết
quả giống nhau (SNR 98 đến 100 dB khi tắt dịch ngẫu nhiên).

- Cài một lần: `scripts/setup-host-demucs.sh` (Python riêng với torch 2.6.0, vì torch 2.5.1 của dự án
  không chạy Demucs trên MPS; trọng số lấy theo URL và sha256 trong Dockerfile). Kết quả nằm ở
  `services/localization/.host-demucs/`, không vào git.
- Chạy: `scripts/start-all.sh` đã gồm nó và chờ tới khi nó báo đang phục vụ queue `ingest`. Nếu MPS
  lỗi, lệnh `demucs-host` tự chạy lại bằng CPU của host.
- Tắt `reup-ingest-worker` thì bước tách nhạc của run mới **chờ mãi** (như `stt` và `tts` khi tắt
  `reup-voice-worker`) và badge "Tách nhạc (GPU)" đỏ. Run bắt đầu trước khi có queue này vẫn gửi
  `ingest` sang queue `media`, nên container `worker-media` vẫn phục vụ `ingest` cho chúng.

## Chạy tuần tự các video đang giữ

Video `held` được thả vào localization từng cái một, và không có tiến trình nào polling: migration
`261113-sequential-queue` đặt trigger trong Postgres. Khi không còn video nào do hàng đợi này thả mà
chưa xong (`auto_queue_inflight` trống), video cũ nhất (id nhỏ nhất, tức tập đầu của một series)
chuyển từ `held` sang `pending`, ghi vào log hành động với `source: auto_queue`, và starter nhận
nó như một video bình thường. Hàng đợi tiếp tục khi một trong các sự kiện sau xảy ra cho video đang chạy:

- `publish` ghi dòng `localization.runs` (mọi kết quả: chờ duyệt, cần người xem, **lỗi**, bỏ qua), nên
  video lỗi không chặn video sau;
- dòng outbox thành `rejected` hoặc `dead`, tức không bao giờ tới được workflow;
- một dòng outbox mới thành `held` khi hàng đợi đang trống (video đầu tiên, hoặc video vừa tải xong).

Hệ quả: kênh tắt "Tự localize" vẫn có video `held`, nhưng chúng sẽ lần lượt chạy; video bạn tự bấm
"Đưa vào localization" chạy song song bên cạnh và không làm hàng đợi tiến lên. Một workflow chết mà
không ghi `runs` (quá hạn 14 ngày, bị hủy trong Temporal) làm hàng đợi đứng; sự kiện tiếp theo sau 14
ngày tự gỡ, còn muốn chạy ngay thì chạy
`DELETE FROM auto_queue_inflight; SELECT auto_queue_release_next();`.

### Bật/tắt hàng đợi

Công tắc "Tự chạy video đang giữ khi video trước tới bước chờ duyệt" ở đầu dashboard (migration
`261114-auto-queue-switch`, bảng `auto_queue_settings`, API `GET`/`PUT /api/dashboard/auto-queue`):

- **Tắt:** video đang chạy vẫn chạy tới hết, nhưng khi nó xong thì không thả video nào; video `held`
  mới cũng đứng yên.
- **Bật:** nếu không có video nào của hàng đợi đang chạy, video `held` cũ nhất được thả ngay; sau đó
  hàng đợi chạy như trên.

Dùng công tắc thay cho việc gỡ trigger. Gỡ trigger bằng tay (chạy file `.down.sql` mà không xóa dòng
trong `applied_migrations`) làm `apply-migrations.sh` tưởng hàng đợi vẫn còn. Đó là tình trạng đã gặp
từ 2026-11-13 tới 2026-11-14; lúc sửa, công tắc được đặt ở trạng thái tắt.
