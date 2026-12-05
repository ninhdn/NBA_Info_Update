# COURT//WIRE — TECHNICAL & DATA SPECIFICATION (`SPEC.md`)

Tài liệu này định nghĩa toàn bộ kiến trúc hệ thống, luồng thu thập dữ liệu đa nguồn (Zero-Touch Pipeline), cấu trúc cơ sở dữ liệu và logic xử lý AI chạy ngầm cho nền tảng dữ liệu NBA thời gian thực.

---

## 1. NGĂN XẾP CÔNG NGHỆ (TECH STACK)

* **Framework Chính:** Next.js 15+ (App Router, TypeScript strict mode) triển khai trên **Cloudflare Pages** (thông qua `@opennextjs/cloudflare`) hoặc Vercel.
* **Cơ sở dữ liệu & Thời gian thực:** **Supabase** (PostgreSQL 16 + Supabase Realtime Broadcast & Postgres Changes).
* **Bộ nhớ đệm biên (Edge State & Deduplication):** **Upstash Redis** hoặc **Cloudflare KV** (lưu trữ snapshot tỷ số đang diễn ra, trạng thái Circuit Breaker và mã băm chống trùng lặp bản tin).
* **Điều phối Tác vụ Tự động (Orchestrator):** **Inngest** kết hợp **Cloudflare Workers Cron Triggers** để điều chỉnh nhịp quét linh hoạt theo lịch thi đấu.
* **Xử lý Ngôn ngữ & Phân loại Tin ngầm:** **Gemini 2.5 Flash API** (`@google/genai`) chạy hoàn toàn ở tầng Backend Worker.

---

## 2. MA TRẬN THU THẬP DỮ LIỆU & CƠ CHẾ DỰ PHÒNG (DUAL-SOURCE FALLBACK)

Mọi module thu thập dữ liệu (`Fetcher`) bắt buộc cài đặt mẫu **Circuit Breaker**:
* Nếu nguồn `PRIMARY` trả về lỗi HTTP (`403`, `429`, `5xx`), timeout quá `6000ms`, hoặc sai lệch schema sau **2 lần thử lại** (Exponential Backoff: `1s -> 3s`), hệ thống tự động ghi nhận vào bảng `pipeline_health` và chuyển luồng sang nguồn `FALLBACK` trong `15 phút` trước khi thử kiểm tra lại nguồn chính.

### 2.1. Lịch thi đấu, Tỷ số Sống (Live Scoreboard) & Box Score
* **Primary Endpoints (NBA Live CDN — Tốc độ cao, ít chặn IP Cloud):**
  * Scoreboard trong ngày: `https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json`
  * Box Score chi tiết trận: `https://cdn.nba.com/static/json/liveData/boxscore/boxscore_{gameId}.json`
  * Play-by-Play từng pha bóng: `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_{gameId}.json`
* **Fallback Endpoints (ESPN Hidden API):**
  * Scoreboard: `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard`
  * Summary & Box Score: `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event={espnEventId}`
* **Logic Cờ Trận Đấu Căng Thẳng (`is_clutch`):**
  * Tự động gán `is_clutch = true` khi `status == 'LIVE'` VÀ `period >= 4` VÀ thời gian còn lại `<= 05:00` VÀ `|home_score - away_score| <= 5`.

### 2.2. Báo cáo Chấn thương Chính thức & Biến động Sát giờ G (Injuries & Late Scratches)
* **Primary Endpoint:** Trình bóc tách PDF tự động từ kho lưu trữ trọng tài NBA CMS:
  * URL mẫu: `https://ak-static.cms.nba.com/referee/injury/Injury-Report_{YYYY-MM-DD}_{HH}{AM|PM}.pdf`
  * Sử dụng thư viện đọc PDF nhẹ tương thích Serverless (`unpdf` hoặc `pdfjs-dist`) để trích xuất các cột: `Game Date`, `Game Time`, `Matchup`, `Team`, `Player Name`, `Current Status` (`Out`, `Doubtful`, `Questionable`, `Probable`, `Available`), `Reason`.
