const rentalLabels = { ENTIRE_HOME: '整戶', ENTIRE_BUILDING: '整棟', INDEPENDENT_SUITE: '獨立套房', SHARED_SUITE: '分租套房', ROOM: '雅房' };
const buildingLabels = { APARTMENT: '公寓', ELEVATOR_BUILDING: '電梯大樓', MID_RISE: '華廈', TOWNHOUSE: '透天', OTHER_RESIDENTIAL: '其他住宅' };
const utilityLabels = { WATER: '水費', ELECTRICITY: '電費', GAS: '瓦斯費', INTERNET: '網路費' };
const sorts = { NEWEST: '最新首次刊登', RENT_ASC: '月租低到高', RENT_DESC: '月租高到低' };
export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = value => typeof value === 'number' && Number.isFinite(value) ? `NT$${new Intl.NumberFormat('zh-TW').format(value)}` : '待確認';
const icon = (name, size = 20) => {
  const paths = { search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0', arrow: 'M5 12h14m-6-6 6 6-6 6', pin: 'M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0zM14 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0', map: 'M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15', image: 'M3 4h18v16H3zM3 16l6-6 4 4 3-3 5 5M16 8h.01', phone: 'M7 3h3l1 5-2 2a12 12 0 0 0 5 5l2-2 5 1v3c0 2-1 3-3 3C10 20 4 14 4 6c0-2 1-3 3-3z', close: 'M6 6l12 12M18 6 6 18', info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 11v6m0-10h.01', filter: 'M4 6h16M4 12h16M4 18h16M8 3v6m8 0v6m-6 0v6', chevron: 'M9 6l6 6-6 6' };
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name] || paths.info}"/></svg>`;
};
const urlForSearch = params => {
  const query = new URLSearchParams(params);
  query.delete('cursor');
  query.delete('bbox');
  return `/search${query.size ? `?${query}` : ''}`;
};
const mapFilters = ['cityCode', 'districtCode', 'q', 'rentMin', 'rentMax', 'rentalType', 'buildingType', 'sort'];
const mapFilterParams = params => new URLSearchParams([...params].filter(([key, value]) => mapFilters.includes(key) && value));
const mapAreaId = id => `r-map-area-${id}`;
function mapUrl(params, mapBounds, areaId) {
  const filters = mapFilterParams(params);
  if (mapBounds) filters.set('bbox', mapBounds);
  const fragment = areaId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(areaId) ? `#${mapAreaId(areaId)}` : '';
  return `/map${filters.size ? `?${filters}` : ''}${fragment}`;
}
function listingPath(publicId, params = new URLSearchParams(), mapView) {
  const search = mapFilterParams(params);
  if (mapView) {
    search.set('bbox', mapView.bounds);
    search.set('area', mapView.areaId);
  }
  const base = `/listings/${encodeURIComponent(publicId)}`;
  return search.size ? `${base}?${escapeHtml(search.toString())}` : base;
}
function regionName(listing, regions) {
  const city = regions.find(item => item.code === listing.cityCode);
  const district = city?.districts?.find(item => item.code === listing.districtCode);
  return city ? `${city.name}${district ? ` ${district.name}` : ''}` : '地區資料待確認';
}
function imagePath(listing, image, variant = 'thumbnail') {
  const path = image?.[`${variant}Path`];
  const prefix = `/api/v1/listings/${listing.publicId}/images/`;
  return typeof path === 'string' && path.startsWith(prefix) && /^\/api\/v1\/listings\/[0-9a-f-]+\/images\/[0-9a-f-]+\/(display|thumbnail)$/i.test(path) ? path : null;
}
function usageText(summary) {
  if (!summary) return '用量費用待確認';
  const labels = [...new Set((summary.usageCharges || []).map(value => utilityLabels[String(value).split('.').at(-1)] || '其他用量費'))];
  return labels.length ? `${labels.join('、')}另計` : '用量計費依本筆公開說明確認';
}
function searchForm(params, regions, { home = false, mapBounds } = {}) {
  const inMap = mapBounds !== undefined;
  const destination = inMap ? '/map' : '/search';
  const selectedCity = params.get('cityCode') || '';
  const city = regions.find(item => item.code === selectedCity);
  const selectOptions = (items, current, empty) => `<option value="">${escapeHtml(empty)}</option>${items.map(item => `<option value="${escapeHtml(item.code)}"${current === item.code ? ' selected' : ''}>${escapeHtml(item.name)}</option>`).join('')}`;
  const choices = (name, labels) => Object.entries(labels).map(([value, label]) => `<label class="r-choice"><input type="checkbox" name="${name}" value="${value}"${params.getAll(name).includes(value) ? ' checked' : ''}><span>${label}</span></label>`).join('');
  const serializedRegions = regions.map(({ code, districts }) => ({ code, districts: districts || [] }));
  return `<form class="r-search-form${home ? ' r-search-form-home' : ''}" action="${destination}" method="get" data-testid="renter-search-form" data-regions="${escapeHtml(JSON.stringify(serializedRegions))}">
    ${mapBounds ? `<input type="hidden" name="bbox" value="${escapeHtml(mapBounds)}">` : ''}
    ${inMap && params.get('sort') ? `<input type="hidden" name="sort" value="${escapeHtml(params.get('sort'))}">` : ''}
    <div class="r-search-main"><label class="r-field"><span>想住的縣市</span><select name="cityCode" data-city-select>${selectOptions(regions, selectedCity, '全台公開房源')}</select></label>
    <label class="r-field"><span>行政區</span><select name="districtCode" data-district-select${!selectedCity ? ' disabled' : ''}>${selectOptions(city?.districts || [], params.get('districtCode') || '', '全部行政區')}</select></label>
    <label class="r-field r-keyword"><span>關鍵字</span><input name="q" type="search" value="${escapeHtml(params.get('q') || '')}" maxlength="160" placeholder="房源標題或說明" autocomplete="off"></label>
    <button class="r-button r-search-submit" type="submit">${icon('search')}${inMap ? '搜尋地圖' : '搜尋租屋'}</button></div>
    <details class="r-filter-details"${!home && (params.has('rentMin') || params.has('rentMax') || params.has('rentalType') || params.has('buildingType')) ? ' open' : ''}><summary>${icon('filter', 18)}月租、型態${inMap ? '' : '與排序'}<span class="r-filter-summary-value">按純月租篩選</span></summary>
    <div class="r-filter-content"><fieldset class="r-rent-fields"><legend>純月租預算</legend><label class="r-field"><span>最低月租（元）</span><input name="rentMin" inputmode="numeric" type="number" min="1" max="10000000" step="1" value="${escapeHtml(params.get('rentMin') || '')}" placeholder="不限"></label><label class="r-field"><span>最高月租（元）</span><input name="rentMax" inputmode="numeric" type="number" min="1" max="10000000" step="1" value="${escapeHtml(params.get('rentMax') || '')}" placeholder="不限"></label></fieldset>
    <fieldset><legend>出租型態</legend><div class="r-choices">${choices('rentalType', rentalLabels)}</div></fieldset><fieldset><legend>建物類型</legend><div class="r-choices">${choices('buildingType', buildingLabels)}</div></fieldset>
    ${inMap ? '' : `<label class="r-field r-sort-field"><span>排列方式</span><select name="sort">${Object.entries(sorts).map(([value, label]) => `<option value="${value}"${(params.get('sort') || 'NEWEST') === value ? ' selected' : ''}>${label}</option>`).join('')}</select></label>`}
    <div class="r-filter-actions"><a class="r-text-link" href="${destination}">清除全部條件</a><button class="r-button r-button-secondary" type="submit">套用條件</button></div></div></details>
    <p class="r-form-error" data-search-validation role="alert" hidden></p></form>`;
}
function listingCard(listing, regions, params) {
  const cover = listing.images?.find(item => item.isCover) || listing.images?.[0];
  const image = imagePath(listing, cover);
  const fixed = listing.feeSummary?.fixedMonthlyTotal;
  return `<article class="r-listing-card"><a class="r-card-link" href="${listingPath(listing.publicId, params)}"><div class="r-card-photo">${image ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(listing.title)}的房源照片" loading="lazy" decoding="async" data-public-image>` : `<div class="r-image-placeholder">${icon('image', 36)}<span>尚無可顯示照片</span></div>`}<span class="r-card-type">${escapeHtml(rentalLabels[listing.rentalType] || '住宅出租')}</span></div><div class="r-card-content"><p class="r-card-region">${icon('pin', 15)}${escapeHtml(regionName(listing, regions))}</p><h2>${escapeHtml(listing.title)}</h2><p class="r-card-building">${escapeHtml(buildingLabels[listing.buildingType] || '住宅建物')}</p><p class="r-card-rent"><strong>${money(listing.rent)}</strong><span>／月租</span></p><div class="r-card-fixed"><span>每月固定必要費用（含租金）</span><strong>${typeof fixed === 'number' ? `${listing.feeSummary.approximate ? '約 ' : ''}${money(fixed)}／月均` : '待確認'}</strong></div><p class="r-card-usage">${escapeHtml(usageText(listing.feeSummary))}</p><span class="r-card-read">查看房源${icon('arrow', 18)}</span></div></a></article>`;
}
function statePanel({ title, message, action = '', type = 'neutral', testId = '' }) {
  return `<section class="r-state r-state-${type}"${testId ? ` data-testid="${testId}"` : ''}><div class="r-state-icon">${icon(type === 'map' ? 'map' : 'info', 32)}</div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p>${action ? `<div class="r-state-actions">${action}</div>` : ''}</section>`;
}
function errorPresentation(error, listing = false) {
  const code = error?.code || 'SERVICE_UNAVAILABLE';
  if (listing && (error?.status === 404 || code === 'NOT_FOUND')) return { title: '這筆房源目前無法查看', message: '房源可能已停止公開。你可以繼續找房；原連結不會改指其他刊登。' };
  if (code === 'INVALID_SEARCH_CURSOR' || code === 'PUBLIC_SEARCH_CHANGED') return { title: '搜尋內容已更新', message: '請重新搜尋以查看目前公開的房源。你的篩選條件仍保留。' };
  if (error?.status === 400 || code === 'VALIDATION_ERROR' || code === 'INVALID_SEARCH_REGION') return { title: '請確認搜尋條件', message: '請確認地區、月租範圍及選項。最高月租不能低於最低月租，已填條件仍保留。' };
  return { title: listing ? '房源暫時無法讀取' : '目前暫時無法搜尋', message: '目前無法確認最新的公開資料，請稍後重試。這不代表沒有房源，篩選條件仍保留。' };
}
function searchResults({ params, searchData, regions, error, home = false }) {
  if (error) return statePanel({ ...errorPresentation(error), testId: 'search-error', type: 'error', action: `<a class="r-button" href="${escapeHtml(urlForSearch(params))}">重新搜尋</a>` });
  if (!searchData) return statePanel({ title: '從喜歡的地方開始', message: '選擇地區與純月租預算，查看目前公開的房源。' });
  if (!searchData.items?.length) {
    const notOpen = searchData.region?.publicationPolicy === 'NOT_OPEN';
    return statePanel({ title: notOpen ? '這個縣市尚未開放刊登' : '沒有符合這些條件的公開房源', message: notOpen ? '目前沒有可提供的公開房源。你可以自行選擇其他地區繼續搜尋。' : '目前條件已保留。可以調整租金、地區或型態，再試一次。', testId: 'search-empty', action: '<a class="r-button r-button-secondary" href="#renter-search">調整條件</a>' });
  }
  const items = home ? searchData.items.slice(0, 3) : searchData.items;
  const next = new URLSearchParams(params);
  if (searchData.nextCursor) next.set('cursor', searchData.nextCursor);
  return `<div class="r-results-heading"><div><p class="r-eyebrow">${home ? '目前公開' : '符合你的搜尋'}</p><h2>${home ? '看看，適合你的住處。' : `本次顯示 ${items.length} 筆房源`}</h2><p>純月租與固定必要費用一起看，預算更清楚。</p></div>${home ? '<a class="r-text-link" href="/search">瀏覽公開房源 →</a>' : `<span class="r-sort-note">${escapeHtml(sorts[params.get('sort')] || sorts.NEWEST)}</span>`}</div><div class="r-results-grid" data-testid="search-results">${items.map(item => listingCard(item, regions, params)).join('')}</div>${!home && searchData.nextCursor ? `<div class="r-pagination">${searchData.page?.continuationReason === 'SCAN_LIMIT' ? '<p>目前搜尋仍有後續資料，繼續查看下一段。</p>' : ''}<a class="r-button r-button-secondary" data-testid="search-next" href="/search?${escapeHtml(next.toString())}">查看下一段${icon('arrow', 18)}</a><p>保留目前篩選條件，查看最新公開內容。</p></div>` : ''}`;
}
function homePage(context) {
  const { params, regions } = context;
  return `<div class="renter r-home">
    <section class="r-hero">
      <div class="r-hero-copy"><p class="r-eyebrow">臺灣租屋搜尋</p><h1>找租屋，<br>先把費用看清楚。</h1>
        <p class="r-hero-intro">從地區與月租開始，比較房況、每月固定必要費用與租屋條件。</p>
        <a class="r-hero-link" href="#renter-search">開始找房${icon('arrow')}</a>
      </div>
      <figure class="r-hero-photo"><img src="/assets/hero-home.webp" width="1400" height="933" alt="" fetchpriority="high">
        <figcaption>居住情境示意</figcaption>
      </figure>
    </section>
    <section id="renter-search" class="r-home-search" aria-label="搜尋租屋">${searchForm(params, regions, { home: true })}</section>
    <section class="r-home-results">${searchResults({ ...context, home: true })}</section>
  </div>`;
}
function searchPage(context) {
  return `<div class="renter r-search-page"><header class="r-page-heading"><div><p class="r-eyebrow">探索租屋</p><h1>找一個，適合日常的地方。</h1><p>依純月租篩選，同時看清每月固定必要費用。</p></div><a class="r-button r-button-secondary" href="${escapeHtml(mapUrl(context.params))}">${icon('map')}地圖找房</a></header><section id="renter-search" aria-label="搜尋條件">${searchForm(context.params, context.regions)}</section><section class="r-results-section" aria-label="搜尋結果">${searchResults(context)}</section></div>`;
}
function feeRows(listing) {
  const summary = listing.feeSummary;
  const row = (label, value, note = '') => `<div class="r-fee-row"><div><dt>${escapeHtml(label)}</dt>${note ? `<p>${escapeHtml(note)}</p>` : ''}</div><dd>${escapeHtml(value)}</dd></div>`;
  if (!summary) return `<dl class="r-fee-table">${row('純月租', `${money(listing.rent)}／月`)}${row('固定必要費用合計', '待確認')}</dl><p class="r-fee-note">目前公開費用資料不足，請向本筆刊登者確認，不能視為免收。</p>`;
  const service = summary.serviceFee;
  const oneTimeFees = (summary.oneTimeFees || []).filter(item => item.index !== service?.index);
  return `<dl class="r-fee-table">${row('純月租', `${money(listing.rent)}／月`, '搜尋與月租排序採此金額')}<div class="r-fee-highlight" data-testid="fee-fixed-total">${row('每月固定必要費用合計', typeof summary.fixedMonthlyTotal === 'number' ? `${summary.approximate ? '約 ' : ''}${money(summary.fixedMonthlyTotal)}／月均` : '待確認', '含租金；不含用量、押金與一次費')}</div>${row('押金', summary.depositAmount === 0 ? '免押金' : money(summary.depositAmount))}${row('一次服務費', service?.mode === 'NONE' ? '免收' : service?.mode === 'HALF_MONTH' ? `${money(service.amount)}・半個月租金` : '待確認', service?.mode === 'HALF_MONTH' ? `${service.paymentTiming}・收款對象：${service.payee}` : '與平台訂閱費分開')}${oneTimeFees.map((item, index) => row(`其他一次性必要費用${oneTimeFees.length > 1 ? ` ${index + 1}` : ''}`, money(item.amount), [item.paymentTiming, item.payee].filter(Boolean).join('・'))).join('')}${(summary.oneTimeUtilities || []).map(item => row(`${utilityLabels[item.kind] || '公用費用'}（一次）`, money(item.amount))).join('')}</dl><p class="r-fee-note">${escapeHtml(usageText(summary))}。固定週期費用以月平均比較，實際支付頻率請與本筆刊登者確認。</p>`;
}
function detailPage({ listing, regions, error, params }) {
  const mapBounds = params.get('bbox');
  const back = mapBounds ? mapUrl(params, mapBounds, params.get('area')) : urlForSearch(params);
  const backLabel = mapBounds ? '回到地圖找房' : '回到找房';
  const mapView = mapBounds ? { bounds: mapBounds, areaId: params.get('area') || '' } : undefined;
  if (!listing || error) return `<div class="renter r-detail-unavailable"><a class="r-text-link" href="${escapeHtml(back)}">← ${backLabel}</a>${statePanel({ ...errorPresentation(error, true), testId: 'listing-unavailable', type: 'error', action: `<a class="r-button" href="${escapeHtml(back)}">繼續找房</a>` })}</div>`;
  const photos = (listing.images || []).map((item, index) => ({ src: imagePath(listing, item, 'display'), thumbnail: imagePath(listing, item), label: `第${index + 1}張房源照片` })).filter(item => item.src);
  const contactAvailable = Boolean(listing.contactPhone || listing.contactLine);
  const channels = [['phone', listing.contactPhone, '查看電話'], ['line', listing.contactLine, '透過 LINE 聯絡']].filter(([, value]) => value);
  const contactButtons = channels.map(([channel, , label]) => `<button class="r-button${channel === 'line' ? ' r-button-secondary' : ''}" type="button" data-testid="contact-open" data-contact-open="${channel}" data-public-id="${escapeHtml(listing.publicId)}" data-revision="${escapeHtml(listing.revision)}">${icon(channel === 'phone' ? 'phone' : 'arrow')}${label}</button>`).join('');
  const photoButton = (photo, index, cls) => `<button type="button" class="r-photo-open ${cls}" data-photo-index="${index}" data-photo-src="${escapeHtml(photo.src)}" data-photo-label="${photo.label}" aria-label="開啟${photo.label}"><img src="${escapeHtml(photo.src)}" alt="${photo.label}"${index ? ' loading="lazy"' : ' fetchpriority="high"'} decoding="async" data-public-image></button>`;
  return `<div class="renter r-detail" data-testid="listing-detail"><a class="r-text-link r-back" href="${escapeHtml(back)}">← ${backLabel}</a><header class="r-detail-heading"><p class="r-eyebrow">${escapeHtml(regionName(listing, regions))}・${escapeHtml(rentalLabels[listing.rentalType] || '住宅出租')}</p><h1>${escapeHtml(listing.title)}</h1></header><section class="r-photo-grid${photos.length < 3 ? ' r-photo-grid-few' : ''}" aria-label="房源照片">${photos.length ? photos.slice(0, 3).map((photo, index) => photoButton(photo, index, index ? 'r-photo-small' : 'r-photo-main')).join('') : '<div class="r-image-placeholder r-photo-empty">' + icon('image', 48) + '<span>尚無可顯示照片</span></div>'}${photos.length ? `<span class="r-photo-count">${icon('image', 16)}${photos.length} 張照片・點選放大</span>` : ''}</section><div class="r-detail-columns"><div class="r-detail-main"><nav class="r-sections-nav" aria-label="房源段落"><a href="#r-listing-about">房屋介紹</a><a href="#r-listing-fees">費用明細</a><a href="#r-listing-contact">聯絡刊登者</a></nav><section id="r-listing-about" class="r-detail-section"><p class="r-eyebrow">關於這個住處</p><h2>空間與日常，慢慢了解。</h2><dl class="r-key-facts"><div><dt>出租型態</dt><dd>${escapeHtml(rentalLabels[listing.rentalType] || listing.rentalType)}</dd></div><div><dt>建物類型</dt><dd>${escapeHtml(buildingLabels[listing.buildingType] || listing.buildingType)}</dd></div><div><dt>公開地區</dt><dd>${escapeHtml(regionName(listing, regions))}</dd></div></dl><div class="r-description">${escapeHtml(listing.description)}</div></section><section id="r-listing-fees" class="r-detail-section"><p class="r-eyebrow">每一筆費用，都說清楚</p><h2>先把租屋預算看明白。</h2>${feeRows(listing)}</section><section class="r-detail-section r-location-info"><div class="r-location-icon">${icon('map', 34)}</div><div><h2>公開位置與附近資訊</h2><p>目前提供縣市與行政區資訊。看屋位置與實際生活條件，請向本筆刊登者確認。</p><a class="r-text-link" href="/map?cityCode=${encodeURIComponent(listing.cityCode)}&districtCode=${encodeURIComponent(listing.districtCode)}">查看地圖服務狀態 →</a></div></section><p class="r-publication-time">${listing.publicationHistory === 'KNOWN' && listing.firstPublishedAt && Number.isFinite(Date.parse(listing.firstPublishedAt)) ? `首次公開：${escapeHtml(new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', dateStyle: 'medium' }).format(new Date(listing.firstPublishedAt)))}` : '首次公開時間待核對'}</p></div><aside class="r-contact-card" id="r-listing-contact" aria-labelledby="r-contact-title"><p class="r-eyebrow">本物件純月租</p><p class="r-detail-rent">${money(listing.rent)}<span>／月</span></p><div class="r-contact-fixed"><p>固定必要費用（含租金）</p><strong>${typeof listing.feeSummary?.fixedMonthlyTotal === 'number' ? `${listing.feeSummary.approximate ? '約 ' : ''}${money(listing.feeSummary.fixedMonthlyTotal)}／月均` : '待確認'}</strong><span>${escapeHtml(usageText(listing.feeSummary))}</span></div><div class="r-person"><span class="r-avatar" aria-hidden="true">${escapeHtml(Array.from(listing.contactName || '刊')[0])}</span><div><h2 id="r-contact-title">${escapeHtml(listing.contactName)}</h2><p>這筆刊登的聯絡人</p></div></div>${contactAvailable ? `<div class="r-contact-actions">${contactButtons}</div><p class="r-contact-note">免費聯絡。開啟前，先確認目前刊登對象。</p>` : '<p class="r-inline-message">目前沒有可提供的聯絡管道。</p>'}</aside></div>${contactAvailable ? `<div class="r-mobile-contact"><span>${money(listing.rent)}<small>／月租</small></span><a class="r-button" href="#r-listing-contact">聯絡刊登者${icon('phone', 16)}</a></div>` : ''}<dialog class="r-dialog r-photo-dialog" data-testid="photo-dialog" id="r-photo-dialog" aria-label="房源相簿"><div class="r-dialog-top"><p data-photo-caption>房源照片</p><button class="r-icon-button" type="button" data-dialog-close aria-label="關閉相簿" autofocus>${icon('close')}</button></div><div class="r-lightbox-image"><img data-photo-large alt=""><p data-photo-error hidden>這張照片暫時無法載入，其餘照片仍可閱讀。</p></div><div class="r-gallery-controls"><button class="r-button r-button-secondary" type="button" data-photo-prev>上一張</button><span data-photo-position></span><button class="r-button r-button-secondary" type="button" data-photo-next>下一張</button></div></dialog><dialog class="r-dialog" data-testid="contact-dialog" id="r-contact-dialog" aria-labelledby="r-contact-dialog-title"><div class="r-dialog-top"><h2 id="r-contact-dialog-title">確認聯絡對象</h2><button class="r-icon-button" type="button" data-dialog-close aria-label="關閉聯絡確認">${icon('close')}</button></div><div class="r-dialog-body"><p data-contact-status role="status" aria-live="polite">正在確認目前公開資料…</p><div data-contact-details hidden><p class="r-dialog-person" data-contact-name></p><p data-contact-value></p></div><p class="r-dialog-note">只使用這筆刊登目前公開的聯絡方式。</p></div><div class="r-dialog-actions"><button class="r-button r-button-secondary" type="button" data-dialog-close>返回房源</button><button class="r-button" type="button" data-contact-confirm hidden>確認並繼續</button><a class="r-button" href="${listingPath(listing.publicId, params, mapView)}" data-contact-reload hidden>重新查看房源</a></div></dialog></div>`;
}
function mapPage({ params, error, mapData, mapBounds, regions }) {
  const filters = mapFilterParams(params);
  const listUrl = escapeHtml(urlForSearch(filters));
  const listLink = `<a class="r-button r-button-secondary" href="${listUrl}">以相同條件看列表</a>`;
  const heading = `<header class="r-page-heading"><div><h1>地圖找房</h1><p>依已核准的公開概略位置找房。</p></div>${listLink}</header>`;
  if (!mapData || error) {
    const recoverable = error?.status === 400;
    const message = recoverable ? {
      title: '請確認地圖的範圍與條件', message: '請重新選擇縣市、月租或其他條件，再搜尋地圖。',
    } : {
      title: '地圖目前暫時無法提供', message: '公開位置資料尚未就緒。你可以保留目前條件，繼續透過列表找房。',
    };
    return `<div class="renter r-map-page">${heading}${statePanel({ ...message, type: 'map', testId: 'map-unavailable' })}${recoverable ? searchForm(params, regions, { mapBounds: null }) : ''}</div>`;
  }
  const retained = [...filters]
    .map(([key, value]) => `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`).join('');
  const markers = mapData.markers.map((area, index) => {
    const id = escapeHtml(mapAreaId(area.areaId));
    const { longitude, latitude, bounds: { west, south, east, north } } = area.position;
    return `<a href="#${id}" class="r-map-marker" data-map-point="${longitude},${latitude}" data-map-area-bounds="${west},${south},${east},${north}" aria-label="概略區域 ${index + 1}，${area.listingCount} 筆房源">${area.listingCount}</a>`;
  }).join('');
  const results = mapData.markers.map((area, index) => {
    const id = escapeHtml(mapAreaId(area.areaId));
    const mapView = { bounds: mapBounds, areaId: area.areaId };
    const regionNames = [...new Set(area.listings.map(item => regionName(item, regions)))];
    const listings = area.listings.map(item => {
      const fixedCost = typeof item.fixedMonthlyTotal === 'number' ? `${item.fixedMonthlyApproximate ? '約 ' : ''}${money(item.fixedMonthlyTotal)}／月均` : '待確認';
      return `<li><a class="r-map-listing" href="${listingPath(item.publicId, params, mapView)}">
        <span>${escapeHtml(regionName(item, regions))}</span><strong>${escapeHtml(item.title)}</strong>
        <span class="r-map-rent">${money(item.rent)}／月租</span><span>每月固定必要費用（含租金） ${fixedCost}</span>
      </a></li>`;
    }).join('');
    return `<section class="r-map-area" id="${id}" tabindex="-1" aria-labelledby="${id}-label">
      <div class="r-map-area-heading"><h3 id="${id}-label">概略區域 ${index + 1} · ${area.listingCount} 筆</h3>
        <a href="#r-map-window" data-map-return="${id}" aria-label="回地圖查看概略區域 ${index + 1}">回地圖</a></div>
      <p>${escapeHtml(regionNames.join('、'))}</p><ul>${listings}</ul>
    </section>`;
  }).join('');
  const narrow = mapData.status === 'NARROW_SEARCH';
  const notOpen = mapData.region?.publicationPolicy === 'NOT_OPEN';
  const coverage = narrow ? '請縮小搜尋範圍，或加入縣市、月租等條件。'
    : notOpen ? '這個縣市尚未開放刊登。'
    : mapData.matchedListingCount ? `本次搜尋顯示 ${mapData.matchedListingCount} 筆房源。` : '本次搜尋沒有可標示的房源。';
  return `<div class="renter r-map-page">${heading}
    <details class="r-map-filters"${narrow || notOpen ? ' open' : ''}><summary>${icon('filter', 18)}調整搜尋條件</summary>
      ${searchForm(params, regions, { mapBounds })}
    </details>
    <div class="r-map-layout">
    <section aria-labelledby="r-map-heading">
      <div class="r-map-heading"><h2 id="r-map-heading">公開概略區域</h2><a href="#r-map-results-title">查看區域房源</a></div>
      <p id="r-map-help">拖曳、使用方向鍵或按鈕調整範圍，再點「搜尋此區域」。實際看屋位置請向刊登者確認。</p>
      <form action="/map" method="get" class="r-map-controls" data-map-form>
        ${retained}<input type="hidden" name="bbox" value="${escapeHtml(mapBounds)}">
        <div id="r-map-window" class="r-map-window" data-map-window tabindex="0" aria-label="移動概略區域" aria-describedby="r-map-help">
          <span class="r-map-north" aria-hidden="true">↑ 北</span>
          <div class="r-map-points" data-map-points><div class="r-map-extent" data-map-extent aria-hidden="true" hidden></div>${markers}</div>
        </div>
        <div class="r-map-buttons" role="group" aria-label="調整公開範圍">
          <button type="button" class="r-button r-button-secondary" data-map-step="west" aria-label="向西移動">←</button>
          <button type="button" class="r-button r-button-secondary" data-map-step="north" aria-label="向北移動">↑</button>
          <button type="button" class="r-button r-button-secondary" data-map-step="south" aria-label="向南移動">↓</button>
          <button type="button" class="r-button r-button-secondary" data-map-step="east" aria-label="向東移動">→</button>
          <button type="button" class="r-button r-button-secondary" data-map-step="closer" aria-label="縮小搜尋範圍">＋</button>
          <button type="button" class="r-button r-button-secondary" data-map-step="farther" aria-label="擴大搜尋範圍">−</button>
        </div>
        <div class="r-map-actions"><button type="submit" class="r-button r-map-submit">搜尋此區域</button>
          <button type="button" class="r-button r-button-secondary" data-map-reset disabled>取消範圍調整</button></div>
        <p data-map-status role="status"></p>
      </form>
      <noscript><p>可使用上方的搜尋條件與下方的公開房源列表。拖曳與縮放需要 JavaScript。</p></noscript>
      ${params.has('bbox') ? `<a class="r-map-full-link" href="${escapeHtml(mapUrl(params))}">回到預設範圍</a>` : ''}
    </section>
    <section class="r-map-results" aria-labelledby="r-map-results-title"><h2 id="r-map-results-title" tabindex="-1">區域房源</h2>
      <p data-map-previous hidden>以下為上次搜尋的房源。</p><p>${coverage}</p>
      ${mapData.containsUnmappedListings ? `<p>部分符合條件的房源尚無公開位置，可在<a href="${listUrl}">搜尋列表</a>一併查看。</p>` : ''}${results}</section>
  </div></div>`;
}

/** Pure SSR fragment: shell owns navigation, staging notice, CSP and asset loading. */
export function renderRenterPage({ route = 'home', url = new URL('http://localhost/'), searchData, listing, error, regions = [], mapData, mapBounds } = {}) {
  const parsedUrl = url instanceof URL ? url : new URL(url, 'http://localhost');
  const context = { params: parsedUrl.searchParams, searchData, listing, error, regions: Array.isArray(regions) ? regions : [], mapData, mapBounds };
  const titles = { home: '臺灣租屋搜尋', search: '搜尋租屋', detail: listing?.title || '房源資訊', map: '地圖找房' };
  const renderers = { home: homePage, search: searchPage, detail: detailPage, map: mapPage };
  return { title: titles[route] || titles.home, body: (renderers[route] || homePage)(context) };
}
