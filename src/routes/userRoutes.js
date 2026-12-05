const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const verifyToken = require('../middleware/authMiddleware');

function parseOptionalPositiveNumber(value, { minExclusive = 0, maxInclusive, fieldLabel }) {
  if (value === null || value === '') {
    return { ok: true, value: null };
  }
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || num <= minExclusive || num > maxInclusive) {
    return {
      ok: false,
      message: `${fieldLabel} phải là số lớn hơn ${minExclusive} và nhỏ hơn hoặc bằng ${maxInclusive}!`,
    };
  }
  return { ok: true, value: num };
}

// GET /api/users/profile -> Lấy thông tin hồ sơ người dùng đang đăng nhập
router.get('/profile', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, email,
              weight::float8 AS weight,
              height::float8 AS height,
              COALESCE(weekly_goal_km, 10)::float8 AS weekly_goal_km,
              created_at
       FROM users
       WHERE id = $1`,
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

// PUT /api/users/profile -> Cập nhật họ tên, cân nặng, chiều cao, mục tiêu tuần
router.put('/profile', verifyToken, async (req, res) => {
  try {
    const currentResult = await pool.query(
      'SELECT id, name, weight, height, weekly_goal_km FROM users WHERE id = $1',
      [req.user.userId]
    );

    if (currentResult.rows.length === 0) {
      return res.status(404).json({ message: 'Không tìm thấy người dùng!' });
    }

    const current = currentResult.rows[0];
    const { name, weight, height, weekly_goal_km } = req.body;

    let nextName = current.name;
    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        return res.status(400).json({ message: 'Họ và tên không được để trống!' });
      }
      nextName = name.trim();
    }

    let nextWeight = current.weight;
    if (weight !== undefined) {
      const parsed = parseOptionalPositiveNumber(weight, {
        maxInclusive: 300,
        fieldLabel: 'Cân nặng (kg)',
      });
      if (!parsed.ok) {
        return res.status(400).json({ message: parsed.message });
      }
      nextWeight = parsed.value;
    }

    let nextHeight = current.height;
    if (height !== undefined) {
      const parsed = parseOptionalPositiveNumber(height, {
        maxInclusive: 300,
        fieldLabel: 'Chiều cao (cm)',
      });
      if (!parsed.ok) {
        return res.status(400).json({ message: parsed.message });
      }
      nextHeight = parsed.value;
    }

    let nextWeeklyGoal = current.weekly_goal_km ?? 10;
    if (weekly_goal_km !== undefined) {
      if (weekly_goal_km === null || weekly_goal_km === '') {
        nextWeeklyGoal = 10;
      } else {
        const parsed = parseOptionalPositiveNumber(weekly_goal_km, {
          maxInclusive: 1000,
          fieldLabel: 'Mục tiêu tuần (km)',
        });
        if (!parsed.ok) {
          return res.status(400).json({ message: parsed.message });
        }
        nextWeeklyGoal = parsed.value;
      }
    }

    const updated = await pool.query(
      `UPDATE users
       SET name = $1, weight = $2, height = $3, weekly_goal_km = $4
       WHERE id = $5
       RETURNING id, name, email,
                 weight::float8 AS weight,
                 height::float8 AS height,
                 COALESCE(weekly_goal_km, 10)::float8 AS weekly_goal_km,
                 created_at`,
      [nextName, nextWeight, nextHeight, nextWeeklyGoal, req.user.userId]
    );

    res.json({
      message: 'Cập nhật hồ sơ thành công!',
      user: updated.rows[0],
    });
  } catch (error) {
    console.error('Lỗi cập nhật hồ sơ người dùng:', error);
    res.status(500).json({ message: 'Lỗi server khi cập nhật hồ sơ!' });
  }
});

module.exports = router;
