import { readFile } from 'node:fs/promises';
export default async function handler(req, res) {
  const response = await fetch('https://poppy-arbio-ops.netlify.app/api/auth/me', {
    headers: { cookie: req.headers.cookie || '' }, redirect: 'error'
  });
  res.setHeader('Cache-Control', 'private, no-store');
  if (!response.ok) return res.status(503).send('Office login unavailable.');
  const { user } = await response.json();
  if (!user) return res.redirect(302, '/operator-login');
  const officeEmail = process.env.POPPY_OFFICE_EMAIL?.trim().toLowerCase();
  if (!officeEmail || user.email.toLowerCase() !== officeEmail) return res.redirect(302, '/operator-login');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(await readFile('public/poppy.html'));
}
