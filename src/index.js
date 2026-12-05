const express = require('express');
const cors = require('cors');
const pool = require('./config/db');
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const runRoutes = require('./routes/runRoutes');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/runs', runRoutes);

async function ensureUserProfileColumns() {
  try {
    await pool.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS weight DOUBLE PRECISION;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS height DOUBLE PRECISION;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_goal_km DOUBLE PRECISION DEFAULT 10;
    `);
  } catch (error) {
    console.warn('Cảnh báo không thể tự động kiểm tra cột bảng users:', error.message);
  }
}

const PORT = process.env.PORT || 5000;
ensureUserProfileColumns().finally(() => {
  app.listen(PORT, () => console.log(`Server đang chạy trên cổng ${PORT}`));
});