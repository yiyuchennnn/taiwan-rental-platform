import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { registerSchema } from "../src/modules/auth/auth.schema.js";
import { parseStagingConnection, stagingDatabaseName } from "./reset-staging-publisher-password.js";

class AccountRemovalError extends Error {}

const reasons: Record<string, string> = {
  media: "仍有房源照片引用",
  uploads: "仍有圖片物件、未完成清理或其他帳號的圖片紀錄",
  replacements: "有圖片替換紀錄",
  history: "有文章、公開、查核或帳戶歷史",
  shared: "有實體房屋或其他帳號的房源操作紀錄",
  entitlements: "有註冊以外的會員權益",
};

/** Removes only a disposable staging account with a known private draft and no external work remaining. */
export async function clearStagingTestAccount(client: Client, email: string, expectedDraft: string, expectedPlan?: string) {
  const member = registerSchema.shape.email.safeParse(email);
  const title = expectedDraft.trim();
  if (!member.success || !title || title.length > 320) throw new AccountRemovalError("請核對原註冊 Email 與草稿名稱。");
  const { rows: [database] } = await client.query<{ name: string }>("SELECT current_database() AS name");
  if (database?.name !== stagingDatabaseName) throw new AccountRemovalError("資料庫名稱與信安預備庫不符。");

  await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  let committing = false;
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [user] } = await client.query<{ id: string }>(`
      SELECT id FROM public."User" WHERE email = $1 AND "isActive" AND "accountState" = 'ACTIVE'
        AND role IN ('RENTER', 'PUBLISHER') AND "emailVerifiedAt" IS NULL
        AND "contactVerifiedAt" IS NULL AND "publisherVerifiedAt" IS NULL FOR UPDATE
    `, [member.data.toLowerCase()]);
    if (!user) throw new AccountRemovalError("找不到符合條件的測試會員。請核對原 Email 或確認是否已清除。");
    const { rows: drafts } = await client.query<{
      id: string; title: string | null; revision: number; disposable: boolean;
    }>(`
      SELECT id, title, revision, (status = 'DRAFT' AND "moderationStatus" = 'NONE'
        AND "publicationHistory" = 'NEVER' AND "firstPublishedAt" IS NULL
        AND "publishedAt" IS NULL AND "propertyId" IS NULL) AS disposable
      FROM public."Listing" WHERE "publisherId" = $1 ORDER BY id FOR UPDATE
    `, [user.id]);
    if (!drafts.some(draft => draft.title === title)) throw new AccountRemovalError("此帳號找不到指定草稿。請核對原 Email 和草稿名稱。");
    if (drafts.some(draft => !draft.disposable)) throw new AccountRemovalError("帳號含非單純測試草稿，請先確認這些房源的保存責任。");
    const listingIds = drafts.map(draft => draft.id);
    const keys = [user.id, listingIds];
    const { rows: [blocked] } = await client.query<Record<string, boolean>>(`
      SELECT
        EXISTS (SELECT 1 FROM public."ListingMedia" WHERE "listingId" = ANY($2::text[])) AS media,
        EXISTS (SELECT 1 FROM public."MediaUpload" u WHERE (u."ownerId" = $1 OR u."listingId" = ANY($2::text[]))
          AND (u."ownerId" <> $1 OR u.state <> 'DELETED' OR EXISTS (SELECT 1 FROM public."MediaAsset" a WHERE a.id = u.id))) AS uploads,
        EXISTS (SELECT 1 FROM public."MediaReplacement" r JOIN public."MediaUpload" u ON u.id IN (r."uploadId", r."retiredUploadId")
          WHERE u."ownerId" = $1 OR u."listingId" = ANY($2::text[])) AS replacements,
        (EXISTS (SELECT 1 FROM public."ListingPublication" WHERE "listingId" = ANY($2::text[])) OR
          EXISTS (SELECT 1 FROM public."ListingVerificationDecision" WHERE "ownerId" = $1 OR "sourceActorReference" = $1
            OR "scopeId" = $1 OR "scopeId" = ANY($2::text[])) OR
          EXISTS (SELECT 1 FROM public."AccountLifecycleEvent" WHERE "userId" = $1 OR "affectedListingIds" && $2::text[]) OR
          EXISTS (SELECT 1 FROM public."ArticleDraft" WHERE "ownerId" = $1) OR
          EXISTS (SELECT 1 FROM public."ArticleDraftOperation" WHERE "ownerId" = $1)) AS history,
        (EXISTS (SELECT 1 FROM public."Property" WHERE "createdById" = $1) OR
          EXISTS (SELECT 1 FROM public."ContentOperation" WHERE ("ownerId" = $1) <> ("listingId" = ANY($2::text[]))) OR
          EXISTS (SELECT 1 FROM public."ListingPreview" WHERE ("ownerId" = $1) <> ("listingId" = ANY($2::text[])))) AS shared,
        (EXISTS (SELECT 1 FROM public."EntitlementPeriod" WHERE "userId" = $1) OR
          EXISTS (SELECT 1 FROM public."EntitlementAccount" WHERE "userId" = $1 AND provenance <> 'REGISTRATION')) AS entitlements
    `, keys);
    const blockers = Object.keys(reasons).filter(key => blocked[key]).map(key => reasons[key]);
    if (blockers.length) throw new AccountRemovalError(`預檢停止。${blockers.join('、')}，請先完成個案清理。`);

    const receipt = createHash("sha256").update(JSON.stringify([user.id, drafts])).digest("hex");
    if (!expectedPlan) {
      await client.query("ROLLBACK");
      return { receipt, drafts: drafts.length, deleted: false };
    }
    if (expectedPlan !== receipt) throw new AccountRemovalError("預檢後帳號或草稿已變更。請重新核對再執行。");

    await client.query(`DELETE FROM public."ContentEvent" WHERE "listingId" = ANY($2::text[]) OR "operationId" IN
      (SELECT id FROM public."ContentOperation" WHERE "ownerId" = $1)`, keys);
    await client.query(`DELETE FROM public."ContentOperation" WHERE "ownerId" = $1`, [user.id]);
    await client.query(`DELETE FROM public."ListingPreview" WHERE "ownerId" = $1 OR "listingId" = ANY($2::text[])`, keys);
    await client.query(`DELETE FROM public."MediaUpload" WHERE "ownerId" = $1 AND state = 'DELETED'`, [user.id]);
    await client.query(`DELETE FROM public."Listing" WHERE "publisherId" = $1 AND id = ANY($2::text[])`, keys);
    await client.query(`DELETE FROM public."EntitlementAccount" WHERE "userId" = $1 AND provenance = 'REGISTRATION'`, [user.id]);
    const removed = await client.query(`DELETE FROM public."User" WHERE id = $1`, [user.id]);
    if (removed.rowCount !== 1) throw new AccountRemovalError("刪除的帳號數目不符，已停止。");
    committing = true;
    await client.query("COMMIT");
    return { drafts: drafts.length, deleted: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (committing) throw new AccountRemovalError("提交結果待確認。請先確認原 Email 是否已可註冊。");
    throw error;
  }
}

