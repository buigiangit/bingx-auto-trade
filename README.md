# Bot BingX H4 / H1 / M15 / M5 bằng JavaScript

Bot cho hợp đồng vĩnh cửu USDT-M, mặc định `BTC-USDT`. Cần Node.js 24 trở lên. Dự án dùng thư viện tích hợp của Node.js và chạy trực tiếp bằng `npm`.

## Chiến lược

Điều kiện của chế độ mặc định `strict`.

| Khung | LONG | SHORT |
| --- | --- | --- |
| H4 | Giá đóng > EMA50 > EMA200 | Giá đóng < EMA50 < EMA200 |
| H1 | Giá đóng > EMA20 > EMA50 | Giá đóng < EMA20 < EMA50 |
| M15 | Giá đóng trên EMA20 | Giá đóng dưới EMA20 |
| M5 | EMA20 > EMA50. Nến trước đóng tại hoặc dưới EMA20 và báo giá hiện tại vượt lên EMA20. | EMA20 < EMA50. Nến trước đóng tại hoặc trên EMA20 và báo giá hiện tại rơi xuống dưới EMA20. |

Ở `vst` và `live`, bot dùng nến H4, H1, M15 và M5 đã đóng để tính chỉ báo, rồi dùng báo giá mới để tìm điểm vào trong nến M5 đang chạy. Khi có AI, bot kiểm tra lại điểm vào bằng báo giá mới sau khi AI phản hồi. Tín hiệu M5 hết hạn sau 45 giây kể từ báo giá ban đầu hoặc khi sang nến M5 kế tiếp. Mỗi nến M5 chỉ có thể tạo một lệnh. Bot dùng ATR14 và đỉnh hoặc đáy 5 nến M5 đã đóng để tính giới hạn kỹ thuật cho SL. Tỷ lệ khoảng cách TP/SL mặc định là 1,5 và có thể chỉnh bằng `--reward-risk`.

Chế độ `paper` và lệnh `analyze` dùng quy tắc nến M15 đóng cắt EMA20. Mô phỏng tính SL trên M15 và chưa mô phỏng điểm vào trong nến M5.

Chế độ `early` cho phép xét lệnh khi H4 hoặc H1 có hướng rõ và khung còn lại trung tính hoặc cùng hướng. Bot vẫn chờ khi hai khung ngược nhau hoặc đều trung tính. Đáy và đỉnh của 5 nến M15 đã đóng gần nhất là mức hỗ trợ và kháng cự. Khi EMA20 và EMA50 M5 xác nhận hướng, bot dùng báo giá trong nến M5 đang chạy để xét hai trường hợp.

- **Hồi giá.** Nến M5 trước chạm vùng M15 trong phạm vi 0,35 × ATR14 M15. Giá hiện tại vượt lại EMA20 M5 theo hướng giao dịch.
- **Phá vùng.** Giá vượt kháng cự khi LONG hoặc xuyên hỗ trợ khi SHORT, trong khoảng tối đa 0,35 × ATR14 M15 tính từ mức phá vỡ.

`early` cần AI duyệt tín hiệu và đề xuất SL. Bot kiểm tra lại cùng điểm vào bằng báo giá mới trước khi đặt lệnh.

Chế độ `scalp` dùng EMA20 và EMA50 H1 để chọn LONG hoặc SHORT. H4 là bối cảnh gửi OpenAI. Bot tìm nhịp hồi tại đỉnh hoặc đáy M15 đã xác nhận trong hai nến M5 đã đóng gần nhất. Nếu dùng nến M5 trước nữa, nến mới nhất phải giữ được cấu trúc nhịp hồi. Mỗi nhịp hồi đã xử lý chỉ được dùng một lần.

Hai nến M1 đã đóng cuối nến M5 trước xác định mức kích hoạt. Nếu giá đóng M1 mới nhất tăng so với nến trước cho LONG, hoặc giảm cho SHORT, bot có thể dùng chính mức đóng đó để xét vào sớm. Các trường hợp còn lại dùng đỉnh hoặc đáy của cả hai nến M1. OpenAI nhận RSI14 M5, ATR14 M5/M15, EMA, khối lượng tương đối và bid/ask khi giá còn cách mức kích hoạt tối đa 1 ATR M5 hoặc vừa vượt mức đó trong phạm vi cho phép.

Đặt `BINGX_SCALP_AI_DIRECTION=true` nếu muốn OpenAI chọn hướng ngay từ đầu. AI nhận nến H4, H1, M15 và M5 đã đóng cùng EMA, RSI, ATR và khối lượng tương đối, rồi trả `LONG`, `SHORT` hoặc `WAIT`. Kết quả được dùng trong nến M15 hiện tại. Khi lỗi, bot chờ ít nhất 60 giây trước khi thử lại trong cùng nến. Khi có hướng, bot mới xét vùng M15 và kích hoạt M1 theo hướng đó, sau đó vẫn cần AI duyệt điểm vào và chọn SL. Bước chọn hướng tạo thêm lượt gọi OpenAI, thường một lần mỗi nến M15 khi bot quét cơ hội.

