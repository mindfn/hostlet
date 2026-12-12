/* This page loads without any private console data. Never report or store the fragment. */
'use strict';
{
  const form = document.querySelector('#pair'), input = form.querySelector('#code');
  const error = form.querySelector('#error'), button = form.querySelector('button[type=submit]');
  const key = form.querySelector('#key');
  key.required = form.dataset.key === 'true';
  form.querySelector('#extra').hidden = !key.required;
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
  const install = form.querySelector('#install'), redeem = form.querySelector('#redeem');
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && !standalone) {
    install.hidden = false;
    redeem.hidden = true;
    input.disabled = key.disabled = true;
    if (input.value) {
      const preview = form.querySelector('#preview'), copy = form.querySelector('#copy');
      preview.value = input.value;
      form.querySelector('#transfer').hidden = false;
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(preview.value);
          copy.textContent = zh ? copy.dataset.copiedZh : copy.dataset.copiedEn;
        } catch { preview.focus(); preview.select(); }
      };
    }
    form.querySelector('#browser').onclick = () => {
      install.hidden = true;
      redeem.hidden = false;
      input.disabled = key.disabled = false;
    };
  }
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (redeem.hidden || button.disabled) return;
    button.disabled = true;
    error.textContent = '';
    try {
      const res = await fetch('/api/pair', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: input.value.trim().toUpperCase(), key: key.value }),
      });
      if (res.ok) {
        input.value = '';
        key.value = '';
        location.replace('/');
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
