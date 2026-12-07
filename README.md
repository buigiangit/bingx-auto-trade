# Bot BingX H4 / H1 / M15 bằng JavaScript

Bot cho hợp đồng vĩnh cửu USDT-M, mặc định `BTC-USDT`. Cần Node.js 24 trở lên. Dự án dùng thư viện tích hợp của Node.js và chạy trực tiếp bằng `npm`.

## Chiến lược

| Khung | LONG | SHORT |
| --- | --- | --- |
| H4 | Giá đóng > EMA50 > EMA200 | Giá đóng < EMA50 < EMA200 |
| H1 | Giá đóng > EMA20 > EMA50 | Giá đóng < EMA20 < EMA50 |
| M15 | Nến đóng cắt lên EMA20 | Nến đóng cắt xuống EMA20 |

Bot chỉ dùng nến đã đóng. Để xét tín hiệu, bot cần ít nhất 200 nến H4, 50 nến H1 và 21 nến M15 liên tục trên từng khung. Khoảng cách dừng lỗ là giá trị lớn hơn giữa ATR14 và khoảng cách tới đỉnh hoặc đáy 5 nến M15, cộng biên 0,1 ATR. Tỷ lệ khoảng cách TP/SL mặc định là 1,5 và có thể chỉnh bằng `--reward-risk`.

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

Thêm `--ai` để dùng AI trong bot. Chiến lược H4/H1/M15 tạo tín hiệu LONG hoặc SHORT, sau đó AI nhận một phần dữ liệu OHLC công khai cùng tín hiệu và trả về `approve` hoặc `skip` với lý do. Nếu AI bỏ qua, lỗi, trả kết quả không hợp lệ hoặc tín hiệu đã cũ trước lúc gửi lệnh, bot bỏ qua lệnh mới. Bot tiếp tục quản lý và đối soát các lệnh hiện có. Khối lượng và SL/TP do bot tính. Khóa BingX và dữ liệu tài khoản không được gửi sang OpenAI.

```sh
npm start -- paper --ai --symbol BTC-USDT
```

Khi bật `--ai`, bot gửi yêu cầu phân tích lúc có tín hiệu mở lệnh đủ điều kiện. Mô phỏng giữ giả định khớp tại giá mở nến kế tiếp và chưa tính độ trễ của AI. Lệnh `analyze` gọi OpenAI mỗi lần chạy. Các yêu cầu này có thể tính phí theo mô hình. Bỏ `--ai` để chạy theo chiến lược gốc.

## 4. Giao dịch VST hoặc live

```sh
npm start -- vst --ai --symbol BTC-USDT --notional 10
npm start -- live --ai --confirm-live-orders --symbol BTC-USDT --notional 10
```

Lệnh `live` có thể gửi lệnh thật khi xuất hiện tín hiệu hợp lệ. `--notional 10` dùng báo giá để tính khối lượng tương ứng với 10 USDT trước khi khớp. Giá khớp lệnh Market có thể khác báo giá. Bot dùng chế độ ký quỹ và đòn bẩy hiện tại trên BingX. Thêm `--once` để chạy một vòng và `--poll-seconds` để điều chỉnh khoảng nghỉ mặc định 30 giây.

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
| `BINGX_NOTIONAL` | Ví dụ `10`, tức giá trị vị thế tham chiếu 10 USDT trước khi khớp |
| `BINGX_TRADE_MODE` | `paper` để mô phỏng, `vst` cho tài khoản ảo, `live` cho tài khoản thật |
| `BINGX_CONFIRM_LIVE_ORDERS` | Đặt `true` để bật giao dịch thật cùng `live`. Dùng `false` cho mô phỏng hoặc VST |
| `BINGX_SYMBOL` | Tùy chọn. Mặc định `BTC-USDT` |
| `OPENAI_MODEL` | Tùy chọn. Mặc định `gpt-6-luna` |

Nhập khóa thật trực tiếp trong Render. Worker dùng AI và mặc định chạy `paper` nếu chưa đặt chế độ. Để chạy thật, đặt `BINGX_TRADE_MODE=live`, `BINGX_CONFIRM_LIVE_ORDERS=true` và số tiền bạn chọn, rồi lưu và triển khai lại. Mở **Logs** để kiểm tra worker đã nhận chế độ và mã hợp đồng. Trước khi chạy worker, dừng bản bot trên máy tính nếu cả hai dùng cùng tài khoản BingX và mã hợp đồng.

Nếu tự tạo worker thay vì dùng Blueprint, đặt **Build Command** là `npm test`, **Start Command** là `node src/render-worker.mjs`, chọn Node.js 24 và gắn Persistent Disk đúng đường dẫn `/var/data`. Worker dừng ngay nếu thiếu ổ đĩa. Khi Render dừng worker bình thường, bot xử lý `SIGTERM` để hoàn tất vòng hiện tại và nhả khóa trạng thái.

## Trạng thái và kiểm thử

Giữ thư mục `.state` qua các lần khởi động lại. Bot lưu trạng thái riêng cho từng chế độ và mã hợp đồng. `--state` đổi đường dẫn nếu cần lưu trên ổ đĩa khác. Chạy một tiến trình cho mỗi cặp tài khoản và mã hợp đồng, đồng thời dùng lại tệp trạng thái tương ứng. Nếu tiến trình bị tắt cưỡng bức và còn tệp `.lock`, xác nhận tiến trình thực sự đã dừng trước khi xóa tệp `.lock`. Giữ tệp `.json` để bot đối soát lệnh cũ. Trên Windows, Node đồng bộ nội dung tệp trước khi đổi tên, còn đồng bộ thư mục khả dụng trên Linux và macOS.

```sh
npm test
```

Các kiểm thử dùng dữ liệu xác định và phản hồi API giả lập. Kết nối nến công khai được kiểm tra riêng. Phản hồi OpenAI và luồng đặt lệnh BingX đã được kiểm thử giả lập, chưa dùng API key để gọi OpenAI hay gửi lệnh thật.

[Tài liệu API BingX](https://bingx-api.github.io/docs-v3/) · [Quy cách hợp đồng và dữ liệu thị trường](https://github.com/BingX-API/api-ai-skills/blob/main/skills/swap-market/api-reference.md)

[Tạo OpenAI API key](https://platform.openai.com/api-keys) · [Mô hình mặc định](https://developers.openai.com/api/docs/models/gpt-6-luna) · [OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) · [Thanh toán OpenAI API](https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform)
