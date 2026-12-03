/**
 * Admin panel keyboards and sponsor-channel membership gate helpers.
 */

const ALLOWED_MEMBER_STATUSES = new Set(['member', 'administrator', 'creator']);

export function adminPanelKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '📊 آمار کلی', callback_data: 'admin:stats' },
        { text: '👥 لیست/جستجوی کاربر', callback_data: 'admin:users' },
      ],
      [
        { text: '📢 کانال‌های اسپانسر', callback_data: 'admin:sponsors' },
        { text: '🚫 لیست مسدودها', callback_data: 'admin:banned' },
      ],
      [
        { text: '📣 ارسال همگانی (Broadcast)', callback_data: 'admin:broadcast' },
      ],
    ],
  };
}

export async function checkSponsorMembership(tg, db, tgId) {
  const channels = await db.getSponsorChannels();
  if (!Array.isArray(channels) || channels.length === 0) {
    return { ok: true, missing: [] };
  }

  const results = await Promise.all(
    channels.map(async (ch) => {
      const member = await tg.getChatMember(ch.id, tgId);
      const isMember = Boolean(member && ALLOWED_MEMBER_STATUSES.has(member.status));
      return { ch, isMember };
    })
  );

  const missing = results.filter((r) => !r.isMember).map((r) => r.ch);
  return { ok: missing.length === 0, missing };
}

export function sponsorGateKeyboard(missingChannels = []) {
  const rows = (missingChannels || []).map((ch) => {
    const url =
      ch.url ||
      (String(ch.id || '').startsWith('@')
        ? `https://t.me/${String(ch.id).slice(1)}`
        : 'https://t.me');
    return [{ text: `📢 ${ch.title || ch.id}`, url }];
  });

  rows.push([{ text: '✅ عضو شدم / بررسی مجدد', callback_data: 'sponsor:recheck' }]);

  return { inline_keyboard: rows };
}
