// Admin-only account helper for the Panel. Runs on the server with the secret key,
// so the browser never sees it. Only the admin and root may call it.
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

async function allUsers() {
  const users: { id: string; email?: string }[] = [];
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    users.push(...data.users);
    if (data.users.length < 200) break;
  }
  return users;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'sign in first' }, 401);
  const { data: userData, error: userErr } = await db.auth.getUser(token);
  if (userErr || !userData.user) return json({ error: 'sign in first' }, 401);
  const caller = userData.user;

  const { data: me } = await db.from('roles').select('role').eq('user_id', caller.id).maybeSingle();
  const callerRole = me?.role;
  if (callerRole !== 'admin' && callerRole !== 'root') return json({ error: 'only the admin can manage accounts' }, 403);

  const body = await req.json().catch(() => ({}));

  try {
    if (body.action === 'list') {
      const users = await allUsers();
      const { data: rows, error } = await db.from('roles').select('user_id, role');
      if (error) throw error;
      const roleOf = new Map((rows || []).map((r) => [r.user_id, r.role]));
      return json({
        accounts: users.map((u) => ({
          email: u.email || '',
          role: roleOf.get(u.id) || 'none',
          isYou: u.id === caller.id,
        })),
      });
    }

    if (body.action === 'set') {
      const email = String(body.email || '').trim().toLowerCase();
      const role = body.role === 'rep' ? 'rep' : body.role === 'none' ? 'none' : null;
      if (!email || !role) return json({ error: 'choose an email and a role (class representative or no role)' }, 400);

      const users = await allUsers();
      const target = users.find((u) => (u.email || '').toLowerCase() === email);
      if (!target) return json({ error: 'no account with that email. create it in Supabase first.' }, 404);
      if (target.id === caller.id) return json({ error: "you can't change your own role here" }, 400);

      const { data: cur } = await db.from('roles').select('role').eq('user_id', target.id).maybeSingle();
      if (cur?.role === 'root' || (cur?.role === 'admin' && callerRole !== 'root')) {
        return json({ error: 'only root can change an admin account' }, 403);
      }

      if (role === 'none') {
        const { error } = await db.from('roles').delete().eq('user_id', target.id);
        if (error) throw error;
      } else {
        const { error } = await db.from('roles').upsert({ user_id: target.id, role: 'rep' });
        if (error) throw error;
      }
      return json({ ok: true });
    }

    return json({ error: 'unknown action' }, 400);
  } catch (err) {
    return json({ error: String((err as Error).message || err) }, 500);
  }
});
