const challenges = new Map();
const validityMs = 10 * 60 * 1000;
const resendMs = 60 * 1000;

export function normalizePhone(input) {
  if (typeof input !== 'string') return '';
  const number = input.replace(/[()\s-]/g, '');
  return /^\d{10}$/.test(number) ? '+91' + number : number;
}

async function verifyRequest(path, fields) {
  const { TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: secret, TWILIO_VERIFY_SERVICE_SID: service } = process.env;
  if (!account || !secret || !/^VA[a-f0-9]{32}$/i.test(service ?? '')) {
    throw new Error('SMS delivery is awaiting Twilio Verify setup.');
  }
  const response = await fetch('https://verify.twilio.com/v2/Services/' + service + '/' + path, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(account + ':' + secret).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 429) throw new Error('Too many SMS attempts. Wait before trying again.');
    if (path === 'VerificationCheck' && [400, 404].includes(response.status)) {
      throw new Error('The SMS code is invalid or expired.');
    }
    throw new Error('The SMS provider could not process the request. Try again later.');
  }
  return result;
}

export async function sendRegistrationCode(account, phone) {
  const now = Date.now();
  for (const [id, challenge] of challenges) {
    if (!challenge.busy && challenge.expires <= now) challenges.delete(id);
  }
  const previous = challenges.get(account);
  if (previous?.busy || previous?.sentAt + resendMs > now) {
    throw new Error('Wait one minute before requesting another code.');
  }
  const challenge = { phone, sentAt: now, expires: now + validityMs, busy: true };
  challenges.set(account, challenge);
  try {
    const verification = await verifyRequest('Verifications', { To: phone, Channel: 'sms' });
    if (!/^VE[a-f0-9]{32}$/i.test(verification.sid ?? '')) throw new Error('The SMS request could not be started.');
    challenge.sid = verification.sid;
  } catch (error) {
    if (previous) challenges.set(account, previous);
    else challenges.delete(account);
    throw error;
  } finally {
    challenge.busy = false;
  }
}

export async function checkRegistrationCode(account, phone, code) {
  const challenge = challenges.get(account);
  if (!challenge?.sid || challenge.phone !== phone || challenge.expires <= Date.now()) {
    throw new Error('Request a new code for this phone number.');
  }
  if (challenge.busy) throw new Error('A verification is already in progress.');
  if (challenge.approved) return;
  challenge.busy = true;
  try {
    const verified = await verifyRequest('VerificationCheck', { VerificationSid: challenge.sid, Code: code });
    if (verified.status !== 'approved' || verified.to !== phone) throw new Error('The SMS code is invalid or expired.');
    challenge.approved = true;
  } finally {
    challenge.busy = false;
  }
}

export function clearRegistrationCode(account) {
  challenges.delete(account);
}
