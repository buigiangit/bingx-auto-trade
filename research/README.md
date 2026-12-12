# Thu thập dữ liệu mô phỏng scalp

Bộ ghi dùng nến và WebSocket công khai của BingX. Tín hiệu là nhịp hồi về vùng M15, với hướng H1 và kích hoạt bằng bid/ask theo logic scalp hiện có. Mỗi nến M5 ghi tối đa một mẫu. Tiến trình chạy riêng và dùng một tệp trạng thái nghiên cứu riêng.

Chạy bằng Node.js 24 từ thư mục gốc của repo.

```sh
node research/scalp-shadow.mjs --symbol BTC-USDT
```

Có thể dùng lệnh sau làm **Start Command** cho một Background Worker riêng trên Render nếu muốn thu thập liên tục. Gắn Persistent Disk ở `/var/data` và sử dụng Node.js 24. Dùng `true` làm **Build Command**.

```sh
node research/scalp-shadow.mjs --state /var/data/scalp-shadow-BTC-USDT.json
```

- `SCALP_SHADOW_BOOK` và `SCALP_SHADOW_CANDLES` xác nhận đã nhận báo giá và nến.
- `SCALP_SHADOW_ENTRY` ghi bid/ask, giá vào mô phỏng, SL/TP và các chỉ báo lúc kích hoạt.
- `SCALP_SHADOW_RESULT` ghi kết quả `TP`, `SL`, `TIME` hoặc `DATA_GAP`. Kết quả giá dùng bid để thoát LONG và ask để thoát SHORT. Giá khớp mô phỏng còn áp dụng phí 5 bp và trượt giá 5 bp mỗi phía.
- Mốc thoát trong nghiên cứu là báo giá có thể thoát quan sát được trên WebSocket. Lệnh native dùng nguồn giá hợp đồng để kích hoạt, nên có thể chạm ở thời điểm khác.
- Khi WebSocket ngắt, khoảng cách giữa báo giá vượt 10 giây hoặc worker khởi động lại, các mẫu còn dở ghi `DATA_GAP`. Loại các mẫu này khi tính tỷ lệ TP/SL.
- Mặc định giữ 10.000 mẫu gần nhất trong `.state/scalp-shadow-BTC-USDT.json`. Dùng `--state` để chọn đường dẫn. Mỗi tệp chỉ dành cho một tiến trình. Sao lưu kết quả khi muốn giữ lịch sử dài hơn.

[BingX WebSocket Book Ticker](https://github.com/BingX-API/api-ai-skills/blob/main/skills/swap-ws-market/api-reference.md#subscribe-to-book-ticker-streams)
