// 첫 화면 공지 사항(2026-12-24): 오늘 Outlook 일정 → 종료하지 않은 이슈 → 어제 업무일지 순서로 보여 준다.
// Outlook 일정은 이 PC의 도우미(scripts/windows-outlook-calendar.ps1)가 mailer/calendar.json에 적어 둔 것을 읽기만 한다.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { koreaDate } from './db.mjs';

export const NOTICE_LINES = 10;
export const CALENDAR_STALE_MS = 2 * 3600_000;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const shift = (date, days) => { const day = new Date(date + 'T00:00:00Z'); day.setUTCDate(day.getUTCDate() + days); return day.toISOString().slice(0, 10); };

// 시작·종료는 한국 시각 문자열(YYYY-MM-DDTHH:MM)이라 그대로 비교한다. 종일 일정의 종료는 다음 날 0시다.
export function eventsOn(events, today) {
  const from = today + 'T00:00', to = shift(today, 1) + 'T00:00';
  return events.filter(e => LOCAL.test(e?.start) && LOCAL.test(e?.end) && typeof e.title === 'string' && e.title.trim() && e.start < to && (e.end > from || e.start >= from))
    .sort((a, b) => Number(Boolean(b.all_day)) - Number(Boolean(a.all_day)) || a.start.localeCompare(b.start))
    .map(e => ({ kind: 'event', title: e.title.trim().slice(0, 255), time: e.all_day || e.start < from ? '' : e.start.slice(11) }));
}

export function readCalendar(dataDir, now = Date.now()) {
  try {
    const data = JSON.parse(readFileSync(join(dataDir, 'mailer', 'calendar.json'), 'utf8').replace(/^\uFEFF/, ''));
    const at = Date.parse(data.at);
    if (!Number.isFinite(at) || !Array.isArray(data.events)) throw new Error('format');
    return { at: data.at, events: data.events, stale: now - at > CALENDAR_STALE_MS };
  } catch { return { at: null, events: [], stale: true }; }
}

export function registerNotices(app, { db, dataDir }) {
  const select = "SELECT w.id,w.work_date date,w.title,w.version,c.name customer FROM work_logs w JOIN customers c ON c.id=w.customer_id WHERE COALESCE(w.is_issue,w.work_type='incident',0)";
  app.get('/api/notices', (req, res) => {
    const today = koreaDate();
    // Outlook은 관리자 개인의 일정이므로 다른 계정에는 보내지 않는다.
    const calendar = req.user.role === 'admin' ? readCalendar(dataDir) : null;
    const issues = db.prepare(`${select}=1 AND w.issue_closed_at IS NULL ORDER BY w.work_date DESC,w.id DESC`).all().map(row => ({ kind: 'issue', ...row }));
    const logs = db.prepare(`${select}=0 AND w.work_date=? ORDER BY w.id DESC`).all(shift(today, -1)).map(row => ({ kind: 'log', ...row }));
    res.json({ today, limit: NOTICE_LINES, notices: [...(calendar ? eventsOn(calendar.events, today) : []), ...issues, ...logs], outlook: calendar && { at: calendar.at, stale: calendar.stale } });
  });
}
