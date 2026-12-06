export function mountMapWindow(form) {
  const layout = form.closest('.r-map-layout');
  const surface = form.querySelector('[data-map-window]');
  const plot = form.querySelector('[data-map-points]');
  const extent = form.querySelector('[data-map-extent]');
  const input = form.elements.namedItem('bbox');
  const status = form.querySelector('[data-map-status]');
  const reset = form.querySelector('[data-map-reset]');
  const previousResults = layout.querySelector('[data-map-previous]');
  const markers = [...form.querySelectorAll('[data-map-point]')].map(link => ({
    link,
    id: link.hash.slice(1),
    coordinates: link.dataset.mapPoint.split(',').map(Number),
    areaBounds: link.dataset.mapAreaBounds.split(',').map(Number),
  }));
  const originalValue = input.value;
  const original = originalValue.split(',').map(Number);
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  let bounds = original;
  let drag = null;
  let selected = null;

  function paint() {
    const [west, south, east, north] = bounds;
    const x = longitude => (longitude - west) * 100 / (east - west);
    const y = latitude => (north - latitude) * 100 / (north - south);
    for (const { link, coordinates: [longitude, latitude] } of markers) {
      const left = x(longitude), top = y(latitude);
      link.hidden = left < 0 || left > 100 || top < 0 || top > 100;
      if (!link.hidden) {
        link.style.left = `${left}%`;
        link.style.top = `${top}%`;
      }
    }
    extent.hidden = true;
    if (!selected || selected.link.hidden) return;
    const [areaWest, areaSouth, areaEast, areaNorth] = selected.areaBounds;
    const left = clamp(x(areaWest), 0, 100), right = clamp(x(areaEast), 0, 100);
    const top = clamp(y(areaNorth), 0, 100), bottom = clamp(y(areaSouth), 0, 100);
    extent.style.left = `${left}%`;
    extent.style.top = `${top}%`;
    extent.style.width = `${right - left}%`;
    extent.style.height = `${bottom - top}%`;
    extent.hidden = false;
  }

  function selectArea(id) {
    selected = markers.find(marker => marker.id === id) ?? null;
    for (const marker of markers) {
      if (marker === selected) marker.link.setAttribute('aria-current', 'location');
      else marker.link.removeAttribute('aria-current');
    }
    for (const area of layout.querySelectorAll('.r-map-area')) {
      area.toggleAttribute('data-map-selected', area.id === selected?.id);
    }
    paint();
  }

  function setWindow(next) {
    bounds = next;
    const changed = bounds.some((value, index) => value !== original[index]);
    input.value = changed ? bounds.map(value => value.toFixed(7)).join(',') : originalValue;
    form.toggleAttribute('data-map-moved', changed);
    reset.disabled = !changed;
    previousResults.hidden = !changed;
    const message = changed ? '範圍已調整。點「搜尋此區域」更新標記與房源。' : '';
    if (status.textContent !== message) status.textContent = message;
    paint();
  }

  function move(from, x, y, scale = 1) {
    const [west, south, east, north] = from;
    const width = east - west, height = north - south;
    const nextWidth = clamp(width * scale, 0.01, 360);
    const nextHeight = clamp(height * scale, 0.01, 180);
    const left = clamp((west + east - nextWidth) / 2 + width * x, -180, 180 - nextWidth);
    const bottom = clamp((south + north - nextHeight) / 2 + height * y, -90, 90 - nextHeight);
    const next = [left, bottom, left + nextWidth, bottom + nextHeight];
    setWindow(next.map(value => Number(value.toFixed(7))));
  }

  const steps = { west: [-.25, 0], east: [.25, 0], north: [0, .25], south: [0, -.25], closer: [0, 0, .65], farther: [0, 0, 1.5] };
  form.querySelectorAll('[data-map-step]').forEach(button => {
    button.addEventListener('click', () => move(bounds, ...steps[button.dataset.mapStep]));
  });
  reset.addEventListener('click', () => {
    setWindow(original);
    surface.focus({ preventScroll: true });
  });
  for (const { link, id } of markers) {
    link.addEventListener('click', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      selectArea(id);
      requestAnimationFrame(() => {
        if (location.hash === link.hash) document.getElementById(id)?.focus({ preventScroll: true });
      });
    });
  }
  layout.querySelectorAll('[data-map-return]').forEach(link => {
    link.addEventListener('click', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      selectArea(link.dataset.mapReturn);
      surface.scrollIntoView({ block: 'center' });
      if (selected && !selected.link.hidden) selected.link.focus({ preventScroll: true });
      else surface.focus({ preventScroll: true });
    });
  });
  window.addEventListener('hashchange', () => selectArea(location.hash.slice(1)));
  surface.addEventListener('keydown', event => {
    const directions = { ArrowLeft: 'west', ArrowRight: 'east', ArrowUp: 'north', ArrowDown: 'south' };
    if (event.target !== surface || !directions[event.key]) return;
    event.preventDefault();
    move(bounds, ...steps[directions[event.key]]);
  });
  surface.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || event.target.closest('[data-map-point]')) return;
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, bounds };
    surface.setPointerCapture(event.pointerId);
  });
  surface.addEventListener('pointermove', event => {
    if (drag?.pointerId !== event.pointerId) return;
    const dx = drag.x - event.clientX, dy = event.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) < 4 && bounds === drag.bounds) return;
    move(drag.bounds, dx / plot.clientWidth, dy / plot.clientHeight);
  });
  surface.addEventListener('pointercancel', event => {
    if (drag?.pointerId === event.pointerId) setWindow(drag.bounds);
  });
  surface.addEventListener('lostpointercapture', () => { drag = null; });
  selectArea(location.hash.slice(1));
  form.setAttribute('data-map-ready', '');
}
