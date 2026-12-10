const fields = [
  ["EMAIL", "Email 控制權"],
  ["PUBLISHER", "刊登身分及授權"],
  ["ADDRESS", "地址及出租單位"],
  ["PHONE", "電話控制權"],
  ["LINE", "LINE 控制權"],
];

const publicationFields = new Map([
  ["PUBLICATION_PRIVACY", {
    key: "privacy", label: "公開地址與隱私",
    guidance: "核對預計公開的地址範圍、房源文字與照片，確認符合已取得的公開同意。",
  }],
  ["PUBLICATION_DUPLICATE_UNIT", {
    key: "duplicateUnit", label: "重複出租單位",
    guidance: "比對實際出租單位與既有刊登。相同門牌的分租房間，需核對是否為同一個出租單位。",
  }],
  ["PUBLICATION_IMAGE_RIGHTS", {
    key: "imageRights", label: "照片使用權",
    guidance: "核對此版本預計公開的每張照片及其使用權，包含封面。",
  }],
]);

const stateLabels = new Map([
  ["MISSING_INPUT", "缺少可核對的資料"],
  ["PENDING", "待查核"],
  ["VERIFIED", "查核通過"],
  ["EXPIRED", "已到期"],
  ["REVOKED", "已撤銷"],
]);

const listingLabels = new Map([
  ["DRAFT", "草稿"],
  ["PUBLISHED", "已公開"],
  ["ARCHIVED", "已封存"],
  ["TRASHED", "回收區"],
]);

const displayDate = new Intl.DateTimeFormat("zh-TW", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei",
});

function reviewField(kind, name, state, action, onDecision) {
  const row = document.createElement("div");
  const label = document.createElement("dt");
  label.textContent = name;
  const info = document.createElement("dd");
  const status = document.createElement("span");
  status.className = "sreview-badge";
  status.textContent = stateLabels.get(state) ?? "狀態待確認";
  if (state === "VERIFIED") status.dataset.passed = "true";
  info.append(status);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action === "APPROVE" ? "記錄通過" : "撤銷結果";
    button.setAttribute("aria-label", `${button.textContent} ${name}`);
    button.addEventListener("click", () => onDecision({ kind, name, action }, button));
    info.append(button);
  }
  row.append(label, info);
  return row;
}

function displayCase(panel, current, onDecision) {
  const reference = panel.querySelector("[data-review-reference]");
  reference.textContent = current.caseReference;
  const listing = panel.querySelector("[data-review-listing]");
  listing.textContent = `${listingLabels.get(current.listingState) ?? "狀態待確認"} · 版本 ${current.listingRevision}`;
  const expiry = panel.querySelector("[data-review-expiry]");
  const date = new Date(current.expiresAt ?? "");
  const validDeadline = Number.isFinite(date.valueOf());
  const open = validDeadline && date.valueOf() > Date.now();
  expiry.hidden = !validDeadline;
  if (!expiry.hidden) expiry.querySelector("time").textContent = displayDate.format(date);
  const closed = panel.querySelector("[data-review-closed]");
  closed.hidden = open;
  if (!open) closed.textContent = validDeadline
    ? "本次查核期限已結束。請由預備站管理人員檢查案件設定。"
    : "查核期限待確認。請由預備站管理人員檢查案件設定。";

  const readyForReview = ["DRAFT", "ARCHIVED"].includes(current.listingState);
  const renderField = (kind, label, state) => {
    const action = state === "VERIFIED" ? "REVOKE" : readyForReview && ["PENDING", "EXPIRED", "REVOKED"].includes(state) ? "APPROVE" : null;
    return reviewField(kind, label, state, open ? action : null, onDecision);
  };
  panel.querySelector("[data-review-fields]").replaceChildren(...fields.map(([kind, label]) =>
    renderField(kind, label, current.review?.[kind.toLowerCase()])));

  const publication = panel.querySelector("[data-review-publication]");
  const publicationReview = current.publicationReview ?? {};
  const publicationRows = [...publicationFields]
    .filter(([, { key }]) => Object.hasOwn(publicationReview, key))
    .map(([kind, { key, label }]) => renderField(kind, label, publicationReview[key]));
  publication.querySelector("[data-review-publication-fields]").replaceChildren(...publicationRows);
  publication.hidden = publicationRows.length === 0;
  panel.hidden = false;
}