async function run() {
  const [action, draftTitle, receipt] = process.argv.slice(2);
  const preview = action === "preview" && receipt === undefined;
  if (!draftTitle || (!preview && !(action === "delete" && receipt && /^[a-f0-9]{64}$/.test(receipt)))) {
    throw new AccountRemovalError("請從清除流程的終端機指令啟動。");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw new AccountRemovalError("輸入過長，請重新執行。");
    chunks.push(chunk);
  }
  const fields = Buffer.concat(chunks).toString("utf8").split("\0");
  if (fields.length !== 4 || fields[3] !== "") throw new AccountRemovalError("請核對資料庫連線資料及原 Email。");
  const [serviceId, databaseUrl, email] = fields;
  let client: Client;
  try { client = new Client(parseStagingConnection(serviceId, databaseUrl)); }
  catch (error) { throw new AccountRemovalError((error as Error).message); }
  try {
    await client.connect().catch(() => { throw new AccountRemovalError("[外部連線] Mac 無法連到 Render 預備資料庫。請核對 External Database URL 與資料庫的 IP 存取設定。"); });
    const result = await clearStagingTestAccount(client, email, draftTitle, receipt);
    if (result.deleted) console.log(`已清除原測試帳號及 ${result.drafts} 筆草稿。現在可用原 Email 註冊。`);
    else {
      console.error(`預檢通過。即將永久清除 1 個預備會員及 ${result.drafts} 筆私人草稿。`);
      console.log(result.receipt);
    }
  } finally { await client.end().catch(() => undefined); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); }
  catch (error) {
    console.error(error instanceof AccountRemovalError ? error.message : "清除未完成。請由預備庫管理人員核對資料與連線狀態。");
    process.exitCode = 1;
  }
}
