const endpoint = "/api/v1/me/articles";
const categories = { RENTAL_KNOWLEDGE: "租屋知識", LIVING: "生活分享", OTHER: "其他" };
const statuses = { DRAFT: "草稿", PUBLISHED: "已發布", ARCHIVED: "已封存", TRASHED: "回收區" };
const transitions = {
  archive: { label: "停止公開並封存", description: "訪客將無法閱讀。文章、原有內容與首次發布時間會保留。", draftDescription: "草稿會移至封存，內容會保留。" },
  "to-draft": { label: "移至草稿", description: "這篇文章會移至草稿，方便你繼續編輯。", publicDescription: "訪客將無法閱讀。內容會移至草稿，日後須重新確認發布。" },
  trash: { label: "移至回收區", description: "文章會移至回收區。請在可恢復期限內決定是否恢復。", publicDescription: "訪客將無法閱讀。可在回收區的期限內恢復至封存。" },
  restore: { label: "恢復至封存", description: "文章恢復後會保留在封存。準備公開時須重新確認發布。" },
};
const actionsByStatus = { DRAFT: ["archive", "trash"], PUBLISHED: ["archive", "to-draft", "trash"], ARCHIVED: ["to-draft", "trash"], TRASHED: ["restore"] };
const labels = { title: "文章標題", summary: "摘要", category: "分類", bodyText: "內文" };
const limits = { title: 80, summary: 300, bodyText: 20_000 };
const fields = Object.keys(labels);
const segmenter = new Intl.Segmenter("zh-TW", { granularity: "grapheme" });
function count(value) {
  let length = 0;
  for (const _segment of segmenter.segment(value ?? "")) length++;
  return length;
}
const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const date = value => new Intl.DateTimeFormat("zh-TW", {
  year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Taipei",
}).format(new Date(value));
const fieldValues = article => Object.fromEntries(fields.map(field => [field, article[field] ?? ""]));
const itemPath = id => `${endpoint}/${encodeURIComponent(id)}`;
const isPublicId = id => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const publicPath = article => article.status === "PUBLISHED" && !article.moderationStatus && isPublicId(article.publicId)
  ? `/articles/${encodeURIComponent(article.publicId)}` : "";

function issueMessage({ code, path }) {
  if (code === "ARTICLE_COVER_REQUIRED") return "需有一張已處理並確認使用權的文章封面。";
  if (code === "PUBLISHER_VERIFICATION_UNAVAILABLE") return "目前無法確認刊登者的發布資格。草稿可繼續編輯。";
  if (code === "ARTICLE_RELEASE_UNAVAILABLE") return "文章發布服務暫時無法確認，請保留草稿並稍後重新檢查。";
  if (code === "CONTENT_QUOTA_EXCEEDED") return "文章公開額度已滿。可以先整理已發布的文章，再重新檢查。";
  if (code === "ARTICLE_RESTRICTED") return "這篇文章目前受平台限制。請查看案件或等候處理。";
  if (code === "REQUIRED_FIELD") return `請補上${labels[path] ?? "必要資料"}。`;
  return `請修正${labels[path] ?? "欄位"}的格式。`;
}