* **Fallback Endpoint:**
  * `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries` kết hợp luồng tin từ phóng viên theo đội (Beat Writers) để bắt các ca nghỉ thi đấu đột xuất ngay sau khi khởi động (`Late Scratch`).

### 2.3. Tin Chuyển nhượng, Hợp đồng & Tin Bên lề (Transactions & Insider Wire)
* **Primary Sources:**
  * Giao dịch chính thức NBA: `https://stats.nba.com/js/data/playermovement/NBA_Player_Movement.json` (kèm User-Agent & Referer chuẩn `https://www.nba.com/`).
  * Nhật ký giao dịch RealGM: `https://basketball.realgm.com/nba/transactions` (parse HTML cấu trúc bảng).
  * Luồng ký giả Tier-1 qua Bluesky Public API (`app.bsky.feed.getAuthorFeed` không cần auth phức tạp) và RSSHub gom nhóm: Shams Charania, Chris Haynes, Marc Stein, Bobby Marks, cùng 30 Beat Writers của 30 CLB.
* **Fallback Sources:**
  * ESPN NBA News API: `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/news?limit=50`
  * Reddit `https://www.reddit.com/r/nba/new.json?limit=25` (chỉ lọc các bài gắn flair `[Highlight]` hoặc dẫn nguồn ký giả xác thực có tốc độ tăng trưởng tương tác đột biến).

---

## 3. LỊCH TRÌNH QUÉT TỰ THÍCH ỨNG (ADAPTIVE POLLING ENGINE)

Hệ thống không dùng cron cố định gây lãng phí quota mà vận hành theo máy trạng thái (State Machine):

1. **Daily Schedule Sync (`05:00 UTC` / `12:00` trưa giờ Việt Nam):**
   * Quét lịch thi đấu trong ngày, lưu giờ bóng lăn sớm nhất (`first_tipoff_utc`) và ước tính giờ kết thúc muộn nhất.
2. **Trạng thái `IDLE_WINDOW` (Không có trận đang diễn ra):**
   * Scoreboard & Standings: `30 phút/lần`.
   * Injury PDF & Transactions: `10 phút/lần`.
   * Insider Wire: `2 phút/lần`.
3. **Trạng thái `PREGAME_WARMUP` (`first_tipoff_utc - 30 phút`):**
   * Quét đội hình xuất phát (Starting Lineups) và Late Scratches: `60 giây/lần`.
4. **Trạng thái `LIVE_WINDOW` (Có ít nhất 1 trận mang trạng thái `LIVE` hoặc `HALFTIME`):**
   * Scoreboard + Box Score + Play-by-Play của các trận đang mở: **15 giây/lần** (thông qua Inngest step loop hoặc Worker Durable Object / Cron kết hợp sub-step).
   * Insider Wire: **60 giây/lần**.
5. **Trạng thái `COOLDOWN_FINAL` (`30 phút` sau khi trận cuối cùng chuyển sang `FINAL`):**
   * Chốt chỉ số mùa giải (`season_averages`), cập nhật bảng xếp hạng Miền Đông/Tây (`ortg`, `drtg`, `streak`), xoá cache tạm và quay về `IDLE_WINDOW`.

---

## 4. CẤU TRÚC CƠ SỞ DỮ LIỆU CHUẨN HOÁ (DATABASE SCHEMA)

Tạo file migration khởi tạo `supabase/migrations/0001_initial_schema.sql` với đầy đủ các bảng và ràng buộc:

