import { createPgPoolExecutor } from '../lib/db/client.js';

export default async function health(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).end();
  const db = createPgPoolExecutor(process.env.POSTGRES_URL);
  try {
    const result = await db.query('SELECT count(*)::int AS applied FROM public.poppy_schema_migrations WHERE target_env = $1', ['staging']);
    const applied = result.rows[0].applied;
    return res.status(applied >= 10 ? 200 : 503).json({ service: 'Poppy staging workflows', applied });
  } catch {
    return res.status(503).json({ error: 'Staging database unavailable.' });
  } finally {
    await db.close();
  }
}
