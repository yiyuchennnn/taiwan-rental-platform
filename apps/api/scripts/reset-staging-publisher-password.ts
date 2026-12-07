import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import argon2 from "argon2";
import { Client, type ClientConfig } from "pg";
import { registerSchema } from "../src/modules/auth/auth.schema.js";

export const stagingDatabaseName = "xinan_staging_db";

class ResetError extends Error {}

export function isDirectInvocation(moduleUrl: string) {
  if (!process.argv[1]) return false;
  try {
    // On macOS a temporary path can be spelled /var/... or /private/var/....
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch { return false; }
}

/** Accept only the named staging database on the selected Render PostgreSQL instance. */
export function parseStagingConnection(serviceId: string, databaseUrl: string): ClientConfig {
  const service = serviceId.trim();
  if (!/^dpg-[a-z0-9]+-[a-z0-9]+$/.test(service)) {
    throw new ResetError("[資料庫識別碼] 請複製 xinan-staging-db 的 Service ID，並搭配同一個資料庫的 External Database URL。");
  }
  const invalid = () => new ResetError("[連線網址] 請從 xinan-staging-db 的 Connect 複製完整 External Database URL。");
  let url: URL;
  try { url = new URL(databaseUrl.trim()); }
  catch { throw invalid(); }
  const host = url.hostname.toLowerCase();
  const externalHost = /^dpg-[a-z0-9]+-[a-z0-9]+\.(?:[a-z0-9-]+-)?postgres\.render\.com$/;
  if (!externalHost.test(host) || !["postgres:", "postgresql:"].includes(url.protocol) ||
      (url.port && url.port !== "5432") || !url.username || !url.password || url.hash ||
      [...url.searchParams].some(([key, value]) => key !== "sslmode" || !["require", "verify-full"].includes(value))) {
    throw invalid();
  }
  if (!host.startsWith(`${service}.`) || url.pathname !== `/${stagingDatabaseName}`) {
    throw new ResetError("[資料庫不符] 請確認 Service ID 與 External Database URL 都是從 xinan-staging-db 複製的。");
  }
  try {
    return { host, port: 5432, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
      database: stagingDatabaseName, ssl: { rejectUnauthorized: true, servername: host },
      connectionTimeoutMillis: 8000, statement_timeout: 8000 };
  } catch { throw invalid(); }
}

function connectionFailure(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "28P01") {
    return new ResetError("[資料庫驗證] Render 拒絕了資料庫連線憑證。請回到 xinan-staging-db 的 Connect 重新複製 External Database URL。");
  }
  if (/^(ERR_TLS_|CERT_|UNABLE_TO_VERIFY_|SELF_SIGNED_|DEPTH_ZERO_)/.test(code)) {
    return new ResetError("[TLS 憑證] 無法驗證 Render 資料庫的連線憑證。請核對 External Database URL 與 Mac 的憑證信任設定。");
  }
  if (code === "28000" || code === "ETIMEDOUT" || code === "ENETUNREACH" || code === "ECONNREFUSED") {
    return new ResetError("[外部連線] Render 資料庫無法從這台 Mac 連線。請確認資料庫是 Available，並核對 Networking 的 IP 存取設定。");
  }
  return new ResetError("[外部連線] 無法安全連到 Render 預備庫。請核對 External Database URL 與資料庫的 IP 存取設定。");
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
  if (password !== confirmation) throw new ResetError("[密碼確認] 兩次新密碼不一致。請重新執行重設流程。");
  const credentials = registerSchema.safeParse({ email, password });
  if (!credentials.success) throw new ResetError("[會員資料] 請核對原註冊 Email 與新密碼長度是否為 12～128 字元。");
  const client = new Client(parseStagingConnection(serviceId, databaseUrl));
  try {
    console.log("正在連線 Render 預備資料庫…");
    await client.connect().catch(error => { throw connectionFailure(error); });
    console.log("已連線，正在核對原帳號和草稿…");
    await resetPublisherPassword(client, { email, draftTitle, password });
    console.log("重設成功。請在刊登工作台用原 Email 和新密碼登入，確認原草稿可編輯。");
  } finally { await client.end().catch(() => undefined); }
}

if (isDirectInvocation(import.meta.url)) {
  try { await run(); }
  catch (error) {
    console.error(error instanceof ResetError ? error.message : "重設未完成。請保留這行結果，並由預備庫管理者核對連線與資料庫狀態。");
    process.exitCode = 1;
  }
}