```sql
-- 1. Bảng Đội bóng (30 CLB NBA)
CREATE TABLE IF NOT EXISTS teams (
  id VARCHAR(10) PRIMARY KEY, -- Mã chuẩn 3 ký tự: 'BOS', 'DEN', 'LAL'...
  nba_team_id INT UNIQUE NOT NULL,
  espn_team_id INT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  city TEXT NOT NULL,
  conference VARCHAR(4) NOT NULL CHECK (conference IN ('EAST', 'WEST')),
  division TEXT NOT NULL,
  primary_color CHAR(7) NOT NULL,
  secondary_color CHAR(7) NOT NULL,
  wins INT DEFAULT 0,
  losses INT DEFAULT 0,
  win_pct NUMERIC(4,3) DEFAULT 0.000,
  games_back NUMERIC(4,1) DEFAULT 0.0,
  ortg NUMERIC(5,2) DEFAULT 0.00,
  drtg NUMERIC(5,2) DEFAULT 0.00,
  net_rtg NUMERIC(5,2) GENERATED ALWAYS AS (ortg - drtg) STORED,
  last_10 VARCHAR(6) DEFAULT '0-0',
  streak VARCHAR(6) DEFAULT '—',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Bảng Cầu thủ
CREATE TABLE IF NOT EXISTS players (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nba_player_id INT UNIQUE,
  espn_player_id INT UNIQUE,
  team_id VARCHAR(10) REFERENCES teams(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  jersey_number VARCHAR(4),
  position VARCHAR(5),
  is_two_way BOOLEAN DEFAULT FALSE,
  contract_summary JSONB DEFAULT '{}'::jsonb,
  season_averages JSONB DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Bảng Trận đấu
CREATE TABLE IF NOT EXISTS games (
  game_id VARCHAR(20) PRIMARY KEY,
  espn_event_id VARCHAR(20) UNIQUE,
  season_stage VARCHAR(15) DEFAULT 'REGULAR',
  game_date DATE NOT NULL,
  start_time_utc TIMESTAMPTZ NOT NULL,
  arena_name TEXT,
  status VARCHAR(15) NOT NULL CHECK (status IN ('SCHEDULED', 'LIVE', 'HALFTIME', 'FINAL', 'POSTPONED')),
  period INT DEFAULT 0,
  game_clock VARCHAR(10) DEFAULT '12:00',
  shot_clock INT DEFAULT 24,
  is_clutch BOOLEAN DEFAULT FALSE,
  away_team_id VARCHAR(10) REFERENCES teams(id),
  home_team_id VARCHAR(10) REFERENCES teams(id),
  away_score INT DEFAULT 0,
  home_score INT DEFAULT 0,
  linescore JSONB DEFAULT '{"away":[], "home":[]}'::jsonb,
  lead_changes INT DEFAULT 0,
  max_lead INT DEFAULT 0,
  lead_sparkline JSONB DEFAULT '[]'::jsonb,
  latest_play TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. Bảng Box Score chi tiết từng cầu thủ trong trận
CREATE TABLE IF NOT EXISTS box_scores (
  game_id VARCHAR(20) REFERENCES games(game_id) ON DELETE CASCADE,
  player_id UUID REFERENCES players(id) ON DELETE CASCADE,
  team_id VARCHAR(10) REFERENCES teams(id),
  is_starter BOOLEAN DEFAULT FALSE,
  on_court BOOLEAN DEFAULT FALSE,
  dnp_reason TEXT,
  minutes VARCHAR(8) DEFAULT '00:00',
  pts INT DEFAULT 0,
  reb INT DEFAULT 0,
  ast INT DEFAULT 0,
  stl INT DEFAULT 0,
  blk INT DEFAULT 0,
  tov INT DEFAULT 0,
  pf INT DEFAULT 0,
  fgm INT DEFAULT 0,
  fga INT DEFAULT 0,
  fg3m INT DEFAULT 0,
  fg3a INT DEFAULT 0,
  ftm INT DEFAULT 0,
  fta INT DEFAULT 0,
  plus_minus INT DEFAULT 0,
  ts_pct NUMERIC(5,2) DEFAULT 0.00,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (game_id, player_id)
);

-- 5. Bảng Báo cáo Chấn thương
CREATE TABLE IF NOT EXISTS injury_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id UUID REFERENCES players(id) ON DELETE CASCADE,
  team_id VARCHAR(10) REFERENCES teams(id),
  report_date DATE NOT NULL,
  status VARCHAR(15) NOT NULL CHECK (status IN ('OUT', 'DOUBTFUL', 'QUESTIONABLE', 'PROBABLE', 'AVAILABLE')),
  injury_detail TEXT NOT NULL,
  source_name TEXT NOT NULL,
  reported_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (player_id, report_date, status, injury_detail)
);

-- 6. Bảng Tin nóng Chuyển nhượng & Bên lề (Wire Items)
CREATE TABLE IF NOT EXISTS wire_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  semantic_hash CHAR(64) UNIQUE NOT NULL,
  category VARCHAR(15) NOT NULL CHECK (category IN ('TRADE', 'SIGNING', 'WAIVER', 'INJURY', 'SIDELINE')),
  priority_badge VARCHAR(25) NOT NULL,
  headline_vi TEXT NOT NULL,
  summary_vi TEXT NOT NULL,
  related_teams TEXT[] DEFAULT '{}',
  related_players UUID[] DEFAULT '{}',
  primary_source TEXT NOT NULL,
  corroborating_sources TEXT[] DEFAULT '{}',
  corroborating_count INT DEFAULT 1,
  published_at TIMESTAMPTZ DEFAULT NOW()
);

-- 7. Bảng Giám sát Sức khoẻ Luồng Dữ liệu (Self-Healing Watchdog)
CREATE TABLE IF NOT EXISTS pipeline_health (
  worker_name VARCHAR(50) PRIMARY KEY,
  active_provider VARCHAR(20) DEFAULT 'PRIMARY',
  consecutive_failures INT DEFAULT 0,
  last_latency_ms INT DEFAULT 0,
  fallback_until TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_error TEXT
);

CREATE INDEX idx_games_date_status ON games(game_date, status);
CREATE INDEX idx_wire_published ON wire_items(published_at DESC);
CREATE INDEX idx_injuries_date ON injury_reports(report_date DESC);
```

