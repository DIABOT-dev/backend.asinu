const { activeLogTypeFilter } = require('../../config/logging-availability');
/**
 * Engagement Notification Service
 *
 * Gửi push notification ngoài app được cá nhân hóa bằng AI.
 * AI phân tích hoạt động thực tế của user (log sức khoẻ hôm nay chưa,
 * lần cuối ghi chỉ số, lần cuối vào app...) rồi sinh nội dung phù hợp.
 */

const { getOpenAIReply } = require('../ai/providers/openai');
const { withAiUser } = require('../ai/ai-consent.service');
const { sendAndSave } = require('./basic.notification.service');
const { t } = require('../../i18n');
const { getHonorifics } = require('../../lib/honorifics');
const { reminderTemplatesEnabledSql } = require('./notification.policy');

const COOLDOWN_HOURS = 48;
const MIN_INACTIVE_HOURS = 24;
const MAX_INACTIVE_HOURS = 30 * 24;

// ─────────────────────────────────────────────────────────────
// DATA FETCHING
// ─────────────────────────────────────────────────────────────

async function getEligibleUsers(pool) {
  const result = await pool.query(
    `SELECT
       u.id,
       COALESCE(u.full_name, u.display_name) AS name,
       u.push_token,
       u.language_preference,
       u.last_engagement_notif_at,
       MAX(al.occurred_at) AS last_app_open,
       EXTRACT(EPOCH FROM (NOW() - MAX(al.occurred_at))) / 3600 AS hours_inactive
     FROM users u
     LEFT JOIN user_activity_logs al
       ON al.user_id = u.id AND al.activity_type = 'APP_OPEN'
     LEFT JOIN user_notification_preferences np ON np.user_id = u.id
     WHERE u.push_token IS NOT NULL
       AND u.deleted_at IS NULL
       AND ${reminderTemplatesEnabledSql('engagement')}
       AND (
         u.last_engagement_notif_at IS NULL
         OR u.last_engagement_notif_at < NOW() - INTERVAL '${COOLDOWN_HOURS} hours'
       )
     GROUP BY u.id, u.full_name, u.display_name, u.push_token,
              u.language_preference, u.last_engagement_notif_at
     HAVING
       MAX(al.occurred_at) IS NULL
       OR (
         MAX(al.occurred_at) < NOW() - INTERVAL '${MIN_INACTIVE_HOURS} hours'
         AND MAX(al.occurred_at) > NOW() - INTERVAL '${MAX_INACTIVE_HOURS} hours'
       )`,
    []
  );
  return result.rows;
}

/**
 * Lấy context của MỘT user (dùng cho preview).
 */
async function getUserContext(pool, userId) {
  const map = await getBatchContexts(pool, [userId]);
  return (
    map.get(userId) ?? {
      profile: null,
      todayLogTypes: [],
      loggedTodayCount: 0,
      hoursSinceLastLog: null,
      latestGlucose: null,
      latestBp: null,
    }
  );
}

/**
 * Lấy context của NHIỀU user cùng lúc — 5 queries thay vì 5 × N queries.
 * @param {object} pool
 * @param {number[]} userIds
 * @returns {Map<number, object>} userId → context
 */
