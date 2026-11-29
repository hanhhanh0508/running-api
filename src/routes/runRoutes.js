const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const verifyToken = require('../middleware/authMiddleware');

// 1. POST /api/runs -> Tạo một buổi chạy mới khi bấm "Bắt đầu chạy"
router.post('/', verifyToken, async (req, res) => {
  try {
    const title = req.body.title || `Buổi chạy ${new Date().toLocaleDateString('vi-VN')}`;
    const result = await pool.query(
      `INSERT INTO runs (
        user_id, title, total_distance_meters, duration_seconds,
        avg_pace_seconds_per_km, calories_burned, status, start_time
      )
      VALUES ($1, $2, 0, 0, 0, 0, 'in_progress', NOW())
      RETURNING *`,
      [req.user.userId, title]
    );
    res.status(201).json({
      message: 'Bắt đầu buổi chạy thành công!',
      run: result.rows[0],
    });
  } catch (error) {
    console.error('Lỗi tạo buổi chạy:', error);
    res.status(500).json({ message: 'Lỗi server khi tạo buổi chạy!' });
  }
});

// 2. POST /api/runs/:id/coordinates -> Lưu từng tọa độ GPS theo thời gian thực
router.post('/:id/coordinates', verifyToken, async (req, res) => {
  try {
    const runId = parseInt(req.params.id, 10);
    const { latitude, longitude, timestamp } = req.body;

    if (Number.isNaN(runId)) {
      return res.status(400).json({ message: 'ID bài chạy không hợp lệ!' });
    }
    if (typeof latitude !== 'number' || typeof longitude !== 'number') {
      return res.status(400).json({ message: 'latitude và longitude phải là số!' });
    }
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return res.status(400).json({ message: 'Toạ độ nằm ngoài phạm vi hợp lệ!' });
    }

    const run = await pool.query(
      'SELECT id FROM runs WHERE id = $1 AND user_id = $2',
      [runId, req.user.userId]
    );
    if (run.rows.length === 0) {
      return res.status(404).json({ message: 'Không tìm thấy bài chạy!' });
    }

    const result = await pool.query(
      `INSERT INTO run_coordinates (run_id, latitude, longitude, timestamp)
       VALUES ($1, $2, $3, COALESCE($4::timestamp, NOW()))
       RETURNING *`,
      [runId, latitude, longitude, timestamp || null]
    );

    res.status(201).json({
      message: 'Lưu toạ độ thành công!',
      coordinate: result.rows[0],
    });
  } catch (error) {
    console.error('Lỗi lưu toạ độ:', error);
    res.status(500).json({ message: 'Lỗi server khi lưu toạ độ!' });
  }
});

// 3. PUT /api/runs/:id -> Cập nhật tổng kết khi bấm "Kết thúc & Lưu"
router.put('/:id', verifyToken, async (req, res) => {
  try {
    const runId = parseInt(req.params.id, 10);
    const {
      total_distance_meters = 0,
      duration_seconds = 0,
      avg_pace_seconds_per_km = 0,
      calories_burned = 0,
    } = req.body;

    const result = await pool.query(
      `UPDATE runs
       SET total_distance_meters = $1,
           duration_seconds = $2,
           avg_pace_seconds_per_km = $3,
           calories_burned = $4,
           status = 'completed',
           end_time = NOW()
       WHERE id = $5 AND user_id = $6
       RETURNING *`,
      [
        total_distance_meters,
        duration_seconds,
        avg_pace_seconds_per_km,
        calories_burned,
        runId,
        req.user.userId,
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Không tìm thấy buổi chạy!' });
    }

    res.json({
      message: 'Đã lưu kết quả buổi chạy!',
      run: result.rows[0],
    });
  } catch (error) {
    console.error('Lỗi lưu kết quả chạy:', error);
    res.status(500).json({ message: 'Lỗi server khi lưu kết quả!' });
  }
});

// 4. GET /api/runs -> Lấy danh sách lịch sử chạy bộ của user
router.get('/', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM runs
       WHERE user_id = $1 AND status = 'completed'
       ORDER BY created_at DESC`,
      [req.user.userId]
    );
    res.json({ runs: result.rows });
  } catch (error) {
    console.error('Lỗi lấy danh sách buổi chạy:', error);
    res.status(500).json({ message: 'Lỗi server!' });
  }
});

// 5. GET /api/runs/:id -> Xem chi tiết 1 buổi chạy kèm mảng tọa độ vẽ lại bản đồ
router.get('/:id', verifyToken, async (req, res) => {
  try {
    const runId = parseInt(req.params.id, 10);
    const runResult = await pool.query(
      'SELECT * FROM runs WHERE id = $1 AND user_id = $2',
      [runId, req.user.userId]
    );
    if (runResult.rows.length === 0) {
      return res.status(404).json({ message: 'Không tìm thấy buổi chạy!' });
    }

    const coordsResult = await pool.query(
      'SELECT latitude, longitude, timestamp FROM run_coordinates WHERE run_id = $1 ORDER BY id ASC',
      [runId]
    );

    res.json({
      run: runResult.rows[0],
      coordinates: coordsResult.rows,
    });
  } catch (error) {
    console.error('Lỗi lấy chi tiết buổi chạy:', error);
    res.status(500).json({ message: 'Lỗi server!' });
  }
});
// 6. DELETE /api/runs/:id -> Xóa một buổi chạy và toàn bộ tọa độ liên quan
router.delete('/:id', verifyToken, async (req, res) => {
  try {
    const runId = parseInt(req.params.id, 10);
    if (Number.isNaN(runId)) {
      return res.status(400).json({ message: 'ID buổi chạy không hợp lệ!' });
    }

    // Kiểm tra quyền sở hữu buổi chạy
    const checkRun = await pool.query(
      'SELECT id FROM runs WHERE id = $1 AND user_id = $2',
      [runId, req.user.userId]
    );
    if (checkRun.rows.length === 0) {
      return res.status(404).json({ message: 'Không tìm thấy buổi chạy!' });
    }

    // Xóa tọa độ chi tiết trước, sau đó xóa bản ghi buổi chạy
    await pool.query('DELETE FROM run_coordinates WHERE run_id = $1', [runId]);
    await pool.query('DELETE FROM runs WHERE id = $1 AND user_id = $2', [
      runId,
      req.user.userId,
    ]);

    res.json({ message: 'Đã xóa buổi chạy thành công!' });
  } catch (error) {
    console.error('Lỗi xóa buổi chạy:', error);
    res.status(500).json({ message: 'Lỗi server khi xóa buổi chạy!' });
  }
});
module.exports = router;