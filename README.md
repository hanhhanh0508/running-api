# Running Tracker API (Backend)

RESTful API phục vụ ứng dụng di động theo dõi chạy bộ GPS (**Running Tracker**), xây dựng bằng **Node.js**, **Express** và **PostgreSQL**.

## Công nghệ sử dụng

- **Runtime & Framework:** Node.js, Express 5
- **Cơ sở dữ liệu:** PostgreSQL (`pg` connection pool)
- **Xác thực & Bảo mật:** JSON Web Token (`jsonwebtoken`), mã hóa mật khẩu `bcryptjs`, `cors`

## Cấu trúc thư mục

```text
running-api/
├── src/
│   ├── config/
│   │   └── db.js               # Cấu hình kết nối PostgreSQL Pool
│   ├── middleware/
│   │   └── authMiddleware.js   # Middleware xác thực Bearer JWT Token
│   ├── ai/
│   │   ├── nlu_training_data.json # Tập dữ liệu huấn luyện 11 Intents tiếng Việt (kiểu Rasa)
│   │   └── nluEngine.js        # Bộ phân loại NLU TF-IDF Cosine + trích xuất Entity (km, phút, calo)
│   ├── routes/
│   │   ├── authRoutes.js       # Đăng ký & Đăng nhập
│   │   ├── userRoutes.js       # Xem & Cập nhật hồ sơ, mục tiêu tuần
│   │   ├── runRoutes.js        # Quản lý buổi chạy, tọa độ GPS & thống kê 7 ngày
│   │   └── aiRoutes.js         # Trợ lý AI Running Coach & phân tích chuyên sâu buổi chạy
│   └── index.js                # Điểm khởi chạy Express Server
├── schema.sql                  # Script khởi tạo bảng PostgreSQL
├── .env.example                # Mẫu cấu hình biến môi trường
└── package.json
```

## Hướng dẫn cài đặt & chạy dự án

### 1. Khởi tạo cơ sở dữ liệu PostgreSQL
Tạo database (ví dụ `running_db`) và chạy file `schema.sql`:

```bash
psql -U postgres -d running_db -f schema.sql
```

### 2. Cấu hình biến môi trường
Sao chép file `.env.example` thành `.env` và điền thông tin kết nối PostgreSQL của bạn:

```bash
cp .env.example .env
```

Nội dung `.env`:
```env
PORT=5000
DB_HOST=localhost
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=your_postgres_password
DB_NAME=running_db
JWT_SECRET=your_super_secret_jwt_key
```

### 3. Cài đặt thư viện & khởi chạy Server

```bash
npm install
npm run dev
```
Server mặc định chạy tại `http://localhost:5000`.

## Danh sách API Endpoints

| Phương thức | Endpoint | Xác thực | Mô tả |
| :--- | :--- | :---: | :--- |
| `POST` | `/api/auth/register` | Không | Đăng ký tài khoản mới (`name`, `email`, `password`) |
| `POST` | `/api/auth/login` | Không | Đăng nhập, trả về JWT `token` (hạn 7 ngày) |
| `GET` | `/api/users/profile` | Có (JWT) | Lấy hồ sơ cá nhân, cân nặng, chiều cao, mục tiêu tuần |
| `PUT` | `/api/users/profile` | Có (JWT) | Cập nhật họ tên, cân nặng (`kg`), chiều cao (`cm`), mục tiêu tuần (`km`) |
| `POST` | `/api/runs` | Có (JWT) | Tạo phiên chạy mới (`status = 'in_progress'`) |
| `POST` | `/api/runs/:id/coordinates` | Có (JWT) | Lưu tọa độ GPS thời gian thực (`latitude`, `longitude`, `timestamp`) |
| `PUT` | `/api/runs/:id` | Có (JWT) | Kết thúc & lưu tổng kết buổi chạy (`status = 'completed'`) |
| `GET` | `/api/runs` | Có (JWT) | Lấy danh sách lịch sử các buổi chạy đã hoàn thành |
| `GET` | `/api/runs/stats` | Có (JWT) | Thống kê quãng đường, calo, pace TB & tiến độ mục tiêu 7 ngày gần nhất |
| `GET` | `/api/runs/:id` | Có (JWT) | Xem chi tiết buổi chạy kèm danh sách tọa độ vẽ lại bản đồ |
| `DELETE` | `/api/runs/:id` | Có (JWT) | Xóa buổi chạy và toàn bộ tọa độ liên quan |
| `POST` | `/api/ai/chat` | Có (JWT) | Chat với AI Running Coach (NLU Intent/Entity tiếng Việt + dữ liệu PostgreSQL) |
| `GET` | `/api/ai/analyze-run/:id` | Có (JWT) | AI phân tích chuyên sâu hiệu suất & gợi ý hồi phục cho 1 buổi chạy |
