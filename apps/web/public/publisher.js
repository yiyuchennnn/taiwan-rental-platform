/* Real publisher workflow. Authentication belongs to the same-origin shell;
 * this module never receives or persists an access token. */
const clone = value => structuredClone(value);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const money = value => value == null ? '尚未填寫' : `NT$ ${new Intl.NumberFormat('zh-TW').format(value)}`;
const choices = {
  rentalType: [['ENTIRE_HOME', '整戶'], ['ENTIRE_BUILDING', '整棟'], ['INDEPENDENT_SUITE', '獨立套房'], ['SHARED_SUITE', '分租套房'], ['ROOM', '雅房']],
  buildingType: [['APARTMENT', '公寓'], ['ELEVATOR_BUILDING', '電梯大樓'], ['MID_RISE', '華廈'], ['TOWNHOUSE', '透天'], ['OTHER_RESIDENTIAL', '其他住宅']],
  areaSource: [['INTERIOR', '室內實際使用'], ['REGISTERED', '登記面積'], ['ESTIMATED', '刊登者估計']],
  floorMode: [['SINGLE', '單一樓層'], ['MULTIPLE', '多個實際樓層'], ['ENTIRE_BUILDING', '整棟']],
  status3: [['YES', '有'], ['NO', '無'], ['UNKNOWN', '尚未確認']],
  permission: [['ALLOWED', '可以'], ['NOT_ALLOWED', '不可以'], ['DISCUSS', '可討論']],
  useStatus: [['PRIVATE', '獨立使用'], ['SHARED', '共用'], ['NONE', '無'], ['UNKNOWN', '尚未確認']],
  frequency: [['MONTHLY', '每月'], ['QUARTERLY', '每季'], ['YEARLY', '每年'], ['ONCE', '一次性']],
  utility: [['INCLUDED', '含在租金'], ['BY_BILL', '依帳單'], ['METERED', '按量計費'], ['FIXED', '固定另收'], ['NOT_PROVIDED', '不提供']],
  fee: [['NONE', '不收費'], ['INCLUDED', '含在租金'], ['FIXED', '固定另收'], ['USAGE', '依使用另計']],
};
const equipment = [['BED', '床'], ['WARDROBE', '衣櫃'], ['DESK_CHAIR', '桌椅'], ['SOFA', '沙發'], ['REFRIGERATOR', '冰箱'], ['AIR_CONDITIONER', '冷氣'], ['WASHING_MACHINE', '洗衣機'], ['WATER_HEATER', '熱水器'], ['TELEVISION', '電視']];
const utilities = [['WATER', '水費'], ['ELECTRICITY', '電費'], ['GAS', '瓦斯'], ['INTERNET', '網路']];
const steps = ['基本與地址', '租金與費用', '條件與設備', '照片與聯絡', '檢查與發布'];
const statuses = { DRAFT: '草稿', PUBLISHED: '公開中', ARCHIVED: '已封存', TRASHED: '回收區' };
const fields = ['title', 'description', 'rentalType', 'buildingType', 'buildingDescription', 'areaPings', 'areaSource', 'bedrooms', 'livingRooms', 'bathrooms', 'balconies', 'totalFloors', 'floorMode', 'floorFrom', 'floorTo', 'floors', 'rent', 'deposit', 'depositMode', 'depositMonths', 'elevatorStatus', 'petPolicy', 'petConditions', 'cookingPolicy', 'laundryStatus', 'dryingStatus', 'garbageStatus', 'garbageDisposalDescription', 'subsidyPolicy', 'minimumLeaseMonths', 'occupancyMode', 'availableFrom', 'carParkingStatus', 'motorcycleParkingStatus', 'carParkingType', 'motorcycleParkingType', 'carParkingRequired', 'motorcycleParkingRequired', 'contactName', 'contactPhone', 'contactExtension', 'contactEmail', 'contactLine', 'publisherType', 'companyName', 'authorizationDescription', 'sharedSpaces', 'sharedSpaceDescription', 'additionalConditions', 'address', 'utilityCharges', 'equipmentItems', 'feeItems', 'serviceFeeDescription'];
const fieldLabels = { title: '房源標題', description: '房源介紹', rentalType: '出租型態', buildingType: '建物型態', buildingDescription: '其他住宅說明', areaPings: '面積', areaSource: '面積來源', bedrooms: '房', livingRooms: '廳', bathrooms: '衛浴', balconies: '陽台', totalFloors: '總樓層', floorMode: '出租樓層方式', floorFrom: '所在樓層', floors: '實際出租樓層', rent: '月租金', deposit: '固定押金', depositMode: '押金方式', depositMonths: '押金月數', elevatorStatus: '電梯', petPolicy: '寵物', petConditions: '寵物條件', cookingPolicy: '開伙', laundryStatus: '洗衣', dryingStatus: '曬衣', garbageStatus: '垃圾處理', subsidyPolicy: '租屋補助', minimumLeaseMonths: '最短租期', occupancyMode: '入住時間', availableFrom: '可入住日期', carParkingStatus: '汽車位', motorcycleParkingStatus: '機車位', contactName: '聯絡人', contactPhone: '電話', contactLine: 'LINE', publisherType: '刊登身分', companyName: '公司名稱', authorizationDescription: '授權說明', sharedSpaces: '共用空間', address: '私人地址', utilityCharges: '水電瓦斯網路', equipmentItems: '設備', feeItems: '費用明細', serviceFeeDescription: '歷史服務費說明', media: '房源照片', contact: '聯絡方式', moderationStatus: '平台限制' };
function stepFor(path) {
  if (/^(equipment|elevator|pet|cooking|laundry|drying|garbage|subsidy|minimum|occupancy|available|carParking|motorcycleParking|fee:(?:CAR|MOTORCYCLE)_PARKING:|shared|additional)/.test(path)) return 2;
  if (/^(rent|deposit|feeItems|fee:|utility|service)/.test(path)) return 1;
  if (/^(media|contact|publisherType|companyName|authorization)/.test(path)) return 3;
  return 0;
}
const labelFor = path => fieldLabels[path] ?? fieldLabels[String(path).split('.')[0]] ?? '房源資料';
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export function buildDraftPatch(base, work) {
  return Object.fromEntries(fields.filter(field => Object.hasOwn(work, field) && !same(base[field], work[field])).map(field => [field, clone(work[field])]));
}
export function visibleCharacters(value) {
  return Array.from(new Intl.Segmenter('zh-TW', { granularity: 'grapheme' }).segment(value ?? '')).length;
}
export function parseFloors(value) {
  if (!value.trim()) return [];
  const parts = value.split(/[,，、\s]+/u).filter(Boolean);
  if (parts.some(part => !/^-?\d+$/u.test(part))) throw new Error('請以逗號分隔實際樓層，例如 2, 3；地下樓用負數。');
  const floors = parts.map(Number);
  if (floors.some(floor => !Number.isInteger(floor) || floor === 0 || floor < -20 || floor > 200) || new Set(floors).size !== floors.length)
    throw new Error('樓層需介於地下20樓至200樓、不能使用0樓或重複樓層。');
  return floors;
}
export function capacityDisplay(capacity) {
  if (!capacity || !/^\d+$/.test(capacity.limitBytes ?? '') || !/^\d+$/.test(capacity.usedBytes ?? '')) return null;
  const limit = BigInt(capacity.limitBytes), used = BigInt(capacity.usedBytes);
  return { percent: limit === 0n ? (used === 0n ? 0 : 100) : Number((used * 100n / limit) > 100n ? 100n : used * 100n / limit),
    used: capacity.usedBytes, limit: capacity.limitBytes, over: used > limit };
}
function errorFacts(error) {
  const detail = error?.error ?? error?.body?.error ?? error?.data?.error ?? error;
  const code = detail?.code ?? error?.code ?? 'NETWORK_UNKNOWN';
  const messages = {
    ENTITLEMENTS_UNAVAILABLE: '目前會員資格尚待核對，不能新增。既有草稿仍保留，請稍後重試。',
    CONTENT_QUOTA_EXCEEDED: '此狀態的名額已滿。可以繼續編輯既有草稿，或先整理名額。',
    REVISION_CONFLICT: '其他視窗已更新這筆資料。你的未送出內容仍保留，請先比較最新版本。',
    PUBLICATION_EVIDENCE_UNAVAILABLE: '正式發布所需查核尚未接妥。草稿已保留，這次未公開，也不需要再次付款。',
    REGION_NOT_OPEN: '此地區尚未開放新刊登。內容仍為草稿，開放後需重新確認發布。',
    PREVIEW_STALE: '預覽或查核依據已變更。請重新取得預覽後再確認。',
    IMAGE_UPLOADS_NOT_CONFIGURED: '圖片服務尚未啟用，已存的文字不受影響。',
    IMAGE_CAPACITY_UNAVAILABLE: '圖片容量來源尚待核對，暫停新增圖片；文字仍可儲存。',
    IMAGE_CAPACITY_EXCEEDED: '圖片容量已滿，請整理不再使用的圖片，或使用安全替換。',
    CAPACITY_EXCEEDED: '圖片容量已滿，文字仍可編輯；清除尚未完成時容量不會立即釋出。',
    UNAUTHENTICATED: '登入已失效。未儲存內容仍保留在此頁，重新登入後再繼續。',
    CONTENT_RESTRICTED: '這筆內容有平台限制，須使用限定補正流程，不能在此直接發布。',
    PUBLICATION_FIELDS_INCOMPLETE: '部分發布欄位尚未完成，請重新檢查並逐項補齊。',
  };
  return { code, message: messages[code] ?? detail?.message ?? '連線結果尚未確認。請保留此頁並重試原操作。',
    details: Array.isArray(detail?.details) ? detail.details : [], status: error?.status ?? detail?.status,
    unknown: code === 'NETWORK_UNKNOWN' || code === 'NETWORK_ERROR' || (!error?.status && error instanceof TypeError) };
}
function dateLabel(value) {
  if (!value || Number.isNaN(new Date(value).getTime())) return '尚未儲存';
  return new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Taipei' }).format(new Date(value));
}