AI chọn SL từ các mức sau đỉnh hoặc đáy của nhịp hồi đã qua kiểm tra phí. TP nằm trước vùng cản M15 kế tiếp. Tỷ lệ TP/SL ước tính sau phí và trượt giá phải đạt ít nhất 1:1. `--reward-risk` áp dụng cho `strict` và `early`. Phê duyệt scalp có hiệu lực tối đa 120 giây và hết hạn khi sang nến M5 mới. Bot dùng bid để xác nhận LONG và ask để xác nhận SHORT. Giá vào được phép vượt mức kích hoạt tối đa 0,25 ATR M5. Nếu vượt quá, bot chờ giá hồi về phạm vi cho phép. Trước khi đặt lệnh, bot kiểm tra lại giá có thể khớp, độ lệch so với điểm kích hoạt và tỷ lệ TP/SL sau phí.

### Chạy chung các nhánh vào lệnh

Chế độ `combined` quét scalp, breakout retest theo khối lượng, strict và early trong cùng vòng quét. Nếu tín hiệu đã kích hoạt ngược hướng, bot ghi `COMBINED_CONFLICT` và chờ. Nếu cùng hướng, bot xét theo thứ tự vừa nêu. Mỗi nhánh vẫn cần AI duyệt và báo giá mới xác nhận. Strict và early dùng điểm giữa bid/ask để xét tín hiệu, rồi dùng ask cho LONG và bid cho SHORT để tính lệnh. Các nhánh dùng chung tệp trạng thái, đối soát vị thế và giới hạn tối đa một lệnh mỗi nến M5.

Bot thử TP gần hơn theo phân vị 75% của biên độ thuận hướng trong các đoạn 15 phút từ nến M5 đã đóng. Khi TP này gần hơn mức mặc định của nhánh và giữ tỷ lệ TP/SL ròng từ 1:1, bot dùng `range15m`. Các trường hợp còn lại dùng TP mặc định, ghi `structure`. Mốc 15 phút dùng để đo biên độ. SL và TP trên BingX quyết định thời điểm thoát. `COMBINED_ORDER` ghi nhánh đã chọn, cách đặt TP, SL/TP và mã lệnh để đối chiếu lịch sử BingX.

Blueprint Render bật `BINGX_LIVE_COMBINED=true` để worker đã cấu hình xác nhận LIVE dùng `combined`. Đặt biến thành `false` để worker dùng `BINGX_ENTRY_MODE` thông thường. Khi chạy bằng CLI, chọn `--entry-mode combined` với `--ai` và các xác nhận áp dụng cho chế độ tương ứng.

Blueprint đặt `BINGX_SKIP_H4=true` cho worker LIVE/VST. Với cấu hình này, bot tải H1, M15, M5 và M1 theo nhu cầu của chế độ. Strict và Early lấy hướng theo H1. Scalp dùng H1 hoặc AI chọn hướng từ H1/M15/M5 nếu bật tùy chọn AI chọn hướng. Nhánh xác suất giữ bộ điều kiện và cách tính kỳ vọng riêng. Dòng khởi động ghi `bỏ H4`. Đặt `BINGX_SKIP_H4=false` để dùng lại H4.

#### Nhánh M15 khi H1 trung tính

Blueprint bật `BINGX_M15_NEUTRAL_ENTRY=true` cho `combined`. Nếu H1 trung tính, bot có thể chọn hướng từ giá đóng và EMA20/50 của M15. Nhánh `m15_neutral` cần nhịp hồi đúng vùng, mức kích hoạt M1, AI duyệt SL và báo giá mới xác nhận. Nhánh được xét sau các ứng viên hiện có và chờ nếu trái hướng nhóm đó. Bot dùng chung cấu hình khối lượng, kiểm tra tỷ lệ TP/SL sau chi phí và giới hạn một lệnh mỗi nến M5.

Blueprint bật `BINGX_AI_RANK_OBSERVE=true` để đo các điểm vào bị AI bỏ qua trong `LIVE combined` cho BTC-USDT. Tìm `AI_RANK_BOOK_READY` trong Render Logs để xác nhận đã nhận bid/ask từ BingX. `AI_RANK_OPEN` ghi lý do, điểm Rank 0–100 theo mẫu lịch sử và EV sau chi phí theo bp (1 bp = 0,01%). `AI_RANK_RESULT` ghi TP, SL, TIME sau 15 phút hoặc DATA_GAP nếu mất dữ liệu. Rank và EV để trống khi mô hình hết hạn sau 30 ngày hoặc chưa học nhánh đó, kể cả nhánh probability.

