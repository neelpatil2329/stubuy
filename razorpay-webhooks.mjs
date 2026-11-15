import { createHmac, timingSafeEqual } from 'node:crypto';
import { getTestPayment, getTestRefund, testPaymentsConfigured } from './test-payments.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function verifyRazorpaySignature(raw, signature, secret) {
  if (!Buffer.isBuffer(raw) || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const digest = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(digest, Buffer.from(signature, 'hex'));
}

export async function reconcileRazorpayEvent(event, supabaseUrl, serviceKey) {
  const paid = event?.event === 'payment_link.paid';
  const refund = ['refund.processed', 'refund.failed'].includes(event?.event);
  if (!paid && !refund) return;
  if (!testPaymentsConfigured()) throw new Error('Razorpay Test Mode is not configured.');

  const entity = paid ? event.payload?.payment_link?.entity : event.payload?.refund?.entity;
  const orderId = paid ? entity?.reference_id : entity?.receipt;
  if (typeof orderId !== 'string' || !uuid.test(orderId)) return;

  const headers = { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' };
  const endpoint = new URL('/rest/v1/orders', supabaseUrl);
  endpoint.search = new URLSearchParams({
    select: 'id,status,amount_paise,payment_method,payment_started_at,razorpay_payment_id,refund_status',
    id: 'eq.' + orderId,
    limit: '1',
  });
  const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('Webhook order lookup HTTP ' + response.status);
  const [order] = await response.json();
  if (!order || order.payment_method !== 'razorpay' || !order.payment_started_at) return;

  let operation;
  let payload;
  if (paid && order.status === 'pending') {
    const payment = await getTestPayment(order.id, order.amount_paise, false);
    if (!payment.id) throw new Error('Capture is not visible in Razorpay yet.');
    operation = 'record_test_payment';
    payload = { order_uuid: order.id, payment_reference: payment.id, amount: order.amount_paise };
  } else if (refund && order.status === 'paid' && order.refund_status === 'pending'
    && entity.payment_id === order.razorpay_payment_id) {
    const checked = await getTestRefund(order.id, order.razorpay_payment_id, order.amount_paise, false);
    if (!['processed', 'failed'].includes(checked.status) || checked.id !== entity.id) {
      throw new Error('Final refund status is not visible in Razorpay yet.');
    }
    operation = 'record_test_refund';
    payload = { order_uuid: order.id, payment_reference: order.razorpay_payment_id, refund_reference: checked.id,
      amount: order.amount_paise, result: checked.status };
  } else {
    return;
  }

  const saved = await fetch(new URL('/rest/v1/rpc/' + operation, supabaseUrl), {
    method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
  });
  if (!saved.ok) throw new Error('Webhook update HTTP ' + saved.status);
}
