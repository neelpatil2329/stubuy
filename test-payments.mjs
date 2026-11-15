export function testPaymentsConfigured() {
  return /^rzp_test_[A-Za-z0-9]+$/.test(process.env.RAZORPAY_KEY_ID ?? '')
    && Boolean(process.env.RAZORPAY_KEY_SECRET);
}

async function razorpay(path, body) {
  const response = await fetch('https://api.razorpay.com/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Basic ' + Buffer.from(process.env.RAZORPAY_KEY_ID + ':' + process.env.RAZORPAY_KEY_SECRET).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Razorpay HTTP ' + response.status);
  return response.json();
}

async function findLink(reference) {
  const links = await razorpay('payment_links?' + new URLSearchParams({ reference_id: reference }));
  return links.payment_links.find(link => link.reference_id === reference);
}

function paymentReturnUrl() {
  const origin = new URL(process.env.STUBUY_PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL
    || 'http://127.0.0.1:' + (process.env.RETRADE_PORT ?? '3000'));
  if (origin.username || origin.password || (origin.protocol !== 'https:'
    && !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1'))) {
    throw new Error('Invalid StuBuy payment return origin.');
  }
  return new URL('/payment/return', origin).href;
}

async function getLink(order, amount, create) {
  if (!testPaymentsConfigured()) throw new Error('Razorpay Test Mode is not configured.');
  let link = await findLink(order);
  if (!link && create) {
    try {
      link = await razorpay('payment_links', {
        reference_id: order,
        amount,
        currency: 'INR',
        accept_partial: false,
        description: 'StuBuy test order',
        notify: { sms: false, email: false },
        reminder_enable: false,
        callback_url: paymentReturnUrl(),
        callback_method: 'get',
      });
    } catch (error) {
      link = await findLink(order);
      if (!link) throw error;
    }
  }
  if (!link) return null;
  if (link.reference_id !== order || link.amount !== amount || link.currency !== 'INR') {
    throw new Error('Razorpay checkout does not match the order.');
  }
  return link;
}

export async function cancelTestPayment(order, amount) {
  // A unique link reference also fences a checkout request racing this cancellation.
  let link = await getLink(order, amount, true);
  if (link.status === 'created' && link.amount_paid === 0) {
    if (!/^plink_[A-Za-z0-9]+$/.test(link.id)) throw new Error('Invalid Razorpay payment link ID.');
    const id = link.id;
    try {
      await razorpay('payment_links/' + id + '/cancel', {});
    } catch (error) {
      link = await getLink(order, amount, false);
      if (!link || !['cancelled', 'expired', 'paid', 'partially_paid'].includes(link.status)) throw error;
    }
    link = await getLink(order, amount, false);
  }
  return !!link && ['cancelled', 'expired'].includes(link.status) && link.amount_paid === 0;
}

export async function getTestPayment(order, amount, create) {
  const link = await getLink(order, amount, create);
  if (!link) return {};
  if (link.status === 'paid') {
    if (link.amount_paid !== amount || !/^order_[A-Za-z0-9]+$/.test(link.order_id)) {
      throw new Error('Razorpay returned incomplete payment details.');
    }
    const payments = await razorpay('orders/' + link.order_id + '/payments');
    const captured = payments.items.find(payment => payment.status === 'captured'
      && payment.order_id === link.order_id && payment.amount === amount && payment.currency === 'INR'
      && payment.amount_refunded === 0 && /^pay_[A-Za-z0-9]+$/.test(payment.id));
    return captured ? { id: captured.id } : {};
  }
  if (link.status !== 'created') return { closed: true };
  const url = new URL(link.short_url);
  if (url.protocol !== 'https:' || !['rzp.io', 'rzp.in'].includes(url.hostname) || url.username || url.password) {
    throw new Error('Unexpected Razorpay checkout URL.');
  }
  return { url: url.href };
}



export async function getTestRefund(order, paymentId, amount, initiate) {
  if (!testPaymentsConfigured() || !/^pay_[A-Za-z0-9]+$/.test(paymentId)) throw new Error('Invalid test refund configuration.');
  const path = 'payments/' + paymentId;
  async function find() {
    const refunds = await razorpay(path + '/refunds?count=100');
    return refunds.items.find(refund => refund.receipt === order);
  }
  let refund = await find();
  if (!refund && initiate) {
    try {
      refund = await razorpay(path + '/refund', { amount, receipt: order, speed: 'normal' });
    } catch (error) {
      refund = await find();
      if (!refund) throw error;
    }
  }
  if (!refund) return { status: 'pending' };
  if (refund.receipt !== order || refund.payment_id !== paymentId || refund.amount !== amount
    || refund.currency !== 'INR' || !/^rfnd_[A-Za-z0-9]+$/.test(refund.id)) {
    throw new Error('Razorpay refund does not match the order.');
  }
  return { status: refund.status, id: refund.id };
}
