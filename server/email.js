function parseFromAddress(raw) {
  const trimmed = String(raw || '').trim();
  const match = /^(.*?)<([^<>@\s]+@[^<>@\s]+)>$/.exec(trimmed);
  if (match) {
    return { name: match[1].trim().replace(/^["']|["']$/g, '') || 'Poppy', email: match[2].trim() };
  }
  return { name: 'Poppy', email: trimmed };
}

export function createMailer(env, request = fetch) {
  if (!env.POPPY_EMAIL_FROM) return null;
  if (env.RESEND_API_KEY) {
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
  if (env.BREVO_API_KEY) {
    const sender = parseFromAddress(env.POPPY_EMAIL_FROM);
    return async function sendEmail(to, subject, text) {
      try {
        const response = await request('https://api.brevo.com/v3/smtp/email', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
          headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sender, to: [{ email: to }], subject, textContent: text })
        });
        if (response.ok) return;
      } catch { /* Surface a retryable delivery error without including message content. */ }
      throw Object.assign(new Error('Email delivery is temporarily unavailable.'), { status: 503 });
    };
  }
  return null;
}
