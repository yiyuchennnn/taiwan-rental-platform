const csrfNames = ["__Host-xinan-csrf", "xinan-dev-csrf"];
const csrfToken = () => document.cookie.split(";").map(entry => entry.trim().split("=", 2))
  .find(([name]) => csrfNames.includes(name))?.[1];

export async function api(path, options = {}) {
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin || !/^\/(api\/v1|web)\//.test(url.pathname)) {
    throw new Error("不支援此站內 API 路徑");
  }
  const { signal, method = "GET", headers: customHeaders } = options;
  const headers = new Headers(customHeaders);
  headers.set("Accept", "application/json");
  let { body } = options;
  if (body != null && !(body instanceof Blob) && !(body instanceof FormData) && typeof body !== "string") {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(body);
  }
  if (!["GET", "HEAD"].includes(method.toUpperCase())) {
    const token = csrfToken();
    if (token) headers.set("X-CSRF-Token", token);
  }
  const response = await fetch(url, { method, headers, body, signal, credentials: "same-origin", redirect: "error" });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (response.ok) return data;
  const error = new Error(data?.error?.message ?? "服務暫時無法使用，請稍後再試");
  error.status = response.status;
  error.code = data?.error?.code;
  error.details = data?.error?.details;
  throw error;
}

const root = document.querySelector("#publisher-root");
if (root) {
  const mount = async () => {
    try {
      const account = (await api("/web/auth/me"))?.data;
      const session = account?.user ?? null;
      const navigate = path => location.assign(path);
      if (root.closest('[data-page="article"]')) {
        const { mountArticleWorkspace } = await import("./article-workspace.js");
        await mountArticleWorkspace({ root, api, session, navigate });
      } else if (root.closest('[data-page="staging-review"]')) {
        const { mountStagingReview } = await import("./staging-review.js");
        await mountStagingReview({ root, api, session });
      } else {
        const { mountPublisher } = await import("./publisher.js");
        await mountPublisher({ root, api, session, navigate, stagingReviewAvailable: account?.stagingReviewAvailable === true });
      }
    } catch {
      const message = document.createElement("p");
      message.setAttribute("role", "alert");
      message.textContent = "暫時無法載入刊登工作台。請重新整理後再試。";
      root.replaceChildren(message);
    }
  };
  void mount();
}
