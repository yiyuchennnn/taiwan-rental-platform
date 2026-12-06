import { escapeHtml as escape } from './renter-pages.mjs';

const categories = { RENTAL_KNOWLEDGE: '租屋知識', LIVING: '生活分享', OTHER: '其他' };
const date = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeZone: 'Asia/Taipei' });
const articleUrl = id => `/articles/${encodeURIComponent(id)}`;
const coverUrl = ({ publicId, coverPath }) => coverPath === `/api/v1/articles/${publicId}/cover` ? coverPath : '';

function articleTime(article) {
  const published = article.publishedAt;
  if (!published || !Number.isFinite(Date.parse(published))) return '';
  const label = article.firstPublishedAt === published ? '發布' : '重新發布';
  return `<time datetime="${escape(published)}">${label} ${escape(date.format(new Date(published)))}</time>`;
}

function articleCover(article, lazy = false) {
  const path = coverUrl(article);
  return path ? `<img src="${escape(path)}" alt="" width="960" height="540"${lazy ? ' loading="lazy"' : ' fetchpriority="high"'} decoding="async">` : '';
}

function listItem(article) {
  return `<li class="ar-card"><a href="${articleUrl(article.publicId)}">
    <div class="ar-cover">${articleCover(article, true)}</div><div class="ar-card-content">
      <p class="ar-meta">${escape(categories[article.category])}${articleTime(article)}</p>
      <h2>${escape(article.title)}</h2><p>${escape(article.summary)}</p>
      <span class="ar-card-link" aria-hidden="true">閱讀文章 →</span>
    </div>
  </a></li>`;
}

export function renderArticleReader({ article, list, error, cursor, detail = false }) {
  if (error) {
    const unavailable = error.status === 404 ? '這篇文章目前無法查看' : '暫時無法讀取文章';
    const description = error.status === 404 ? '這篇文章可能已下架。你可以回到文章列表。'
      : error.status === 400 ? '請回到文章列表，再從第一頁開始。' : '目前無法確認文章的公開狀態，請稍後再試。';
    return { title: unavailable, body: `<div class="ar ar-message"><h1>${unavailable}</h1><p>${description}</p>
      <div class="ar-footer">${detail || cursor || error.status === 400 ? '<a class="ar-action" href="/articles">回文章列表</a>' : ''}<a class="ar-back" href="/search">前往找房 →</a></div></div>` };
  }
  if (detail && article) {
    return { title: article.title, body: `<div class="ar ar-detail"><a class="ar-back" href="/articles">← 所有租屋文章</a>
      <article><header class="ar-title"><p class="ar-meta">${escape(categories[article.category])}${articleTime(article)}</p><h1>${escape(article.title)}</h1>
        ${article.summarySource === 'AUTHOR' ? `<p class="ar-summary">${escape(article.summary)}</p>` : ''}</header>
        <div class="ar-cover">${articleCover(article)}</div>
        <div class="ar-prose">${escape(article.bodyText)}</div>
      </article><div class="ar-footer"><a class="ar-action" href="/articles">瀏覽其他文章</a><a class="ar-back" href="/search">前往找房 →</a></div></div>` };
  }
  const items = list?.items ?? [];
  const incompleteCopy = list?.nextCursor ? '部分文章需要重新確認。你仍可繼續查看下一段。' : '部分文章需要重新確認公開狀態，請稍後再試。';
  const body = items.length ? `<ul class="ar-grid" aria-label="已公開文章">${items.map(listItem).join('')}</ul>`
    : `<section class="ar-message"><h2>${list?.incomplete ? '本段沒有可確認的文章' : '目前沒有可閱讀的文章'}</h2><p>${list?.incomplete ? incompleteCopy : '有文章公開後，會顯示在這裡。你也可以前往找房。'}</p></section>`;
  const next = list?.nextCursor ? `<a class="ar-action" href="/articles?cursor=${encodeURIComponent(list.nextCursor)}">下一段文章 →</a>` : '';
  return { title: '租屋文章', body: `<div class="ar"><header class="ar-title"><h1>租屋文章</h1><p class="ar-summary">整理租屋資訊與居住分享。</p></header>${body}
    <div class="ar-footer">${cursor ? '<a class="ar-back" href="/articles">回第一頁</a>' : '<a class="ar-back" href="/search">前往找房 →</a>'}${next}</div></div>` };
}