async function getBatchContexts(pool, userIds) {
  if (!userIds.length) return new Map();

  const ids = userIds; // dùng với ANY($1::int[])

  const [profileRows, todayLogRows, lastLogRows, glucoseRows, bpRows] =
    await Promise.all([
      // 1. Profiles
      pool.query(
        `SELECT user_id, age, gender, goal, body_type, medical_conditions, chronic_symptoms
       FROM user_onboarding_profiles
       WHERE user_id = ANY($1::int[])`,
        [ids]
      ),

      // 2. Log types hôm nay (group by user + type)
      pool.query(
        `SELECT user_id, log_type
       FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) logs_common
       WHERE user_id = ANY($1::int[])
         AND occurred_at >= (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
         AND occurred_at < (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + INTERVAL '1 day'
       GROUP BY user_id, log_type`,
        [ids]
      ),

      // 3. Lần cuối log
      pool.query(
        `SELECT user_id,
              EXTRACT(EPOCH FROM (NOW() - MAX(occurred_at))) / 3600 AS hours_since_log
       FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) logs_common
       WHERE user_id = ANY($1::int[])
       GROUP BY user_id`,
        [ids]
      ),

      // 4. Glucose gần nhất mỗi user (7 ngày) — DISTINCT ON lấy row mới nhất
      pool.query(
        `SELECT DISTINCT ON (c.user_id)
              c.user_id, d.value, d.unit, c.occurred_at
       FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) c
       JOIN glucose_logs d ON d.log_id = c.id
       WHERE c.user_id = ANY($1::int[])
         AND c.log_type = 'glucose'
         AND c.occurred_at >= NOW() - INTERVAL '7 days'
       ORDER BY c.user_id, c.occurred_at DESC`,
        [ids]
      ),

      // 5. Huyết áp gần nhất mỗi user (7 ngày)
      pool.query(
        `SELECT DISTINCT ON (c.user_id)
              c.user_id, d.systolic, d.diastolic, c.occurred_at
       FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) c
       JOIN blood_pressure_logs d ON d.log_id = c.id
       WHERE c.user_id = ANY($1::int[])
         AND c.log_type = 'bp'
         AND c.occurred_at >= NOW() - INTERVAL '7 days'
       ORDER BY c.user_id, c.occurred_at DESC`,
        [ids]
      ),
    ]);

  // Index các kết quả theo user_id
  const profiles = new Map(profileRows.rows.map((r) => [r.user_id, r]));
  const lastLogs = new Map(lastLogRows.rows.map((r) => [r.user_id, r]));
  const glucoses = new Map(glucoseRows.rows.map((r) => [r.user_id, r]));
  const bps = new Map(bpRows.rows.map((r) => [r.user_id, r]));

  // today log types: group by user_id → string[]
  const todayLogs = new Map();
  for (const r of todayLogRows.rows) {
    if (!todayLogs.has(r.user_id)) todayLogs.set(r.user_id, []);
    todayLogs.get(r.user_id).push(r.log_type);
  }

  // Assemble context map
  const result = new Map();
  for (const uid of userIds) {
    const ll = lastLogs.get(uid);
    const types = todayLogs.get(uid) ?? [];
    result.set(uid, {
      profile: profiles.get(uid) ?? null,
      todayLogTypes: types,
      loggedTodayCount: types.length,
      hoursSinceLastLog:
        ll && !isNaN(parseFloat(ll.hours_since_log))
          ? Math.round(parseFloat(ll.hours_since_log))
          : null,
      latestGlucose: glucoses.get(uid) ?? null,
      latestBp: bps.get(uid) ?? null,
    });
  }
  return result;
}

function extractConditions(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map((i) => (typeof i === 'string' ? i : i.label || i.other_text || ''))
    .filter(Boolean)
    .slice(0, 3)
    .join(', ');
}

function engagementFallback(user, profile, lang) {
  const addressing = getHonorifics({
    display_name: user.name,
    age: profile?.age,
    gender: profile?.gender,
    lang,
  });
  return {
    shouldSend: true,
    title: t('notification.engagement.title', lang),
    body: t('notification.engagement.fallback', lang, addressing),
  };
}

// ─────────────────────────────────────────────────────────────
// AI GENERATION
// ─────────────────────────────────────────────────────────────

/**
 * AI phân tích activity thực tế → sinh nội dung thông báo cá nhân hóa
 * @returns { shouldSend, title, body }
 */
