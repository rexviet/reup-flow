# Spike: đọc phụ đề qua Codex CLI thay cho OpenRouter (bước 2 và 3)

Ngày 2026-12-05. Spike đo đạc, không sửa code repo. Toàn bộ script, khung hình và kết quả nằm ở `/private/tmp/claude-501/s/740236331721/scratchpad/codex-spike/`.

## Đã chạy gì

- Mỗi lời gọi là một tiến trình `codex exec --ephemeral --skip-git-repo-check -s read-only --json -i <ảnh>... -`, chạy từ một thư mục trống. Prompt được đưa qua stdin.
- Prompt là `SUBTITLES_PROMPT` lấy từ bản đã commit (`git show HEAD:.../vision_ocr.py`). Production chèn dòng "Frame at X ms" trước từng ảnh. `codex exec` không chèn chữ xen giữa ảnh được, nên script thêm ở cuối prompt một danh sách "Image 1: Frame at X ms ...". Đây là điểm khác duy nhất so với production.
- Câu trả lời được kiểm bằng đúng cách production làm: bỏ hàng rào ```json, validate bằng pydantic `SubtitleReadings` (contracts ở HEAD, chưa bị sửa), rồi so dãy time_ms phải khớp đúng các khung đã gửi.
- Khung hình được cắt bằng ffmpeg giống hệt `source_frame` ở HEAD: cắt dải phụ đề theo `subtitle_band`, scale về 1024 px chiều ngang, `-q:v 3`, cùng các mốc thời gian đã có trong cache.
- Mẫu chạy theo yêu cầu đã mở rộng: các video gold có cache. Mỗi video lấy tối đa 3 batch bước 3 và 3 lời gọi bước 2, rải đều theo thời lượng video. Chạy 4 lời gọi song song.
- Model thực sự trả lời là **gpt-6.1-sol**, mức reasoning mặc định medium, provider openai (theo header của `codex exec`). Đây là model mặc định trong config của Codex, và nó nhận ảnh bình thường.
- Spike **dừng giữa chừng vì hết hạn mức gói ChatGPT** (xem phần hạn mức). Đã xong 378 lời gọi thành công trên 65/83 video. Thí nghiệm batch 24/32/mosaic chưa kịp chạy.

## Lưu ý về tham chiếu

- Cache bước 3 (`subtitle-speech/`) khớp đúng khóa hash của HEAD (`subtitle-speech-1`), nên khung hình và mốc thời gian giống hệt production.
- Cache bước 2 (`source-evidence/`) không khớp hash với transcript hiện có, với cả `source-subtitles-2` lẫn `-3`. Có thể lúc chạy dùng transcript hoặc dải band khác. Cache này cũng chỉ lưu các câu khác nhau và không rỗng. Vì vậy script suy lại lưới 8 khung đều nhau từ các mốc trong cache: mọi mốc tham chiếu nằm đúng trên lưới, còn các khung rỗng ở giữa chỉ là gần đúng. Bước 2 chỉ được chấm ở các mốc có trong cache, tức toàn khung có chữ. Cache có dưới 2 câu đọc thì bị bỏ qua.
- Có thể một phần cache bước 2 đã được đọc bằng prompt bản chưa commit (có thêm luật bỏ thẻ tên, thẻ thời gian, hashtag...), trong khi Codex chạy bằng prompt HEAD.

## Độ chính xác (chỉ so chữ Hán, U+3400–4DBF và U+4E00–9FFF)

Tổng: 1.632 khung, khớp tuyệt đối 94,0%. Codex **không lần nào** bịa chữ vào khung mà tham chiếu rỗng (extra = 0).

| Bước | Khung | Khớp tuyệt đối | CER | Sót (tham chiếu có chữ, Codex rỗng) | Thừa |
|---|---|---|---|---|---|
| Bước 3 complete_transcript | 1.119 | 92,3% | 24,9% | 72/495 | 0/624 |
| Bước 2 source_evidence | 513 | 97,7% | 1,9% | 4/508 | 0/5 |

CER thô bị đẩy lên chủ yếu bởi những chữ mà prompt bảo bỏ qua nhưng DeepSeek vẫn đọc. Khi bỏ các khung đó ra (dòng miễn trừ 影视效果 内容虚构 无不良导向, thẻ diễn viên, thẻ "NOVA : 新星", thẻ thời gian/địa điểm, chữ tiêu đề) và bỏ video thiệp sinh nhật 7705444563221658107-g2, phần hội thoại thật cho kết quả sau:

| Bước | Khung | Khớp tuyệt đối | CER |
|---|---|---|---|
| Bước 3 | 1.040 | 98,7% | 0,43% |
| Bước 2 | 505 | 98,6% | 0,34% |

Theo phim (khớp tuyệt đối, số liệu thô):

| Phim | Video | Bước 3 | Bước 2 | Ghi chú |
|---|---|---|---|---|
| Nhu Nhu xuống núi | 32 | 92,8% (649 khung) | 99,6% (271) | 37 khung sót đều là dòng miễn trừ 影视效果…, đúng như prompt dặn bỏ |
| Nova | 18 | 93,8% (224) | 95,9% (122) | Sót: thẻ "nova: 新星", tên diễn viên, "二年前" |
| Zhansailer! | 2 | 46,2% (39) | 75,0% (12) | Video thiệp chúc sinh nhật, không có thoại; Codex coi là chữ trang trí nên bỏ |
| Ác Ý Xinh Đẹp | 3 | 97,8% | 96,4% | 错 bị đổi thành 錯 |
| 漂亮的恶意 (7707777679696645430-g1) | 1 | 100% | 100% | |
| 权是安权感 / 权时宪 | 2 | 90,9% / 100% | 83,3% / 83,3% | Thẻ địa điểm, tên |
| Các phim còn lại (Cái Giá…, Gặp Em…, Lột Mặt Nạ, Taetae, Allie MV, 影像的十三帧) | 7 | 93,8–100% | 100% | |

Số liệu từng video nằm trong `score-batch8.json` (khóa `<key>|<step>`). Mọi khung lệch nằm trong `diffs-batch8.json`, ảnh tương ứng ở `disagreements/` (98 ảnh).

## Ai đúng khi lệch nhau (đã tự xem 19 khung)

- **Codex đúng (8):**
  - 7711652441233558552-g1, 750 ms: màn hình ghi "别扯这些道爷呢呸". Codex đọc 呸, DeepSeek đọc 怀.
  - 7709536133462278073-g1, 2250 ms: "要等个通宵噻". DeepSeek đọc 嗦/嘞.
  - 7711652355971746841-g1: "当然是了". DeepSeek sót chữ 是.
  - 7690600091569416123-g2: "队友们". DeepSeek đọc 队员.
  - 7711652470442691608-g1: màn hình có 4 chữ 哒, DeepSeek đọc thành 5.
  - 7687214086904145786-g2: lời hát bị cắt ở mép, "看到吗". DeepSeek đọc 有玛吗.
  - 7710215888439512354-g1: 韓世雅, đúng nét phồn thể như trên màn hình.
  - 7698667385088211579-g2: 这一次, DeepSeek đọc thành gạch ngang.
- **DeepSeek đúng (6):**
  - 7711652334660488254-g1, 48250 ms: màn hình ghi "童言无畏" (sai chính tả gốc). Codex tự sửa thành 无忌, tức là sửa chữ thay vì chép y nguyên.
  - 7711652452931472408-g1: "今天会回来". Codex đọc 回家, một chữ bịa.
  - 7711652282424626200-g1: "嘶还有这门道". Codex đọc 哦.
  - 7702770865292758299-g4: 错 giản thể. Codex đổi sang 錯.
  - 7699870184718586289-g1: dòng tiếng Hàn bị cắt nửa "…엄마.". Codex đoán thành "…爸。".
  - 7687214086904145786-g2, 257210 ms: lời hát bị cắt nửa "花路…". Codex đoán 花开时.
- **Codex làm đúng luật prompt (bỏ chữ không phải thoại):** dòng miễn trừ 影视效果… (40 khung), danh sách diễn viên 沈栀 | 龍雨薇…, thẻ "NOVA : 新星", thẻ thời gian 二年前 (DeepSeek còn đọc sai thành 二年的), thẻ "泳池 | 8:00 AM", chữ tiêu đề giãn cách 身败名裂.
- **Tùy cách nhìn:** video 7705444563221658107-g2 chỉ có thiệp chúc mừng, không ai nói. Codex bỏ hết vì đó không phải thoại. DeepSeek đọc hết, và bản dịch đã duyệt dựa vào chữ đó. Với kiểu video này, Codex làm mất nội dung.

Tóm lại, về lỗi đọc chữ, hai model ngang nhau (8 so với 6 trong mẫu). Codex bám luật "chỉ đọc thoại" chặt hơn. Rủi ro riêng của Codex là đôi khi "sửa" chữ cho hợp nghĩa (无畏 thành 无忌, 回来 thành 回家, 错 thành 錯) thay vì chép y nguyên.

## Định dạng đầu ra

- 378/378 lời gọi thành công đều qua đúng bước parse của production (pydantic `SubtitleReadings` cộng kiểm dãy time_ms). Không có lỗi parse nào, không có hàng rào markdown thừa. Chưa cần dùng `--output-schema`.

## Tốc độ

- Một lời gọi 8 khung, tính cả khởi động tiến trình: p50 13,2 s, p95 18,2 s, chậm nhất 34 s.
  - Bước 3: p50 12,2 s, p95 15,9 s.
  - Bước 2: p50 13,9 s, p95 19,3 s.
- Chạy tuần tự (6 lời gọi): p50 12,3 s. Chạy 4 song song (372 lời gọi): p50 13,2 s. Thời gian mỗi lời gọi gần như không đổi, nên thông lượng tăng gần 4 lần và không bị nghẽn tốc độ trong suốt khoảng một giờ.
- Chi phí khởi động lớn: một lời gọi thử chỉ 1 ảnh nhỏ, trả lời 11 token mà vẫn mất 9,2 s (CPU 8,1 s). Nghĩa là khoảng 9 trên 13 s mỗi lời gọi là chi phí cố định: khởi động Node, chạy hook SessionStart/UserPromptSubmit của người dùng, nạp AGENTS.md, skills và tools.
- Mỗi video (6 lời gọi, 4 song song) mất khoảng 26–30 s. Ước lượng cho một tập Nhu Nhu đầy đủ (khoảng 37 batch bước 3 và 22 đoạn bước 2): khoảng 59 lời gọi, tức khoảng 3,2 phút ở 4 luồng.
- Production không lưu latency theo từng lời gọi DeepSeek, nên chưa so trực tiếp được.

## Token và hạn mức

- Mỗi lời gọi trung bình tốn 33.662 token đầu vào (26.395 token cache), 148 token đầu ra, 41 token reasoning. Gần như toàn bộ đầu vào là ngữ cảnh mặc định của Codex (prompt hệ thống, AGENTS.md toàn cục, skills, tools), không phải ảnh.
- **Hết hạn mức gói ChatGPT** sau khoảng 384 lời gọi (khoảng 12,9 triệu token đầu vào) trong khoảng 65 phút. Thông báo nguyên văn: "You've hit your usage limit. Upgrade to Pro … or try again at 2:31 PM" (khoảng 3 giờ sau). 4 lời gọi cuối thất bại, script tự dừng như yêu cầu. Lượng đó chỉ tương đương khoảng 6–7 tập Nhu Nhu đầy đủ cho cả bước 2 và 3.

## `codex app-server`

- Có thể dùng được về mặt giao thức (bản thử nghiệm). `turn/start` nhận `input` gồm các mục `text` và `localImage`/`image` xen kẽ nhau, nên gửi được đúng kiểu production ("Frame at X ms" đứng trước từng ảnh). Ngoài ra có `outputSchema`, `effort` và `model` cho từng lượt, và một tiến trình phục vụ được nhiều thread.
- App-server bỏ được khoảng 9 s khởi động mỗi lời gọi, nhưng không tự bỏ được khoảng 33k token ngữ cảnh. Muốn bớt phải chạy với `CODEX_HOME` hoặc profile riêng, không có hook, skill hay AGENTS.md. Chưa thử dựng.

## Kết luận

- **Về độ chính xác:** dùng được. Với thoại thật, Codex khớp DeepSeek 98,6–98,7% (CER khoảng 0,4%), parse 100%, không bịa chữ vào khung trống. Codex còn bỏ đúng dòng miễn trừ và thẻ tên mà DeepSeek vẫn đọc.
- **Về vận hành:** chưa nên thay OpenRouter cho bước 2 và 3.
  - Hạn mức gói ChatGPT chỉ đủ khoảng 6–7 tập rồi khóa khoảng 3 giờ, trong khi pipeline chạy hàng loạt (Nhu Nhu 163 tập).
  - Dùng gói thuê bao cá nhân làm OCR tự động hàng loạt có rủi ro về điều khoản dịch vụ.
  - Mỗi lời gọi tốn khoảng 9 s khởi động và khoảng 33k token ngữ cảnh thừa.
  - Codex thỉnh thoảng "sửa" chữ thay vì chép y nguyên.
  - Codex bỏ chữ không phải thoại, nên với video không có thoại (thiệp, lời hát dạng tiêu đề) sẽ mất nội dung.
- Nếu muốn đi tiếp: thử app-server với `CODEX_HOME` sạch (không hook/skill), reasoning thấp, gom batch 24–32 khung để giảm số lời gọi, và đo lại hạn mức.

## Câu hỏi còn mở

1. Thí nghiệm batch 24/32 và mosaic 24 chưa chạy vì hết hạn mức. Script đã sẵn (`prep_variants.py`, `run.py --variant batch24|batch32|mosaic24`) nhưng khung hình cho biến thể chưa được tạo. Có chạy lại sau khi hạn mức hồi (sau 14:31) không?
2. 18 video chưa được chạy: 4 video thiếu `transcript.subtitles.json` lúc chuẩn bị (7683857346146331385-g2, 7689806353468563065-g1, 7704942772398610249-g2, 7708770545584469881-g1), số còn lại nằm sau điểm hết hạn mức.
3. Cache bước 2 không khớp hash của transcript hiện tại. Nó được tạo từ transcript nào, và bằng prompt `source-subtitles-2` hay `-3`?
4. Với video chỉ có chữ trang trí (thiệp, lời chúc), pipeline muốn đọc chữ đó hay không? DeepSeek đọc, Codex bỏ, và prompt HEAD nói nên bỏ.
5. Điều khoản dùng gói ChatGPT/Codex cho xử lý tự động hàng loạt có cho phép không? Cần người dùng tự xác nhận.