export async function mountPublisher({ root, api, navigate, session, stagingReviewAvailable = false }) {
  const abort = new AbortController();
  const state = { user: session?.user ?? session?.data?.user ?? (session?.id ? session : null), authTab: 'login', view: 'list', status: 'DRAFT', list: [], next: null, regions: [], loading: true, busy: false, error: null, notice: '', row: null, work: null, step: 0, images: [], imagesError: null, capacity: null, preview: null, confirmed: false, rights: false, dirty: false, pending: null, conflict: null, closed: false, rawFloors: null };
  let saveFeedback = null;
  const idPath = () => `/api/v1/me/listings/${encodeURIComponent(state.row.id)}`;
  const mediaPath = () => `/api/v1/drafts/${encodeURIComponent(state.row.id)}/images`;
  const editing = () => ['DRAFT', 'ARCHIVED'].includes(state.row?.status) && state.row?.moderationStatus === 'NONE';
  const button = (label, action, options = '') => `<button type="button" class="pui-button" data-pub-action="${action}" ${options}>${label}</button>`;
  const actionButton = (label, action, extra = '') => `<button type="button" class="pui-link" data-pub-action="${action}" ${extra}>${label}</button>`;
  const getValue = path => path.split('.').reduce((value, key) => value?.[key], state.work);
  const optionsHtml = (options, value) => `<option value="">請選擇</option>${options.map(([key, label]) => `<option value="${esc(key)}" ${String(value ?? '') === String(key) ? 'selected' : ''}>${esc(label)}</option>`).join('')}`;
  const select = (path, label, options, help = '', value = getValue(path)) => `<label class="pui-field"><span>${label}</span><select name="${esc(path)}" data-pub-field="${esc(path)}">${optionsHtml(options, value)}</select>${help ? `<small>${help}</small>` : ''}</label>`;
  const input = (path, label, { type = 'text', help = '', min, max, step, value = getValue(path), wide = false, placeholder = '', autocomplete = 'off' } = {}) => `<label class="pui-field ${wide ? 'pui-wide' : ''}"><span>${label}</span><input name="${esc(path)}" data-pub-field="${esc(path)}" type="${type}" value="${esc(value)}" ${min != null ? `min="${min}"` : ''} ${max != null ? `max="${max}"` : ''} ${step != null ? `step="${step}"` : ''} placeholder="${esc(placeholder)}" autocomplete="${autocomplete}">${help ? `<small>${help}</small>` : ''}</label>`;
  const textarea = (path, label, help = '', limit = null) => `<label class="pui-field pui-wide"><span>${label}</span><textarea rows="5" name="${esc(path)}" data-pub-field="${esc(path)}" ${limit ? `data-pub-limit="${limit}"` : ''}>${esc(getValue(path))}</textarea><small>${help}${limit ? ` <span data-pub-count="${esc(path)}">${visibleCharacters(getValue(path))} / ${limit} 字</span>` : ''}</small></label>`;
  const group = (number, title, description, body) => `<section class="pui-section"><div class="pui-section-heading"><span>${number}</span><div><h2>${title}</h2><p>${description}</p></div></div><div class="pui-fields">${body}</div></section>`;
  const fieldControl = path => root.querySelector(`[data-pub-field="${CSS.escape(path)}"]`);
  function saveIssue(path, message) {
    let field = path.replace(/^(draft|patch)\./, '');
    // API array positions refer to the current working draft, while controls use stable fee kinds.
    const match = /^(feeItems|utilityCharges|equipmentItems)\.(\d+)(?:\.(\w+))?$/.exec(field);
    if (match) {
      const [, collection, index, key] = match;
      const item = state.work[collection]?.[Number(index)];
      if (item) field = collection === 'equipmentItems' ? `equipment:${item.code}`
        : collection === 'utilityCharges' ? `utility:${item.kind}:${key ?? 'mode'}`
          : item.kind === 'SERVICE' && !['payee', 'paymentTiming'].includes(key) ? 'service-mode' : `fee:${item.kind}:${key ?? 'mode'}`;
    }
    if (/^floors\.\d+$/.test(field)) field = 'floors';
    const label = fieldControl(field)?.closest('label')?.querySelector('span')?.textContent;
    const knownLabels = { 'address.cityCode': '縣市', 'address.districtCode': '行政區', 'address.addressLine': '完整地址', 'address.addressKind': '地址型態', 'address.buildingNumber': '棟別／建物識別', 'address.roomNumber': '房號／獨立單位識別', 'address.roomIdentifierSource': '單位識別來源', 'address.communityName': '社區名稱', contactEmail: 'Email', contactExtension: '分機', 'service-mode': '一次性服務費' };
    const [, kind, key] = field.split(':');
    const collectionLabels = { MANAGEMENT: '管理費', SERVICE: '服務費', CAR_PARKING: '汽車位費用', MOTORCYCLE_PARKING: '機車位費用', ...Object.fromEntries(utilities), ...Object.fromEntries(equipment) };
    const detailLabels = { amount: '金額', frequency: '收取週期', description: '計費說明', rate: '費率', unit: '計量單位', source: '帳單來源', paymentTiming: '收取時間', payee: '收款對象' };
    return { field, step: stepFor(field), label: label ?? knownLabels[field] ?? (collectionLabels[kind] ? `${collectionLabels[kind]}${detailLabels[key] ?? ''}` : labelFor(field)), message };
  }
  function saveFeedbackView() {
    if (state.pending) return `<p role="alert">上次操作結果尚未確認，請重試原操作。</p>${button('重試原操作', 'retry', state.busy ? 'disabled' : '')}`;
    if (state.conflict) return `<p role="alert">房源已在其他地方更新。請先比較最新版本，這頁的修改仍在。</p>${actionButton('前往版本比較', 'save-conflict')}`;
    if (!saveFeedback) return '';
    const { error, message, issues } = saveFeedback;
    return `<p role="${error ? 'alert' : 'status'}">${esc(message)}</p>${issues.length ? `<ul>${issues.map(issue => `<li>${actionButton(esc(issue.label), 'save-issue', `data-step="${issue.step}" data-field="${esc(issue.field)}"`)}<span>${esc(issue.message)}</span></li>`).join('')}</ul>` : ''}`;
  }
  function updateSaveFeedback() {
    const feedback = root.querySelector('[data-pub-save-feedback]');
    if (!feedback) return;
    feedback.innerHTML = saveFeedbackView();
    feedback.classList.toggle('is-error', Boolean(saveFeedback?.error || state.pending || state.conflict));
    root.querySelectorAll('[data-pub-field][aria-invalid]').forEach(control => {
      control.removeAttribute('aria-invalid');
      control.removeAttribute('aria-describedby');
    });
    for (const issue of saveFeedback?.issues ?? []) {
      const control = fieldControl(issue.field);
      control?.setAttribute('aria-invalid', 'true');
      control?.setAttribute('aria-describedby', 'pui-save-feedback');
    }
  }
  function focusEditorTarget(target) {
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
  }
  function banner() {
    let html = state.notice ? `<div class="pui-banner pui-success" role="status">${esc(state.notice)}</div>` : '';
    if (state.error) html += `<div class="pui-banner pui-error" role="alert"><strong>${esc(state.error.message)}</strong>${state.error.details.length ? `<ul>${state.error.details.map(item => `<li>${esc(labelFor(String(item.path).replace(/^(draft|patch)\./, '')))}：${esc(item.message ?? '請確認格式或填寫方式')}</li>`).join('')}</ul>` : ''}${state.error.code === 'UNAUTHENTICATED' ? '<p>請在另一個分頁登入，再回到本頁重試。</p><a href="/publisher" target="_blank" rel="noopener">開啟登入頁</a>' : ''}</div>`;
    if (state.pending && !(state.view === 'editor' && editing())) html += `<div class="pui-banner pui-warning" role="alert"><strong>上次操作結果尚未確認</strong><p>請先重試相同操作。系統會沿用原識別碼，不重新建立第二筆。</p>${button('重試原操作', 'retry', state.busy ? 'disabled' : '')}</div>`;
    return html;
  }
  function authView() {
    const register = state.authTab === 'register';
    return `<div class="pui-auth"><section class="pui-auth-intro"><span class="pui-eyebrow">信安 · 刊登工作台</span><h1>把好房子，<br>說清楚。</h1><p>從一份草稿開始，整理真實條件、費用與照片。完整檢查之後，再由你確認發布。</p><div class="pui-auth-note"><div><strong>先保存，再慢慢完成</strong><p>必填尚未齊全也能留下草稿，未知條件不會被當成「沒有」。</p></div></div><div class="pui-auth-note"><div><strong>費用與聯絡各自確認</strong><p>一次性費用與月租分開，刊登資格與聯絡控制權由真實來源查核。</p></div></div><a href="/" class="pui-link">← 回到找房</a></section><section class="pui-auth-card"><div class="pui-auth-tabs" aria-label="帳戶操作">${button('登入', 'auth-login', `aria-pressed="${!register}"`)}${button('建立帳戶', 'auth-register', `aria-pressed="${register}"`)}</div><h2>${register ? '開始你的第一份草稿' : '歡迎回來'}</h2><p class="pui-muted">${register ? '建立帳戶不代表身分或聯絡方式已驗證。' : '登入後繼續編輯已保存的內容。'}</p>${banner()}<form data-pub-form="auth">${register ? '<label class="pui-field"><span>姓名（選填）</span><input name="name" autocomplete="name" maxlength="100"></label>' : ''}<label class="pui-field"><span>Email</span><input name="email" type="email" autocomplete="username" required maxlength="254"></label><label class="pui-field"><span>密碼</span><input name="password" type="password" autocomplete="${register ? 'new-password' : 'current-password'}" ${register ? 'minlength="12" maxlength="128"' : ''} required>${register ? '<small>12～128字元，保留你輸入的空白。</small>' : ''}</label><button class="pui-button pui-primary" type="submit" ${state.busy ? 'disabled' : ''}>${state.busy ? '處理中…' : register ? '建立帳戶並登入' : '登入工作台'}</button></form><p class="pui-caption">登入狀態由本網站安全工作階段管理；此頁不保存密碼或存取金鑰。</p></section></div>`;
  }
  function listView() {
    const reviewLink = stagingReviewAvailable ? '<a class="pui-button" href="/staging/review">預備站查核</a>' : '';
    const header = `<header class="pui-header"><div><span class="pui-eyebrow">PUBLISHER WORKSPACE</span><h1>我的房源</h1><p>從草稿到公開，每個狀態都清楚保留。</p></div><div class="pui-header-actions">${button('＋ 新增草稿', 'create', 'class="pui-button pui-primary"')}${reviewLink}${actionButton('登出', 'logout')}</div></header>`;
    return `${header}${banner()}<div class="pui-work-note"><div class="pui-note-mark">i</div><p><strong>先完成內容，再確認公開。</strong>儲存草稿不代表查核通過；發布時會重新檢查資格、額度、地址與聯絡方式。</p></div><div class="pui-list-toolbar"><div class="pui-status-tabs" aria-label="房源狀態">${Object.entries(statuses).map(([key, label]) => `<button type="button" data-pub-action="filter" data-status="${key}" aria-pressed="${state.status === key}">${label}</button>`).join('')}</div>${actionButton('重新整理', 'refresh')}</div>${state.loading ? '<div class="pui-empty" role="status"><span class="pui-spinner"></span><h2>正在讀取房源</h2></div>' : state.list.length ? `<div class="pui-list-head"><span>房源內容</span><span>最近更新</span><span>操作</span></div><div class="pui-list">${state.list.map(row => `<article class="pui-list-row"><div><div class="pui-row-tags"><span class="pui-tag">${statuses[row.status] ?? '待核對狀態'}</span>${row.moderationStatus !== 'NONE' ? '<span class="pui-tag pui-tag-warning">平台限制</span>' : ''}</div><h2>${esc(row.title || '尚未命名的房源')}</h2><span class="pui-caption">版本 ${esc(row.revision)} · ${esc(row.id.slice(0, 8))}</span>${row.status === 'TRASHED' ? `<p class="pui-caption">回收日期 ${dateLabel(row.trashedAt)}，期限不因重試延長。</p>` : ''}</div><time>${dateLabel(row.updatedAt)}</time><div>${button(row.status === 'TRASHED' ? '查看狀態' : row.status === 'PUBLISHED' ? '查看／管理' : '繼續編輯', 'open', `data-id="${esc(row.id)}"`)}</div></article>`).join('')}</div><div class="pui-list-footer"><span class="pui-caption">已載入 ${state.list.length} 筆${state.next ? '，尚有更多內容' : ''}</span>${state.next ? button('載入更多', 'more') : ''}</div>` : `<section class="pui-empty"><div class="pui-empty-icon">⌂</div><h2>${state.status === 'DRAFT' ? '從第一份草稿開始' : `目前沒有${statuses[state.status]}房源`}</h2><p>${state.status === 'DRAFT' ? '可以先寫標題與基本條件，其他資訊稍後再補。' : '資料依伺服器目前狀態顯示。'}</p>${state.status === 'DRAFT' ? button('新增房源草稿', 'create', 'class="pui-button pui-primary"') : ''}</section>`}`;
  }
  function basicView() {
    const w = state.work, cities = state.regions.map(city => [city.code, city.name]), city = state.regions.find(item => item.code === w.address?.cityCode), districts = (city?.districts ?? []).map(district => [district.code, district.name]);
    const address = `${select('address.cityCode', '縣市', cities)}${select('address.districtCode', '行政區', districts, '選擇縣市後再選行政區。')}${input('address.addressLine', '完整地址（私人資料）', { wide: true, help: '填寫實際地址供核對。此私人編輯頁不代表公開位置已完成設定。', placeholder: '路／街、段、巷、弄、門牌' })}${select('address.addressKind', '地址型態', [['STANDARD', '標準門牌'], ['NONSTANDARD', '非標準地址，需核對']])}${input('address.buildingNumber', '棟別／建物識別（選填）')}${input('address.roomNumber', '房號／獨立單位識別', { help: '套房與雅房需能區分實際出租單位。' })}${select('address.roomIdentifierSource', '單位識別來源', [['OFFICIAL', '正式房號'], ['CUSTOM', '自行命名，供核對']])}${input('address.communityName', '社區名稱（選填）')}`;
    return group('01', '讓房源有清楚的輪廓', '已填內容須格式正確；必填尚未齊全也可以儲存。', `${input('title', '房源標題', { wide: true, help: '最多80個可見字元，描述真實特色。', placeholder: '例如：近捷運・採光兩房，獨立陽台' })}${select('rentalType', '出租型態', choices.rentalType)}${select('buildingType', '建物型態', choices.buildingType)}${w.buildingType === 'OTHER_RESIDENTIAL' ? input('buildingDescription', '其他住宅說明', { wide: true }) : ''}${input('areaPings', '面積（坪）', { type: 'number', min: .01, max: 10000, step: .01 })}${select('areaSource', '面積來源', choices.areaSource)}<div class="pui-room-grid pui-wide">${[['bedrooms', '房'], ['livingRooms', '廳'], ['bathrooms', '衛浴'], ['balconies', '陽台']].map(([key, label]) => input(key, label, { type: 'number', min: 0, max: 100, step: 1 })).join('')}</div>${input('totalFloors', '建物總樓層', { type: 'number', min: 1, max: 200, step: 1 })}${select('floorMode', '出租樓層方式', choices.floorMode)}${w.floorMode === 'SINGLE' ? input('floorFrom', '所在樓層', { type: 'number', min: -20, max: 200, step: 1, help: '地下樓用負數，不使用0樓。' }) : ''}${w.floorMode === 'MULTIPLE' || w.floorMode === 'RANGE' ? input('floors', '實際出租樓層', { value: state.rawFloors ?? (w.floors ?? []).join(', '), help: '逐層確認，例如 2, 3, 5；不把起訖自動展開。', wide: true }) : ''}${w.floorMode === 'RANGE' ? '<p class="pui-inline-warning pui-wide">這是歷史起訖樓層，請改選「多個實際樓層」並明確確認各層。</p>' : ''}`) + group('02', '地址與單位識別', '正確核對同一戶，避免誤合併不同房源。', `${!state.regions.length ? '<p class="pui-inline-warning pui-wide">縣市與行政區來源暫不可用。可先保存其他欄位，地址選單恢復後再填。</p>' : ''}${address}${city && city.publicationPolicy !== 'OPEN' ? `<p class="pui-inline-warning pui-wide">${esc(city.name)}目前未開放新刊登，可保存草稿，不能直接公開。</p>` : ''}`) + group('03', '介紹與使用方式', '讓租客先理解空間與真實條件。', textarea('description', '房源介紹', '請勿填入可執行標記。', 10000));
  }
  function feeView(kind, label, required = true) {
    const fee = (state.work.feeItems ?? []).find(item => item.kind === kind), prefix = `fee:${kind}:`;
    let html = select(`${prefix}mode`, label, choices.fee, '', fee?.mode);
    if (fee?.mode === 'FIXED') html += input(`${prefix}amount`, `${label}金額（元）`, { type: 'number', min: 1, max: 10000000, step: 1, value: fee.amount }) + select(`${prefix}frequency`, '收取週期', choices.frequency, '', fee.frequency);
    if (fee?.mode === 'USAGE') html += input(`${prefix}description`, `${label}計費說明`, { value: fee.description, wide: true });
    if (!required && fee) html += select(`${prefix}required`, '是否綁定房屋不可分開承租', [['true', '必要費用'], ['false', '可自由選配']], '可自由另租的車位不加入必要月費。', fee.required);
    return html;
  }
  function feesView() {
    const w = state.work, service = (w.feeItems ?? []).find(item => item.kind === 'SERVICE');
    return group('01', '租金與押金', '一次性費用與每月費用分開揭露，不把未填金額當0元。', `${input('rent', '月租金（元）', { type: 'number', min: 1, max: 10000000, step: 1 })}${select('depositMode', '押金方式', [['NONE', '免押金'], ['MONTHS', '依租金月數'], ['FIXED', '固定金額']])}${w.depositMode === 'MONTHS' ? input('depositMonths', '押金月數', { type: 'number', min: .01, max: 100, step: .01 }) : ''}${w.depositMode === 'FIXED' ? input('deposit', '押金金額（元）', { type: 'number', min: 1, max: 100000000, step: 1 }) : ''}`) + group('02', '管理費與服務費', '服務費僅有兩種選擇，收費時間與對象清楚列出。', `${feeView('MANAGEMENT', '管理費')}${select('service-mode', '一次性服務費', [['NONE', '免收'], ['PERCENT', '租金半個月服務費']], '不混入固定月費；不宣稱這是法律認可上限。', service?.mode)}${service?.mode === 'PERCENT' ? `<div class="pui-cost-note pui-wide"><span>依目前租金</span><strong>${w.rent ? money(Math.floor(w.rent / 2 + .5)) : '先填月租金'}</strong><span>一次性，正式金額依伺服器摘要確認</span></div>${input('fee:SERVICE:paymentTiming', '服務費收取時間', { value: service.paymentTiming, placeholder: '例如：簽約時' })}${input('fee:SERVICE:payee', '服務費收款對象', { value: service.payee, placeholder: '填寫實際收款者' })}` : ''}${w.serviceFeeDescription ? `<p class="pui-inline-warning pui-wide">此房源有歷史服務費文字，尚未轉成新版選擇。選定服務費並確認清除舊文字後才能發布。${button('清除歷史服務費文字', 'clear-service')}</p>` : ''}`) + group('03', '水、電、瓦斯、網路', '每項分開說明。季節費率先揭露條件，此處不代算分段費用。', utilities.map(([kind, label]) => {
      const u = (w.utilityCharges ?? []).find(item => item.kind === kind), prefix = `utility:${kind}:`;
      let detail = select(`${prefix}mode`, label, choices.utility, '', u?.mode);
      if (u?.mode === 'BY_BILL') detail += input(`${prefix}source`, `${label}帳單來源`, { value: u.source, placeholder: '例如：台電帳單' });
      if (u?.mode === 'FIXED') detail += input(`${prefix}amount`, `${label}金額（元）`, { value: u.amount, type: 'number', min: 1, max: 10000000, step: 1 }) + select(`${prefix}frequency`, '收取週期', choices.frequency, '', u.frequency);
      if (u?.mode === 'METERED') detail += `<label class="pui-check pui-wide"><input type="checkbox" data-pub-field="${prefix}variableRate" ${u.variableRate ? 'checked' : ''}><span>有夏季或其他變動單價，先以文字說明</span></label>${!u.variableRate ? input(`${prefix}rate`, '每單位費率（元）', { type: 'number', min: .01, max: 10000, step: .01, value: u.rate }) + input(`${prefix}unit`, '計量單位', { value: u.unit, placeholder: '例如：度、噸' }) : ''}${input(`${prefix}description`, '費率與適用條件', { value: u.description, wide: true })}`;
      return `<div class="pui-utility pui-wide"><h3>${label}</h3><div class="pui-fields">${detail}</div></div>`;
    }).join(''));
  }
  function conditionsView() {
    const w = state.work;
    const parking = (prefix, label, kind) => `${select(`${prefix}ParkingStatus`, label, choices.status3)}${w[`${prefix}ParkingStatus`] === 'YES' ? select(`${prefix}ParkingType`, '車位型態', [['FLAT', '平面'], ['MECHANICAL', '機械'], ['OTHER', '其他']]) + select(`${prefix}ParkingRequired`, '與租屋綁定方式', [['true', '不可分開承租，屬必要費'], ['false', '可自由選配另租']], '', w[`${prefix}ParkingRequired`]) + feeView(kind, `${label}費用`) : ''}`;
    return group('01', '日常生活條件', '保留「尚未確認」與「可討論」，不替你自動判定。', `${select('elevatorStatus', '電梯', choices.status3)}${select('petPolicy', '寵物', choices.permission)}${['ALLOWED', 'DISCUSS'].includes(w.petPolicy) ? input('petConditions', '寵物條件', { wide: true, help: '請說明種類、數量或其他條件；額外費用須獨立揭露。' }) : ''}${select('cookingPolicy', '開伙', choices.permission)}${select('laundryStatus', '洗衣空間', choices.useStatus)}${select('dryingStatus', '曬衣空間', choices.useStatus)}${select('garbageStatus', '垃圾處理', [['STAFF', '專人處理'], ['CENTRAL', '集中收集'], ['SELF', '自行處理'], ['OTHER', '其他'], ['UNKNOWN', '尚未確認']])}${select('subsidyPolicy', '租屋補助', [['ACCEPTED', '接受申請'], ['NOT_ACCEPTED', '不接受'], ['UNKNOWN', '尚未確認']])}${input('minimumLeaseMonths', '最短租期（月）', { type: 'number', min: 1, max: 120, step: 1 })}${select('occupancyMode', '入住時間', [['IMMEDIATE', '可立即入住'], ['DATE', '指定日期'], ['NEGOTIABLE', '可討論']])}${w.occupancyMode === 'DATE' ? input('availableFrom', '可入住日期', { type: 'date', value: String(w.availableFrom ?? '').slice(0, 10), help: '依台灣日期，介於今天至5年內。' }) : ''}`) + group('02', '九項設備，逐一確認', '洗衣機是設備；洗衣與曬衣空間仍各自填答。', equipment.map(([code, label]) => select(`equipment:${code}`, label, choices.status3, '', (w.equipmentItems ?? []).find(item => item.code === code)?.status)).join('')) + group('03', '共用空間與車位', '獨立與共用分清楚，可自由另租的車位不當必要費用。', `<div class="pui-check-grid pui-wide">${[['BATHROOM', '衛浴'], ['KITCHEN', '廚房'], ['LIVING_ROOM', '客廳'], ['LAUNDRY', '洗衣'], ['BALCONY', '陽台']].map(([key, label]) => `<label class="pui-check"><input type="checkbox" data-pub-field="shared:${key}" ${(w.sharedSpaces ?? []).includes(key) ? 'checked' : ''}><span>共用${label}</span></label>`).join('')}</div>${input('sharedSpaceDescription', '共用空間說明（選填）', { wide: true })}${parking('car', '汽車位', 'CAR_PARKING')}${parking('motorcycle', '機車位', 'MOTORCYCLE_PARKING')}${textarea('additionalConditions', '其他租賃條件（選填）')}`);
  }
  function photoView() {
    const cap = capacityDisplay(state.capacity), w = state.work;
    const photoControls = state.row.status === 'DRAFT' && editing();
    return group('01', '照片，讓空間如實呈現', '草稿可沒有照片；發布需3～30張，並指定一張封面。', `<div class="pui-capacity pui-wide"><div><strong>帳戶圖片容量</strong><span>${cap ? `${new Intl.NumberFormat('zh-TW').format(Number(cap.used))} / ${new Intl.NumberFormat('zh-TW').format(Number(cap.limit))} bytes` : '目前無法確認容量'}</span></div>${cap ? `<progress max="100" value="${cap.percent}" aria-label="帳戶圖片容量使用率">${cap.percent}%</progress><p>${cap.over ? '已超容量，暫停新增圖片；既有文字仍可儲存。' : cap.percent >= 80 ? '已使用80%以上，請留意剩餘容量。' : '以伺服器正式資產實際 bytes 計算。'}</p>` : '<p>不把未知容量當成0或無上限，文字仍可編輯。</p>'}${state.capacity?.pendingCleanupBytes && state.capacity.pendingCleanupBytes !== '0' ? `<p>尚待清理 ${esc(state.capacity.pendingCleanupBytes)} bytes，實際清除後才釋出容量。</p>` : ''}${actionButton('重新核對容量', 'capacity')}</div>${state.imagesError ? `<p class="pui-inline-warning pui-wide">${esc(state.imagesError)}</p>` : ''}${!photoControls ? '<p class="pui-inline-warning pui-wide">照片僅能在草稿狀態調整。封存內容需先轉回草稿並有空位；這不會自動公開。</p>' : `<label class="pui-check pui-wide"><input type="checkbox" data-pub-rights ${state.rights ? 'checked' : ''}><span>我確認有權使用本次上傳或替換的圖片。</span></label><label class="pui-upload pui-wide ${!state.rights || state.busy ? 'is-disabled' : ''}"><span>＋ 選擇房源照片</span><small>JPEG、PNG、WebP；每張原檔最多10,000,000 bytes。HEIC尚未支援。</small><input type="file" accept="image/jpeg,image/png,image/webp" multiple data-pub-upload ${!state.rights || state.busy ? 'disabled' : ''}></label>`}<div class="pui-photo-grid pui-wide">${state.images.map((image, index) => `<article class="pui-photo"><div class="pui-photo-frame"><img src="${mediaPath()}/${encodeURIComponent(image.id)}/thumbnail" alt="房源照片 ${index + 1}" loading="lazy">${image.isCover ? '<span class="pui-cover">封面</span>' : ''}</div><div class="pui-photo-actions"><span>照片 ${index + 1}</span>${photoControls ? `${!image.isCover ? actionButton('設為封面', 'cover', `data-id="${esc(image.id)}"`) : '<span class="pui-caption">目前封面</span>'}<div>${button('←', 'move-left', `data-id="${esc(image.id)}" aria-label="照片${index + 1}向前移" ${index === 0 ? 'disabled' : ''}`)}${button('→', 'move-right', `data-id="${esc(image.id)}" aria-label="照片${index + 1}向後移" ${index === state.images.length - 1 ? 'disabled' : ''}`)}${actionButton('移除', 'remove-image', `data-id="${esc(image.id)}"`)}</div>` : ''}</div></article>`).join('') || '<div class="pui-photo-empty">目前尚未上傳照片，不會使用其他房源的圖片補上。</div>'}</div>`) + group('02', '讓租客聯絡到對的人', '填寫格式正確，不代表控制權已驗證；發布仍須伺服器核對。', `${select('publisherType', '刊登身分', [['LANDLORD', '房東'], ['AGENT', '房仲'], ['AUTHORIZED_REPRESENTATIVE', '授權代表']])}${input('contactName', '聯絡人姓名')}${w.publisherType === 'AGENT' ? input('companyName', '公司名稱', { wide: true }) : ''}${w.publisherType === 'AUTHORIZED_REPRESENTATIVE' ? input('authorizationDescription', '授權關係說明', { wide: true, help: '最多200可見字元，不在此上傳私有證明。' }) : ''}${input('contactPhone', '電話', { type: 'tel', help: '電話或LINE至少填一項；電話格式與控制權分開核對。', autocomplete: 'tel' })}${input('contactExtension', '分機（選填）')}${input('contactLine', 'LINE ID／官方聯絡連結')}${input('contactEmail', 'Email（選填）', { type: 'email' })}`);
  }
  function feeSummary() {
    const summary = state.preview?.validation?.feeSummary;
    if (!summary) return '<p class="pui-muted">完成費用欄位後，取得伺服器檢查即可查看合計。未完整前不顯示推算總價。</p>';
    return `<dl class="pui-summary-lines"><div><dt>月租金</dt><dd>${money(summary.rent)}</dd></div><div><dt>固定月費合計${summary.approximate ? '（約）' : ''}</dt><dd>${money(summary.fixedMonthlyTotal)}</dd></div><div><dt>押金</dt><dd>${money(summary.depositAmount)}</dd></div><div><dt>一次性服務費</dt><dd>${summary.serviceFee ? summary.serviceFee.mode === 'NONE' ? '免收' : `${money(summary.serviceFee.amount)}（半個月）` : '尚未確認'}</dd></div></dl>${summary.usageCharges?.length ? '<p class="pui-caption">另有依帳單或使用量計費項目，未加入固定月費。</p>' : ''}${summary.optionalFeeIndexes?.length ? '<p class="pui-caption">選配費用另外列出，不加入必要月費。</p>' : ''}<p class="pui-caption">一次性費用與押金不混入月租，不把此摘要當作保證入住總價。</p>`;
  }
  function canConfirmPublication() {
    return state.preview?.validation?.confirmedRulesPassed === true &&
      state.preview.publicationEvidenceStatus === 'AVAILABLE' && !state.dirty;
  }
  function publicationConfirmation() {
    const available = canConfirmPublication();
    const pending = state.preview?.publicationEvidenceStatus === 'UNAVAILABLE';
    const notice = pending ? '發布查核目前無法確認。草稿已保留，資料補齊或查核就緒後，可重新取得檢查。'
      : available ? '已取得此版本的發布查核依據。送出後，系統會再確認查核、地區及公開額度。'
      : '完成欄位、保存內容並取得最新檢查，即可確認是否能送出。';
    return `<div class="pui-check-result pui-wide${available ? ' is-complete' : ''}" data-pub-publication-check>
      <p role="status">${notice}</p></div>
      <label class="pui-check pui-wide"><input type="checkbox" data-pub-confirm ${state.confirmed ? 'checked' : ''} ${available ? '' : 'disabled'}>
        <span>我已確認這個版本的內容、費用及公開資訊。</span></label>
      <div class="pui-wide"><button type="button" class="pui-button pui-primary" data-pub-action="publish"
        ${available && state.confirmed && !state.busy ? '' : 'disabled'}>確認發布房源</button>
        <p class="pui-caption">後端確認成功後，房源才會公開。</p></div>`;
  }
  function reviewView() {
    const w = state.work, report = state.preview?.validation, issues = report?.issues ?? [], byStep = steps.map((title, index) => ({ title, index, issues: issues.filter(issue => stepFor(issue.path) === index) })).filter(item => item.issues.length);
    const issuesCopy = { REQUIRED_FIELD: '尚未填寫', CONTACT_CHANNEL_REQUIRED: '電話或LINE至少填一項', UNIT_IDENTIFIER_REQUIRED: '需填房號及識別來源', PHOTO_COUNT_OUT_OF_RANGE: '照片須3～30張', EXACTLY_ONE_COVER_REQUIRED: '需指定一張封面', SERVICE_FEE_SELECTION_REQUIRED: '請選擇一種服務費', MANAGEMENT_FEE_REQUIRED: '請確認管理費', UTILITY_REQUIRED: '請填寫計費方式', EQUIPMENT_STATUS_REQUIRED: '請逐項選擇狀態', SERVICE_PAYMENT_DETAILS_REQUIRED: '需填收費時間與收款對象', ADDRESS_REQUIRED: '請完成縣市、行政區、地址與型態', PET_CONDITIONS_REQUIRED: '請說明可養／可討論條件', PARKING_DETAILS_REQUIRED: '請完成車位型態、必要性與費用', OCCUPANCY_DATE_INVALID: '請檢查可入住日期', COMPANY_REQUIRED: '房仲需填公司', AUTHORIZATION_DESCRIPTION_REQUIRED: '需填授權關係說明', LEGACY_FLOOR_CONFIRMATION_REQUIRED: '請逐層確認歷史樓層', PLATFORM_RESTRICTED: '內容有平台限制', INVALID_FIELD: '格式需要修正' };
    return `<section class="pui-review-card"><div><span class="pui-eyebrow">PRIVATE DRAFT PREVIEW</span><h2>${esc(w.title || '尚未命名的房源')}</h2><p>${esc(choices.rentalType.find(([key]) => key === w.rentalType)?.[1] ?? '出租型態未填')} · ${w.areaPings ? `${esc(w.areaPings)}坪` : '面積未填'}</p></div><strong>${money(w.rent)}<small>／月</small></strong></section>${group('01', '先檢查，再決定是否發布', '這是私人內容確認，不是假裝已完成資格與隱私查核的公開畫面。', `<div class="pui-wide">${state.preview ? `<div class="pui-check-result ${report?.confirmedRulesPassed ? 'is-complete' : ''}"><strong>${report?.confirmedRulesPassed ? '本地欄位檢查已完成' : `尚有 ${issues.length} 項欄位需要確認`}</strong><p>目前版本 ${esc(state.preview.revision)}；修改內容或照片後需重新檢查。</p></div>${byStep.map(item => `<div class="pui-issue-group"><h3>${item.title}</h3>${item.issues.map(issue => `<button type="button" data-pub-action="issue" data-step="${item.index}" data-field="${esc(issue.path)}"><span>${esc(labelFor(issue.path))}</span><span>${esc(issuesCopy[issue.code] ?? '請檢查此欄位的完整性與關聯條件')} →</span></button>`).join('')}</div>`).join('')}` : '<p class="pui-muted">先儲存目前內容，再取得伺服器欄位檢查。</p>'}${button(state.preview ? '重新取得檢查' : '儲存並檢查內容', 'preview', 'class="pui-button pui-primary"')}</div>`)}${group('02', '費用摘要', '以伺服器保存內容計算，使用量與選配另外揭露。', `<div class="pui-wide">${feeSummary()}</div>`)}${group('03', '正式發布仍須通過的關卡', '付款、欄位齊全或取得預覽，都不代表以下查核已通過。', `<ul class="pui-trust-list pui-wide"><li><span>01</span><div><strong>帳戶與刊登身分</strong><p>有效帳戶、對應身分查核與目前公開額度。</p></div></li><li><span>02</span><div><strong>地址與公開隱私</strong><p>服務地區、實際單位核對、同房源與安全公開位置。</p></div></li><li><span>03</span><div><strong>聯絡控制權與照片</strong><p>選用聯絡方式的控制權、圖片使用權與正式容量。</p></div></li></ul>${publicationConfirmation()}`)}`;
  }
  function readonlyView() {
    const row = state.row;
    return `<section class="pui-empty"><span class="pui-tag">${statuses[row.status] ?? '待核對狀態'}</span><h2>${esc(row.title || '尚未命名的房源')}</h2><p>${row.moderationStatus !== 'NONE' ? '平台限制優先，不能直接編輯或發布。請依案件要求補正。' : row.status === 'PUBLISHED' ? '這筆房源目前公開。此階段的編輯入口需要先封存，再修改私人內容。' : '回收項目不會直接恢復為草稿或自動公開。恢復至封存仍須核對額度與期限。'}</p><div class="pui-action-row">${row.status === 'PUBLISHED' ? `${button('下架至封存', 'transition', 'data-transition="archive"')}${button('標記已出租', 'transition', 'data-transition="mark-rented"')}` : row.status === 'TRASHED' ? button('確認恢復至封存', 'transition', 'data-transition="restore"') : ''}${row.status !== 'TRASHED' ? button('移至回收區', 'transition', 'data-transition="trash"') : ''}</div></section>`;
  }
  function conflictView() {
    if (!state.conflict) return '';
    const names = Object.keys(buildDraftPatch(state.row, state.work));
    return `<div class="pui-banner pui-warning"><h2>保留你的修改，先讀取最新版本</h2><p>本頁修改：${names.map(labelFor).map(esc).join('、') || '沒有文字欄位變更'}。未送出內容仍在本頁。</p>${state.conflict.latest ? `<p>伺服器目前版本 ${esc(state.conflict.latest.revision)}。套用會以新版為底，只帶入上述修改欄位；集合型費用與設備視為整組修改。</p><div class="pui-action-row">${button('以新版為底保留我的修改', 'rebase')}${button('放棄本頁修改，使用新版', 'discard')}</div>` : button('讀取最新版供比較', 'latest')}</div>`;
  }
  function editorView() {
    const row = state.row;
    const stagingReference = document.querySelector('.site-stage')
      ? `<details class="pui-staging-reference"><summary>查核案件設定用識別碼</summary><p>由預備環境管理員使用。</p><code>${esc(row.id)}</code></details>` : '';
    return `<header class="pui-header"><div><button type="button" class="pui-back" data-pub-action="back">← 我的房源</button><h1>${esc(row.title || '新增房源草稿')}</h1><div class="pui-editor-meta"><span class="pui-tag">${statuses[row.status] ?? '待核對狀態'}</span><span>版本 ${esc(row.revision)}</span><span data-pub-save-state>${state.dirty ? '有尚未儲存的修改' : `已儲存 · ${dateLabel(row.updatedAt)}`}</span></div></div>${!editing() ? '' : `<div class="pui-header-actions">${row.status === 'ARCHIVED' ? button('轉回草稿', 'transition', 'data-transition="to-draft"') : button('封存', 'transition', 'data-transition="archive"')}${actionButton('移至回收區', 'transition', 'data-transition="trash"')}</div>`}</header>${banner()}${stagingReference}${conflictView()}${!editing() ? readonlyView() : `<nav class="pui-steps" aria-label="刊登編輯步驟">${steps.map((title, index) => `<button type="button" data-pub-action="step" data-step="${index}" ${state.step === index ? 'aria-current="step"' : ''}><span>${index + 1}</span><strong>${title}</strong></button>`).join('')}</nav><div class="pui-editor-grid"><div class="pui-editor-main"><form data-pub-form="draft" novalidate><fieldset ${state.busy || state.pending ? 'disabled' : ''}><legend class="pui-sr-only">${steps[state.step]}</legend>${[basicView, feesView, conditionsView, photoView, reviewView][state.step]()}</fieldset><div class="pui-save-bar"><div id="pui-save-feedback" class="pui-save-feedback" data-pub-save-feedback tabindex="-1"></div><span data-pub-save-state>${state.dirty ? '尚未儲存' : `已儲存 · ${dateLabel(row.updatedAt)}`}</span><div>${state.step > 0 ? button('上一步', 'previous') : ''}<button type="submit" class="pui-button" ${state.busy || state.pending || state.conflict ? 'disabled' : ''}>${state.busy ? '處理中…' : '儲存草稿'}</button>${state.step < 4 ? button('下一步 →', 'next', 'class="pui-button pui-primary"') : ''}</div></div></form></div><aside class="pui-side-card"><span class="pui-eyebrow">YOUR LISTING</span><h2>把條件說清楚</h2><p>先完成現在知道的內容。未知與不提供是不同答案，之後仍可回來補齊。</p><dl><div><dt>月租金</dt><dd data-pub-rent>${money(state.work.rent)}</dd></div><div><dt>照片</dt><dd>${state.images.length} 張${state.images.some(image => image.isCover) ? ' · 已指定封面' : ''}</dd></div><div><dt>目前狀態</dt><dd>${statuses[row.status]}</dd></div></dl><div class="pui-side-divider"></div><strong>儲存與公開分開</strong><p>草稿保存成功後才會顯示已儲存；完成欄位檢查，仍須通過身分、聯絡、地址與容量等關卡。</p>${state.step !== 4 ? button('前往檢查', 'step', 'data-step="4"') : ''}</aside></div>`}`;
  }
  function render() {
    if (state.closed) return;
    root.innerHTML = `<div class="pui" aria-busy="${state.busy}">${!state.user ? authView() : state.view === 'editor' && state.row ? editorView() : listView()}</div>`;
    updateSaveFeedback();
  }
  function updateSaveState() {
    root.querySelectorAll('[data-pub-save-state]').forEach(node => { node.textContent = state.dirty ? '有尚未儲存的修改' : `已儲存 · ${dateLabel(state.row.updatedAt)}`; });
  }
  function markDirty() {
    state.dirty = Object.keys(buildDraftPatch(state.row, state.work)).length > 0 || state.rawFloors != null;
    state.preview = null; state.confirmed = false;
    updateSaveState();
    const rent = root.querySelector('[data-pub-rent]'); if (rent) rent.textContent = money(state.work.rent);
  }
  async function loadList(more = false) {
    state.loading = true; state.error = null; render();
    try {
      const result = await api(`/api/v1/me/listings?status=${state.status}&limit=20${more && state.next ? `&cursor=${encodeURIComponent(state.next)}` : ''}`, { signal: abort.signal });
      if (state.closed) return;
      state.list = more ? [...state.list, ...result.data.items] : result.data.items; state.next = result.data.nextCursor;
    } catch (error) { state.error = errorFacts(error); }
    finally { state.loading = false; render(); }
  }
  async function refreshMedia() {
    if (state.row.status !== 'DRAFT') { state.images = []; return; }
    const results = await Promise.allSettled([api(mediaPath(), { signal: abort.signal }), api(`${mediaPath()}/capacity`, { signal: abort.signal })]);
    if (state.closed) return;
    state.imagesError = results[0].status === 'rejected' ? errorFacts(results[0].reason).message : null;
    state.images = results[0].status === 'fulfilled' ? results[0].value.data.images : [];
    state.capacity = results[1].status === 'fulfilled' ? results[1].value.data : null;
  }
  async function refreshRow() {
    const result = await api(idPath(), { signal: abort.signal });
    if (state.closed) return;
    state.row = result.data.listing; state.work = clone(state.row); state.rawFloors = null; state.dirty = false;
  }
  async function open(id) {
    if (state.dirty && !window.confirm('目前有尚未儲存的修改。確定放棄並開啟其他內容？')) return;
    saveFeedback = null;
    state.busy = true; state.error = null; state.notice = ''; render();
    try {
      const result = await api(`/api/v1/me/listings/${encodeURIComponent(id)}`, { signal: abort.signal });
      state.row = result.data.listing; state.work = clone(state.row); state.dirty = false; state.rawFloors = null; state.preview = null; state.conflict = null; state.step = 0; state.view = 'editor';
      await refreshMedia();
    } catch (error) { state.error = errorFacts(error); }
    finally { state.busy = false; render(); }
  }
  async function execute(operation) {
    saveFeedback = null;
    state.busy = true; state.error = null; state.notice = ''; render();
    try {
      const result = await api(operation.path, { method: operation.method, body: operation.body, headers: operation.headers, signal: abort.signal });
      state.pending = null;
      if (operation.kind === 'create') { await open(result.data.operation.resourceId); state.notice = '草稿已建立，可以開始編輯。'; }
      else if (operation.kind === 'save') { await refreshRow(); saveFeedback = { message: '草稿已儲存。', issues: [] }; state.preview = null; state.conflict = null; }
      else if (operation.kind === 'transition' || operation.kind === 'publish') { await refreshRow(); state.preview = null; state.notice = result.data.operation.resultStatus === 'PUBLISHED' ? '後端已確認發布成功。' : `狀態已更新為${statuses[result.data.operation.resultStatus] ?? result.data.operation.resultStatus}。`; }
      else { await refreshRow(); await refreshMedia(); state.preview = null; state.notice = operation.kind === 'remove-image' ? result.data.cleanupPending ? '圖片位置已移除，實際清理尚未完成，容量尚未釋出。' : '圖片位置已移除，請以容量重新核對結果為準。' : '照片已更新。'; }
      return true;
    } catch (error) {
      const facts = errorFacts(error);
      if (operation.kind === 'save') {
        const issues = facts.details.filter(item => typeof item.path === 'string' && item.path.startsWith('patch.'))
          .map(item => saveIssue(item.path, item.message ?? (item.path === 'patch.title' ? '最多 80 個可見字元，請移除 HTML 標記。' : '請確認此欄位的格式或數值。')));
        saveFeedback = { error: true, message: issues.length ? '草稿未儲存，請修正以下欄位。' : `草稿未儲存。${facts.message}`, issues };
      } else state.error = facts;
      if (facts.unknown) state.pending = operation;
      else state.pending = null;
      if (facts.code === 'REVISION_CONFLICT') state.conflict = { latest: null };
      return false;
    } finally { state.busy = false; render(); }
  }
  async function save() {
    if (state.busy || state.pending || state.conflict) return false;
    const form = root.querySelector('[data-pub-form="draft"]');
    const issues = Array.from(form?.elements ?? [])
      .filter(control => control.dataset.pubField && control.willValidate && !control.validity.valid)
      .map(control => {
        const { badInput, rangeUnderflow, rangeOverflow, stepMismatch, typeMismatch } = control.validity;
        let message = '請確認格式或填寫方式。';
        if (badInput) message = '請輸入有效的數字或日期。';
        else if (rangeUnderflow) message = `請輸入 ${control.min} 以上的數值。`;
        else if (rangeOverflow) message = `請輸入 ${control.max} 以下的數值。`;
        else if (stepMismatch) message = Number(control.step) === 1 ? '請輸入整數。' : '請確認小數位數。';
        else if (typeMismatch && control.type === 'email') message = '請確認 Email 格式。';
        return saveIssue(control.dataset.pubField, message);
      });
    if (state.rawFloors != null) {
      try { state.work.floors = parseFloors(state.rawFloors); }
      catch (error) { issues.push(saveIssue('floors', error.message)); }
    }
    if (issues.length) {
      saveFeedback = { error: true, message: '草稿未儲存，請修正以下欄位。', issues };
      updateSaveFeedback();
      return false;
    }
    const patch = buildDraftPatch(state.row, state.work);
    if (!Object.keys(patch).length) {
      state.rawFloors = null;
      state.dirty = false;
      updateSaveState();
      saveFeedback = { message: '目前內容已儲存，沒有新的修改。', issues: [] };
      updateSaveFeedback();
      return true;
    }
    return execute({ kind: 'save', method: 'PATCH', path: `${idPath()}/work-version`, body: { expectedRevision: state.row.revision, patch }, headers: { 'Idempotency-Key': crypto.randomUUID() } });
  }
  async function upload(files) {
    if (!state.rights || state.busy || state.pending || state.row?.status !== 'DRAFT') return;
    if (!await save()) return;
    const selected = [...files];
    if (selected.length + state.images.length > 30) { state.error = { message: '每筆房源最多30張照片，請減少本次選取數量。', details: [] }; render(); return; }
    let completed = 0;
    for (const file of selected) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10000000 || file.size === 0) {
        state.error = { message: `${file.name}：請選擇10,000,000 bytes以內的JPEG、PNG或WebP原檔。`, details: [] }; render(); break;
      }
      if (!await execute({ kind: 'upload', method: 'POST', path: mediaPath(), body: file, headers: { 'Content-Type': file.type, 'If-Match': `"${state.row.revision}"`, 'X-Image-Rights-Confirmed': 'true', 'Idempotency-Key': crypto.randomUUID() } })) break;
      completed++;
    }
    if (completed === selected.length) state.notice = `${completed} 張照片已保存。${state.images.length < 3 ? '發布前仍需至少3張照片。' : ''}`;
    render();
  }
  function setValue(node) {
    const path = node.dataset.pubField, w = state.work;
    let value = node.type === 'checkbox' ? node.checked : node.type === 'number' ? node.value === '' ? null : Number(node.value) : node.value.trim() === '' ? null : node.value;
    let redraw = node.tagName === 'SELECT' || node.type === 'checkbox';
    if (path.startsWith('fee:')) {
      const [, kind, key] = path.split(':'), list = w.feeItems ?? [];
      let item = list.find(fee => fee.kind === kind);
      if (key === 'mode' && value === null) w.feeItems = list.filter(fee => fee.kind !== kind);
      else {
        item = item ? clone(item) : { kind, label: kind === 'MANAGEMENT' ? '管理費' : kind === 'SERVICE' ? '服務費' : kind === 'CAR_PARKING' ? '汽車位費' : '機車位費', required: kind === 'MANAGEMENT' || kind === 'SERVICE' || (kind === 'CAR_PARKING' ? w.carParkingRequired : w.motorcycleParkingRequired) === true };
        item[key] = key === 'required' ? value === 'true' : value;
        if (key === 'mode') { item.amount = null; item.frequency = null; item.description = null; }
        w.feeItems = [...list.filter(fee => fee.kind !== kind), item];
      }
    } else if (path === 'service-mode') {
      w.feeItems = (w.feeItems ?? []).filter(item => item.kind !== 'SERVICE');
      if (value === 'NONE') w.feeItems.push({ kind: 'SERVICE', label: '服務費', mode: 'NONE', required: false });
      if (value === 'PERCENT') w.feeItems.push({ kind: 'SERVICE', label: '服務費', mode: 'PERCENT', percentage: 50, frequency: 'ONCE', required: true });
    } else if (path.startsWith('utility:')) {
      const [, kind, key] = path.split(':'), list = w.utilityCharges ?? [];
      let item = list.find(utility => utility.kind === kind);
      if (key === 'mode' && value === null) w.utilityCharges = list.filter(utility => utility.kind !== kind);
      else {
        item = item ? clone(item) : { kind }; item[key] = value;
        if (key === 'mode') { for (const field of ['amount', 'frequency', 'rate', 'unit', 'source', 'description', 'variableRate']) delete item[field]; }
        if (key === 'variableRate' && value === true) { item.rate = null; item.unit = null; }
        w.utilityCharges = [...list.filter(utility => utility.kind !== kind), item];
      }
    } else if (path.startsWith('equipment:')) {
      const code = path.split(':')[1]; w.equipmentItems = (w.equipmentItems ?? []).filter(item => item.code !== code);
      if (value) w.equipmentItems.push({ code, status: value });
    } else if (path.startsWith('shared:')) {
      const code = path.split(':')[1]; w.sharedSpaces = (w.sharedSpaces ?? []).filter(item => item !== code); if (value) w.sharedSpaces.push(code);
    } else if (path.startsWith('address.')) {
      const field = path.slice(8); w.address = { ...(w.address ?? {}), [field]: value };
      if (field === 'cityCode') w.address.districtCode = null;
    } else if (path === 'floors') { state.rawFloors = node.value; }
    else {
      if (path.endsWith('ParkingRequired')) value = value === null ? null : value === 'true';
      w[path] = value;
      if (path === 'depositMode') { w.deposit = value === 'NONE' ? 0 : null; w.depositMonths = null; }
      if (path === 'occupancyMode' && value !== 'DATE') w.availableFrom = null;
      if (path === 'floorMode') { w.floorTo = null; w.floorFrom = null; w.floors = []; state.rawFloors = null; }
      if (path.endsWith('ParkingRequired')) { const kind = path.startsWith('car') ? 'CAR_PARKING' : 'MOTORCYCLE_PARKING'; const fee = (w.feeItems ?? []).find(item => item.kind === kind); if (fee && value != null) fee.required = value; }
      if (path.endsWith('ParkingStatus') && value !== 'YES') {
        const prefix = path.startsWith('car') ? 'car' : 'motorcycle', kind = prefix === 'car' ? 'CAR_PARKING' : 'MOTORCYCLE_PARKING';
        w[`${prefix}ParkingType`] = null; w[`${prefix}ParkingRequired`] = null; w.feeItems = (w.feeItems ?? []).filter(item => item.kind !== kind);
      }
    }
    markDirty();
    if (saveFeedback) {
      const issues = saveFeedback.issues.filter(issue => issue.field !== path);
      saveFeedback = issues.length ? { ...saveFeedback, issues } : null;
      updateSaveFeedback();
    }
    const count = root.querySelector(`[data-pub-count="${CSS.escape(path)}"]`); if (count) count.textContent = `${visibleCharacters(node.value)} / ${node.dataset.pubLimit} 字`;
    if (redraw) render();
  }
  async function onClick(event) {
    const node = event.target.closest('[data-pub-action]');
    if (!node || !root.contains(node) || state.busy) return;
    const action = node.dataset.pubAction;
    if (state.pending && action !== 'retry') return;
    if (action === 'auth-login' || action === 'auth-register') { state.authTab = action === 'auth-register' ? 'register' : 'login'; state.error = null; render(); }
    else if (action === 'refresh') await loadList();
    else if (action === 'more') await loadList(true);
    else if (action === 'filter') { state.status = node.dataset.status; state.list = []; state.next = null; await loadList(); }
    else if (action === 'open') await open(node.dataset.id);
    else if (action === 'create') await execute({ kind: 'create', method: 'POST', path: '/api/v1/me/listings', body: { draft: {} }, headers: { 'Idempotency-Key': crypto.randomUUID() } });
    else if (action === 'retry' && state.pending) await execute(state.pending);
    else if (action === 'back') { if (state.dirty && !window.confirm('尚未儲存的修改會被放棄。確定返回房源列表？')) return; state.view = 'list'; state.dirty = false; state.error = null; state.notice = ''; await loadList(); }
    else if (action === 'save-conflict') focusEditorTarget(root.querySelector('[data-pub-action="latest"], [data-pub-action="rebase"]'));
    else if (['step', 'next', 'previous', 'issue', 'save-issue'].includes(action)) {
      const jumpToIssue = action === 'issue' || action === 'save-issue';
      const previousStep = state.step;
      state.step = action === 'next' ? Math.min(4, state.step + 1) : action === 'previous' ? Math.max(0, state.step - 1) : Number(node.dataset.step);
      if (!jumpToIssue || state.step !== previousStep) render();
      if (jumpToIssue) focusEditorTarget(fieldControl(node.dataset.field) ?? root.querySelector('.pui-steps [aria-current="step"]'));
      else root.querySelector('.pui-steps')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } else if (action === 'clear-service') { state.work.serviceFeeDescription = null; markDirty(); render(); }
    else if (action === 'preview') {
      if (!await save()) return;
      state.busy = true; state.error = null; render();
      try { const result = await api(`${idPath()}/preview`, { method: 'POST', body: { expectedRevision: state.row.revision }, signal: abort.signal }); state.preview = result.data.preview; state.confirmed = false; state.step = 4; }
      catch (error) { state.error = errorFacts(error); }
      finally { state.busy = false; render(); }
    } else if (action === 'publish') {
      if (!canConfirmPublication() || !state.confirmed) return;
      await execute({ kind: 'publish', method: 'POST', path: `${idPath()}/publish`, body: { expectedRevision: state.row.revision, previewId: state.preview.id, confirmed: true }, headers: { 'Idempotency-Key': crypto.randomUUID() } });
    } else if (action === 'transition') {
      const transition = node.dataset.transition;
      if (state.dirty && !await save()) return;
      const copy = { archive: '停止公開並移至封存？不會刪除內容。', 'mark-rented': '標記已出租並停止公開？', trash: '移至回收區？來源名額會釋出，圖片仍計容量；回收期限30天。', restore: '確認嘗試恢復至封存？不會直接公開，仍須有封存空位且未超期。', 'to-draft': '轉回草稿？需有草稿空位，不會直接公開。' };
      if (!window.confirm(copy[transition])) return;
      await execute({ kind: 'transition', method: 'POST', path: `${idPath()}/transitions`, body: { expectedRevision: state.row.revision, action: transition, confirmed: true }, headers: { 'Idempotency-Key': crypto.randomUUID() } });
      if (transition === 'to-draft') { await refreshMedia(); render(); }
    } else if (action === 'capacity') {
      try { state.capacity = (await api(`${mediaPath()}/capacity`, { signal: abort.signal })).data; state.notice = '已取得最新容量。'; }
      catch (error) { state.error = errorFacts(error); state.capacity = null; } render();
    } else if (['cover', 'move-left', 'move-right', 'remove-image'].includes(action)) {
      if (!await save()) return;
      const id = node.dataset.id, headers = { 'If-Match': `"${state.row.revision}"` };
      if (action === 'cover') await execute({ kind: 'cover', method: 'PUT', path: `${mediaPath()}/${encodeURIComponent(id)}/cover`, body: {}, headers });
      else if (action === 'remove-image') { if (window.confirm('移除此照片位置？實際清理完成後才可能釋出容量，其他引用不會被刪除。')) await execute({ kind: 'remove-image', method: 'DELETE', path: `${mediaPath()}/${encodeURIComponent(id)}`, headers }); }
      else { const ids = state.images.map(image => image.id), index = ids.indexOf(id), next = index + (action === 'move-left' ? -1 : 1); if (next < 0 || next >= ids.length) return; [ids[index], ids[next]] = [ids[next], ids[index]]; await execute({ kind: 'order', method: 'PUT', path: `${mediaPath()}/order`, body: { ids }, headers }); }
    } else if (action === 'latest') {
      try { state.conflict.latest = (await api(idPath(), { signal: abort.signal })).data.listing; } catch (error) { state.error = errorFacts(error); } render();
    } else if (action === 'rebase') {
      const patch = buildDraftPatch(state.row, state.work), latest = state.conflict.latest;
      saveFeedback = null;
      state.row = clone(latest); state.work = { ...clone(latest), ...patch }; state.conflict = null; state.error = null; state.preview = null; state.dirty = Object.keys(patch).length > 0; state.notice = '已保留你的修改，請檢查後重新儲存；尚未寫入伺服器。'; render();
    } else if (action === 'discard') {
      if (!window.confirm('放棄本頁修改並使用伺服器最新內容？')) return;
      saveFeedback = null;
      state.row = state.conflict.latest; state.work = clone(state.row); state.rawFloors = null; state.dirty = false; state.conflict = null; state.error = null; render();
    } else if (action === 'logout') {
      try { await api('/web/auth/logout', { method: 'POST' }); navigate('/publisher'); }
      catch (error) { state.error = errorFacts(error); render(); }
    }
  }
  async function onSubmit(event) {
    const form = event.target.closest('[data-pub-form]'); if (!form) return; event.preventDefault();
    if (state.busy || state.pending) return;
    if (form.dataset.pubForm === 'draft') {
      const saved = await save();
      if (!saved) {
        const feedback = root.querySelector('[data-pub-save-feedback]:not(:empty)');
        feedback?.focus({ preventScroll: true });
        feedback?.scrollIntoView({ block: 'nearest' });
      } else root.querySelector('[data-pub-form="draft"] button[type="submit"]')?.focus({ preventScroll: true });
      return;
    }
    const data = new FormData(form), email = String(data.get('email') ?? '').trim(), password = String(data.get('password') ?? '');
    state.busy = true; state.error = null;
    const submit = form.querySelector('button[type="submit"]'); if (submit) { submit.disabled = true; submit.textContent = '處理中…'; }
    try {
      if (state.authTab === 'register') await api('/web/auth/register', { method: 'POST', body: { email, password, ...(String(data.get('name') ?? '').trim() ? { name: String(data.get('name')).trim() } : {}) } });
      await api('/web/auth/login', { method: 'POST', body: { email, password } });
      form.reset(); navigate('/publisher');
    } catch (error) { state.error = errorFacts(error); }
    finally { state.busy = false; render(); }
  }
  root.addEventListener('click', onClick, { signal: abort.signal });
  root.addEventListener('submit', onSubmit, { signal: abort.signal });
  root.addEventListener('input', event => { const node = event.target; if (node.matches('[data-pub-field]') && node.tagName !== 'SELECT' && node.type !== 'checkbox' && !state.pending) setValue(node); }, { signal: abort.signal });
  root.addEventListener('change', event => {
    const node = event.target;
    if (node.matches('[data-pub-field]') && (node.tagName === 'SELECT' || node.type === 'checkbox') && !state.pending) setValue(node);
    else if (node.matches('[data-pub-rights]')) { state.rights = node.checked; render(); }
    else if (node.matches('[data-pub-confirm]')) { state.confirmed = node.checked; const publish = root.querySelector('[data-pub-action="publish"]'); if (publish) publish.disabled = !state.confirmed || state.dirty; }
    else if (node.matches('[data-pub-upload]') && node.files?.length) void upload(node.files);
  }, { signal: abort.signal });
  window.addEventListener('beforeunload', event => { if (state.dirty || state.pending) { event.preventDefault(); event.returnValue = ''; } }, { signal: abort.signal });
  render();
  if (state.user) {
    try { state.regions = (await api('/web/regions', { signal: abort.signal })).data.regions; }
    catch { state.regions = []; }
    await loadList();
  } else { state.loading = false; render(); }
  return () => { state.closed = true; abort.abort(); };
}