async function generateEngagementNotification(
  user,
  context = {},
  lang = 'vi',
  { isPreview = false } = {}
) {
  const {
    profile,
    todayLogTypes = [],
    hoursSinceLastLog = null,
  } = context;

  const isEn = lang === 'en';
  const name = user.name || (isEn ? 'you' : 'bạn');
  const rawHoursInactive = parseFloat(user.hours_inactive);
  const hoursInactive = Number.isFinite(rawHoursInactive) && rawHoursInactive >= 0
    ? Math.round(rawHoursInactive)
    : null;
  const goal = profile?.goal?.trim() || '';
  const conditions =
    extractConditions(profile?.medical_conditions) || extractConditions(profile?.chronic_symptoms);

  if (hoursInactive === null && hoursSinceLastLog === null && !todayLogTypes.length && !goal && !conditions) {
    return engagementFallback(user, profile, lang);
  }

  // Xây dựng mô tả activity để AI hiểu tình huống
  const activityLines = [];

  if (todayLogTypes.length === 0) {
    activityLines.push(isEn ? '- No health metrics recorded today' : '- Hôm nay chưa ghi chỉ số sức khỏe');
  } else {
    activityLines.push(`${isEn ? '- Metrics recorded today' : '- Các chỉ số đã ghi hôm nay'}: ${todayLogTypes.join(', ')}`);
  }

  if (hoursSinceLastLog !== null) {
    activityLines.push(
      isEn ? `- Last health log: ${hoursSinceLastLog} hours ago` : `- Lần cuối ghi chỉ số: ${hoursSinceLastLog} giờ trước`
    );
  }

  if (hoursInactive !== null) {
    activityLines.push(
      isEn ? `- Last app open: ${hoursInactive} hours ago` : `- Lần cuối mở ứng dụng: ${hoursInactive} giờ trước`
    );
  }

  const defaultTitle = t('notification.engagement.title', lang);

  const angles = isEn
    ? [
        goal ? `their goal: "${goal}"` : null,
        conditions ? `their condition: ${conditions}` : null,
        todayLogTypes.length === 0 ? "they haven't logged any health data today" : null,
        'general encouragement to stay consistent with their health journey',
      ].filter(Boolean)
    : [
        goal ? `mục tiêu "${goal}" của họ` : null,
        conditions ? `bệnh lý ${conditions} của họ` : null,
        todayLogTypes.length === 0 ? 'hôm nay chưa ghi chỉ số sức khỏe' : null,
        'động lực duy trì thói quen sức khoẻ hàng ngày',
      ].filter(Boolean);

  const prompt = isEn
    ? `You are a UX writer for a health app.

USER: ${name}${goal ? `, goal: "${goal}"` : ''}${conditions ? `, conditions: ${conditions}` : ''}

RECENT ACTIVITY:
${activityLines.join('\n')}

POSSIBLE ANGLES (pick ONE relevant angle):
${angles.map((a, i) => `${i + 1}. Focus on ${a}`).join('\n')}

TASK: Write ONE short push notification to bring the user back to the app.
- Sound like a normal health app notification, not a chatbot or a friend
- Be clear about the missing update and why it is useful
- Personalize only when it improves clarity
- Use only the recorded activity and health context above. Do not infer current symptoms, measurements, or diagnoses, and do not give treatment instructions
- If there is not enough context for useful personalization, use an empty body with shouldSend: true
- Title: 4-8 words
- Body: 1-2 sentences, under 120 characters when possible
- Use no more than one emoji, and only when it adds meaning
- Do not use emotional, romantic, promotional, or exaggerated language
- Do not say that Asinu is worried, remembers the user, is always here, or is proud
- Do not ask "How are you today?"
${isPreview ? '- PREVIEW mode — always generate content, always return shouldSend: true' : '- If inactive > 14 days → return shouldSend: false (user likely churned)'}

Reply in strict JSON only (no extra text):
{"shouldSend": true, "title": "${defaultTitle}", "body": "notification text here"}`
    : `Bạn là UX Writer cho một ứng dụng sức khỏe.

NGƯỜI DÙNG: ${name}${goal ? `, mục tiêu: "${goal}"` : ''}${conditions ? `, bệnh lý: ${conditions}` : ''}

HOẠT ĐỘNG GẦN ĐÂY:
${activityLines.join('\n')}

CÁC GÓC ĐỘ CÓ THỂ DÙNG (chọn MỘT góc phù hợp nhất):
${angles.map((a, i) => `${i + 1}. Tập trung vào ${a}`).join('\n')}

NHIỆM VỤ: Viết MỘT thông báo push ngắn để kéo người dùng mở app.
- Viết như một notification sức khỏe bình thường, không như chatbot hay người thân
- Nêu rõ dữ liệu còn thiếu và lý do nên cập nhật
- Chỉ cá nhân hóa khi giúp câu rõ hơn
- Chỉ dựa trên hoạt động và dữ liệu sức khỏe đã ghi nhận ở trên. Không suy đoán triệu chứng, chỉ số hay chẩn đoán hiện tại, và không hướng dẫn điều trị
- Khi không đủ dữ liệu để cá nhân hóa, trả về body rỗng với shouldSend: true
- Tiêu đề: 4-8 từ
- Body: 1-2 câu, dưới 120 ký tự nếu có thể
- Tối đa một emoji và chỉ dùng khi thật sự cần
- Không dùng ngôn ngữ cảm xúc, tình cảm, quảng cáo hoặc khoa trương
- Không nói Asinu lo lắng, nhớ người dùng, luôn ở đây hoặc tự hào
- Không hỏi "Hôm nay bạn thế nào?"
${isPreview ? '- Chế độ PREVIEW — luôn sinh nội dung, luôn trả về shouldSend: true' : '- Nếu không vào app > 14 ngày → trả về shouldSend: false'}

Chỉ trả về JSON thuần (không có text thừa):
{"shouldSend": true, "title": "${defaultTitle}", "body": "nội dung thông báo"}`;

  const aiResponse = await getOpenAIReply({
    message: prompt,
    userId: String(user.id),
    sessionId: `engagement-${user.id}-${Date.now()}`,
    temperature: 0.9,
  });

  const text = (aiResponse?.reply || '').trim();
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return { shouldSend: false };
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    if (parsed.shouldSend !== true) return { shouldSend: false };
    const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';
    if (!body) return engagementFallback(user, profile, lang);
    return {
      shouldSend: true,
      title: (typeof parsed.title === 'string' && parsed.title.trim()) || defaultTitle,
      body,
    };
  } catch {
    return { shouldSend: false };
  }
}

