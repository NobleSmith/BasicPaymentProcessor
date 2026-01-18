const statusEl = document.getElementById('status');
const buyerForm = document.getElementById('buyer-form');
const paymentElementContainer = document.getElementById('payment-element');
const initPaymentButton = document.getElementById('init-payment');
const confirmPaymentButton = document.getElementById('confirm-payment');

let stripe;
let elements;
let clientSecret;
let activeOrderId;
let config;
let defaultProductId;

function setStatus(message, tone = 'info') {
  statusEl.textContent = message;
  statusEl.dataset.tone = tone;
}

function formatApiError(data, fallback) {
  if (!data || typeof data !== 'object') {
    return fallback;
  }
  const parts = [];
  if (data.error) {
    parts.push(String(data.error));
  }
  if (data.code) {
    parts.push(`(${data.code})`);
  }
  if (data.message) {
    parts.push(`- ${data.message}`);
  }
  return parts.join(' ').trim() || fallback;
}

function readBuyer() {
  const formData = new FormData(buyerForm);
  return {
    email: String(formData.get('email') || '').trim(),
    firstName: String(formData.get('firstName') || '').trim(),
    lastName: String(formData.get('lastName') || '').trim(),
    marketingOptIn: formData.get('marketing') === 'on'
  };
}

function selectDefaultProductId(products) {
  if (!Array.isArray(products) || products.length === 0) {
    return '';
  }
  const primaryChallenge = products.find((product) => product.id === 'primary-challenge');
  return primaryChallenge?.id || products[0].id;
}

async function loadConfig() {
  const response = await fetch('/api/checkout/config');
  if (!response.ok) {
    throw new Error('Unable to load checkout config');
  }
  config = await response.json();
  if (!config.stripePublishableKey) {
    throw new Error('Stripe publishable key missing');
  }
  defaultProductId = selectDefaultProductId(config.spec.products || []);
  if (!defaultProductId) {
    throw new Error('No products configured for checkout');
  }
  stripe = Stripe(config.stripePublishableKey);
  setStatus(`Config loaded (${config.testMode ? 'test' : 'live'} mode).`, 'success');
}

async function createPaymentIntent() {
  if (elements && clientSecret) {
    setStatus('Payment Element already loaded.', 'info');
    return;
  }
  const buyer = readBuyer();
  if (!buyer.email || !buyer.firstName || !buyer.lastName) {
    setStatus('Please provide your name and email before starting payment.', 'error');
    return;
  }
  setStatus('Creating payment intent…', 'info');
  const response = await fetch('/api/checkout/payment-intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      productId: defaultProductId,
      buyer: { email: buyer.email, firstName: buyer.firstName, lastName: buyer.lastName },
      consents: { marketingOptIn: buyer.marketingOptIn }
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    setStatus(formatApiError(data, 'Unable to create payment intent.'), 'error');
    return;
  }

  clientSecret = data.clientSecret;
  activeOrderId = data.orderId;
  elements = stripe.elements({ clientSecret });
  const paymentElement = elements.create('payment');
  paymentElement.mount(paymentElementContainer);
  confirmPaymentButton.disabled = false;
  setStatus('Payment Element ready. Enter details to confirm.', 'success');
}

async function confirmPayment() {
  if (!elements || !clientSecret) {
    setStatus('Please load the Payment Element first.', 'error');
    return;
  }
  setStatus('Confirming payment…', 'info');
  const { error } = await stripe.confirmPayment({
    elements,
    confirmParams: {
      return_url: `${window.location.origin}/success.html?orderId=${activeOrderId || ''}`
    }
  });
  if (error) {
    setStatus(error.message || 'Payment confirmation failed.', 'error');
  }
}

initPaymentButton.addEventListener('click', createPaymentIntent);
confirmPaymentButton.addEventListener('click', confirmPayment);

loadConfig()
  .then(() => createPaymentIntent())
  .catch((error) => {
    console.error(error);
    setStatus(error.message || 'Unable to initialize Stripe.', 'error');
  });
