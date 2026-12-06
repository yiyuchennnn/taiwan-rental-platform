import { expect, test } from "vitest";
import {
  articleDraftPatchSchema, createArticleDraftSchema, listArticleDraftsSchema,
  saveArticleDraftSchema, trashArticleDraftSchema,
} from "../src/modules/articles/article-draft.schema.js";

test("an incomplete private draft may omit every publication field; explicit null clears values", () => {
  expect(createArticleDraftSchema.parse({ draft: {} })).toEqual({ draft: {} });
  expect(articleDraftPatchSchema.parse({ title: null, summary: null, category: null, bodyText: null }))
    .toEqual({ title: null, summary: null, category: null, bodyText: null });
});

test.each([
  ["title", 80], ["summary", 300], ["bodyText", 20000],
] as const)("%s uses the confirmed %i visible-grapheme bound, including combined emoji", (field, max) => {
  const grapheme = "👩🏽‍💻";
  expect(articleDraftPatchSchema.parse({ [field]: ` ${grapheme.repeat(max)} ` })[field]).toBe(grapheme.repeat(max));
  expect(articleDraftPatchSchema.safeParse({ [field]: grapheme.repeat(max + 1) }).success).toBe(false);
  expect(articleDraftPatchSchema.safeParse({ [field]: " \n\t " }).success).toBe(false);
});

test("plain-text storage preserves internal paragraph breaks and literal Markdown rather than executing it", () => {
  const bodyText = "# 標題\n\n第一段\n第二段\n- 文字清單\n[文字連結](https://example.test/租屋)";
  expect(articleDraftPatchSchema.parse({ bodyText }).bodyText).toBe(bodyText);
  expect(articleDraftPatchSchema.parse({ bodyText: "甲\n乙" }).bodyText).toBe("甲\n乙");
});

test.each([
  "<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<!--評論-->", "<iframe src=evil",
  "<SCRIPT", "</style", "<svg/onload=alert(1)", "一般文字 <b>粗體</b>",
])("refuses executable or unfinished HTML input without a renderer: %s", bodyText => {
  expect(articleDraftPatchSchema.safeParse({ bodyText }).success).toBe(false);
});

test.each(["RENTAL_KNOWLEDGE", "LIVING", "OTHER"]) ("allows member classification %s", category => {
  expect(articleDraftPatchSchema.parse({ category }).category).toBe(category);
});

test.each([
  { category: "PLATFORM_NEWS" }, { ownerId: "another-user" }, { status: "PUBLISHED" },
  { coverAssetId: "an-image" }, { images: [] }, { relatedListingIds: [] }, { format: "HTML" },
  { bodyHtml: "<p>不允許</p>" }, { videoUrl: "https://example.test/video" }, { plan: "FLAGSHIP" },
])("rejects unsupported privilege, media and format fields: %j", draft => {
  expect(createArticleDraftSchema.safeParse({ draft }).success).toBe(false);
});

test("commands are strict, revision checked and trash explicitly confirmed", () => {
  expect(saveArticleDraftSchema.safeParse({ patch: {} }).success).toBe(false);
  expect(saveArticleDraftSchema.safeParse({ expectedRevision: 0, patch: {} }).success).toBe(false);
  expect(saveArticleDraftSchema.safeParse({ expectedRevision: 1.5, patch: {} }).success).toBe(false);
  expect(trashArticleDraftSchema.safeParse({ expectedRevision: 1, action: "trash" }).success).toBe(false);
  expect(trashArticleDraftSchema.safeParse({ expectedRevision: 1, action: "trash", confirmed: false }).success).toBe(false);
  expect(trashArticleDraftSchema.safeParse({ expectedRevision: 1, action: "restore", confirmed: true }).success).toBe(false);
  expect(trashArticleDraftSchema.parse({ expectedRevision: 1, action: "trash", confirmed: true })).toBeDefined();
});

test("private list defaults and bounded pagination reject unrelated public filters", () => {
  expect(listArticleDraftsSchema.parse({})).toEqual({ status: "DRAFT", limit: 20 });
  expect(listArticleDraftsSchema.parse({ status: "TRASHED", limit: "50" })).toEqual({ status: "TRASHED", limit: 50 });
  expect(listArticleDraftsSchema.safeParse({ limit: "51" }).success).toBe(false);
  expect(listArticleDraftsSchema.safeParse({ limit: "0" }).success).toBe(false);
  expect(listArticleDraftsSchema.parse({ status: "PUBLISHED" })).toEqual({ status: "PUBLISHED", limit: 20 });
  expect(listArticleDraftsSchema.safeParse({ status: "DELETED" }).success).toBe(false);
  expect(listArticleDraftsSchema.safeParse({ ownerId: "other" }).success).toBe(false);
});