export async function mountStagingReview({ root, api, session }) {
  root.innerHTML = `<div class="sreview">
    <header class="sreview-heading"><h1>預備站刊登查核</h1><p>請私下和刊登者核對案件目前版本及證明，再記錄分項結果。發布仍須另外核對完整條件。</p></header>
    <div class="sreview-status" data-review-status role="status"></div>
    <section class="sreview-case" aria-labelledby="staging-review-case" data-review-case hidden>
      <div class="sreview-case-header">
        <div><h2 id="staging-review-case">案件 <span data-review-reference></span></h2><p data-review-listing></p></div>
        <p data-review-expiry>案件期限 <time></time></p>
      </div>
      <p class="sreview-closed" data-review-closed hidden></p>
      <dl class="sreview-fields" data-review-fields></dl>
      <section aria-labelledby="staging-review-publication" data-review-publication hidden>
        <div class="sreview-publication-heading">
          <h3 id="staging-review-publication">發布前查核</h3>
          <p>此處留存查核結果與內部紀錄代碼。原始證明留在公司受控的位置。</p>
        </div>
        <dl class="sreview-fields" data-review-publication-fields></dl>
      </section>
    </section>
    <form class="sreview-decision" aria-labelledby="staging-review-decision" data-review-decision hidden>
      <h2 id="staging-review-decision"></h2>
      <p data-review-decision-context></p>
      <p data-review-decision-guidance hidden></p>
      <label for="staging-review-evidence">內部紀錄代碼</label>
      <input id="staging-review-evidence" name="reference" required maxlength="80" pattern="[A-Za-z0-9][A-Za-z0-9._:\\-]{0,79}" autocomplete="off" aria-describedby="staging-review-reference-hint">
      <p class="sreview-hint" id="staging-review-reference-hint">請填公司留存的紀錄編號。證件、門牌及電話留在原本的受控位置。</p>
      <label for="staging-review-password">目前查核帳號密碼</label>
      <input id="staging-review-password" name="password" type="password" required autocomplete="current-password">
      <label class="sreview-confirm"><input type="checkbox" name="confirmed" required><span data-review-confirm></span></label>
      <div class="sreview-actions">
        <button type="submit" data-review-submit></button>
        <button type="button" data-review-cancel>取消</button>
      </div>
    </form>
    <div class="sreview-actions">
      <button type="button" data-review-refresh hidden>更新案件狀態</button>
      <a href="/publisher" data-review-login hidden>前往登入</a>
    </div>
  </div>`;

  const status = root.querySelector("[data-review-status]");
  const panel = root.querySelector("[data-review-case]");
  const refresh = root.querySelector("[data-review-refresh]");
  const login = root.querySelector("[data-review-login]");
  const form = root.querySelector("[data-review-decision]");
  const submit = form.querySelector("[data-review-submit]");
  const cancel = form.querySelector("[data-review-cancel]");
  let decision;
  let decisionOpener;
  let working = false;

  function closeDecision(returnFocus = false) {
    form.hidden = true;
    form.reset();
    decision = undefined;
    if (returnFocus) decisionOpener?.focus();
    decisionOpener = undefined;
  }

  function openDecision(selected, button, listingRevision) {
    if (working) return;
    closeDecision();
    decision = { kind: selected.kind, action: selected.action, expectedRevision: listingRevision };
    decisionOpener = button;
    const approving = selected.action === "APPROVE";
    form.querySelector("h2").textContent = approving ? `記錄通過 · ${selected.name}` : `撤銷結果 · ${selected.name}`;
    form.querySelector("[data-review-decision-context]").textContent = `房源版本 ${listingRevision}`;
    const guidance = form.querySelector("[data-review-decision-guidance]");
    guidance.textContent = approving ? publicationFields.get(selected.kind)?.guidance ?? "" : "";
    guidance.hidden = !guidance.textContent;
    form.querySelector("[data-review-confirm]").textContent = approving
      ? "我已核對此版本的實際資料與證明，並確認自己有權審查此項。"
      : "我確認要撤銷此項查核結果，並已記錄撤銷理由。";
    submit.textContent = approving ? "確認記錄通過" : "確認撤銷結果";
    form.hidden = false;
    form.elements.reference.focus();
  }

  const prompt = () => {
    status.textContent = "請先登入受指派的查核帳號，登入後再開啟這個頁面。";
    login.hidden = false;
    refresh.hidden = true;
  };

  if (!session) {
    prompt();
    return;
  }

  async function load(message = "") {
    working = true;
    closeDecision();
    refresh.disabled = true;
    panel.hidden = true;
    status.textContent = "正在核對案件狀態。";
    try {
      const response = await api("/api/v1/staging/review");
      const current = response?.data;
      if (typeof current?.caseReference !== "string" || !Number.isInteger(current.listingRevision) || current.listingRevision < 1) {
        throw new Error("Unexpected review response");
      }
      displayCase(panel, current, (selected, button) => openDecision(selected, button, current.listingRevision));
      status.textContent = message || "已讀取案件狀態。";
      refresh.hidden = false;
    } catch (error) {
      if (error.status === 401) prompt();
      else if (error.status === 403 || error.status === 404) {
        status.textContent = "目前沒有可開啟的查核案件。請由預備站管理人員確認案件及查核權限。";
        refresh.hidden = true;
      } else {
        status.textContent = "暫時無法讀取案件，請稍後重試。";
        refresh.hidden = false;
      }
    } finally {
      refresh.disabled = false;
      working = false;
    }
  }

  cancel.addEventListener("click", () => closeDecision(true));
  refresh.addEventListener("click", () => load());
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!decision || working) return;
    const body = { ...decision, reference: form.elements.reference.value, confirmed: form.elements.confirmed.checked, password: form.elements.password.value };
    form.elements.password.value = "";
    working = true;
    submit.disabled = true;
    cancel.disabled = true;
    refresh.disabled = true;
    status.textContent = "正在確認並記錄查核結果。";
    try {
      await api("/api/v1/staging/review/decisions", { method: "POST", body });
      await load("伺服器已記錄查核結果。請確認下方的最新狀態。");
    } catch (error) {
      if (error.status === 401) {
        closeDecision();
        panel.hidden = true;
        prompt();
      } else if (error.status === 403 || error.status === 400) {
        status.textContent = "無法記錄查核結果。請核對目前密碼、紀錄代碼及查核權限。";
        form.elements.password.focus();
      } else if (error.status === 429) {
        status.textContent = "查核操作次數過多，請等一分鐘後重試。";
      } else if (error.status === 410) {
        await load("本次查核的期限已結束。");
      } else {
        const message = error.status === 409 ? "案件或內容版本已更新。請依目前狀態重新查核。"
          : "此次操作的結果待確認。已取得目前案件狀態，請核對後再決定是否重新送出。";
        await load(message);
      }
    } finally {
      submit.disabled = false;
      cancel.disabled = false;
      refresh.disabled = false;
      working = false;
    }
  });
  await load();
}
