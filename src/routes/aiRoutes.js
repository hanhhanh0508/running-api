const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const verifyToken = require('../middleware/authMiddleware');
const { nluEngine } = require('../ai/nluEngine');

// Định dạng Pace từ số giây/km sang "phút:giây /km"
function formatPace(paceSeconds) {
  const s = Number(paceSeconds) || 0;
  if (s <= 0) return '--:--';
  const mins = Math.floor(s / 60);
  const secs = Math.round(s % 60);
  return `${mins}:${String(secs).padStart(2, '0')} /km`;
}

// Định dạng thời lượng từ giây sang phút/giờ dễ đọc
function formatDurationVi(seconds) {
  const total = Number(seconds) || 0;
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs} giờ ${mins} phút`;
  if (mins > 0) return `${mins} phút ${secs} giây`;
  return `${secs} giây`;
}

// Truy vấn ngữ cảnh đầy đủ của người dùng từ PostgreSQL (giống Tracker/Slot Store của Rasa)
async function getUserRunningContext(userId) {
  const userQuery = await pool.query(
    `SELECT id, name,
            weight::float8 AS weight,
            height::float8 AS height,
            COALESCE(weekly_goal_km, 10)::float8 AS weekly_goal_km
     FROM users
     WHERE id = $1`,
    [userId]
  );

  const user = userQuery.rows[0] || {
    name: 'bạn',
    weight: null,
    height: null,
    weekly_goal_km: 10,
  };

  const weeklyQuery = await pool.query(
    `SELECT
       COUNT(*)::int AS runs_count,
       COALESCE(SUM(total_distance_meters), 0)::float8 AS total_meters,
       COALESCE(SUM(duration_seconds), 0)::int AS total_seconds,
       COALESCE(SUM(calories_burned), 0)::float8 AS total_calories
     FROM runs
     WHERE user_id = $1
       AND status = 'completed'
       AND COALESCE(end_time, start_time, created_at)::date >= CURRENT_DATE - INTERVAL '6 days'
       AND COALESCE(end_time, start_time, created_at)::date <= CURRENT_DATE`,
    [userId]
  );

  const w = weeklyQuery.rows[0];
  const weeklyDistanceKm = Number(((Number(w.total_meters) || 0) / 1000).toFixed(2));
  const weeklyDurationSec = Number(w.total_seconds) || 0;
  const weeklyAvgPace = weeklyDistanceKm > 0.05 ? Math.round(weeklyDurationSec / weeklyDistanceKm) : 0;

  const latestRunQuery = await pool.query(
    `SELECT id, title, total_distance_meters, duration_seconds,
            avg_pace_seconds_per_km, calories_burned, start_time, end_time, created_at
     FROM runs
     WHERE user_id = $1 AND status = 'completed'
     ORDER BY COALESCE(end_time, created_at) DESC
     LIMIT 1`,
    [userId]
  );

  return {
    user,
    weekly: {
      runsCount: Number(w.runs_count) || 0,
      distanceKm: weeklyDistanceKm,
      durationSec: weeklyDurationSec,
      calories: Number((Number(w.total_calories) || 0).toFixed(1)),
      avgPaceSec: weeklyAvgPace,
    },
    latestRun: latestRunQuery.rows[0] || null,
  };
}

// Đánh giá chuyên sâu một buổi chạy cụ thể
function buildRunAnalysisText(run, context) {
  const distKm = Number(((Number(run.total_distance_meters) || 0) / 1000).toFixed(2));
  const durSec = Number(run.duration_seconds) || 0;
  const paceSec = Number(run.avg_pace_seconds_per_km) || (distKm > 0.01 ? Math.round(durSec / distKm) : 0);
  const cal = Number((Number(run.calories_burned) || 0).toFixed(1));
  const weight = Number(context.user.weight) || 60;

  let paceComment;
  if (paceSec <= 0 || distKm < 0.05) {
    paceComment = 'Quãng đường buổi chạy này khá ngắn (chạy thử nghiệm/khởi động nhẹ). Hãy duy trì tối thiểu 1–2 km ở buổi sau để hệ thống đo Pace chuẩn xác nhất.';
  } else if (paceSec < 330) {
    paceComment = `Tốc độ rất ấn tượng (${formatPace(paceSec)} - nhóm chạy nhanh/cường độ cao)! Hãy chú ý giãn cơ kỹ sau buổi chạy tốc độ này.`;
  } else if (paceSec <= 450) {
    paceComment = `Pace ${formatPace(paceSec)} nằm trong ngưỡng Aerobic lý tưởng giúp đốt mỡ tối ưu và tăng sức bền tim mạch rất tốt.`;
  } else {
    paceComment = `Pace ${formatPace(paceSec)} là nhịp chạy nhẹ nhàng/đi bộ nhanh (Easy Run), rất phù hợp để hồi phục cơ bắp và duy trì thói quen vận động an toàn.`;
  }

  // So sánh với Pace trung bình tuần
  let compareLine = '';
  if (paceSec > 0 && context.weekly.avgPaceSec > 0 && context.weekly.runsCount > 1) {
    const diff = context.weekly.avgPaceSec - paceSec;
    if (diff >= 12) {
      compareLine = `\n• So với TB tuần: Nhanh hơn ${diff} giây/km so với Pace trung bình 7 ngày của bạn (${formatPace(context.weekly.avgPaceSec)})!`;
    } else if (diff <= -12) {
      compareLine = `\n• So với TB tuần: Chậm hơn ${Math.abs(diff)} giây/km so với mức TB 7 ngày (${formatPace(context.weekly.avgPaceSec)}) — hoàn toàn bình thường cho một buổi chạy thả lỏng.`;
    } else {
      compareLine = `\n• Độ ổn định: Rất đều chân, sát với Pace trung bình tuần (${formatPace(context.weekly.avgPaceSec)}).`;
    }
  }

  // Lượng nước cần bù: ~8-10ml cho mỗi phút vận động (tối thiểu 200ml)
  const waterMl = Math.max(200, Math.round((durSec / 60) * 10 + distKm * 60));
  const nextTargetKm = distKm < 1 ? 2.0 : Number(Math.min(distKm * 1.1, distKm + 1.5).toFixed(1));

  return (
    `📊 Đánh giá AI cho "${run.title || 'Buổi chạy'}":\n` +
    `• Thành tích: ${distKm} km trong ${formatDurationVi(durSec)} | Pace: ${formatPace(paceSec)} | Tiêu hao: ${cal} kcal.\n` +
    `• Nhận xét chuyên môn: ${paceComment}${compareLine}\n` +
    `• Hồi phục khuyến nghị (theo cân nặng ${weight} kg): Uống bù khoảng ${waterMl} ml nước lọc/điện giải trong 30 phút tới và giãn cơ bắp chân, đùi trước 5 phút.\n` +
    `• Mục tiêu buổi kế tiếp: Thử sức cự ly ${nextTargetKm} km với nhịp thở đều 3-2.`
  );
}

// Action Dispatcher (Giống Rasa Action Server: xử lý từng Intent kèm dữ liệu thật)
function executeIntentAction(nluResult, ctx) {
  const { intent, entities } = nluResult;
  const name = ctx.user.name || 'bạn';
  const weight = Number(ctx.user.weight) || 60;
  const hasRealWeight = Boolean(ctx.user.weight && ctx.user.weight > 0);
  const height = Number(ctx.user.height) || 0;
  const goalKm = Number(ctx.user.weekly_goal_km) || 10;
  const doneKm = ctx.weekly.distanceKm;
  const remainKm = Number(Math.max(0, goalKm - doneKm).toFixed(2));
  const percent = Math.min(999, Math.round((doneKm / goalKm) * 100));

  switch (intent) {
    case 'greet':
      return {
        reply:
          `Xin chào ${name}! 👋 Mình là **AI Running Coach** (hoạt động bằng bộ phân tích NLU Tiếng Việt kết nối trực tiếp hồ sơ chạy bộ của bạn).\n\n` +
          `Hiện trong 7 ngày qua bạn đã chạy **${doneKm}/${goalKm} km** (${ctx.weekly.runsCount} buổi). Bạn muốn mình tư vấn nội dung nào hôm nay?`,
        suggestions: [
          'Tiến độ tuần này của mình thế nào?',
          'Hôm nay mình nên chạy bao nhiêu km?',
          'Đánh giá buổi chạy gần nhất',
          'Phân tích chỉ số BMI của mình',
        ],
      };

    case 'ask_weekly_progress': {
      let statusAdvice;
      if (doneKm >= goalKm) {
        statusAdvice = `🎉 Xuất sắc! Bạn đã hoàn thành vượt mục tiêu tuần (${percent}%). Những ngày còn lại chỉ cần chạy thả lỏng nhẹ 2–3 km giữ cảm giác chân nhé.`;
      } else if (doneKm === 0) {
        statusAdvice = `💪 Tuần này bạn chưa có buổi chạy nào được lưu. Hôm nay hãy xỏ giày khởi động nhẹ 2.0–3.0 km để mở hàng mục tiêu ${goalKm} km nhé!`;
      } else {
        statusAdvice = `🔥 Bạn chỉ còn cách mục tiêu tuần **${remainKm} km** nữa thôi (đã đạt ${percent}%). Chia thành 1–2 buổi chạy nhẹ là cán đích dễ dàng!`;
      }

      return {
        reply:
          `📈 Tổng kết 7 ngày gần nhất của ${name}:\n` +
          `• Quãng đường: ${doneKm} / ${goalKm} km (${percent}%)\n` +
          `• Số buổi hoàn thành: ${ctx.weekly.runsCount} buổi\n` +
          `• Tổng thời gian: ${formatDurationVi(ctx.weekly.durationSec)}\n` +
          `• Pace trung bình: ${formatPace(ctx.weekly.avgPaceSec)}\n` +
          `• Tổng năng lượng đốt: ${ctx.weekly.calories} kcal\n\n` +
          statusAdvice,
        suggestions: [
          'Hôm nay mình nên chạy bao nhiêu km?',
          'Lên lịch chạy tuần này giúp mình',
          'Đánh giá buổi chạy gần nhất',
        ],
      };
    }

    case 'suggest_today_run': {
      let recKm;
      if (remainKm <= 0) {
        recKm = 2.5;
      } else if (remainKm <= 3.5) {
        recKm = Number(Math.max(1.5, remainKm).toFixed(1));
      } else {
        recKm = Number(Math.min(5.5, Math.max(2.0, remainKm / 2)).toFixed(1));
      }

      const targetPaceSec = ctx.weekly.avgPaceSec > 0 ? ctx.weekly.avgPaceSec : 420; // mặc định 7:00/km
      const estMinutes = Math.round((recKm * targetPaceSec) / 60);
      const estCal = Number((recKm * weight * 1.036).toFixed(1));

      return {
        reply:
          `🏃 Đề xuất bài tập hôm nay cho ${name}:\n` +
          `• Cự ly khuyến nghị: **${recKm} km** ${remainKm > 0 ? `(giúp thu hẹp ${remainKm} km còn thiếu của mục tiêu tuần)` : '(chạy duy trì thể lực vì bạn đã đạt mục tiêu tuần)'}\n` +
          `• Pace mục tiêu: khoảng **${formatPace(targetPaceSec)}** (dự kiến ~${estMinutes} phút)\n` +
          `• Năng lượng dự kiến đốt: **~${estCal} kcal** (tính theo cân nặng ${weight} kg)\n` +
          `• Lưu ý: Khởi động xoay khớp cổ chân, đầu gối 5 phút trước khi bấm "Bắt đầu chạy"!`,
        suggestions: [
          'Cách khởi động trước khi chạy',
          'Cách hít thở khi chạy không mệt',
          'Trước khi chạy nên ăn gì?',
        ],
      };
    }

    case 'analyze_latest_run': {
      if (!ctx.latestRun) {
        return {
          reply:
            `Hiện tại ${name} chưa có buổi chạy nào hoàn thành trong lịch sử. Hãy qua tab **Chạy bộ**, hoàn thành buổi chạy đầu tiên rồi quay lại để mình phân tích chi tiết Pace và Calo cho bạn nhé!`,
          suggestions: [
            'Hôm nay mình nên chạy bao nhiêu km?',
            'Cách khởi động trước khi chạy',
          ],
        };
      }
      return {
        reply: buildRunAnalysisText(ctx.latestRun, ctx),
        suggestions: [
          'Hôm nay mình nên chạy bao nhiêu km?',
          'Tiến độ tuần này của mình thế nào?',
          'Chạy xong nên uống bao nhiêu nước?',
        ],
      };
    }

    case 'analyze_bmi_health': {
      if (!hasRealWeight || height <= 0) {
        return {
          reply:
            `⚖️ Hồ sơ của ${name} chưa cập nhật đầy đủ **Cân nặng** và **Chiều cao**.\n` +
            `Bạn hãy mở tab **Hồ sơ** -> bấm **Chỉnh sửa hồ sơ** để nhập chỉ số cơ thể, sau đó hỏi lại mình để mình phân tích BMI và chế độ chạy chuẩn xác nhất nhé!`,
          suggestions: [
            'Hôm nay mình nên chạy bao nhiêu km?',
            'Lên lịch chạy tuần này giúp mình',
          ],
        };
      }

      const hMeter = height / 100;
      const bmi = Number((weight / (hMeter * hMeter)).toFixed(1));
      let category;
      let advice;
      if (bmi < 18.5) {
        category = 'Thiếu cân';
        advice = 'Bạn nên chạy cự ly vừa phải (2–4 km/buổi, 3 buổi/tuần) kết hợp bổ sung thêm tinh bột và đạm sau khi chạy để tăng cơ, tránh chạy quá dài lúc bụng đói.';
      } else if (bmi < 25) {
        category = 'Bình thường (Chuẩn)';
        advice = 'Thể trạng rất lý tưởng cho chạy bộ! Bạn có thể kết hợp 2 buổi chạy bền (Easy Run) + 1 buổi tăng tốc (Tempo Run) mỗi tuần để nâng cao Pace.';
      } else if (bmi < 30) {
        category = 'Thừa cân';
        advice = 'Để đốt mỡ hiệu quả mà bảo vệ khớp gối, bạn nên ưu tiên chạy chậm ở Pace 7:00–8:00 /km kéo dài 30–40 phút/buổi, chọn giày đế êm và tiếp đất nhẹ nhàng.';
      } else {
        category = 'Béo phì';
        advice = 'Hãy bắt đầu thông minh bằng phương pháp Run-Walk (chạy nhẹ 2 phút xen kẽ đi bộ nhanh 2 phút) trong 25–30 phút để đốt calo an toàn, giảm áp lực lên khớp gối và cổ chân.';
      }

      const calPerKm = Number((weight * 1.036).toFixed(1));
      return {
        reply:
          `🩺 Phân tích thể trạng cá nhân của ${name}:\n` +
          `• Cân nặng: ${weight} kg | Chiều cao: ${height} cm\n` +
          `• Chỉ số BMI: **${bmi}** — Phân loại: **${category}**\n` +
          `• Mức đốt năng lượng của riêng bạn: **~${calPerKm} kcal / 1 km chạy bộ**\n\n` +
          `💡 Lời khuyên từ AI Coach: ${advice}`,
        suggestions: [
          'Chạy 5km tốn bao nhiêu calo?',
          'Lên lịch chạy tuần này giúp mình',
          'Phòng tránh chấn thương khi chạy bộ',
        ],
      };
    }

    case 'estimate_calories': {
      const distEntity = entities.find((e) => e.entity === 'distance_km');
      const durEntity = entities.find((e) => e.entity === 'duration_minutes');
      const calEntity = entities.find((e) => e.entity === 'target_calories');
      const weightNote = hasRealWeight ? `${weight} kg từ hồ sơ của bạn` : `${weight} kg mặc định`;

      if (calEntity && !distEntity) {
        const targetCal = calEntity.value;
        const neededKm = Number((targetCal / (weight * 1.036)).toFixed(2));
        return {
          reply:
            `🔥 Theo công thức chạy bộ với cân nặng (${weightNote}):\n` +
            `• Để tiêu hao **${targetCal} kcal**, bạn cần chạy tổng cộng khoảng **${neededKm} km**.\n` +
            `• Gợi ý: Bạn có thể chia thành ${Math.max(1, Math.ceil(neededKm / 4))} buổi chạy trong tuần để cơ thể phục hồi tốt nhất!`,
          suggestions: [
            'Hôm nay mình nên chạy bao nhiêu km?',
            'Chạy 5km tốn bao nhiêu calo?',
          ],
        };
      }

      if (durEntity && !distEntity) {
        const mins = durEntity.value;
        const paceMinPerKm = ctx.weekly.avgPaceSec > 0 ? ctx.weekly.avgPaceSec / 60 : 6.8;
        const estKm = Number((mins / paceMinPerKm).toFixed(2));
        const estCal = Number((estKm * weight * 1.036).toFixed(1));
        return {
          reply:
            `⏱️ Dự tính chạy bộ trong **${mins} phút** (với cân nặng ${weightNote}):\n` +
            `• Quãng đường ước tính: **~${estKm} km** (tính theo nhịp chạy trung bình của bạn)\n` +
            `• Lượng Calo tiêu thụ: **~${estCal} kcal**`,
          suggestions: [
            'Chạy 5km tốn bao nhiêu calo?',
            'Hôm nay mình nên chạy bao nhiêu km?',
          ],
        };
      }

      const km = distEntity ? distEntity.value : 5.0;
      const burned = Number((km * weight * 1.036).toFixed(1));
      const oneKmCal = Number((weight * 1.036).toFixed(1));
      return {
        reply:
          `🔥 Tính toán năng lượng cho cự ly **${km} km** (dựa trên cân nặng ${weightNote}):\n` +
          `• Lượng Calo đốt cháy: **~${burned} kcal**\n` +
          `• Hệ số cá nhân của bạn: Mỗi 1 km chạy bộ đốt khoảng **${oneKmCal} kcal** (Công thức: km × cân nặng × 1.036).`,
        suggestions: [
          'Đốt 500 calo cần chạy bao nhiêu km?',
          'Phân tích chỉ số BMI của mình',
          'Hôm nay mình nên chạy bao nhiêu km?',
        ],
      };
    }

    case 'weekly_training_plan': {
      const s1 = Number((goalKm * 0.25).toFixed(1));
      const s2 = Number((goalKm * 0.25).toFixed(1));
      const s3 = Number((goalKm * 0.2).toFixed(1));
      const s4 = Number(Math.max(1.0, goalKm - s1 - s2 - s3).toFixed(1));

      return {
        reply:
          `📅 Giáo án 4 buổi/tuần thiết kế theo mục tiêu **${goalKm} km/tuần** của ${name}:\n` +
          `• Thứ 3 (Easy Run): **${s1} km** chạy nhẹ nhàng, trò chuyện được.\n` +
          `• Thứ 5 (Tempo nhẹ): **${s2} km** giữ Pace ổn định, tập trung nhịp thở 3-2.\n` +
          `• Thứ 7 (Recovery): **${s3} km** chạy thả lỏng hồi phục cơ.\n` +
          `• Chủ Nhật (Long Run): **${s4} km** bài chạy dài tích lũy sức bền tuần.\n` +
          `• Thứ 2, 4, 6: Nghỉ ngơi hoặc đi bộ/giãn cơ nhẹ để cơ bắp tái tạo!`,
        suggestions: [
          'Tiến độ tuần này của mình thế nào?',
          'Hôm nay mình nên chạy bao nhiêu km?',
          'Cách khởi động trước khi chạy',
        ],
      };
    }

    case 'tip_breathing_stamina':
      return {
        reply:
          `🫁 Bí quyết Hít thở & Chống xóc hông từ AI Coach:\n` +
          `1. **Nhịp thở 3-2:** Hít sâu bằng cả mũi và miệng trong 3 bước chân, thở mạnh ra bằng miệng trong 2 bước chân tiếp theo (giúp đổi chân tiếp đất khi thở ra, giảm áp lực cơ hoành).\n` +
          `2. **Tránh xóc hông:** Không ăn no hoặc uống quá nhiều nước sát giờ chạy (cách ít nhất 60–90 phút).\n` +
          `3. **Khi đang bị xóc hông:** Giảm nhẹ tốc độ, hóp bụng thở hết hơi ra và ấn nhẹ ngón tay vào vùng dưới xương sườn bên đau khi thở ra 3–5 nhịp là hết ngay!`,
        suggestions: [
          'Cách khởi động trước khi chạy',
          'Trước khi chạy nên ăn gì?',
          'Hôm nay mình nên chạy bao nhiêu km?',
        ],
      };

    case 'tip_injury_warmup':
      return {
        reply:
          `🦵 Hướng dẫn Khởi động & Phòng tránh đau gối / ống đồng:\n` +
          `• **Trước khi chạy (5 phút khởi động động):** Xoay cổ chân, xoay khớp gối, đá lăng chân trước-sau, nâng cao đùi nhẹ (tránh kéo giãn tĩnh khi cơ còn nguội).\n` +
          `• **Kỹ thuật giảm đau gối & ống đồng:** Không sải bước quá dài về phía trước thân người; tăng guồng chân ngắn và nhẹ, giữ lưng thẳng hơi đổ nhẹ về trước.\n` +
          `• **Sau khi chạy (5 phút giãn cơ tĩnh):** Ép bắp chân vào tường, kéo gót chạm mông giãn đùi trước mỗi bên 20–30 giây giúp chân hết căng cứng ngày hôm sau.`,
        suggestions: [
          'Cách hít thở khi chạy không mệt',
          'Chạy xong nên uống bao nhiêu nước?',
          'Đánh giá buổi chạy gần nhất',
        ],
      };

    case 'tip_hydration_nutrition':
      return {
        reply:
          `🍌 Dinh dưỡng & Bù nước chuẩn cho người chạy bộ:\n` +
          `• **Trước khi chạy 45–60 phút:** Ăn nhẹ tinh bột dễ tiêu (1 quả chuối, 1 lát bánh mì hoặc yến mạch) + uống ~200ml nước nhỏ ngụm.\n` +
          `• **Trong lúc chạy:** Nếu chạy dưới 45 phút không bắt buộc mang nước; chạy trên 45 phút nên nhấp 100–150ml mỗi 20 phút.\n` +
          `• **Sau khi chạy trong 30 phút:** Uống bù 300–500ml nước (thêm điện giải nếu ra nhiều mồ hôi) và bổ sung đạm + tinh bột (sữa, trứng, trái cây) để phục hồi sợi cơ.`,
        suggestions: [
          'Chạy 5km tốn bao nhiêu calo?',
          'Hôm nay mình nên chạy bao nhiêu km?',
          'Phân tích chỉ số BMI của mình',
        ],
      };

    case 'goodbye_thanks':
      return {
        reply:
          `Rất vui được đồng hành cùng ${name}! 🏅 Chúc bạn có những bước chạy thật khỏe, bền bỉ và an toàn. Khi nào cần tư vấn cứ nhắn mình nhé!`,
        suggestions: [
          'Tiến độ tuần này của mình thế nào?',
          'Hôm nay mình nên chạy bao nhiêu km?',
        ],
      };

    default:
      return {
        reply:
          `Mình chưa hiểu rõ câu hỏi này của ${name} 🤔.\n` +
          `Là **Trợ lý AI Chạy bộ**, mình có thể phân tích dữ liệu thật của bạn cho các chủ đề:\n` +
          `• Kiểm tra **tiến độ mục tiêu tuần** & thống kê 7 ngày\n` +
          `• Gợi ý **hôm nay nên chạy mấy km** & thiết kế **lịch tập tuần**\n` +
          `• Phân tích **chỉ số BMI**, tính **Calo tiêu thụ** (vd: "chạy 5km tốn bao nhiêu calo")\n` +
          `• Đánh giá **buổi chạy gần nhất**, mẹo **hít thở, chống xóc hông, khởi động & dinh dưỡng**.`,
        suggestions: [
          'Tiến độ tuần này của mình thế nào?',
          'Hôm nay mình nên chạy bao nhiêu km?',
          'Chạy 5km tốn bao nhiêu calo?',
          'Cách hít thở khi chạy không mệt',
        ],
      };
  }
}

// 1. POST /api/ai/chat -> Hội thoại với AI Coach (Phân tích NLU Intent/Entity + Dữ liệu PostgreSQL)
router.post('/chat', verifyToken, async (req, res) => {
  try {
    const message = String(req.body.message || '').trim();
    if (!message) {
      return res.status(400).json({ message: 'Vui lòng nhập câu hỏi cho AI Coach!' });
    }

    // Bước 1: Chạy NLU Engine phân loại Intent & bóc tách Entity (kiểu Rasa NLU)
    const nluResult = nluEngine.parse(message);

    // Bước 2: Truy vấn ngữ cảnh dữ liệu thực tế của user từ PostgreSQL
    const context = await getUserRunningContext(req.user.userId);

    // Bước 3: Thực thi Action tương ứng với Intent
    const actionOutput = executeIntentAction(nluResult, context);

    res.json({
      reply: actionOutput.reply,
      suggestions: actionOutput.suggestions || [],
      nlu: {
        intent: nluResult.intent,
        confidence: nluResult.confidence,
        entities: nluResult.entities,
        ranking: nluResult.ranking,
      },
    });
  } catch (error) {
    console.error('Lỗi AI Coach chat:', error);
    res.status(500).json({ message: 'Lỗi server khi xử lý AI Coach!' });
  }
});

// 2. GET /api/ai/analyze-run/:id -> Phân tích AI chuyên sâu cho 1 buổi chạy cụ thể trên màn hình Chi tiết
router.get('/analyze-run/:id', verifyToken, async (req, res) => {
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

    const context = await getUserRunningContext(req.user.userId);
    const analysis = buildRunAnalysisText(runResult.rows[0], context);

    res.json({
      runId,
      analysis,
      nlu: {
        intent: 'analyze_specific_run',
        confidence: 1.0,
      },
    });
  } catch (error) {
    console.error('Lỗi phân tích buổi chạy AI:', error);
    res.status(500).json({ message: 'Lỗi server khi phân tích buổi chạy!' });
  }
});

module.exports = router;
