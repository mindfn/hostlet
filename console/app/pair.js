/* This page loads without any private console data. Never report or store the fragment. */
'use strict';
{
  const form = document.querySelector('#pair'), input = form.querySelector('input');
  const error = form.querySelector('#error'), button = form.querySelector('button');
  const zh = navigator.language.startsWith('zh');
  if (!zh) {
    document.documentElement.lang = 'en';
    for (const element of document.querySelectorAll('[data-en]')) element.textContent = element.dataset.en;
  }
  form.querySelector('#destination').textContent = location.origin;
  if (location.hash) {
    const code = location.hash.slice(1);
    history.replaceState(null, '', location.pathname);
    if (/^[a-z2-9]{8}$/i.test(code)) input.value = code;
  }
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    error.textContent = '';
    try {
      const res = await fetch('/api/pair', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: input.value.trim().toUpperCase() }),
      });
      if (res.ok) {
        input.value = '';
        location.replace('/?paired');
        return;
      }
      error.textContent = zh ? error.dataset.invalidZh : error.dataset.invalidEn;
      input.select();
    } catch {
      error.textContent = zh ? error.dataset.offlineZh : error.dataset.offlineEn;
    }
    button.disabled = false;
  });
}
