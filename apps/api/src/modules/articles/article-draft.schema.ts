import { z } from "zod";
import { textField } from "../listings/input-rules.js";
import { revisionSchema } from "../listings/content-command.schema.js";

// Reuse visible-grapheme limits and additionally reject an unfinished HTML tag.
// This slice is PLAIN_TEXT: Markdown and URLs are not interpreted or executed.
const articleText = (max: number) => textField(max)
  .refine(value => !/<\/?[A-Za-z!][^>]*(?:>|$)/u.test(value), "不接受 HTML／可執行標記")
  .nullable().optional();
export const memberArticleCategory = z.enum(["RENTAL_KNOWLEDGE", "LIVING", "OTHER"]);
const articleStatus = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED", "TRASHED"]);
const previewToken = z.string().regex(/^[a-f0-9]{64}$/);

export const articleDraftPatchSchema = z.object({
  title: articleText(80),
  summary: articleText(300),
  category: memberArticleCategory.nullable().optional(),
  bodyText: articleText(20000),
}).strict();
export const createArticleDraftSchema = z.object({ draft: articleDraftPatchSchema }).strict();
export const saveArticleDraftSchema = z.object({ expectedRevision: revisionSchema, patch: articleDraftPatchSchema }).strict();
export const previewArticleDraftSchema = z.object({ expectedRevision: revisionSchema }).strict();
export const trashArticleDraftSchema = z.object({
  expectedRevision: revisionSchema, action: z.literal("trash"), confirmed: z.literal(true),
}).strict();
export const transitionArticleSchema = trashArticleDraftSchema.extend({
  action: z.enum(["archive", "to-draft", "trash", "restore"]),
});
export const publishArticleSchema = z.object({
  expectedRevision: revisionSchema, previewToken, confirmed: z.literal(true),
}).strict();
export const listArticleDraftsSchema = z.object({
  status: articleStatus.default("DRAFT"),
  cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict();

// Output whitelist for the root contract exporter; no owner/session/proof data.
export const articleDraftDtoSchema = z.object({
  id: z.uuid(), revision: z.number().int().positive(), status: articleStatus,
  format: z.literal("PLAIN_TEXT"), title: z.string().nullable(), summary: z.string().nullable(),
  category: memberArticleCategory.nullable(), bodyText: z.string().nullable(),
  publicId: z.uuid().optional(), firstPublishedAt: z.iso.datetime().optional(),
  moderationStatus: z.enum(["SUSPENDED", "BLOCKED"]).optional(),
  archiveReason: z.enum(["MANUAL", "ACCOUNT_SELF_PAUSE", "RECOVERED"]).optional(),
  trashedAt: z.iso.datetime().nullable(), recoveryUntil: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).strict();

export const articleDraftPreviewSchema = z.object({
  articleId: z.uuid(), revision: revisionSchema, format: z.literal("PLAIN_TEXT"),
  title: z.string().nullable(), summary: z.string().nullable(),
  summarySource: z.enum(["AUTHOR", "BODY_EXCERPT", "NONE"]),
  category: memberArticleCategory.nullable(), bodyText: z.string().nullable(),
  previewToken: previewToken.optional(), coverPath: z.string().optional(),
  validation: z.object({
    confirmedTextRulesPassed: z.boolean(), publicationAllowed: z.boolean(),
    issues: z.array(z.object({
      code: z.enum(["REQUIRED_FIELD", "INVALID_FIELD", "ARTICLE_COVER_REQUIRED", "PUBLISHER_VERIFICATION_UNAVAILABLE",
        "ARTICLE_RELEASE_UNAVAILABLE", "CONTENT_QUOTA_EXCEEDED", "ARTICLE_RESTRICTED"]),
      path: z.enum(["title", "summary", "category", "bodyText", "cover", "publisher"]),
    }).strict()),
  }).strict(),
}).strict();

export const articleDraftOperationReceiptSchema = z.object({
  id: z.uuid(),
  type: z.enum(["CREATE_ARTICLE_DRAFT", "SAVE_ARTICLE_DRAFT", "TRASH_ARTICLE_DRAFT", "PUBLISH_ARTICLE", "TRANSITION_ARTICLE"]),
  state: z.literal("COMPLETED"), resourceId: z.uuid(), currentRevision: z.number().int().positive(),
  resultStatus: articleStatus, safeNextAction: z.literal("RELOAD_CONTENT"),
}).strict();

export const articleDraftListSchema = z.object({
  items: z.array(articleDraftDtoSchema), nextCursor: z.uuid().nullable(),
}).strict();

export const publicArticleSchema = z.object({
  publicId: z.uuid(), revision: revisionSchema, format: z.literal("PLAIN_TEXT"),
  title: articleText(80).unwrap().unwrap(), summary: articleText(300).unwrap().unwrap(),
  summarySource: z.enum(["AUTHOR", "BODY_EXCERPT"]),
  category: memberArticleCategory, bodyText: articleText(20000).unwrap().unwrap(),
  coverPath: z.string(), firstPublishedAt: z.iso.datetime(), publishedAt: z.iso.datetime(),
}).strict();

export const publicArticleQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(20).default(12), cursor: z.uuid().optional(),
}).strict();
export const publicArticleCardSchema = publicArticleSchema.omit({ bodyText: true });
export const publicArticleListSchema = z.object({
  items: z.array(publicArticleCardSchema), nextCursor: z.uuid().nullable(), incomplete: z.boolean(),
}).strict();
