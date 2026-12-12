import { mountMapWindow } from './map-window.js';

(() => {
  const root = document.querySelector('.renter');
  if (!root) return;
  const mapForm = root.querySelector('[data-map-form]');
  if (mapForm) mountMapWindow(mapForm);
  const forms = root.querySelectorAll('[data-testid="renter-search-form"]');
  forms.forEach(form => {
    const city = form.querySelector('[data-city-select]');
    const district = form.querySelector('[data-district-select]');
    const initialCity = city?.value;
    const initialDistrict = district?.value;
    const destination = form.getAttribute('action') === '/map' ? '/map' : '/search';
    let regions = [];
    try { regions = JSON.parse(form.dataset.regions || '[]'); } catch { /* Keep the server-rendered fields. */ }
    city?.addEventListener('change', () => {
      district.replaceChildren(new Option('全部行政區', ''));
      for (const item of regions.find(item => item.code === city.value)?.districts || []) district.add(new Option(item.name, item.code));
      district.disabled = !city.value;
    });
    form.addEventListener('submit', event => {
      const min = form.elements.namedItem('rentMin');
      const max = form.elements.namedItem('rentMax');
      const message = form.querySelector('[data-search-validation]');
      const keyword = form.elements.namedItem('q');
      const length = keyword && globalThis.Intl?.Segmenter ? [...new Intl.Segmenter('zh-TW', { granularity: 'grapheme' }).segment(keyword.value.trim())].length : Array.from(keyword?.value.trim() || '').length;
      if ((min?.value && max?.value && Number(min.value) > Number(max.value)) || length > 80) {
        event.preventDefault();
        message.hidden = false;
        message.textContent = length > 80 ? '關鍵字最多80個可見字元。' : '最高月租需大於或等於最低月租，請調整後再搜尋。';
        const invalid = length > 80 ? keyword : max;
        invalid?.setAttribute('aria-invalid', 'true');
        invalid?.focus();
        return;
      }
      event.preventDefault();
      const params = new URLSearchParams();
      for (const [name, rawValue] of new FormData(form)) {
        const value = String(rawValue).trim();
        if (value) params.append(name, value);
      }
      if (destination === '/map' && (city?.value !== initialCity || district?.value !== initialDistrict)) {
        params.delete('bbox');
      }
      window.location.assign(`${destination}${params.size ? `?${params}` : ''}`);
    });
    form.addEventListener('input', event => { event.target.removeAttribute('aria-invalid'); });
  });

  root.addEventListener('error', event => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement) || !image.hasAttribute('data-public-image')) return;
    const fallback = document.createElement('span');
    fallback.className = 'r-image-placeholder';
    fallback.textContent = '照片暫時無法讀取';
    image.replaceWith(fallback);
  }, true);

  let lastDialogTrigger = null;
  function showDialog(dialog, trigger) {
    lastDialogTrigger = trigger;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }
  root.querySelectorAll('dialog').forEach(dialog => {
    dialog.querySelectorAll('[data-dialog-close]').forEach(button => button.addEventListener('click', () => {
      if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open');
    }));
    dialog.addEventListener('close', () => { lastDialogTrigger?.focus(); });
    dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); } });
  });
  const photoButtons = [...root.querySelectorAll('[data-photo-index]')];
  const photos = [...root.querySelectorAll('[data-photo-src]')].map(({ dataset }) => ({ src: dataset.photoSrc, label: dataset.photoLabel }));
  const gallery = root.querySelector('#r-photo-dialog');
  let photoIndex = 0;
  function setPhoto(index) {
    if (!gallery || !photos.length) return;
    photoIndex = (index + photos.length) % photos.length;
    const current = photos[photoIndex];
    const image = gallery.querySelector('[data-photo-large]');
    image.hidden = false;
    gallery.querySelector('[data-photo-error]').hidden = true;
    image.alt = current.label;
    image.src = current.src;
    gallery.querySelector('[data-photo-caption]').textContent = current.label;
    gallery.querySelector('[data-photo-position]').textContent = `${photoIndex + 1}／${photos.length}`;
    gallery.querySelectorAll('[data-photo-prev],[data-photo-next]').forEach(button => { button.disabled = photos.length < 2; });
  }
  photoButtons.forEach((button, index) => button.addEventListener('click', () => { setPhoto(index); showDialog(gallery, button); }));
  gallery?.querySelector('[data-photo-prev]').addEventListener('click', () => setPhoto(photoIndex - 1));
  gallery?.querySelector('[data-photo-next]').addEventListener('click', () => setPhoto(photoIndex + 1));
  gallery?.addEventListener('keydown', event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); setPhoto(photoIndex + (event.key === 'ArrowRight' ? 1 : -1)); } });
  gallery?.querySelector('[data-photo-large]').addEventListener('error', event => { event.target.hidden = true; gallery.querySelector('[data-photo-error]').hidden = false; });

  const contactDialog = root.querySelector('#r-contact-dialog');
  let contactContext = null;
  let requestController = null;
  const contactStatus = () => contactDialog.querySelector('[data-contact-status]');
  const confirmButton = () => contactDialog.querySelector('[data-contact-confirm]');
  function safePhone(value) {
    if (typeof value !== 'string') return null;
    const phone = value.replace(/[ ()-]/g, '');
    return /^\+?[0-9]{7,15}$/.test(phone) ? `tel:${phone}` : null;
  }
  function safeLine(value) {
    if (typeof value !== 'string') return null;
    if (/^[A-Za-z0-9._-]{4,20}$/.test(value)) return { copy: value };
    try {
      const url = new URL(value);
      const validPath = (url.hostname === 'line.me' && /^\/(?:ti\/p\/[A-Za-z0-9_@~.-]+|R\/ti\/p\/[@A-Za-z0-9_.-]+)$/.test(url.pathname)) || (url.hostname === 'lin.ee' && /^\/[A-Za-z0-9]+$/.test(url.pathname));
      return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash && validPath ? { href: url.href } : null;
    } catch { return null; }
  }
  async function currentListing(publicId) {
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(`/api/v1/listings/${encodeURIComponent(publicId)}`, { signal: controller.signal, credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error?.message || '目前無法確認聯絡資料'), { status: response.status, code: data.error?.code });
      if (!data.data?.listing || data.data.listing.publicId !== publicId) throw new Error('目前無法確認聯絡資料');
      return data.data.listing;
    } finally { clearTimeout(timeout); if (requestController === controller) requestController = null; }
  }
  function unavailableContact(error) {
    contactDialog.querySelector('[data-contact-details]').hidden = true;
    confirmButton().hidden = true;
    const unavailable = error?.status === 404;
    contactStatus().textContent = unavailable ? '這筆房源目前無法查看，已停止提供舊聯絡資料。請回到找房。' : '目前無法確認最新的聯絡資料，請稍後重試。這不代表電話已失效。';
    contactDialog.querySelector('[data-contact-reload]').hidden = unavailable;
    contactContext = null;
  }
  root.querySelectorAll('[data-contact-open]').forEach(button => button.addEventListener('click', async () => {
    contactContext = null;
    contactDialog.querySelector('[data-contact-details]').hidden = true;
    contactDialog.querySelector('[data-contact-reload]').hidden = true;
    confirmButton().hidden = true;
    contactStatus().textContent = '正在確認目前公開資料…';
    showDialog(contactDialog, button);
    try {
      const listing = await currentListing(button.dataset.publicId);
      if (!contactDialog.open) return;
      if (listing.revision !== Number(button.dataset.revision)) {
        contactStatus().textContent = '房源資訊或聯絡對象已更新，請先重新查看目前內容，再決定是否聯絡。';
        contactDialog.querySelector('[data-contact-reload]').hidden = false;
        return;
      }
      const channel = button.dataset.contactOpen;
      const value = channel === 'phone' ? listing.contactPhone : listing.contactLine;
      const target = channel === 'phone' ? safePhone(value) : safeLine(value);
      if (!target) { contactStatus().textContent = '這個聯絡管道目前無法提供。請重新查看房源，確認其他可用方式。'; contactDialog.querySelector('[data-contact-reload]').hidden = false; return; }
      contactContext = { listing, channel, value, target };
      contactStatus().textContent = '你即將聯絡這筆刊登目前公開的對象。';
      contactDialog.querySelector('[data-contact-name]').textContent = listing.contactName;
      contactDialog.querySelector('[data-contact-value]').textContent = channel === 'phone' ? value : target.copy ? `LINE ID：${value}` : '已公開的 LINE 聯絡連結';
      contactDialog.querySelector('[data-contact-details]').hidden = false;
      confirmButton().textContent = channel === 'phone' ? '確認並開啟電話' : target.copy ? '複製 LINE ID' : '確認並開啟 LINE';
      confirmButton().disabled = false;
      confirmButton().hidden = false;
    } catch (error) { if (contactDialog.open) unavailableContact(error); }
  }));
  contactDialog?.querySelector('[data-contact-confirm]').addEventListener('click', async () => {
    if (!contactContext) return;
    const pending = contactContext;
    confirmButton().disabled = true;
    contactStatus().textContent = '正在再次確認聯絡對象…';
    try {
      const listing = await currentListing(pending.listing.publicId);
      if (!contactDialog.open) return;
      const value = pending.channel === 'phone' ? listing.contactPhone : listing.contactLine;
      if (listing.revision !== pending.listing.revision || listing.contactName !== pending.listing.contactName || value !== pending.value) {
        contactStatus().textContent = '聯絡資料剛剛變更了，請重新查看房源並確認對象。';
        contactDialog.querySelector('[data-contact-details]').hidden = true;
        confirmButton().hidden = true;
        contactDialog.querySelector('[data-contact-reload]').hidden = false;
        contactContext = null;
        return;
      }
      if (pending.target.copy) {
        try { await navigator.clipboard.writeText(pending.target.copy); contactStatus().textContent = '已複製 LINE ID。你可以到 LINE 確認並聯絡。'; }
        catch { contactStatus().textContent = '無法自動複製，請手動選取上方 LINE ID。'; }
        confirmButton().disabled = false;
      } else {
        contactStatus().textContent = '即將開啟你確認的聯絡管道。';
        window.location.assign(typeof pending.target === 'string' ? pending.target : pending.target.href);
        confirmButton().disabled = false;
      }
    } catch (error) { if (contactDialog.open) unavailableContact(error); }
  });
  contactDialog?.addEventListener('close', () => { requestController?.abort(); contactContext = null; });
})();
