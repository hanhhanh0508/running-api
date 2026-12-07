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
    if (Number.isNaN(runId)) {
      return res.status(400).json({ message: 'ID buổi chạy không hợp lệ!' });
    }

    const {
      total_distance_meters = 0,
      duration_seconds = 0,
      avg_pace_seconds_per_km = 0,
      calories_burned,
    } = req.body;

    let finalCalories = Number(calories_burned);
    if (!Number.isFinite(finalCalories) || (finalCalories <= 0 && total_distance_meters > 0)) {
      const userRes = await pool.query(
        'SELECT COALESCE(weight, 60)::float8 AS weight FROM users WHERE id = $1',
        [req.user.userId]
      );
      const userWeight = userRes.rows.length > 0 ? Number(userRes.rows[0].weight) || 60 : 60;
      const distanceKm = Number(total_distance_meters) / 1000.0;
      finalCalories = Number((distanceKm * userWeight * 1.036).toFixed(1));
    }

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
        finalCalories,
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

// 5. GET /api/runs/stats -> Thống kê 7 ngày chạy bộ gần nhất
router.get('/stats', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      `WITH last_7_days AS (
        SELECT generate_series(
          CURRENT_DATE - INTERVAL '6 days',
          CURRENT_DATE,
          INTERVAL '1 day'
        )::date AS day
      ),
      daily_runs AS (
        SELECT
          COALESCE(end_time, start_time, created_at)::date AS run_date,
          COUNT(*)::int AS runs_count,
          COALESCE(SUM(total_distance_meters), 0) AS total_distance_meters,
          COALESCE(SUM(duration_seconds), 0)::int AS total_duration_seconds,
          COALESCE(SUM(calories_burned), 0) AS total_calories
        FROM runs
        WHERE user_id = $1
          AND status = 'completed'
          AND COALESCE(end_time, start_time, created_at)::date >= CURRENT_DATE - INTERVAL '6 days'
          AND COALESCE(end_time, start_time, created_at)::date <= CURRENT_DATE
        GROUP BY COALESCE(end_time, start_time, created_at)::date
      )
      SELECT
        TO_CHAR(d.day, 'YYYY-MM-DD') AS date,
        COALESCE(r.runs_count, 0)::int AS runs_count,
        ROUND((COALESCE(r.total_distance_meters, 0) / 1000.0)::numeric, 2)::float8 AS distance_km,
        COALESCE(r.total_duration_seconds, 0)::int AS duration_seconds,
        ROUND(COALESCE(r.total_calories, 0)::numeric, 1)::float8 AS calories
      FROM last_7_days d
      LEFT JOIN daily_runs r ON r.run_date = d.day
      ORDER BY d.day ASC`,
      [req.user.userId]
    );

    const days = result.rows.map((row) => ({
      date: row.date,
      runs_count: Number(row.runs_count) || 0,
      distance_km: Number(row.distance_km) || 0,
      duration_seconds: Number(row.duration_seconds) || 0,
      calories: Number(row.calories) || 0,
    }));

    const totals = days.reduce(
      (acc, day) => ({
        total_runs: acc.total_runs + day.runs_count,
        total_distance_km: acc.total_distance_km + day.distance_km,
        total_duration_seconds: acc.total_duration_seconds + day.duration_seconds,
        total_calories: acc.total_calories + day.calories,
      }),
      {
        total_runs: 0,
        total_distance_km: 0,
        total_duration_seconds: 0,
        total_calories: 0,
      }
    );

    const goalResult = await pool.query(
      'SELECT COALESCE(weekly_goal_km, 10)::float8 AS weekly_goal_km FROM users WHERE id = $1',
      [req.user.userId]
    );
    const weeklyGoalKm =
      goalResult.rows.length > 0 ? Number(goalResult.rows[0].weekly_goal_km) || 10 : 10;

    const totalDistanceKm = Number(totals.total_distance_km.toFixed(2));
    const avgPaceSeconds =
      totalDistanceKm > 0.01 ? Math.round(totals.total_duration_seconds / totalDistanceKm) : 0;

    const summary = {
      total_runs: totals.total_runs,
      total_distance_km: totalDistanceKm,
      total_duration_seconds: totals.total_duration_seconds,
      total_calories: Number(totals.total_calories.toFixed(1)),
      avg_pace_seconds_per_km: avgPaceSeconds,
      weekly_goal_km: weeklyGoalKm,
    };

    res.json({ summary, days });
  } catch (error) {
    console.error('Lỗi lấy thống kê chạy bộ:', error);
    res.status(500).json({ message: 'Lỗi server khi lấy thống kê!' });
  }
});

// 6. GET /api/runs/:id -> Xem chi tiết 1 buổi chạy kèm mảng tọa độ vẽ lại bản đồ
router.get('/:id', verifyToken, async (req, res) => {
  try {
    const runId = parseInt(req.params.id, 10);
    if (Number.isNaN(runId)) {
      return res.status(400).json({ message: 'ID buổi chạy không hợp lệ!' });
    }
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