Với `AI_SKIP` và `AI_SCORE_LOW`, bot mô phỏng kế hoạch có SL kỹ thuật từ tín hiệu đã tới bước AI duyệt điểm vào. Bộ đo dùng bid/ask thực và giả định phí, trượt giá mỗi loại 5 bp mỗi chiều. Các kết quả được ghi độc lập theo tín hiệu và dùng cho nghiên cứu. Trường hợp worker tắt đột ngột có thể để lại bản ghi mở thiếu kết quả.

Worker `LIVE combined` mặc định xét vào lệnh từ **8/10**. Để chỉnh, mở **Render → bingx-ai-bot → Environment** và thêm `BINGX_AI_MIN_SCORE` với giá trị số nguyên từ `0` đến `10`. Lưu và triển khai lại. Mức `7` xét thêm ứng viên đạt 7 điểm, mức `9` chỉ xét từ 9 điểm. VST combined dùng thang điểm này khi đặt cùng biến.

Bot cộng cấu trúc giá (0–4), động lượng (0–3) và dư địa đến TP/vùng cản (0–3) từ phản hồi AI. Đây là điểm chất lượng tín hiệu, khác với Rank lịch sử trong log giả lập. Log `AI_APPROVE`, `AI_SKIP` và `AI_SCORE_LOW` ghi điểm thành phần và ngưỡng để truy vết. Các lượt AI từ chối, cấu trúc hoặc dư địa được chấm 0, SL không hợp lệ, tín hiệu hết hạn và kiểm tra chi phí thất bại đều chặn lệnh. Nếu nhập sai biến, bot vẫn đối soát vị thế đang mở và tạm dừng lệnh mới.

Trong Logs, `m15_neutral` xuất hiện ở dòng khởi động. `COMBINED_ORDER` ghi tên nhánh nếu bot chọn gửi lệnh. `MARKET_SYNC` cho biết bot chờ nến đã đóng ở thời điểm chuyển khung. `COMBINED_M5_HISTORY` báo số nến M5 đã đóng liên tục.

Khi AI chọn `WAIT` cho hướng trong `combined`, nhánh scalp dùng H1 nếu H1 có hướng rõ và vẫn chạy lượt AI riêng để duyệt điểm vào và SL. Nếu kết quả duyệt trước lúc chạm mốc đã hết hạn hoặc bỏ qua tín hiệu, bot có thể xét lại một lần khi giá chạm mốc trong cùng nến M5. Cấu trúc đã mất hiệu lực vẫn chặn lệnh.

#### Nhánh xác suất

`BINGX_PROBABILITY_ENTRY=true` bật ứng viên `probability` trong `combined` cho BTC-USDT. Khi tín hiệu hồi M15 theo H1 kích hoạt, mô hình hồi quy logistic tính xác suất TP trước SL, SL trước TP hoặc hết 15 phút từ khoảng cách tới SL/TP chia cho ATR. Bot xét nhánh này trước scalp nếu kỳ vọng sau chi phí lớn hơn 3 bp và TP ròng dương. AI duyệt ứng viên với mức SL cố định đã dùng trong mô phỏng. Bot giữ TP vùng cản và tính lại kỳ vọng bằng bid/ask mới cùng mức SL/TP đã làm tròn. Các nhánh trong một vòng vẫn dùng cơ chế chờ khi xung đột hướng.

Log `PROBABILITY_SCORE` ghi xác suất và lợi nhuận kỳ vọng. `COMBINED_ORDER` ghi nhánh `probability` khi bot gửi lệnh. Với lệnh đã khớp đủ mà vị thế vẫn mở sau 15 phút kể từ báo giá cuối lúc gửi, worker kiểm tra mã vị thế đã xác nhận cùng SL/TP rồi gửi một lệnh Market giảm vị thế theo One-way. Worker lưu dấu giữ chỗ trước khi gửi và dùng mã đóng xác định từ mã mở để đối soát khi phản hồi chưa rõ. Các lệnh bảo vệ native duy trì trong lúc chờ đối soát. Nếu BingX còn lệnh chờ hoặc vị thế, bot chờ kết quả đối soát trước vòng xét điểm vào tiếp theo.

