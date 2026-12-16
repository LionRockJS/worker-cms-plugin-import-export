(() => {
  'use strict';

  const form = document.querySelector('form[data-contact-import-auto]');
  const submit = form?.querySelector('button[type="submit"]');
  const pause = form?.querySelector('[data-import-pause]');
  const id = form?.querySelector('[name="import_id"]')?.value;
  if (!id || !submit || submit.disabled || !pause || form.dataset.bound) return;
  form.dataset.bound = 'true';

  // A navigation may already be in flight when Pause is pressed. Carry
  // that choice into the next progress page, scoped to this tab and import.
  const key = 'import-export:pause:' + id;
  let stopped = false;
  try {
    if (sessionStorage.getItem(key)) {
      sessionStorage.removeItem(key);
      return;
    }
  } catch {
    return; // Keep manual continuation when pause cannot be persisted.
  }

  pause.hidden = false;
  pause.addEventListener('click', () => {
    stopped = true;
    pause.hidden = true;
    sessionStorage.setItem(key, '1');
  });
  form.addEventListener('submit', () => {
    stopped = true;
    sessionStorage.removeItem(key);
  });
  form.querySelector('[data-stop-continue]')?.addEventListener('click', () => { stopped = true; });
  window.addEventListener('pagehide', () => { stopped = true; }, { once: true });

  // Yield to the browser without waiting for a visible tab or a countdown.
  setTimeout(() => {
    if (!stopped && form.isConnected && !submit.disabled) form.requestSubmit(submit);
  }, 0);
})();
