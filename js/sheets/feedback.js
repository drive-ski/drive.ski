/**
 * drive.ski - Lazy-loaded Feedback Sheet Controller
 *
 * Wired on first open of `#ds-feedback-pop`. Sends human feedback straight to
 * `POST /_feedback` with anonymous current view state (zero PII) and optional
 * reply email. Keeps `:user-invalid` and ARIA states synchronized.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BOUND_SHEETS = new WeakSet();

export function buildFeedbackRequestPayload({ message, contactEmail = '', website = '', context = {} } = {}) {
  const payload = {
    message: String(message || '').trim(),
    website: String(website || ''),
  };
  const email = String(contactEmail || '').trim();
  if (email) payload.contact_email = email;
  if (context && typeof context === 'object') {
    const cleanCtx = {};
    for (const key of [
      'region',
      'resort',
      'direction',
      'date',
      'origin_geohash',
      'verdict',
      'feed_generated_at',
      'page_path',
    ]) {
      if (typeof context[key] === 'string' && context[key].trim()) {
        cleanCtx[key] = context[key].trim();
      }
    }
    if (Object.keys(cleanCtx).length > 0) payload.context = cleanCtx;
  }
  return payload;
}

function linkError(el, shown) {
  const errId = el?.dataset?.error;
  if (!errId) return;
  const ids = (el.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== errId);
  if (shown) ids.push(errId);
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');
}

function validateField(el, { forceShow = false } = {}) {
  if (!el) return true;
  const val = String(el.value || '').trim();
  let ok = true;
  if (el.id === 'ds-fb-msg') {
    ok = val.length > 0 && val.length <= 2000;
  } else if (el.id === 'ds-fb-email') {
    ok = val.length === 0 || (val.length <= 254 && EMAIL_RE.test(val));
  }
  const showInvalid = !ok && (forceShow || el.dataset.touched === '1');
  el.classList.toggle('ds-fb-invalid', showInvalid);
  el.setAttribute('aria-invalid', showInvalid ? 'true' : 'false');
  linkError(el, showInvalid);
  return ok;
}

export function initFeedbackSheet({
  doc = typeof document !== 'undefined' ? document : null,
  getContext = () => ({}),
  onSubmitted = () => {},
  fetchImpl = typeof fetch === 'function' ? fetch : null,
} = {}) {
  const pop = doc?.getElementById('ds-feedback-pop');
  const form = doc?.getElementById('ds-feedback-form');
  if (!pop || !form || BOUND_SHEETS.has(form)) return;
  BOUND_SHEETS.add(form);

  const msgEl = doc.getElementById('ds-fb-msg');
  const emailEl = doc.getElementById('ds-fb-email');
  const trapEl = doc.getElementById('ds-fb-website');
  const submitBtn = doc.getElementById('ds-fb-submit');
  const statusEl = doc.getElementById('ds-fb-status');
  const triggerBtn = doc.getElementById('ds-feedback-btn');
  const closeBtn = pop.querySelector('.ds-sheet__close');

  const setStatus = (text, kind = '') => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.className = kind ? `ds-fb-status ds-fb-status--${kind}` : 'ds-fb-status';
  };

  for (const field of [msgEl, emailEl]) {
    if (!field) continue;
    field.addEventListener('blur', () => {
      field.dataset.touched = '1';
      validateField(field);
    });
    field.addEventListener('input', () => {
      if (field.dataset.touched === '1') validateField(field);
      if (statusEl?.textContent) setStatus('');
    });
  }

  closeBtn?.addEventListener('click', () => {
    setTimeout(() => triggerBtn?.focus?.(), 0);
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (msgEl) msgEl.dataset.touched = '1';
    if (emailEl) emailEl.dataset.touched = '1';
    const msgOk = validateField(msgEl, { forceShow: true });
    const emailOk = validateField(emailEl, { forceShow: true });
    if (!msgOk) {
      msgEl?.focus?.();
      return;
    }
    if (!emailOk) {
      emailEl?.focus?.();
      return;
    }
    if (!fetchImpl) return;

    if (submitBtn) submitBtn.disabled = true;
    setStatus('Sending...');
    try {
      const payload = buildFeedbackRequestPayload({
        message: msgEl?.value || '',
        contactEmail: emailEl?.value || '',
        website: trapEl?.value || '',
        context: getContext() || {},
      });
      const res = await fetchImpl('/_feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        const errText =
          res.status === 429
            ? 'Too many notes right now. Please try again later.'
            : data?.error || 'Could not send right now. You can also email dan@drive.ski.';
        setStatus(errText, 'err');
        return;
      }
      form.reset();
      for (const field of [msgEl, emailEl]) {
        if (!field) continue;
        delete field.dataset.touched;
        field.classList.remove('ds-fb-invalid');
        field.setAttribute('aria-invalid', 'false');
        linkError(field, false);
      }
      setStatus(data?.status === 'already_recorded' ? 'Already received. Thanks!' : 'Sent to Dan. Thanks!', 'ok');
      onSubmitted(data);
    } catch {
      setStatus('Network error. Please try again or email dan@drive.ski.', 'err');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}