Mô hình đi kèm học từ 381 mẫu hồi M15 trong 120 ngày dữ liệu trước ngày 12/12/2026 UTC. Mô hình chỉ xét lệnh trong 14 ngày kể từ cuối tập dữ liệu. Khi mô hình hết hạn hoặc kỳ vọng thấp, các ứng viên khác vẫn được xét theo điều kiện của từng nhánh. Để xuất hệ số mới từ ít nhất 155 ngày nến M1 hợp đồng BTC-USDT liên tục, dùng `node research/fit-live-probability.mjs candles.csv`. CSV có tiêu đề `time,open,high,low,close,volume`, thời gian mở tính bằng mili giây UTC. Kết quả xuất là nội dung cho `src/scalp-probability-model.json`.

## 1. Chạy mô phỏng

Chạy các lệnh từ thư mục `js-bot` chứa `package.json`.

```sh
npm start -- paper --symbol BTC-USDT --once
npm start -- paper --symbol BTC-USDT
npm start -- status --symbol BTC-USDT
```

Mô phỏng đọc giá công khai và ghi lệnh khớp ở giá mở cửa nến sau, có tính phí và trượt giá giả định. Nếu cả SL và TP cùng nằm trong biên độ của một nến và giá mở cửa chưa vượt mức nào, mô phỏng tính SL trước. Mô hình chưa tính funding. Giá nhảy qua SL có thể làm mức lỗ vượt ngân sách rủi ro dự kiến.

| Tham số mô phỏng | Mặc định |
| --- | --- |
| `--equity` | 1000 USDT vốn ban đầu |
| `--risk-percent` | 0,5% vốn dùng để tính khối lượng theo SL |
| `--max-notional-multiple` | 1 lần vốn |
| `--fee-bps` | 5 bps mỗi lượt khớp |
| `--slippage-bps` | 2 bps khi vào lệnh và dừng lỗ |

## 2. Kiểm tra API key

Tạo `.env` trong thư mục `js-bot` từ [.env.example](.env.example) và điền hai biến trên máy của bạn. Bạn cũng có thể cấp chúng qua biến môi trường của hệ điều hành.

```dotenv
BINGX_API_KEY=
BINGX_API_SECRET=
```

Dùng khóa đúng môi trường. Thay `live` bằng `vst` nếu khóa dùng cho tài khoản ảo. Lệnh `check` chỉ gọi API đọc để kiểm tra xác thực, chế độ vị thế và số lượng lệnh, vị thế của mã hợp đồng. Tài khoản cần ở chế độ One-way khi dùng bot đặt lệnh. Quyền gửi lệnh được kiểm tra khi BingX nhận lệnh.

```sh
npm start -- check --mode live --symbol BTC-USDT
```

## 3. Bật phân tích OpenAI

Thêm `OPENAI_API_KEY` vào `.env` trên máy chạy bot. Đây là API key từ OpenAI Platform. Tài khoản API cần có hạn mức thanh toán hoặc tín dụng API. Mô hình mặc định là `gpt-6-luna` và có thể đổi bằng `OPENAI_MODEL` sang mô hình hỗ trợ Responses API và Structured Outputs.

```dotenv
OPENAI_API_KEY=
# OPENAI_MODEL=gpt-6-luna
```

Xem phân tích theo dữ liệu thị trường hiện tại mà không gửi lệnh. Lệnh này dùng dữ liệu nến công khai và không cần khóa BingX. Thêm `--mode vst` nếu muốn đọc nến từ môi trường VST.

```sh
npm start -- analyze --symbol BTC-USDT
```

Thêm `--ai` để dùng AI trong bot. AI nhận một phần dữ liệu OHLC công khai và tín hiệu LONG hoặc SHORT, bao gồm báo giá trong nến M5 ở VST và live. AI trả về `approve` hoặc `skip` với lý do. Với tín hiệu M5 được duyệt, AI còn đề xuất mức giá SL cụ thể trong giới hạn kỹ thuật. Bot kiểm tra mức SL theo báo giá mới nhất, làm tròn theo bước giá BingX và tính TP từ khoảng cách tới SL. Bot bỏ qua lệnh nếu SL sai hướng, báo giá đã chạm SL, tín hiệu đã cũ hoặc phản hồi AI lỗi. Bot vẫn đối soát các lệnh hiện có. Khóa BingX và dữ liệu tài khoản không được gửi sang OpenAI.

```sh
npm start -- paper --ai --symbol BTC-USDT
```

Khi bật `--ai`, bot gửi yêu cầu phân tích lúc có tín hiệu mở lệnh đủ điều kiện. Mô phỏng giữ giả định khớp tại giá mở nến kế tiếp và chưa tính độ trễ của AI. Lệnh `analyze` gọi OpenAI mỗi lần chạy. Các yêu cầu này có thể tính phí theo mô hình. Bỏ `--ai` để chạy theo chiến lược gốc.

## 4. Giao dịch VST hoặc live