---

## 5. CÔNG THỨC THỐNG KÊ & BỘ LỌC AI CHẠY NGẦM

### 5.1. Công thức Chỉ số Nâng cao Bắt buộc
* **True Shooting Percentage ($TS\%$):**
  $$TS\% = \begin{cases} \frac{PTS}{2 \times (FGA + 0.44 \times FTA)} \times 100 & \text{khi } (FGA + 0.44 \times FTA) > 0 \\ 0.0 & \text{khi } (FGA + 0.44 \times FTA) = 0 \end{cases}$$

### 5.2. Pipeline Khử Trùng Lặp & Biên tập Tin tức bằng Gemini Flash
Mỗi bản tin thô thu về từ RSS/Bluesky/Transactions đi qua hàm `processRawWireItem(rawText, source)`:
1. Tạo khoá sự kiện chuẩn hoá (`event_signature`: ví dụ `2026-12-04:LUKA_DONCIC:WRIST_GTD` hoặc `2026-12-04:GSW_BKN:TRADE_TALKS`).
2. Băm SHA-256 khoá `event_signature` thành `semantic_hash`. Nếu đã tồn tại trong vòng `12 giờ` qua trong DB: chỉ tăng `corroborating_count + 1` và nối thêm nguồn vào `corroborating_sources`, **không tạo bản tin trùng**.
3. Nếu là tin mới, xuất JSON nghiêm ngặt gồm `headline_vi` (ngắn gọn, sắc bén như tít báo thể thao) và `summary_vi` (tối đa 2 câu, giữ chuẩn thuật ngữ chuyên môn NBA như *Two-Way Contract, Pick Swap, First/Second Apron, Mid-Level Exception, Buyout, Game-Time Decision / GTD, Drop Coverage*).