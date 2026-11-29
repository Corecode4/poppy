export function createMailer(env, request = fetch) {
  if (!env.RESEND_API_KEY || !env.POPPY_EMAIL_FROM) return null;
  return async function sendEmail(to, subject, text) {
    try {
      const response = await request('https://api.resend.com/emails', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.POPPY_EMAIL_FROM, to: [to], subject, text })
      });
      if (response.ok) return;
    } catch { /* Surface a retryable delivery error without including message content. */ }
    throw Object.assign(new Error('Email delivery is temporarily unavailable.'), { status: 503 });
  };
}