```sh
npm start -- vst --ai --symbol BTC-USDT --notional 10
npm start -- live --ai --confirm-live-orders --symbol BTC-USDT --notional 10
```

Chạy chế độ vào sớm trên tài khoản VST.

```sh
npm start -- vst --ai --symbol BTC-USDT --notional 10 --entry-mode early
```

Chạy scalp trên VST để kiểm tra luồng duyệt trước và kích hoạt M1.

```sh
npm start -- vst --ai --symbol BTC-USDT --notional 10 --entry-mode scalp
```

### Thử lệnh và Telegram trên BingX VST

Trong `.env` trên máy, dùng cặp API key và secret dành cho tài khoản BingX VST. Thêm hai biến Telegram nếu muốn nhận tin từ lệnh thử. Lệnh này chỉ kết nối BingX VST.

```sh
npm start -- vst-test --confirm-vst-test-order --notional 10 --symbol BTC-USDT
```

Lệnh thử gửi Market LONG kèm SL cách giá tham chiếu 1,2% và TP cách 1,8%. Thêm `--side short` để thử SHORT. Bot kiểm tra tài khoản One-way, số lượng tối thiểu, vị thế và lệnh đang mở. Nó dùng chung tệp trạng thái với `vst` để đối soát lệnh đang xử lý mà không gửi lại. Khi chạy VST tại nơi khác, dừng bản đó hoặc chia sẻ cùng tệp trạng thái nếu chạy trên cùng máy. Vị thế thử vẫn có thể mở đến khi chạm SL/TP. Có thể đóng trực tiếp trong giao diện VST.

Log `[VST_TEST]` với dòng xác nhận SL/TP cho biết BingX VST đã xác nhận lệnh và cặp bảo vệ. Nếu bộ gửi Telegram được bật, kiểm tra tin có nhãn `BingX VST` trong group. Dòng `[TELEGRAM_RETRY]` cho biết thông báo vẫn đang đợi gửi lại.

Lệnh `live` có thể gửi lệnh thật khi xuất hiện tín hiệu hợp lệ. `--notional 10` đặt trần giá trị vị thế theo báo giá trước khi khớp. Giá khớp lệnh Market có thể khác báo giá. Bot dùng chế độ ký quỹ và đòn bẩy hiện tại trên BingX.

