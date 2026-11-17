const subjects = {
  new_order: 'You received a StuBuy order',
  seller_accepted: 'The seller accepted your StuBuy order',
  receipt_confirmed: 'Your StuBuy receipt is confirmed',
};

const emailDelayMs = 15 * 60 * 1000;
const maxCheckAgeMs = 3 * 60 * 1000;

export function orderEmailHealthy(status, now = Date.now()) {
  return Boolean(status?.configured && status.queueReachable && !status.overdue
    && status.checkedAt && now - status.checkedAt <= maxCheckAgeMs);
}
export function startOrderEmails(supabaseUrl) {
  const { SUPABASE_SERVICE_ROLE_KEY: databaseKey, BREVO_API_KEY: apiKey, STUBUY_SENDER_EMAIL: sender } = process.env;
  const status = { configured: Boolean(supabaseUrl && databaseKey && apiKey && sender), queueReachable: false, overdue: false, checkedAt: null };
  if (!status.configured) return status;

  async function queue(query, changes) {
    const endpoint = new URL('/rest/v1/order_receipt_emails', supabaseUrl);
    endpoint.search = new URLSearchParams(query);
    const response = await fetch(endpoint, {
      method: changes ? 'PATCH' : 'GET',
      headers: { apikey: databaseKey, Authorization: 'Bearer ' + databaseKey,
        'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: changes ? JSON.stringify(changes) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('Receipt queue HTTP ' + response.status);
    return response.json();
  }

  let running = false;
  async function deliver() {
    if (running) return;
    running = true;
    try {
      const due = new Date().toISOString();
      const ready = { sent_at: 'is.null', next_attempt_at: 'lte.' + due };
      const rows = await queue({ ...ready, select: 'order_id,recipient_email,event', order: 'next_attempt_at.asc', limit: '10' });
      const old = await queue({ sent_at: 'is.null', select: 'created_at', limit: '1',
        created_at: 'lte.' + new Date(Date.now() - emailDelayMs).toISOString() });
      status.queueReachable = true;
      status.overdue = old.length > 0;
      status.checkedAt = Date.now();
      for (const { order_id, recipient_email, event } of rows) {
        const key = { order_id: 'eq.' + order_id, event: 'eq.' + event };
        const lease = new Date(Date.now() + 300000).toISOString();
        const claimed = await queue({ ...ready, ...key }, { next_attempt_at: lease });
        if (!claimed.length) continue;
        const subject = subjects[event];
        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sender: { email: sender, name: 'StuBuy' }, to: [{ email: recipient_email }],
            subject, textContent: subject + '. Open Orders in StuBuy for details. Order reference ' + order_id + '.' }),
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
          const failure = await response.json().catch(() => ({}));
          const code = typeof failure.code === 'string' && /^[a-z_]{1,50}$/.test(failure.code) ? failure.code : 'unknown';
          const message = typeof failure.message === 'string' ? failure.message : '';
          const detail = /sender|from address/i.test(message) ? 'sender rejected'
            : /textContent|htmlContent|content/i.test(message) ? 'content rejected'
            : /credit|quota/i.test(message) ? 'quota rejected'
            : /recipient|email address/i.test(message) ? 'recipient rejected' : 'check Brevo logs';
          throw new Error('Brevo order email HTTP ' + response.status + ' (' + code + '; ' + detail + ')');
        }
        await queue({ ...key, next_attempt_at: 'eq.' + lease }, { sent_at: new Date().toISOString() });
      }
    } catch (error) {
      if (status.checkedAt === null || error.message.startsWith('Receipt queue HTTP')) status.queueReachable = false;
      console.error('Order email worker:', error.message);
    } finally {
      running = false;
    }
  }
  setInterval(deliver, 15000).unref();
  void deliver();
  return status;
}
