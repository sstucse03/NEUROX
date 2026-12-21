// Supabase Edge Function: sends web push alerts.
// Called every minute by pg_cron (reminders) and by database triggers (new or changed notices, routine, exams).
import webpush from 'npm:web-push@3.6.7';
import { createClient } from 'npm:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
webpush.setVapidDetails(
  Deno.env.get('VAPID_SUBJECT')!,      // e.g. mailto:you@example.com
  Deno.env.get('VAPID_PUBLIC_KEY')!,
  Deno.env.get('VAPID_PRIVATE_KEY')!,
);

const DAY = 86400000;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const msg = (body: string, url: string, tag: string) => ({ title: 'NEUROX // CSE-03', body, url, tag });

// class times are Dhaka time (UTC+6)
function dhaka(ms: number) {
  const d = new Date(ms + 6 * 3600000);
  return { key: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}
function at(dateKey: string, time: string) {
  return Date.parse(`${dateKey}T${String(time).slice(0, 5)}:00+06:00`);
}
function addDays(dateKey: string, n: number) {
  return new Date(Date.parse(dateKey + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
}
function weekdayOf(dateKey: string) {
  return new Date(dateKey + 'T00:00:00Z').getUTCDay();
}

// send to every subscriber who has this alert type switched on
async function sendTo(type: string, payload: { title: string; body: string; url: string; tag: string }) {
  const { data: subs } = await db.from('push_subscriptions').select('endpoint, p256dh, auth, alert_types');
  for (const sub of subs ?? []) {
    const types = sub.alert_types ?? {};
    if (types.enabled === false || types[type] === false) continue;
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
      );
    } catch (err: any) {
      // the browser no longer has this subscription
      if (err.statusCode === 404 || err.statusCode === 410) {
        await db.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      }
    }
  }
}

// true only the first time a key is seen (sent_alerts has a unique key)
async function once(key: string): Promise<boolean> {
  const { error } = await db.from('sent_alerts').insert({ key });
  return !error;
}

// reminders: classes tomorrow (the day before and the night before) and exams within 3 days
async function tick() {
  const now = Date.now();
  const today = dhaka(now);
  const tomorrow = addDays(today.key, 1);
  const [{ data: slots }, { data: exams }] = await Promise.all([
    db.from('routine_slots').select('id, day_of_week, start_time, subject, room'),
    db.from('exams').select('id, subject, exam_date, start_time'),
  ]);

  for (const s of slots ?? []) {
    if (!s.start_time || s.day_of_week !== weekdayOf(tomorrow)) continue;
    const start = at(tomorrow, s.start_time);
    if (now >= start) continue;
    const label = s.subject + (s.room ? ' · room ' + s.room : '') + ' at ' + String(s.start_time).slice(0, 5);
    if (now >= start - DAY && await once(`class-day-${s.id}-${tomorrow}`)) {
      await sendTo('class', msg('class tomorrow: ' + label, 'routine.html', 'class-' + s.id));
    }
    if (today.hour >= 21 && await once(`class-night-${s.id}-${tomorrow}`)) {
      await sendTo('class', msg('tonight, class tomorrow: ' + label, 'routine.html', 'class-night-' + s.id));
    }
  }

  for (const x of exams ?? []) {
    const days = Math.round((Date.parse(x.exam_date + 'T00:00:00Z') - Date.parse(today.key + 'T00:00:00Z')) / DAY);
    if (days < 0 || days > 3) continue;
    if (!(await once(`exam-${x.id}-${today.key}`))) continue;
    const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
    const time = x.start_time ? ' · ' + String(x.start_time).slice(0, 5) : '';
    await sendTo('exam', msg(`exam ${when}: ${x.subject}${time}`, 'exam-routine.html', 'exam-' + x.id));
  }
}

// changes: sent straight away by the database triggers
async function change(type: string, r: any) {
  if (type === 'notice') {
    const kind = r.tag === 'announcement' ? 'announce' : (r.pinned || r.tag === 'urgent') ? 'important' : null;
    if (!kind) return;   // ordinary notices do not alert
    const text = (kind === 'announce' ? 'announcement: ' : 'important notice: ') + r.title;
    return sendTo(kind, msg(text, 'notices.html', 'notice-' + r.id));
  }
  if (type === 'routine') {
    const text = `class routine changed: ${r.subject} · ${DAY_NAMES[r.day_of_week]}`;
    return sendTo('changes', msg(text, 'routine.html', 'routine-' + r.id));
  }
  return sendTo('changes', msg(`exam changed: ${r.subject} · ${r.exam_date}`, 'exam-routine.html', 'exam-' + r.id));
}

Deno.serve(async (req) => {
  let body: any = {};
  try { body = await req.json(); } catch { /* the cron call sends no body */ }
  try {
    if (body.type === 'notice' || body.type === 'routine' || body.type === 'exam') {
      await change(body.type, body.record ?? {});
    } else {
      await tick();
    }
    return new Response('ok');
  } catch (err) {
    return new Response(String(err), { status: 500 });
  }
});
