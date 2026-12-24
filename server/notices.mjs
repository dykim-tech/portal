// 첫 화면 공지 사항(2026-12-24): 오늘 Outlook 일정 → 종료하지 않은 이슈 → 다가올 일정(7일) → 어제 일정 → 어제 업무일지 순서로 보여 준다.
// 이슈를 다가올 일정보다 앞에 두어 일정이 많아도 이슈가 10줄 밖으로 밀리지 않게 한다.
// Outlook 일정은 이 PC의 도우미(scripts/windows-outlook-calendar.ps1)가 mailer/calendar.json에 적어 둔 것을 읽기만 한다.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { koreaDate } from './db.mjs';

export const NOTICE_LINES = 10, EVENT_DAYS_AHEAD = 7;
export const CALENDAR_STALE_MS = 2 * 3600_000;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const shift = (date, days) => { const day = new Date(date + 'T00:00:00Z'); day.setUTCDate(day.getUTCDate() + days); return day.toISOString().slice(0, 10); };

// 어제부터 7일 뒤까지 걸치는 일정을 날짜순으로 고른다. 시작·종료는 한국 시각 문자열(YYYY-MM-DDTHH:MM)이라 그대로 비교한다.
// 종일 일정의 종료는 다음 날 0시이므로, 0시에 끝나는 일정의 마지막 날(until)은 그 전날이다. 같은 날 같은 제목은 하나로 합친다.
export function eventsAround(events, today) {
  const from = shift(today, -1), to = shift(today, EVENT_DAYS_AHEAD), seen = new Set();
  return events.filter(e => LOCAL.test(e?.start) && LOCAL.test(e?.end) && typeof e.title === 'string' && e.title.trim()).map(e => {
    const date = e.start.slice(0, 10), last = e.end.slice(0, 10), until = e.end.endsWith('T00:00') && last > date ? shift(last, -1) : last;
    return { kind: 'event', title: e.title.replace(/\s+/g, ' ').trim().slice(0, 255), date, until: until > date ? until : date, time: e.all_day ? '' : e.start.slice(11) };
  }).filter(n => n.date <= to && n.until >= from)
    .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.until.localeCompare(b.until))
    .filter(n => { const key = JSON.stringify([n.date, n.until, n.title]); return !seen.has(key) && seen.add(key); });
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
    const events = calendar ? eventsAround(calendar.events, today) : [];
    const now = events.filter(n => n.date <= today && n.until >= today), ahead = events.filter(n => n.date > today), past = events.filter(n => n.until < today);
    res.json({ today, limit: NOTICE_LINES, notices: [...now, ...issues, ...ahead, ...past, ...logs], outlook: calendar && { at: calendar.at, stale: calendar.stale } });
  });
}