Bot live nhận báo giá công khai qua WebSocket và có thể kiểm tra lại tín hiệu sau khoảng 2 giây khi có giá mới và không vướng lệnh đang đối soát. Khi WebSocket mất kết nối hoặc chưa có giá mới, bot dùng REST. Báo giá REST mới luôn được dùng để kiểm tra lần cuối trước khi đặt lệnh. VST và vòng REST dự phòng mặc định nghỉ 10 giây. Thêm `--once` để chạy một vòng và `--poll-seconds` để đổi khoảng nghỉ mặc định. [WebSocket BingX](https://github.com/BingX-API/api-ai-skills/blob/main/skills/swap-ws-market/api-reference.md)

Trong vòng chạy liên tục `LIVE combined`, bot làm mới nến ở nền sau khi chuyển M5. Vòng xét tín hiệu nhận bộ nến đã đóng cùng mốc với báo giá và có thể thức dậy khi bộ nến mới sẵn sàng. `MARKET_SYNC` ghi khung và thời điểm mở của nến đang chờ cùng thời gian chờ. `MARKET_SYNC_READY` ghi khi bộ nến đã lên. Nếu BingX giới hạn truy vấn, tác vụ nền chờ theo thời gian yêu cầu trước khi thử lại.

Các log `ORDER_POST`, `ORDER_ACK` và `ORDER_FILLED` lần lượt ghi lúc gửi, lúc BingX xác nhận đã nhận yêu cầu và lúc bot xác nhận lệnh khớp đủ. Dùng mã lệnh trong từng dòng để đối chiếu. `ORDER_REJECTED` cho biết BingX từ chối rõ vì số dư hoặc ký quỹ và bot đã xác nhận mã đó trống vị thế, lệnh chờ. `ORDER_POST_UNKNOWN` cho biết bot giữ mã lệnh để tiếp tục đối soát. Khi truy vấn đơn lẻ trả mã `109421`, bot tìm đúng mã lệnh trong lịch sử. Nếu lịch sử đọc thành công nhưng thiếu mã đó, bot có thể quét lại tín hiệu mới sau khi thời hạn gửi của lệnh cũ đã qua và hai lượt kiểm tra liên tiếp xác nhận mã hợp đồng trống vị thế lẫn lệnh mở. Log `ORDER_RESUMED_FLAT` ghi nhận việc tiếp tục quét. Kết quả khớp của lệnh cũ vẫn chưa xác định.

Bot tính khối lượng theo giá trị vị thế trong `--notional`. Bot lọc các lệnh có tỷ lệ TP/SL sau chi phí ước tính thấp hơn 1:1, dùng giả định 5 bps phí taker và 5 bps trượt giá bất lợi cho mỗi lượt vào hoặc thoát. Mô hình chi phí chưa tính funding. Khoản lỗ thực tế phụ thuộc vào giá khớp, điểm SL và chi phí trên sàn. [Phí hợp đồng BingX](https://bingx.com/en/support/articles/360046487573)

Bot chỉ mở lệnh mới khi mã hợp đồng chưa có vị thế hoặc lệnh mở. Bot dùng báo giá còn mới, làm tròn giá và khối lượng theo quy cách hợp đồng, kiểm tra mức tối thiểu và gửi lệnh Market kèm SL/TP. Nếu kết quả gửi chưa rõ, bot truy vấn lại theo mã lệnh đã lưu. Bot chặn lệnh mới khi chưa xác minh được vị thế hoặc SL/TP. Khi đó, kiểm tra log và đối chiếu lệnh, vị thế và SL/TP trên giao diện BingX.

## 5. Chạy liên tục trên Render

1. Đẩy `render.yaml` ở thư mục gốc cùng `package.json`, thư mục `src` và thư mục `test` lên GitHub.
2. Trên Render, chọn **New → Blueprint**, kết nối repo và chọn nhánh đã đẩy. Render đọc `render.yaml` để tạo **Background Worker** trả phí và ổ đĩa gắn tại `/var/data`. Bot lưu trạng thái trên ổ này qua các lần khởi động lại. [Render Blueprints](https://render.com/docs/infrastructure-as-code) · [Persistent Disks](https://render.com/docs/disks)
3. Nhập các giá trị khi tạo Blueprint. Nếu cập nhật service đã có, vào mục **Environment** của worker để nhập hoặc thay đổi các biến. [Biến môi trường Render](https://render.com/docs/configure-environment-variables)

| Biến Render Environment | Giá trị |
| --- | --- |
| `BINGX_API_KEY` | API key BingX của đúng môi trường bạn chọn |
| `BINGX_API_SECRET` | Secret key BingX tương ứng |
| `OPENAI_API_KEY` | API key từ OpenAI Platform |
| `BINGX_NOTIONAL` | Ví dụ `10`, tức giá trị vị thế tham chiếu 10 USDT **cho mỗi lệnh** trước khi khớp |
| `BINGX_TRADE_MODE` | `paper` để mô phỏng, `vst` cho tài khoản ảo, `live` cho tài khoản thật |
| `BINGX_ENTRY_MODE` | Tùy chọn cho VST và live. Chọn `early` để vào sớm M5 hoặc `scalp` để dùng OpenAI duyệt trước và kích hoạt M1. Mặc định `strict` |
| `BINGX_SCALP_AI_DIRECTION` | Tùy chọn. Đặt `true` trong `scalp` hoặc `combined` để OpenAI chọn LONG, SHORT hoặc WAIT cho nhánh scalp |
| `BINGX_MOMENTUM_SHADOW` | Tùy chọn. Đặt `true` cùng `BINGX_ENTRY_MODE=scalp` để ghi điểm breakout khi worker quét điểm vào |
| `BINGX_CONFIRM_LIVE_ORDERS` | Đặt `true` để bật giao dịch thật cùng `live`. Dùng `false` cho mô phỏng hoặc VST |
| `BINGX_COINS` | Tùy chọn trên worker. Ví dụ `BTC,AAVE,ETH`, bot đọc thành `BTC-USDT,AAVE-USDT,ETH-USDT` |
| `BINGX_IMPULSE_SHADOW` | Đặt `true` để ghi nhận giả lập nhịp phá vùng theo giây trên worker `LIVE combined` |
| `BINGX_SYMBOL` | Dùng khi `BINGX_COINS` để trống. Mặc định `BTC-USDT` |
| `OPENAI_MODEL` | Tùy chọn. Mặc định `gpt-6-luna` |
| `TELEGRAM_BOT_TOKEN` | Tùy chọn. Token của bot Telegram đã được thêm vào group |
| `TELEGRAM_CHAT_ID` | Tùy chọn. Chat ID của group Telegram, giữ nguyên dấu trừ |

Nhập khóa thật trực tiếp trong Render. Worker dùng AI và mặc định chạy `paper` nếu chưa đặt chế độ. Để chạy thật, đặt `BINGX_TRADE_MODE=live`, `BINGX_CONFIRM_LIVE_ORDERS=true` và số tiền bạn chọn, rồi lưu và triển khai lại. Mở **Logs** để kiểm tra worker đã nhận chế độ và mã hợp đồng. Trước khi chạy worker, dừng bản bot trên máy tính nếu cả hai dùng cùng tài khoản BingX và mã hợp đồng.

Sau khi lưu danh sách `BINGX_COINS` và deploy lại, tìm `BINGX_MARKETS` trong **Logs** để xem các hợp đồng đang quét. Có thể nhập mã ngắn hoặc mã đầy đủ, chẳng hạn `btc, AAVE-USDT, eth`. Bot đọc dữ liệu và quản lý lệnh riêng cho từng hợp đồng. Nhiều mã có thể mở vị thế cùng lúc. Với `BINGX_NOTIONAL=10` và ba mã, nếu cả ba cùng có lệnh thì giá trị vị thế tham chiếu cộng lại là 30 USDT. Nhánh xác suất và Rank giả lập đã huấn luyện tiếp tục chỉ dùng cho BTC-USDT. Khi bỏ một mã khỏi danh sách, worker vẫn đối soát lệnh đang được bot quản lý trên mã đó ở cùng chế độ và dừng quét lệnh mới cho mã đã bỏ.

### Quan sát nhịp phá vùng theo giây

Trên worker `LIVE combined`, đặt `BINGX_IMPULSE_SHADOW=true` rồi lưu và triển khai lại để thu dữ liệu cho từng hợp đồng trong `BINGX_COINS`. Nhánh này dùng WebSocket công khai `bookTicker` và `trade`, cập nhật vùng M1, ATR M5 và vùng cản M15 ở nền. Bot kiểm tra nhịp phá vùng qua nhiều báo giá trong khoảng 0,75 giây và dùng lịch sử khối lượng 20 phút để so sánh dòng giao dịch. Điểm kỹ thuật từ 8/10 mở một bản ghi giả lập sau khi kiểm tra thanh khoản, SL/TP và chi phí. Nhánh chạy độc lập với chấm điểm AI.

Tìm `FAST_SHADOW`, `FAST_BOOK`, `FAST_TRADE` và `FAST_CONTEXT` trong Render Logs khi khởi động. `FAST_READY` ghi tín hiệu và `FAST_RESULT` ghi TP, SL, hết hạn sau 15 phút hoặc thiếu dữ liệu. Bot lưu kết quả trên Persistent Disk trong tệp có đuôi `.impulse-shadow.json`, giả lập phí và trượt giá cùng mức 5 bp mỗi chiều. Các kết quả là quan sát theo tín hiệu và có thể trùng thời gian nắm giữ. Nhánh quan sát chỉ sử dụng dữ liệu thị trường và tệp thống kê.

Trong **Logs** của VST và live, bot ghi điều kiện đầu tiên đang chặn điểm vào. Ví dụ, `[H1_DIRECTION]` cho biết H4 và H1 ngược hướng. `[M5_CROSS_LONG]` cho biết bot đang chờ giá vượt EMA20 M5 và hiển thị cả giá hiện tại lẫn mức EMA20. Khi có tín hiệu nhưng AI bỏ qua, SL sai hoặc BingX giới hạn truy vấn, log ghi lý do riêng. Các dòng liên tiếp có cùng mã điều kiện được ghi tối đa mỗi phút một lần.

Đường đặt lệnh dùng ask làm giá vào dự kiến cho LONG và bid cho SHORT. Chênh lệch bid/ask được phản ánh trong giá thực thi và phép kiểm tra TP/SL ròng, không còn ngưỡng loại riêng theo spread.

Trong `scalp`, `[SCALP_ZONE]` là chờ hồi về vùng M15, `[SCALP_COST]` là TP quá gần sau khi tính phí, `[SCALP_AI]` là kết quả AI bỏ qua hoặc gặp lỗi, và `[SCALP_ARMED]` là AI đã duyệt và bot đang chờ giá kích hoạt M1.

Trong **Logs**, tìm `AI_` để xem các lượt đánh giá của OpenAI trong `vst` và `live`.

- `[AI_REQUEST]` xuất hiện khi dữ liệu đã được kiểm tra và bot bắt đầu gửi yêu cầu OpenAI.
- `[AI_APPROVE]` ghi lý do AI duyệt và mức SL đã qua kiểm tra nếu có. Bot tiếp tục kiểm tra giá, tài khoản và điều kiện đặt lệnh.
- `[AI_SKIP]` ghi lý do AI từ chối tín hiệu. `[AI_INVALID]` ghi lý do bot loại quyết định hoặc điểm SL. `[AI_ERROR]` ghi lỗi gọi API hoặc xử lý phản hồi.

`[SCALP_ZONE]` và `[SCALP_COST]` là điều kiện được kiểm tra trước lượt AI duyệt điểm vào. `[SCALP_RECHECK]` cho biết báo giá mới chưa xác nhận điểm vào đã duyệt.

Khi bật AI chọn hướng, tìm `AI_DIRECTION_` để xem lần gửi yêu cầu và lý do của kết quả `LONG`, `SHORT` hoặc `WAIT`. `AI_DIRECTION_ERROR` báo lỗi và `AI_DIRECTION_EXPIRED` báo phản hồi hoặc báo giá đã sang nến M15 khác. Các log `AI_APPROVE` và `AI_SKIP` áp dụng cho bước kiểm tra điểm vào sau đó.

### Quan sát breakout theo khối lượng

`[MOMENTUM_SCAN]` ghi điểm trên 100 khi có nến M5 mới đã đóng. Điểm gồm 25 hoặc 35 cho RVOL từ 1,8x hoặc 2,5x so với trung vị 20 nến M5 trước, 30 cho giá phá vùng của 4 nến M15 đã đóng trước nến phá vỡ, 15 cho thân nến và vị trí giá đóng, 10 cho RSI14 M5 và 10 cho hướng H1.

Khi có RVOL từ 1,8x, phá vùng và đạt 80 điểm, bot quan sát việc giá quay lại kiểm tra vùng trong 15 phút. Sau đó bot ghi `[MOMENTUM_READY]` nếu bid/ask xác nhận giá lấy lại mốc, spread và khoảng lệch giá nằm trong giới hạn, đồng thời TP/SL ròng ước tính đạt ít nhất 1:1. Nhánh này dùng dữ liệu đã có trong vòng quét scalp và chỉ ghi log. `[MOMENTUM_READY]` là cơ hội giả định, chưa có lệnh gửi đi hoặc phê duyệt từ OpenAI.

### Báo lệnh khớp qua Telegram

Thêm bot Telegram vào group và cấp quyền gửi tin. Thêm cả `TELEGRAM_BOT_TOKEN` và `TELEGRAM_CHAT_ID` vào **Environment** của worker Render rồi lưu và deploy. Dùng hai biến tương tự trong `.env` nếu chạy trên máy.

Khi BingX xác nhận lệnh mở Market khớp đủ trong `live` hoặc `vst`, worker gửi hướng giao dịch, Entry, Stoploss, TP, lý do AI đã duyệt điểm vào và đoạn từ chối trách nhiệm. Lệnh thử VST dùng lý do nhận diện riêng. Tình trạng đối soát lệnh bảo vệ vẫn được ghi trong Render Logs. Tin được lưu vào hàng đợi trên ổ đĩa để có thể thử lại. Telegram có thể nhận tin lặp nếu máy chủ đã nhận nhưng kết nối mất trước khi ứng dụng nhận xác nhận. [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage)

Nếu tự tạo worker thay vì dùng Blueprint, đặt **Build Command** là `npm test`, **Start Command** là `node src/render-worker.mjs`, chọn Node.js 24 và gắn Persistent Disk đúng đường dẫn `/var/data`. Worker dừng ngay nếu thiếu ổ đĩa. Khi Render dừng worker bình thường, bot xử lý `SIGTERM` để hoàn tất vòng hiện tại và nhả khóa trạng thái.

## Trạng thái và kiểm thử

Giữ thư mục `.state` qua các lần khởi động lại. Bot lưu trạng thái riêng cho từng chế độ và mã hợp đồng. `--state` đổi đường dẫn nếu cần lưu trên ổ đĩa khác. Chạy một tiến trình cho mỗi cặp tài khoản và mã hợp đồng, đồng thời dùng lại tệp trạng thái tương ứng. Nếu tiến trình bị tắt cưỡng bức và còn tệp `.lock`, xác nhận tiến trình thực sự đã dừng trước khi xóa tệp `.lock`. Giữ tệp `.json` để bot đối soát lệnh cũ. Trên Windows, Node đồng bộ nội dung tệp trước khi đổi tên, còn đồng bộ thư mục khả dụng trên Linux và macOS.

```sh
npm test
```

Các kiểm thử dùng dữ liệu xác định và phản hồi API giả lập. Kết nối nến công khai được kiểm tra riêng. Phản hồi OpenAI và luồng đặt lệnh BingX đã được kiểm thử giả lập, chưa dùng API key để gọi OpenAI hay gửi lệnh thật.

[Tài liệu API BingX](https://bingx-api.github.io/docs-v3/) · [Quy cách hợp đồng và dữ liệu thị trường](https://github.com/BingX-API/api-ai-skills/blob/main/skills/swap-market/api-reference.md)

[Tạo OpenAI API key](https://platform.openai.com/api-keys) · [Mô hình mặc định](https://developers.openai.com/api/docs/models/gpt-6-luna) · [OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) · [Thanh toán OpenAI API](https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform)