export async function mountArticleWorkspace({ root, api, navigate, session }) {
  const user = session?.user ?? session?.data?.user ?? (session?.id ? session : null);
  const controller = new AbortController();
  const { signal } = controller;
  const state = { rows: [], status: "DRAFT", next: null, loaded: false, listReadFailed: false, article: null, work: null, preview: null,
    cover: null, busy: false, notice: "", error: null, pending: null, conflict: false, intent: null };
  const patch = () => state.article && state.work ? Object.fromEntries(fields.map(field => [field, state.work[field].trim() || null])
    .filter(([field, value]) => state.article[field] !== value)) : {};
  const dirty = () => Object.keys(patch()).length > 0;
  const call = (path, options) => api(path, { ...options, signal });
  const button = (action, label, { primary = false, disabled = false, id = "" } = {}) =>
    `<button type="button" class="aui-button${primary ? " aui-primary" : ""}" data-article-action="${action}"${id ? ` data-id="${escape(id)}"` : ""}${action === "status" ? ` aria-pressed="${id === state.status}"` : ""}${disabled ? " disabled" : ""}>${label}</button>`;
  const blocked = () => state.busy || Boolean(state.pending);
  const isEditable = article => Boolean(article && ["DRAFT", "PUBLISHED", "ARCHIVED"].includes(article.status) && !article.moderationStatus);
  const allowedTransitions = article => article?.moderationStatus && article.status !== "TRASHED" ? [] : actionsByStatus[article?.status] ?? [];
  const serverCanPublish = () => isEditable(state.article) && state.preview?.validation.publicationAllowed === true &&
    state.preview.articleId === state.article.id && state.preview.revision === state.article.revision &&
    /^[a-f0-9]{64}$/.test(state.preview.previewToken ?? "") && !dirty() && !state.conflict;
  const canPublish = () => serverCanPublish() && state.cover === "loaded";

  function message() {
    let content = state.notice ? `<p class="aui-notice" role="status">${escape(state.notice)}</p>` : "";
    if (state.error) {
      const detail = Array.isArray(state.error.details) ? state.error.details : [];
      content += `<div class="aui-error" role="alert" tabindex="-1"><p>${escape(state.error.message)}</p>${detail.length ? `<ul>${detail.map(issue => {
        const field = String(issue.path).split(".").at(-1);
        return `<li>${escape(labels[field] ?? "文章欄位")}：${escape(issue.message ?? "請檢查欄位格式與字數。")}</li>`;
      }).join("")}</ul>` : ""}${state.error.status === 401 ? '<a href="/publisher" target="_blank" rel="noopener">在新分頁登入</a>' : ""}</div>`;
    }
    if (state.pending) content += `<div class="aui-notice" role="status"><p>${state.pending.receipt ? "已收到操作結果，請重新讀取目前的文章狀態。" : "操作結果尚待確認。重試會沿用原操作識別碼。"}</p>${button("retry", state.pending.receipt ? "重新讀取目前狀態" : "重試原操作", { disabled: state.busy })}</div>`;
    if (state.conflict && !state.pending) content += `<div class="aui-notice"><p>你的文字仍在本頁。可先讀取新版並保留你改過的欄位，再確認是否儲存。</p>${button("rebase", "讀取新版，保留我的修改", { disabled: state.busy })}</div>`;
    return content;
  }

  function listView() {
    const label = statuses[state.status];
    const filters = `<div class="aui-actions aui-filters" role="group" aria-label="依文章狀態篩選">${Object.entries(statuses)
      .map(([id, name]) => button("status", name, { id, disabled: blocked() })).join("")}</div>`;
    const contents = !state.loaded ? '<p class="aui-empty" role="status">正在讀取文章</p>' : state.rows.length ? `
      <ul class="aui-list" aria-label="我的文章・${label}">${state.rows.map(row => `<li class="aui-row"><div>
        <p class="aui-meta">${escape(categories[row.category] ?? "尚未選擇分類")}${row.moderationStatus ? "・平台限制" : ""}</p><h2>${escape(row.title || "未命名文章")}</h2>
        <p class="aui-meta">更新 ${escape(date(row.updatedAt))}・版本 ${row.revision}</p></div>
        ${button("open", isEditable(row) ? "編輯文章" : "查看文章", { id: row.id, disabled: blocked() })}</li>`).join("")}</ul>
      ${state.next ? button("more", "載入更多", { disabled: blocked() }) : ""}` : state.listReadFailed ? "" : `<div class="aui-empty"><h2>目前沒有${label === "回收區" ? "回收的" : label}文章</h2>${state.status === "DRAFT" ? "<p>可先寫下標題或內文，再補其餘資料。</p>" : ""}</div>`;
    return `<header class="aui-heading"><div><a href="/publisher">← 刊登工作台</a><h1 data-article-heading tabindex="-1">我的文章</h1><p>管理租屋知識、生活分享與文章發布。</p></div><div class="aui-actions">${button("refresh", "重新整理", { disabled: blocked() })}${button("create", "新增文章草稿", { primary: true, disabled: blocked() })}</div></header>${message()}${filters}${contents}`;
  }

  function textField(field, multiline = false) {
    const value = escape(state.work[field]);
    const control = multiline ? `<textarea id="article-${field}" name="${field}" rows="${field === "bodyText" ? 11 : 3}" aria-describedby="article-${field}-info">${value}</textarea>`
      : `<input id="article-${field}" name="${field}" value="${value}" aria-describedby="article-${field}-info">`;
    return `<label class="aui-field" for="article-${field}"><span>${labels[field]}${field === "summary" ? "（選填）" : ""}</span>${control}<small id="article-${field}-info">${field === "summary" ? "留空可從內文擷取。" : field === "bodyText" ? "以純文字呈現，保留換行。" : ""}<span data-article-count="${field}">${count(state.work[field])}／${limits[field]} 字</span></small></label>`;
  }

  function previewView() {
    if (!state.preview) return "";
    const preview = state.preview;
    const source = { AUTHOR: "作者提供的摘要", BODY_EXCERPT: "由內文擷取的摘要", NONE: "目前沒有摘要" }[preview.summarySource];
    const cover = state.cover && state.cover !== "failed" ? `<img class="aui-cover" data-article-cover src="${escape(preview.coverPath)}" alt="文章封面預覽">` : "";
    return `<section class="aui-preview" data-article-preview aria-labelledby="article-preview-heading">
      <header><div><h2 id="article-preview-heading" tabindex="-1">私人預覽</h2><p>內容版本 ${preview.revision}</p></div>${button("close-preview", "關閉預覽", { disabled: blocked() })}</header>
      <article>${cover}<p class="aui-meta">${escape(categories[preview.category] ?? "尚未選擇分類")}</p><h3>${escape(preview.title ?? "未命名文章")}</h3>
        <p class="aui-meta" data-article-summary-source="${escape(preview.summarySource)}">${escape(source)}</p>${preview.summary ? `<p class="aui-prose" data-article-summary>${escape(preview.summary)}</p>` : ""}
        <div class="aui-prose" data-article-body>${escape(preview.bodyText ?? "尚未填寫內文")}</div>
      </article>${validationView()}</section>`;
  }

  function validationView() {
    const ready = canPublish();
    const issues = state.preview.validation.issues;
    let readiness = "目前還有發布條件需要確認。可保留本版並稍後重新預覽。";
    if (ready) readiness = "這個版本目前通過發布前檢查。確認送出時會再次核對。";
    else if (serverCanPublish() && state.cover === "pending") readiness = "正在讀取封面，確認後才可發布。";
    else if (serverCanPublish()) readiness = "目前無法預覽這張封面。請重新取得私人預覽，再確認是否發布。";
    return `<section class="aui-validation" aria-label="發布檢查" data-article-validation>
        <h3>發布檢查</h3><p role="status">${readiness}</p>
        ${issues.length ? `<ul>${issues.map(issue => `<li data-article-issue="${escape(issue.code)}" data-path="${escape(issue.path)}">${escape(issueMessage(issue))}</li>`).join("")}</ul>` : ""}
        ${ready && state.intent !== "publish" ? `<div class="aui-actions">${button("intent", state.article.status === "PUBLISHED" ? "準備發布新版" : "準備發布", { primary: true, id: "publish", disabled: blocked() })}</div>` : ""}
        ${state.intent === "publish" ? confirmationView("publish") : ""}
      </section>`;
  }

  function confirmationView(action) {
    const publishing = action === "publish";
    const label = publishing ? "發布這個版本" : transitionLabel(action);
    const description = publishing ? "完成後，訪客可閱讀此版本。請確認預覽中的標題、封面與內文都已準備公開。" : transitionDescription(action);
    return `<section class="aui-confirm" aria-labelledby="article-confirm-heading"><h3 id="article-confirm-heading" tabindex="-1">${label}</h3>
      <p>${description}</p><div class="aui-actions">${button("cancel-intent", "返回", { disabled: blocked() })}${button("confirm-intent", `確認${label}`, { primary: true, disabled: blocked() || (publishing && !canPublish()) })}</div></section>`;
  }

  function transitionLabel(action) {
    return action === "archive" && state.article.status === "DRAFT" ? "封存草稿" : transitions[action].label;
  }

  function transitionDescription(action) {
    const { status, moderationStatus } = state.article;
    const wording = transitions[action];
    if (action === "restore" && moderationStatus) return "文章會恢復至封存。目前的平台限制仍適用。";
    if (status === "DRAFT" && wording.draftDescription) return wording.draftDescription;
    if (status === "PUBLISHED" && wording.publicDescription) return wording.publicDescription;
    return wording.description;
  }

  function articleView() {
    const article = state.article;
    const editable = isEditable(article);
    const publicLink = publicPath(article);
    const availableActions = allowedTransitions(article);
    const input = editable ? `<section class="aui-editor" aria-label="編輯文章"><form data-article-form>
      <fieldset${blocked() ? " disabled" : ""}><legend class="aui-sr-only">文章內容</legend><div class="aui-fields">${textField("title")}
        <label class="aui-field" for="article-category"><span>分類</span><select id="article-category" name="category"><option value="">請選擇分類</option>${Object.entries(categories).map(([value, label]) => `<option value="${value}"${state.work.category === value ? " selected" : ""}>${label}</option>`).join("")}</select></label>
        ${textField("summary", true)}${textField("bodyText", true)}</div></fieldset>
      <div class="aui-actions"><button type="submit" class="aui-button" data-article-action="save"${blocked() || state.conflict || !dirty() ? " disabled" : ""}>${article.status === "DRAFT" ? "儲存草稿" : "儲存修改"}</button>
        ${button("preview", dirty() ? "儲存並預覽" : "私人預覽", { primary: true, disabled: blocked() || state.conflict })}</div></form></section>`
      : `<article class="aui-preview"><h2>${escape(article.title || "未命名文章")}</h2><p class="aui-meta">${escape(categories[article.category] ?? "尚未選擇分類")}</p><p class="aui-prose">${escape(article.summary || "")}</p><div class="aui-prose">${escape(article.bodyText || "尚無內文")}</div></article>`;
    return `<header class="aui-heading"><div>${button("back", "← 我的文章", { disabled: blocked() })}<h1 data-article-heading tabindex="-1">${editable ? "編輯文章" : "文章詳情"}</h1>
      <p>${statuses[article.status]}${article.moderationStatus ? "・平台限制" : ""}・版本 ${article.revision}・<span data-article-save-state>${dirty() ? "有尚未儲存的修改" : `已儲存 ${escape(date(article.updatedAt))}`}</span></p></div>
      ${publicLink ? `<a class="aui-button" href="${publicLink}" target="_blank" rel="noopener">查看公開頁（新分頁）</a>` : ""}</header>
      ${message()}${article.status === "PUBLISHED" ? '<p class="aui-context">儲存修改後，訪客仍會看到原公開版本。預覽並確認發布新版後，公開內容才會更新。</p>' : ""}
      ${article.status === "TRASHED" && article.recoveryUntil ? `<p class="aui-context">可恢復期限 ${escape(date(article.recoveryUntil))}（台灣時間）</p>` : ""}
      <div class="aui-work${state.preview ? " aui-split" : ""}">${input}${previewView()}</div>
      ${availableActions.length ? `<section class="aui-management" aria-labelledby="article-management"><h2 id="article-management">文章管理</h2><div class="aui-actions">
        ${availableActions.map(action => button("intent", transitionLabel(action), { id: action, disabled: blocked() || state.conflict || dirty() })).join("")}</div>
        ${state.intent && state.intent !== "publish" ? confirmationView(state.intent) : ""}</section>` : ""}`;
  }

  function render(focus) {
    if (signal.aborted) return;
    root.innerHTML = `<div class="aui" aria-busy="${state.busy}">${!user ? `<section class="aui-empty"><h1>登入後管理文章</h1><p>文章工作台僅供作者管理自己的內容。</p><a class="aui-button aui-primary" href="/publisher">前往登入</a></section>` : state.article ? articleView() : listView()}</div>`;
    if (focus) root.querySelector(focus)?.focus();
  }

  async function run(task, focus) {
    if (state.busy) return;
    const activeAction = document.activeElement?.dataset.articleAction;
    state.busy = true;
    state.error = null;
    state.notice = "";
    render();
    try { await task(); }
    catch (error) {
      if (error.name === "AbortError") return;
      if (error.code === "REVISION_CONFLICT" || error.code === "ARTICLE_DRAFT_STATE_CONFLICT") {
        clearPreview();
        state.conflict = true;
        state.error = { ...error, message: "文章的伺服器版本已更新。請取得最新版本，再確認你的修改。" };
      } else if (error.code === "PREVIEW_STALE") {
        clearPreview();
        state.error = { ...error, message: "查核結果已變更。請重新預覽目前版本，再確認發布。" };
      } else if (error.status === 401) {
        state.error = { status: 401, message: "登入已失效。請保留本頁，重新登入後再繼續。" };
      } else state.error = error;
    } finally {
      state.busy = false;
      render(state.error ? ".aui-error" : focus ?? (activeAction ? `[data-article-action="${activeAction}"]` : undefined));
    }
  }

  async function loadList(more = false) {
    const cursor = more ? `&cursor=${encodeURIComponent(state.next)}` : "";
    try {
      const { data } = await call(`${endpoint}?status=${encodeURIComponent(state.status)}&limit=20${cursor}`);
      state.rows = more ? [...new Map([...state.rows, ...data.items].map(row => [row.id, row])).values()] : data.items;
      state.next = data.nextCursor;
      state.listReadFailed = false;
    } catch (error) {
      state.listReadFailed = true;
      throw error;
    } finally { state.loaded = true; }
  }

  async function readArticle(id) {
    const { data } = await call(itemPath(id));
    return data.article;
  }

  function setArticle(article) {
    state.article = article;
    state.work = fieldValues(article);
    clearPreview();
    state.conflict = false;
  }

  function clearPreview() {
    state.preview = null;
    state.cover = null;
    state.intent = null;
  }

  async function readPreview() {
    clearPreview();
    const { data } = await call(`${itemPath(state.article.id)}/preview`, { method: "POST", body: { expectedRevision: state.article.revision } });
    state.preview = data.preview;
    const expectedCover = `${itemPath(state.article.id)}/cover?revision=${state.article.revision}`;
    if (state.preview.coverPath === expectedCover && state.preview.articleId === state.article.id && state.preview.revision === state.article.revision) state.cover = "pending";
  }

  function validateDraft() {
    for (const [field, limit] of Object.entries(limits)) {
      if (count(state.work[field].trim()) > limit) throw new Error(`${labels[field]}最多 ${limit} 字。`);
    }
  }

  async function completeWrite(operation) {
    state.pending = operation;
    try {
      if (!operation.receipt) {
        const { data } = await call(operation.path, { method: operation.method, body: operation.body, headers: { "Idempotency-Key": operation.key } });
        operation.receipt = data.operation;
      }
      setArticle(await readArticle(operation.receipt.resourceId));
      state.pending = null;
      const matchingResult = state.article.revision === operation.receipt.currentRevision && state.article.status === operation.receipt.resultStatus;
      if (!matchingResult) state.notice = `原操作已確認，文章目前為${statuses[state.article.status]}。此頁已讀取最新版本。`;
      else if (operation.kind === "create") state.notice = "已建立私人文章草稿。";
      else if (operation.kind === "save") state.notice = state.article.status === "DRAFT" ? "草稿已儲存。" : "修改已儲存。";
      else {
        state.status = state.article.status;
        state.notice = operation.kind === "publish" ? "已發布這個版本。" : `文章狀態已更新為${statuses[state.article.status]}。`;
      }
    } catch (error) {
      const knownRejection = ["ENTITLEMENTS_UNAVAILABLE", "ARTICLE_RELEASE_UNAVAILABLE", "REVISION_CONFLICT", "PREVIEW_STALE"].includes(error.code) ||
        (error.status >= 400 && error.status < 500 && !operation.unknown && error.status !== 408);
      if (!operation.receipt && knownRejection) {
        state.pending = null;
        if (operation.kind === "publish") clearPreview();
        else state.intent = null;
      }
      else operation.unknown = true;
      throw error;
    }
    if (operation.preview && isEditable(state.article)) await readPreview();
  }

  async function save(withPreview) {
    validateDraft();
    if (!dirty()) {
      if (withPreview) await readPreview();
      return;
    }
    await completeWrite({ kind: "save", key: crypto.randomUUID(), path: `${itemPath(state.article.id)}/work-version`, method: "PATCH",
      body: { expectedRevision: state.article.revision, patch: patch() }, preview: withPreview });
  }

  async function applyIntent() {
    const action = state.intent;
    const { id, revision: expectedRevision } = state.article;
    const body = { expectedRevision, confirmed: true };
    if (action === "publish" && canPublish()) {
      await completeWrite({ kind: "publish", key: crypto.randomUUID(), path: `${itemPath(id)}/publish`, method: "POST",
        body: { ...body, previewToken: state.preview.previewToken } });
    } else if (allowedTransitions(state.article).includes(action) && !dirty() && !state.conflict) {
      await completeWrite({ kind: "transition", key: crypto.randomUUID(), path: `${itemPath(id)}/transitions`, method: "POST",
        body: { ...body, action } });
    }
  }

  root.addEventListener("input", event => {
    const node = event.target;
    if (!state.article || !fields.includes(node.name)) return;
    state.work[node.name] = node.value;
    clearPreview();
    root.querySelector("[data-article-preview]")?.remove();
    root.querySelector(".aui-work")?.classList.remove("aui-split");
    root.querySelector(".aui-management .aui-confirm")?.remove();
    const counter = root.querySelector(`[data-article-count="${node.name}"]`);
    if (counter) counter.textContent = `${count(node.value)}／${limits[node.name]} 字`;
    root.querySelector("[data-article-save-state]").textContent = dirty() ? "有尚未儲存的修改" : `已儲存 ${date(state.article.updatedAt)}`;
    root.querySelector('[data-article-action="save"]').disabled = !dirty() || state.conflict;
    root.querySelector('[data-article-action="preview"]').textContent = dirty() ? "儲存並預覽" : "私人預覽";
    for (const control of root.querySelectorAll('.aui-management [data-article-action="intent"]')) control.disabled = dirty() || state.conflict;
  }, { signal });

  function noteCover(event) {
    if (!event.target.matches?.("[data-article-cover]") || !state.preview) return;
    const loaded = event.type === "load";
    if (loaded ? state.cover !== "pending" : state.cover === "failed") return;
    state.cover = loaded ? "loaded" : "failed";
    if (!loaded) {
      event.target.remove();
      if (state.intent === "publish") state.intent = null;
    }
    const validation = root.querySelector("[data-article-validation]");
    if (validation) validation.outerHTML = validationView();
  }
  root.addEventListener("load", noteCover, { signal, capture: true });
  root.addEventListener("error", noteCover, { signal, capture: true });

  root.addEventListener("submit", event => {
    if (!event.target.matches("[data-article-form]")) return;
    event.preventDefault();
    if (!blocked() && !state.conflict) void run(() => save(false), '[data-article-action="preview"]');
  }, { signal });
  root.addEventListener("click", event => {
    const control = event.target.closest("[data-article-action]");
    if (!control || state.busy) return;
    const { articleAction: action, id } = control.dataset;
    if (action === "retry" && state.pending) void run(() => completeWrite(state.pending), state.pending.preview ? "#article-preview-heading" : "[data-article-heading]");
    if (state.pending) return;
    if (action === "create") void run(() => completeWrite({ kind: "create", key: crypto.randomUUID(), path: endpoint, method: "POST", body: { draft: {} } }), "#article-title");
    if (action === "open") void run(async () => setArticle(await readArticle(id)), "[data-article-heading]");
    if (action === "refresh" || action === "more") void run(() => loadList(action === "more"));
    if (action === "status" && Object.hasOwn(statuses, id) && state.status !== id) {
      state.status = id;
      state.rows = [];
      state.next = null;
      state.loaded = false;
      state.listReadFailed = false;
      void run(() => loadList(), `[data-article-action="status"][data-id="${id}"]`);
    }
    if (action === "back" && (!dirty() || window.confirm("離開後，這次未儲存的修改會被捨棄。確定返回文章清單？"))) {
      state.article = null;
      clearPreview();
      state.conflict = false;
      state.rows = [];
      state.loaded = false;
      void run(() => loadList(), "[data-article-heading]");
    }
    if (action === "preview" && !state.conflict) void run(() => save(true), "#article-preview-heading");
    if (action === "close-preview") { clearPreview(); render('[data-article-action="preview"]'); }
    if (action === "intent" && (id === "publish" ? canPublish() : allowedTransitions(state.article).includes(id) && !dirty() && !state.conflict)) {
      state.intent = id;
      render("#article-confirm-heading");
    }
    if (action === "cancel-intent") {
      const intent = state.intent;
      state.intent = null;
      render(`[data-article-action="intent"][data-id="${intent}"]`);
    }
    if (action === "confirm-intent" && state.intent) void run(applyIntent, "[data-article-heading]");
    if (action === "rebase") void run(async () => {
      const changes = patch(), current = await readArticle(state.article.id);
      if (!isEditable(current) && Object.keys(changes).length) throw new Error("文章狀態已變更。未儲存的文字仍保留在本頁，可先複製。");
      setArticle(current);
      for (const [field, value] of Object.entries(changes)) state.work[field] = value ?? "";
      state.notice = "已讀取新版。請確認保留的修改，再決定是否儲存。";
    }, "#article-title");
  }, { signal });
  root.addEventListener("click", event => {
    const link = event.target.closest('a[href="/publisher"]:not([target])');
    if (!link || event.button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    navigate("/publisher");
  }, { signal });
  window.addEventListener("beforeunload", event => {
    if (dirty() || state.pending) { event.preventDefault(); event.returnValue = ""; }
  }, { signal });
  window.addEventListener("pagehide", event => { if (!event.persisted) controller.abort(); }, { signal, once: true });
  if (user) await run(() => loadList());
  else render();
  return () => controller.abort();
}
