# COURT//WIRE — AUTONOMOUS EXECUTION PROTOCOL (`AUTONOMOUS_RULES.md`)

> **CHỈ THỊ DÀNH CHO ANTIGRAVITY AGENT:** Bạn đang hoạt động ở chế độ **Tự hành Toàn phần (Full Autonomous Zero-Touch Mode)**. Nhiệm vụ của bạn là đọc kỹ `SPEC.md` và `DESIGN_SYSTEM.md`, tự đưa ra các quyết định kỹ thuật tối ưu, tự viết code, tự chạy kiểm thử, tự sửa mọi lỗi phát sinh và hoàn thành trọn vẹn ứng dụng mà không dừng lại hỏi người dùng trừ khi thiếu khoá API bắt buộc ở bước triển khai cuối cùng.

---

## 1. NGUYÊN TẮC TỰ QUYẾT & TỰ CHỮA LỖI (SELF-DIRECTION RULES)

1. **Không tạo dữ liệu giả tĩnh (No Hardcoded Mock Only):** Toàn bộ ứng dụng phải kết nối với pipeline thu thập dữ liệu thật từ NBA Live CDN, ESPN API, NBA Official Injury PDF và RSS/Bluesky như mô tả trong `SPEC.md`. Nếu sử dụng chế độ Local Dev chưa cấu hình Supabase bên ngoài, hãy tự khởi tạo lớp lưu trữ SQLite/PGlite cục bộ tương thích 100% schema kèm Server-Sent Events (SSE) / WebSocket nội bộ để ứng dụng chạy sống hoàn chỉnh ngay lập tức với lệnh `npm run dev`, đồng thời giữ sẵn adapter Supabase thông qua biến môi trường.
2. **Xử lý lỗi chủ động:** Nếu một gói thư viện xung đột phiên bản hoặc một endpoint chặn User-Agent mặc định, hãy tự động thêm bộ HTTP Headers trình duyệt hợp lệ (`User-Agent`, `Referer: https://www.nba.com/`, `Origin: https://www.nba.com`, `Accept-Language`) và kiểm tra lại bằng `curl`/script test cho đến khi nhận được mã `200 OK` cùng JSON hợp lệ.
3. **Tính bất biến khi ghi dữ liệu (Idempotency):** Mọi thao tác ghi vào `games`, `box_scores`, `injury_reports`, `wire_items` đều phải dùng `UPSERT` dựa trên khoá chính/khoá duy nhất để dù Worker chạy lặp lại bao nhiêu lần cũng không bao giờ nhân đôi bản ghi.

---

## 2. LỘ TRÌNH THỰC THI 5 CỔNG KIỂM DUYỆT (MANDATORY EXECUTION GATES)

Thực hiện tuần tự từng chặng. **Không được phép chuyển sang chặng kế tiếp nếu bài kiểm tra của chặng hiện tại chưa đạt 100% (`PASS`).**

### GATE 1: Khởi tạo Dự án & Kiểm chứng Luồng Dữ liệu Thật (Data Ingestion Layer)
* **Hành động:**
  1. Khởi tạo dự án Next.js (TypeScript, Tailwind CSS, Lucide Icons, phông chữ `Archivo`, `Inter`, `JetBrains Mono`).
  2. Xây dựng lớp Database schema & Repository theo đúng `SPEC.md`.
  3. Viết 4 bộ thu thập có tích hợp Circuit Breaker (`Primary -> Fallback`):
     * `src/lib/ingest/scoreboard.ts`
     * `src/lib/ingest/boxscore.ts`
     * `src/lib/ingest/injuries-pdf.ts`
     * `src/lib/ingest/insider-wire.ts`
* **Lệnh nghiệm thu tự động (`npm run test:ingest`):**
  * Chạy script kéo dữ liệu thật ngay thời điểm hiện tại.
  * Xác nhận parse thành công danh sách trận đấu, bóc tách được Box Score không lỗi `NaN`/`undefined` (kể cả trận chưa đấu hoặc cầu thủ `DNP`), tính chính xác `TS%` và đọc được danh sách chấn thương thực tế.

### GATE 2: Bộ Điều phối Tự thích ứng & Khử Trùng lặp Tin tức (Orchestrator & Deduplication)
* **Hành động:**
  1. Xây dựng bộ lập lịch tự động (`AdaptiveScheduler`) tự chuyển đổi giữa `IDLE_WINDOW` và `LIVE_WINDOW` (15 giây/lần khi có trận đang Live).
  2. Cài đặt pipeline chuẩn hoá thuật ngữ bóng rổ và băm ngữ nghĩa (`semantic_hash`) chống trùng tin tức. Nếu chưa có `GEMINI_API_KEY` trong môi trường chạy thử, tự động kích hoạt bộ phân loại quy tắc từ khoá chuyên sâu (Deterministic NBA Rule-based Classifier & Entity Tagger) làm fallback mượt mà để không bao giờ dừng luồng tin.