// ─────────────────────────────────────────────────────────────
// PREVIEW (dùng cho test — không gửi push thật)
// ─────────────────────────────────────────────────────────────

/**
 * Sinh nội dung AI cho user nhưng KHÔNG gửi push.
 * Dùng cho nút test trong app.
 * @returns { title, body, context } — frontend tự show local notification
 */
async function previewEngagementNotification(pool, userId) {
  const [userResult, context] = await Promise.all([
    pool.query(
      `SELECT
         u.id,
         COALESCE(u.full_name, u.display_name) AS name,
         u.language_preference,
         EXTRACT(EPOCH FROM (NOW() - MAX(al.occurred_at))) / 3600 AS hours_inactive
       FROM users u
       LEFT JOIN user_activity_logs al
         ON al.user_id = u.id AND al.activity_type = 'APP_OPEN'
       WHERE u.id = $1
       GROUP BY u.id, u.full_name, u.display_name, u.language_preference`,
      [userId]
    ),
    getUserContext(pool, userId),
  ]);

  const userRow = userResult.rows[0];
  if (!userRow) throw new Error(`User ${userId} not found`);

  const user = {
    id: userId,
    name: userRow.name,
    hours_inactive: userRow.hours_inactive,
    language_preference: userRow.language_preference || 'vi',
  };

  const decision = await withAiUser(pool, userId, () => generateEngagementNotification(user, context, user.language_preference, {
    isPreview: true,
  }));

  if (!decision.body) {
    throw new Error('AI did not generate notification content');
  }

  return {
    title: decision.title,
    body: decision.body,
    activitySummary: {
      loggedTodayCount: context.loggedTodayCount,
      todayLogTypes: context.todayLogTypes,
      hoursSinceLastLog: context.hoursSinceLastLog,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// MAIN RUN (dùng cho cron)
// ─────────────────────────────────────────────────────────────

async function markNotificationSent(pool, userId) {
  await pool.query(`UPDATE users SET last_engagement_notif_at = NOW() WHERE id = $1`, [userId]);
}

async function runEngagementNotifications(pool) {
  const users = await getEligibleUsers(pool);

  // Batch: lấy context của tất cả users trong 5 queries thay vì 5×N
  const contextMap = await getBatchContexts(
    pool,
    users.map((u) => u.id)
  );

  let sent = 0;
  let skipped = 0;
  let errors = 0;

  for (const user of users) {
    try {
      const context = contextMap.get(user.id);
      const lang = user.language_preference || 'vi';
      const decision = await withAiUser(pool, user.id, () => generateEngagementNotification(user, context, lang));

      if (!decision.shouldSend) {
        skipped++;
        continue;
      }

      const ok = await sendAndSave(
        pool,
        { id: user.id, push_token: user.push_token },
        'engagement',
        decision.title,
        decision.body
      );

      if (ok) {
        await markNotificationSent(pool, user.id);
        sent++;
      } else {
        skipped++;
      }

      await new Promise((resolve) => setTimeout(resolve, 200));
    } catch (err) {
      errors++;
    }
  }

  return { ok: true, total: users.length, sent, skipped, errors };
}

module.exports = {
  runEngagementNotifications,
  generateEngagementNotification,
  getUserContext,
  getBatchContexts,
  previewEngagementNotification,
};
