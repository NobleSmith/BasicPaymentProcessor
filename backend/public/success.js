const messageEl = document.getElementById('success-message');
const summaryEl = document.getElementById('success-summary');

function formatCurrency(cents, currency) {
  const amount = typeof cents === 'number' ? cents : Number(cents || 0);
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency?.toUpperCase() || 'USD'
  }).format(amount / 100);
}

function renderOrder(order) {
  if (!order) return '';
  const items = (order.items || [])
    .map(
      (item) => `
      <div class="summary-row">
        <span>${item.name}</span>
        <span>${formatCurrency(item.unitPriceCents * item.qty, order.currency)}</span>
      </div>`
    )
    .join('');

  return `
    <div class="summary-row">
      <span>Order ID</span>
      <span>${order.id}</span>
    </div>
    ${items}
    <div class="summary-row total">
      <span>Total</span>
      <span>${formatCurrency(order.totalCents, order.currency)}</span>
    </div>
  `;
}

async function loadStripeCheckout(sessionId) {
  const response = await fetch(`/api/checkout/stripe-session/${sessionId}`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || 'Unable to load Stripe session.');
  }
  const session = data.session;
  messageEl.textContent = session
    ? `Payment status: ${session.paymentStatus}`
    : 'Stripe session confirmed.';
  summaryEl.innerHTML = renderOrder(data.order);
}

async function loadPaymentIntent(intentId) {
  const response = await fetch(`/api/checkout/stripe-payment-intent/${intentId}`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || 'Unable to load payment intent.');
  }
  messageEl.textContent = `Payment status: ${data.intent.status}`;
  summaryEl.innerHTML = renderOrder(data.order);
}

const params = new URLSearchParams(window.location.search);
const sessionId = params.get('session_id');
const paymentIntentId = params.get('payment_intent');

if (!sessionId && !paymentIntentId) {
  messageEl.textContent = 'We could not find a recent payment session.';
} else if (sessionId) {
  loadStripeCheckout(sessionId).catch((error) => {
    console.error(error);
    messageEl.textContent = error.message;
  });
} else {
  loadPaymentIntent(paymentIntentId).catch((error) => {
    console.error(error);
    messageEl.textContent = error.message;
  });
}
