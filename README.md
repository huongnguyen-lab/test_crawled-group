# Facebook Group Scraper

Crawler Facebook Group viết bằng [Playwright](https://playwright.dev/) để:

- quét các bài viết mới trong group,
- lưu danh sách post trong 30 ngày gần nhất,
- crawl comment theo kiểu incremental,
- archive nội dung post và dữ liệu comment theo từng post,
- xuất dữ liệu tổng hợp ra CSV để phân tích tiếp.

Repo này hiện không còn là bản scrape một lần đơn giản. Hệ thống đã có state, archive, retry và scheduler chạy định kỳ.

## Yêu cầu

- Node.js >= 18
- npm
- Tài khoản Facebook đã đăng nhập được trên trình duyệt

## Cài đặt

```bash
npm install
npx playwright install chromium
```

## Đăng nhập Facebook

Chạy:

```bash
npm run login
```

Trình duyệt sẽ mở ra để bạn tự đăng nhập Facebook. Khi vào được trang chủ, session sẽ được lưu vào `storageState.json`.

Lưu ý bảo mật:
- `storageState.json` chứa cookie đăng nhập Facebook.
- Không chia sẻ file này.
- Không commit file này lên git.

## Các lệnh chính

```bash
npm run get-posts      # Quét feed group, verify post, cập nhật registry post gần đây
npm run get-comments   # Crawl comment cho các post cần cập nhật
npm run get-content    # Crawl nội dung post và lưu archive theo từng post
npm run get-stats      # Lấy like/comment/share từ giao diện mobile
npm run crawl:auto     # Chạy get-posts -> get-comments theo chu kỳ 6 giờ
npm run crawl:auto:3h  # Chạy theo chu kỳ 3 giờ
```

## Luồng hệ thống

### 1. Discovery post

Lệnh:

```bash
npm run get-posts
```

Entry point: `scripts/features/get-post-info/index.js`

Luồng chạy:
- Đọc danh sách group từ `scripts/config/groups.js`
- Mở browser bằng `storageState.json`
- Vào từng group, ép feed về chế độ `New posts` nếu có thể
- Scroll feed để thu thập candidate post
- Mở từng post để verify ngày đăng và chuẩn hóa tiêu đề
- Chỉ giữ các post trong cửa sổ 30 ngày gần nhất
- Ghi dữ liệu ra thư mục `data/<group>/`

Output chính:
- `post_candidates.js`: toàn bộ candidate đã verify, dùng để debug discovery
- `post_links.js`: danh sách post gần đây để các bước sau dùng tiếp
- `known_posts.json`: registry chuẩn của các post đã biết trong group

### 2. Crawl comment incremental

Lệnh:

```bash
npm run get-comments
```

Entry point: `scripts/get_all_comments.js`

Luồng chạy:
- Load post từ `known_posts.json`, fallback sang `post_links.js`
- Mở từng post để đọc `commentCount` và `postDate`
- So sánh với state cũ để quyết định có cần crawl lại hay không
- Chỉ ưu tiên các post còn trong 30 ngày gần nhất
- Lưu comment của từng post riêng vào `data/<group>/comments/<postId>.csv`
- Merge toàn bộ archive per-post thành `data/<group>/comments.csv`
- Cập nhật `post_state.json` và `known_posts.json`

Logic incremental hiện dựa trên:
- post mới chưa từng crawl,
- thiếu state cũ,
- comment count tăng,
- archive comment cũ bị thiếu hoặc không hợp lệ.

### 3. Crawl nội dung post

Lệnh:

```bash
npm run get-content
```

Entry point: `scripts/get_post_content.js`

Luồng chạy:
- Đọc tập post gần đây của từng group
- Crawl nội dung và ngày đăng của từng post
- Lưu archive từng post vào `data/<group>/posts/<postId>.json`
- Ghi file tổng hợp `data/<group>/full_content.csv`

### 4. Crawl stats

Lệnh:

```bash
npm run get-stats
```

Entry point: `scripts/get_post_stats.js`

Luồng chạy:
- Dùng giao diện `m.facebook.com`
- Đọc số `likes`, `comments`, `shares`
- Ghi ra `data/<group>/post_stats.csv`

### 5. Scheduler tự động

Lệnh:

```bash
npm run crawl:auto
```

Entry point: `scripts/scheduler.js`

Luồng chạy:
- Phase 1: chạy `get-posts`
- Phase 2: chạy `get-comments`
- Sau khi xong, đợi theo chu kỳ cấu hình rồi chạy tiếp
- Có `.crawl.lock` để tránh 2 scheduler chạy chồng nhau

Có thể đổi chu kỳ bằng biến môi trường:

```bash
CRAWL_INTERVAL_HOURS=3 node scripts/scheduler.js
```

## Cấu hình group

File cấu hình chính:

- `scripts/config/groups.js`

Trong file này:
- `groupUrls`: danh sách group cần crawl
- `groupConfig`: override riêng cho từng group, ví dụ `candidatePostLimit`
- `groupNames`: danh sách slug/group id được suy ra từ `groupUrls`

Ví dụ:

```js
const groupUrls = [
  "https://www.facebook.com/groups/hoireviewbaohiem",
  "https://www.facebook.com/groups/1596589817017884",
];
```

## Cấu trúc dữ liệu

Mỗi group có thư mục riêng trong `data/<group>/`.

Các file quan trọng:

- `known_posts.json`
  Registry post gần đây của group. Đây là nguồn sự thật chính cho danh sách post đã biết.

- `post_links.js`
  Tập post gần đây sau bước discovery. Các bước crawl khác có thể dùng file này làm fallback.

- `post_candidates.js`
  Toàn bộ candidate post đã quét được và đã verify. Hữu ích khi debug chuyện miss post hoặc sai ngày.

- `post_state.json`
  State crawl comment theo từng post, ví dụ:
  `last_checked`, `last_seen_comment_count`, `comment_count`, `last_crawled_row_count`, `last_archive_complete`.

- `comments/<postId>.csv`
  Archive comment riêng cho từng post.

- `comments.csv`
  File merge từ toàn bộ archive comment per-post trong group.

- `posts/<postId>.json`
  Archive nội dung từng post.

- `full_content.csv`
  Bảng tổng hợp nội dung post trong group.

- `post_stats.csv`
  Bảng thống kê tương tác.

## Cấu trúc thư mục

```text
.
├── save_login.js
├── scripts/
│   ├── config/
│   │   └── groups.js
│   ├── features/
│   │   └── get-post-info/
│   │       ├── index.js
│   │       ├── scan-group.js
│   │       ├── feed-scanner.js
│   │       ├── post-verifier.js
│   │       ├── archive.js
│   │       └── constants.js
│   ├── lib/
│   │   ├── browser-helpers.js
│   │   ├── date_utils.js
│   │   ├── known_posts.js
│   │   ├── post_state.js
│   │   └── should_crawl.js
│   ├── get_all_comments.js
│   ├── get_post_content.js
│   ├── get_post_stats.js
│   └── scheduler.js
├── data/
│   └── <group>/
│       ├── known_posts.json
│       ├── post_links.js
│       ├── post_candidates.js
│       ├── post_state.json
│       ├── comments/
│       ├── comments.csv
│       ├── posts/
│       ├── full_content.csv
│       └── post_stats.csv
├── storageState.json
├── package.json
└── README.md
```

## Các file quan trọng trong code

- `scripts/features/get-post-info/index.js`
  Entry point cho bước discovery post.

- `scripts/features/get-post-info/scan-group.js`
  Orchestrator cho từng group.

- `scripts/features/get-post-info/feed-scanner.js`
  Quét feed, scroll và tạo candidate post.

- `scripts/features/get-post-info/post-verifier.js`
  Verify ngày đăng và chuẩn hóa title của từng candidate.

- `scripts/get_all_comments.js`
  Crawl comment, retry, archive, merge CSV và cập nhật state.

- `scripts/lib/known_posts.js`
  Quản lý registry `known_posts.json`.

- `scripts/lib/post_state.js`
  Quản lý `post_state.json`, thư mục comments/posts và logic load post đầu vào.

- `scripts/lib/should_crawl.js`
  Quyết định post nào cần crawl lại comment.

- `scripts/lib/date_utils.js`
  Parse và normalize ngày giờ từ nhiều định dạng Facebook khác nhau.

## Lưu ý vận hành

- Facebook thay đổi DOM thường xuyên, nên selector có thể hỏng theo thời gian.
- Tool này phụ thuộc vào session thật trong `storageState.json`.
- Nếu Facebook checkpoint hoặc logout, cần chạy lại `npm run login`.
- Discovery và comment crawl đều ưu tiên cửa sổ 30 ngày gần nhất.
- `README.md` này mô tả theo code hiện tại của repo, không theo các script cũ đã từng tồn tại.

## Cảnh báo

- Scraping tự động có thể vi phạm Điều khoản sử dụng của Facebook.
- Tài khoản dùng để crawl có thể bị checkpoint, rate limit hoặc khóa chức năng.
- Chỉ nên dùng cho mục đích nghiên cứu nội bộ hoặc phân tích dữ liệu có kiểm soát.