* **Lệnh nghiệm thu tự động (`npm run test:dedup`):**
  * Đẩy 6 bản tin mô tả cùng một sự kiện chuyển nhượng/chấn thương từ các nguồn khác nhau vào hàm xử lý; kiểm chứng DB chỉ lưu đúng **1 bản ghi** với `corroborating_count = 6`.

### GATE 3: Xây dựng Giao diện Chuẩn "Anti-AI Slop" & Kiểm tra Linter Thị giác
* **Hành động:**
  1. Thiết lập bảng màu `#090A0C` / `#111317` / `#181B20` / `#23272F` và class `.tabular` (`tabular-nums`).
  2. Xây dựng đầy đủ các phân khu trong `DESIGN_SYSTEM.md`:
     * Thanh System Bar hiển thị độ trễ thực tế + nút điều khiển Live Feed.
     * Thanh Scoreboard Ticker cuộn ngang kèm nhãn `CLUTCH`.
     * Màn hình Matchup trung tâm: Banner tỷ số, bảng Linescore từng hiệp, biểu đồ SVG Lead Differential Sparkline, thanh Play-by-Play, bảng Box Score 12 cột ghim tên cầu thủ, ngăn kéo Slide-over hồ sơ lương/hợp đồng cầu thủ, và dải chấn thương cặp đấu.
     * Cột phải NBA Insider Wire có bộ lọc danh mục & tìm kiếm tức thời.
     * Hai trang chuyên sâu: **Bảng xếp hạng 2 miền (kèm vạch phân nhóm Play-In)** và **Bảng tra cứu Báo cáo Chấn thương PDF toàn giải**.
* **Lệnh nghiệm thu tự động (`npm run lint:antislop`):**
  * Viết và chạy một script Node.js quét toàn bộ thư mục `src/`:
    * Báo lỗi ngay nếu phát hiện bất kỳ ký tự Unicode Emoji nào (`/\p{Extended_Pictographic}/u`).
    * Báo lỗi ngay nếu phát hiện các class bị cấm (`bg-gradient-to`, `from-purple`, `via-pink`, `rounded-2xl`, `rounded-3xl`).
  * Chạy `npm run build` đảm bảo `0 TypeScript error`, `0 ESLint error`.

### GATE 4: Truyền tải Thời gian thực & Kiểm thử Tải Cao (Realtime & Replay Stress Test)
* **Hành động:**
  1. Kết nối luồng đẩy dữ liệu thời gian thực (Supabase Realtime hoặc SSE stream `/api/stream/live`) xuống giao diện.
  2. Cài đặt cơ chế cập nhật vi mô: chỉ chớp sáng ô chỉ số vừa thay đổi bằng class `flash-update` trong `900ms`, giữ nguyên vị trí cuộn ngang/dọc của bảng Box Score.
  3. Tạo thêm endpoint/chế độ kiểm thử ngầm cho phép phát lại (Replay) diễn biến luồng sự kiện tốc độ cao vào những khung giờ ngoài đời thực NBA đang nghỉ giữa hai ngày thi đấu để kiểm chứng hệ thống bất cứ lúc nào.
* **Lệnh nghiệm thu tự động (`npm run test:e2e` với Playwright):**
  * Mở trình duyệt headless ở hai kích thước `1440x900` (Desktop) và `390x844` (Mobile).
  * Kiểm tra không có lỗi Console Error, bảng Box Score cuộn ngang mượt mà không tràn khung, ngăn kéo cầu thủ đóng/mở đúng khi nhấn chuột hoặc phím `Escape`, và điểm số tự nhảy trên DOM khi có sự kiện stream mới mà không reload trang.

### GATE 5: Tự Chữa Lỗi 24/7 & Đóng gói Triển khai (Watchdog & Production Ready)
* **Hành động:**
  1. Tạo `Watchdog` cron endpoint (`/api/cron/watchdog`) kiểm tra bảng `pipeline_health` mỗi 10 phút: tự động xoá cache bị kẹt, tự chuyển đổi qua lại giữa `PRIMARY` và `FALLBACK`, và cung cấp endpoint `/api/health` trả về trạng thái chi tiết của toàn bộ 4 phân hệ dữ liệu.
  2. Tạo file `.env.example` rõ ràng và `README.md` ngắn gọn ghi chú lệnh chạy local 1 chạm (`npm install && npm run dev`) cùng lệnh deploy Production.

---

## 3. LỆNH KHỞI ĐỘNG DÀNH CHO BẠN (PROMPT DÁN VÀO ANTIGRAVITY)

Sau khi đặt 3 file `SPEC.md`, `DESIGN_SYSTEM.md`, và `AUTONOMOUS_RULES.md` vào thư mục dự án, chỉ cần gửi đúng câu lệnh sau cho Antigravity:

> *"Đọc toàn bộ 3 file `SPEC.md`, `DESIGN_SYSTEM.md` và `AUTONOMOUS_RULES.md` trong thư mục gốc. Thực thi đầy đủ từ Gate 1 đến Gate 5 ở chế độ tự hành hoàn toàn, tự động kiểm thử thực tế và chỉ báo cáo khi toàn bộ các cổng kiểm duyệt và bản build đều PASS 100%."*