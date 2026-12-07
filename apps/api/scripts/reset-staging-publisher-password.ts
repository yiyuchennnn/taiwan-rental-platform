import { pathToFileURL } from "node:url";
import argon2 from "argon2";
import { Client, type ClientConfig } from "pg";
import { registerSchema } from "../src/modules/auth/auth.schema.js";

export const stagingDatabaseName = "xinan_staging_db";

class ResetError extends Error {}

/** Accept only the named staging database on the selected Render PostgreSQL instance. */
export function parseStagingConnection(serviceId: string, databaseUrl: string): ClientConfig {
  const invalid = () => new ResetError("請從 xinan-staging-db 複製 Service ID 與 External Database URL，並確認兩者屬於同一個資料庫。");
  let url: URL;
  try { url = new URL(databaseUrl.trim()); }
  catch { throw invalid(); }
  const service = serviceId.trim();
  const host = url.hostname.toLowerCase();
  const externalHost = /^dpg-[a-z0-9]+-[a-z0-9]+\.(?:[a-z0-9-]+-)?postgres\.render\.com$/;
  if (!/^dpg-[a-z0-9]+-[a-z0-9]+$/.test(service) || !host.startsWith(`${service}.`) || !externalHost.test(host) ||
      !["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== `/${stagingDatabaseName}` ||
      (url.port && url.port !== "5432") || !url.username || !url.password || url.hash ||
      [...url.searchParams].some(([key, value]) => key !== "sslmode" || !["require", "verify-full"].includes(value))) {
    throw invalid();
  }
  try {
    return { host, port: 5432, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
      database: stagingDatabaseName, ssl: { rejectUnauthorized: true, servername: host },
      connectionTimeoutMillis: 8000, statement_timeout: 8000 };
  } catch { throw invalid(); }
}

/** The operator has already confirmed the database and owns the original email account. */
export async function resetPublisherPassword(client: Client, input: { email: string; draftTitle: string; password: string }) {
  const account = registerSchema.safeParse({ email: input.email, password: input.password });
  const title = input.draftTitle.trim();
  if (!account.success || !title || title.length > 320) {
    throw new ResetError("請核對註冊 Email、草稿名稱與新密碼。新密碼需 12～128 字元。");
  }
  const { rows: [identity] } = await client.query<{ database: string }>("SELECT current_database() AS database");
  if (identity?.database !== stagingDatabaseName) throw new ResetError("資料庫名稱和信安預備庫不符，已停止。");
  const passwordHash = await argon2.hash(account.data.password, { type: argon2.argon2id });
  await client.query("BEGIN");
  let committing = false;
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [user] } = await client.query<{ id: string }>(`
      SELECT id FROM public."User"
      WHERE email = $1 AND "isActive" AND "accountState" = 'ACTIVE'
        AND role IN ('RENTER', 'PUBLISHER') AND "passwordHash" IS NOT NULL FOR UPDATE
    `, [account.data.email.toLowerCase()]);
    if (!user) throw new ResetError("找不到可重設的啟用中刊登者帳號，請核對註冊 Email。");
    const draft = await client.query(`
      SELECT id FROM public."Listing"
      WHERE "publisherId" = $1 AND status = 'DRAFT' AND title = $2 LIMIT 1 FOR SHARE
    `, [user.id, title]);
    if (!draft.rowCount) throw new ResetError("帳號下找不到這個草稿，請核對原 Email 與草稿名稱。");

    const updated = await client.query(`
      UPDATE public."User" SET "passwordHash" = $1, "updatedAt" = now() WHERE id = $2
    `, [passwordHash, user.id]);
    if (updated.rowCount !== 1) throw new ResetError("更新的帳號數目不符，已停止。");
    const sessions = await client.query(`
      UPDATE public."AuthSession" SET "revokedAt" = now() WHERE "userId" = $1 AND "revokedAt" IS NULL
    `, [user.id]);
    committing = true;
    await client.query("COMMIT");
    return { revokedSessions: sessions.rowCount ?? 0 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (committing) throw new ResetError("提交結果待確認。請先在刊登工作台試用新密碼登入。");
    throw error;
  }
}

async function run() {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 8192) throw new ResetError("輸入過長，請重新開啟重設流程。");
    chunks.push(chunk);
  }
  const fields = Buffer.concat(chunks).toString("utf8").split("\0");
  if (fields.length !== 7 || fields[6] !== "") throw new ResetError("請從重設流程的終端機指令啟動。");
  const [serviceId, databaseUrl, email, draftTitle, password, confirmation] = fields;
  if (password !== confirmation) throw new ResetError("兩次新密碼不一致。請重新執行重設流程。");
  const client = new Client(parseStagingConnection(serviceId, databaseUrl));
  try {
    await client.connect().catch(() => { throw new ResetError("無法安全連線到 Render 預備庫。請核對外部連線網址與資料庫的 IP 存取設定。"); });
    await resetPublisherPassword(client, { email, draftTitle, password });
    console.log("重設成功。請在刊登工作台用原 Email 和新密碼登入，確認原草稿可編輯。");
  } finally { await client.end().catch(() => undefined); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); }
  catch (error) {
    console.error(error instanceof ResetError ? error.message : "重設未完成。請保留這行結果，並由預備庫管理者核對連線與資料庫狀態。");
    process.exitCode = 1;
  }
}
