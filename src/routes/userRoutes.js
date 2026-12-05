const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const verifyToken = require('../middleware/authMiddleware');

// GET /api/users/profile -> Lấy thông tin hồ sơ người dùng đang đăng nhập
router.get('/profile', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, email, created_at FROM users WHERE id = $1',
      [req.user.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Không tìm thấy người dùng!' });
    }

    res.json({ user: result.rows[0] });
  } catch (error) {
    console.error('Lỗi lấy hồ sơ người dùng:', error);
    res.status(500).json({ message: 'Lỗi server khi lấy hồ sơ người dùng!' });
  }
});

module.exports = router;
