/**
 * Con-Sche API（Cloudflare Workers + D1）
 *
 * POST /api/register { name, company, email }
 *   → 201 { apiKey } 新規登録・APIコード発行（平文はこのレスポンス1回のみ）
 *   → 409 { alreadyRegistered: true } 登録済みメールアドレス
 *   → 400 { error } バリデーションエラー
 *   → 429 { error } レート制限
 *
 * POST /api/contact { companyName, name, email, ... }
 *   → 201 {} お問い合わせをD1に保存
 *
 * GET /api/announcements
 *   → 200 { announcements: [{ id, title, body, created_at }] } 公開中のお知らせ（新しい順・最大20件）
 *
 * POST /api/client-error { message, stack?, source?, pageUrl?, userAgent?, appVersion?, swState? }
 *   → 200 {} ブラウザ側で起きたエラーを client_errors に記録（実装は clientError.ts）
 *
 * POST /api/lookup { email }
 *   → 200 { found: true, customerId } / { found: false } 別端末から入り直すための照合。
 *     APIキーは返さない（実装は lookup.ts）
 *
 * GET /api/admin/errors?days=7&limit=50
 *   → 200 { summary, recent } 記録したエラーの確認（ADMIN_STATS_TOKEN で保護）
 *
 * /api/v1/* → 連携API（要APIコード認証・従量カウント）。実装は v1.ts
 *
 * セキュリティ方針:
 * - APIキーはSHA-256ハッシュのみDBに保存する
 * - SQLはすべてprepared statement
 * - 個人情報の読み出し用エンドポイントは持たない（/api/v1/usage は自キーの集計値のみ）
 */

import { localBlock, rejection, reviewRecord, type BlockedReview, type ContactReviewService } from './contactReview';
import { handleV1 } from './v1';
import { deliverKouji, enterFree, verifiedSession, memberPass } from './sharedMembers';
import { oauthRoute, retiredMcpPath } from './mcpOAuth';
import { handleRemoteMcp } from './remoteMcp';
import { handleWebmcpEvent } from './webmcpEvent';
import { handleClientError, handleAdminErrors } from './clientError';
import { handleLookup } from './lookup';
import { extractToken, safeEqual } from './adminAuth';
import { matchBlockedCompany, type BlockedCompanyRow } from './blockedCompany';
import { buildUnsubUrl, unsubSignature, verifyUnsubSignature } from './unsub';
import {
  validateReissueToken,
  buildReissueUrl,
  canIssueReissueToken,
  buildReissueEmailText,
  REISSUE_TTL_HOURS,
  type ReissueTokenRow,
} from './reissue';

export interface Env {
  DB: D1Database;
  ALLOWED_ORIGIN: string;
  SHARED_MEMBERS?: string;
  MCP_SERVICE?: 'library' | 'kouji';
  MEMBER_SEARCH?: {fetch(input:Request):Promise<Response>};
  REMOTE_MCP_ENABLED?: string;
  OPENAI_APPS_CHALLENGE?: string;
  MCP_OAUTH_ORIGIN?: string;
  REISSUE_MANUAL_READY?: string;
  /** 任意: 登録・拒否イベントを通知する Slack Incoming Webhook（wrangler secret put SLACK_WEBHOOK_URL）。未設定なら通知しない */
  SLACK_WEBHOOK_URL?: string;
  /** 任意: 確認メール送信用の Resend APIキー（wrangler secret put RESEND_API_KEY）。
   *  設定するとメール確認方式（登録→確認リンク→キー発行）になり、未設定なら従来どおり即時キー発行 */
  RESEND_API_KEY?: string;
  /** 任意: 確認メールの送信元。未設定時は MAIL_FROM_DEFAULT */
  MAIL_FROM?: string;
  /** 任意: 確認リンクのベースURL（フロントの /verify ページがあるオリジン）。未設定時は VERIFY_BASE_DEFAULT */
  VERIFY_BASE_URL?: string;
  /** 任意: 運営用の読み取り専用集計 GET /api/admin/stats を有効化するトークン
   *  （wrangler secret put ADMIN_STATS_TOKEN）。未設定ならエンドポイント自体が404 */
  ADMIN_STATS_TOKEN?: string;
  /** 任意: お問い合わせ受信をメール通知する宛先（wrangler secret put CONTACT_NOTIFY_TO）。
   *  RESEND_API_KEY とセットで設定すると有効。未設定なら通知しない（D1保存のみ） */
  CONTACT_NOTIFY_TO?: string;
  /** 任意: 配信停止リンクの署名鍵（wrangler secret put UNSUB_SECRET）。
   *  未設定なら /api/unsubscribe と /api/admin/broadcast は404 */
  UNSUB_SECRET?: string;
  CONTACT_REVIEW: ContactReviewService;
}

const MAIL_FROM_DEFAULT = 'Con-Sche <noreply@tatelog.biz>';
const VERIFY_BASE_DEFAULT = 'https://con-sche.tatelog.biz';
const PENDING_TTL_HOURS = 24;

/** 確認メールをResendで送信。成功でtrue（失敗時は呼び出し側でエラー応答にする） */
async function sendVerificationEmail(env: Env, to: string, name: string, token: string): Promise<boolean> {
  const verifyUrl = `${env.VERIFY_BASE_URL || VERIFY_BASE_DEFAULT}/verify?token=${token}`;
  const text = [
    `${name} 様`,
    '',
    'Con-Sche（ネットワーク工程表）へのご登録ありがとうございます。',
    `以下のリンクをクリックすると登録が完了し、APIコードが発行されます（有効期限: ${PENDING_TTL_HOURS}時間）。`,
    '',
    verifyUrl,
    '',
    '心当たりがない場合は、このメールを無視してください（登録は完了しません）。',
    '',
    '株式会社建ログ / Con-Sche',
    'https://con-sche.tatelog.biz',
  ].join('\n');

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.MAIL_FROM || MAIL_FROM_DEFAULT,
        to: [to],
        subject: '【Con-Sche】メールアドレスの確認',
        text,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Slack通知（fire-and-forget。未設定・失敗とも本処理に影響させない） */
async function notifySlack(env: Env, text: string): Promise<void> {
  if (!env.SLACK_WEBHOOK_URL) return;
  try {
    await fetch(env.SLACK_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  } catch {
    // 通知失敗は無視
  }
}

// src/config/blockedDomains.ts と同じリスト。変更時は両方更新すること。
const BLOCKED_DOMAINS = [
  'gmail.com', 'googlemail.com', 'yahoo.co.jp', 'yahoo.com', 'ymail.ne.jp',
  'hotmail.com', 'hotmail.co.jp', 'outlook.com', 'outlook.jp', 'live.jp',
  'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
  'protonmail.com', 'proton.me', 'gmx.com', 'mail.com',
  'docomo.ne.jp', 'ezweb.ne.jp', 'au.com', 'softbank.ne.jp', 'i.softbank.jp',
  'ymobile.ne.jp', 'rakuten.jp', 'rakumail.jp', 'mineo.jp', 'uqmobile.jp',
];

const RATE_LIMIT_PER_HOUR = 5;

export function corsHeaders(env: Env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    // 実際に受け取って読んでいるヘッダーはここに全部載せる。
    // 載っていないものが1つでも混ざるとプリフライトで弾かれ、本体のリクエストが飛ばない。
    // handleActivePing が X-Consche-Id / X-Consche-Email / X-Consche-Anon を、
    // handleWebmcpEvent と handleClientError が X-Consche-Id / X-Consche-Anon を読む。
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Consche-Id, X-Consche-Email, X-Consche-Anon',
  };
}

export function json(env: Env, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(env) },
  });
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function generateApiKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `cs_live_${hex}`;
}

/** メール確認リンク用トークン（32バイトhex） */
function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 顧客作成 + APIキー発行（ハッシュのみ保存）。
 * 戻り値: { apiKey, customerId } / 'duplicate'（メール重複） / null（その他失敗）
 */
async function issueCustomerKey(
  env: Env,
  name: string,
  company: string,
  email: string,
  now: string,
  ip: string,
  corporateNumber: string | null
): Promise<{ apiKey: string; customerId: string } | 'duplicate' | null> {
  const customerId = crypto.randomUUID();
  const keyId = crypto.randomUUID();
  const apiKey = generateApiKey();
  const keyHash = await sha256Hex(apiKey);

  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO customers (id, name, company, email, created_at, ip, corporate_number) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
      ).bind(customerId, name, company, email, now, ip, corporateNumber),
      env.DB.prepare(
        "INSERT INTO api_keys (id, customer_id, key_hash, plan, status, created_at) VALUES (?1, ?2, ?3, 'free', 'active', ?4)"
      ).bind(keyId, customerId, keyHash, now),
      ...(env.SHARED_MEMBERS==='true' && env.RESEND_API_KEY ? [
        env.DB.prepare("UPDATE member_profile SET verified_at=? WHERE customer_id=?").bind(Date.now(),customerId),
        env.DB.prepare("INSERT INTO member_services(customer_id,service,subject,first_used_at,accepted_at) VALUES(?1,'consche',?1,?2,?2)").bind(customerId,Date.now()),
      ]:[]),
    ]);
  } catch (e) {
    // UNIQUE制約競合（同時登録）は登録済み扱い
    const message = e instanceof Error ? e.message : '';
    if (message.includes('UNIQUE')) {
      return 'duplicate';
    }
    return null;
  }
  return { apiKey, customerId };
}

/**
 * アプリ起動ping: アクティブ状況を記録する
 * - X-Consche-Id（customerId）があればそれで記録
 * - 無ければ X-Consche-Email（登録メール）で照合して記録し、customerId を返す。
 *   メール確認方式の登録では端末に customerId が残らないため、この応答で
 *   フロントが localStorage に保存して自己修復する（既存ユーザー救済）。
 * - どちらも無い場合も 400 にせず匿名として数える（2026-08-21 変更）。
 *   旧実装はここで弾いていたため、別端末・履歴削除・customerId 保存前に登録した人が
 *   まるごと計測から抜け、85人中1人しか last_seen_at が付いていなかった。
 *   匿名IDはサーバーが発行して返し、次回以降は同じ人として数える。
 */
async function handlePing(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  let customerId = (request.headers.get('X-Consche-Id') ?? '').trim();
  if (!UUID_RE.test(customerId)) customerId = '';

  // メールから身元を引き当てられた場合だけ、応答で customerId を返して端末に覚えさせる
  let resolvedFromEmail = false;
  if (!customerId) {
    const email = (request.headers.get('X-Consche-Email') ?? '').trim().toLowerCase();
    if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const customer = await env.DB.prepare(
        'SELECT id FROM customers WHERE email = ?1 AND deleted_at IS NULL'
      ).bind(email).first<{ id: string }>();
      if (customer) {
        customerId = customer.id;
        resolvedFromEmail = true;
      }
    }
  }

  // 身元が分からないときの数え上げ用。端末が持っていなければ発行して返す
  let anonId = (request.headers.get('X-Consche-Anon') ?? '').trim();
  if (!/^anon-[0-9a-f-]{8,64}$/.test(anonId)) anonId = '';
  let issuedAnonId = '';
  if (!customerId && !anonId) {
    issuedAnonId = `anon-${crypto.randomUUID()}`;
    anonId = issuedAnonId;
  }

  const visitorId = customerId || anonId;

  ctx.waitUntil((async () => {
    try {
      if (customerId) {
        await env.DB.prepare('UPDATE customers SET last_seen_at = ?1 WHERE id = ?2')
          .bind(now, customerId).run();
      }
      await env.DB.prepare(
        `INSERT INTO app_pings (day, visitor_id, customer_id, first_at, last_at)
         VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT(day, visitor_id) DO UPDATE SET
           last_at = ?4,
           customer_id = COALESCE(excluded.customer_id, app_pings.customer_id)`
      ).bind(day, visitorId, customerId || null, now).run();
    } catch {
      // 計測の失敗でアプリ側を巻き込まない
    }
  })());

  const body: { customerId?: string; anonId?: string } = {};
  if (resolvedFromEmail) body.customerId = customerId;
  if (issuedAnonId) body.anonId = issuedAnonId;
  return json(env, 200, body);
}

/** メール確認リンクの検証 → 本登録（キー発行） */
async function handleVerify(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: { token?: string };
  try {
    body = await request.json();
  } catch {
    return json(env, 400, { error: 'リクエスト形式が不正です。' });
  }
  const token = (body.token ?? '').trim();
  if (!/^[0-9a-f]{64}$/.test(token)) {
    return json(env, 404, { error: '確認リンクが無効です。お手数ですが、もう一度登録してください。' });
  }

  const now = new Date().toISOString();
  const pending = await env.DB.prepare(
    'SELECT name, company, email, ip, corporate_number FROM pending_registrations WHERE token = ?1 AND expires_at >= ?2'
  ).bind(token, now).first<{ name: string; company: string; email: string; ip: string | null; corporate_number: string | null }>();

  if (!pending) {
    return json(env, 404, { error: '確認リンクが無効か、有効期限が切れています。お手数ですが、もう一度登録してください。' });
  }

  const issued = await issueCustomerKey(env, pending.name, pending.company, pending.email, now, pending.ip ?? 'unknown', pending.corporate_number);

  // 同一メールのpendingは全て掃除（重複クリック・再登録分）
  await env.DB.prepare('DELETE FROM pending_registrations WHERE email = ?1').bind(pending.email).run();

  if (issued === 'duplicate') {
    // 既に確認済み（二重クリック等）: ゲートは通す
    return json(env, 409, { alreadyRegistered: true });
  }
  if (issued === null) {
    return json(env, 500, { error: '登録処理に失敗しました。時間をおいて再度お試しください。' });
  }

  ctx.waitUntil(notifySlack(env,
    `:tada: *新規登録（メール確認済み）*\n会社: ${pending.company}\n氏名: ${pending.name}\nメール: ${pending.email}`
  ));

  const memberSession=env.SHARED_MEMBERS==='true'&&env.RESEND_API_KEY
    ? await verifiedSession(env,issued.customerId).catch(()=>undefined) : undefined;
  const response=json(env, 201, { apiKey: issued.apiKey, customerId: issued.customerId,memberSession });
  response.headers.set('Cache-Control','no-store');
  return response;
}

/** お問い合わせ受信を運営宛にメール通知する（失敗しても問い合わせ保存自体は成功扱い） */
async function notifyContactByEmail(
  env: Env,
  c: { company: string; name: string; email: string; topics: string; message: string },
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.CONTACT_NOTIFY_TO) return;
  const text = [
    'Con-Sche にお問い合わせが届きました。',
    '',
    `会社名: ${c.company}`,
    `氏名: ${c.name}`,
    `メール: ${c.email}`,
    `種別: ${c.topics || '-'}`,
    '',
    '--- 本文 ---',
    c.message || '(本文なし)',
    '',
    'このメールに返信すると送信者に直接届きます（Reply-To設定済み）。',
  ].join('\n');
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.MAIL_FROM || MAIL_FROM_DEFAULT,
        to: [env.CONTACT_NOTIFY_TO],
        reply_to: c.email,
        subject: `【Con-Sche】お問い合わせ: ${c.company} ${c.name}様`,
        text,
      }),
    });
  } catch {
    // 通知失敗は握りつぶす（問い合わせ本体はD1に保存済み・翌朝のNotion転記でも拾える）
  }
}

/** 配信停止ページのHTML（依存を持たない素の1枚） */
function unsubHtml(title: string, message: string): Response {
  return new Response(
    `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${title} | Con-Sche</title></head>` +
    `<body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:90vh;margin:0;background:#f8fafc">` +
    `<div style="text-align:center;padding:2rem;max-width:28rem"><h1 style="font-size:1.25rem;color:#1e293b">${title}</h1>` +
    `<p style="color:#475569;font-size:.9rem;line-height:1.7">${message}</p>` +
    `<p style="margin-top:2rem"><a href="https://con-sche.tatelog.biz/" style="color:#2563eb;font-size:.85rem">Con-Sche トップへ</a></p></div></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

/**
 * 配信停止（誤クリック対策で2段階）
 * - GET  = メール本文のリンク → 確認画面を表示するだけ（この時点では停止しない）
 * - POST = 確認画面のボタン / メールクライアントの登録解除（List-Unsubscribe-Post, RFC 8058）→ 停止を実行
 */
async function handleUnsubscribe(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.UNSUB_SECRET) return json(env, 404, { error: 'Not found' });
  const email = (url.searchParams.get('e') ?? '').toLowerCase();
  const sig = url.searchParams.get('sig') ?? '';
  if (!email || !(await verifyUnsubSignature(email, sig, env.UNSUB_SECRET))) {
    return unsubHtml('リンクが無効です', 'お手数ですが、お受け取りになったメールへの返信で配信停止の旨をお知らせください。');
  }

  if (request.method === 'GET') {
    const action = `/api/unsubscribe?e=${encodeURIComponent(email)}&sig=${sig}`;
    return unsubHtml(
      '配信停止の確認',
      `${email} 宛の案内メールの配信を停止しますか？<br>間違えてリンクを開いた場合は、このままページを閉じてください。` +
      `<form method="POST" action="${action}" style="margin-top:1.5rem">` +
      `<button type="submit" style="background:#dc2626;color:#fff;border:none;border-radius:.5rem;padding:.7rem 1.6rem;font-size:.9rem;font-weight:bold;cursor:pointer">配信を停止する</button></form>`,
    );
  }

  await env.DB.prepare(
    "UPDATE customers SET opt_out_at = ?1 WHERE email = ?2 AND opt_out_at IS NULL"
  ).bind(new Date().toISOString(), email).run();
  return unsubHtml('配信を停止しました', `${email} 宛の案内メールを今後お送りしません。アプリは引き続きご利用いただけます。`);
}

/**
 * 案内メールの一括配信（運営用・要ADMIN_STATS_TOKEN）
 * body: { subject, text, testTo? }
 * - testTo指定時はそのアドレス1件のみに送る（本番配信前の見た目確認用）
 * - 宛先: 有効・配信停止していない・自社以外の全登録者
 * - 各メールに本人専用の配信停止リンク（本文末尾+List-Unsubscribeヘッダー）を付与
 */
async function handleAdminBroadcast(request: Request, env: Env, url: URL): Promise<Response> {
  const expected = env.ADMIN_STATS_TOKEN;
  if (!expected || !safeEqual(extractToken(request.headers.get('Authorization'), url), expected)) {
    return json(env, 404, { error: 'Not found' });
  }
  if (!env.RESEND_API_KEY || !env.UNSUB_SECRET) {
    return json(env, 500, { error: 'RESEND_API_KEY / UNSUB_SECRET が未設定です。' });
  }

  let body: { subject?: string; text?: string; testTo?: string };
  try {
    body = await request.json();
  } catch {
    return json(env, 400, { error: 'リクエスト形式が不正です。' });
  }
  const subject = (body.subject ?? '').trim();
  const text = (body.text ?? '').trim();
  if (!subject || !text) return json(env, 400, { error: 'subject と text は必須です。' });

  let recipients: string[];
  if (body.testTo) {
    recipients = [body.testTo.toLowerCase()];
  } else {
    const rows = await env.DB.prepare(
      "SELECT email FROM customers WHERE deleted_at IS NULL AND opt_out_at IS NULL AND email NOT LIKE '%@tatelog.biz' ORDER BY created_at"
    ).all<{ email: string }>();
    recipients = (rows.results ?? []).map((r) => r.email);
  }
  if (recipients.length === 0) return json(env, 200, { sent: 0 });

  const apiBase = `${url.protocol}//${url.host}`;
  const emails = await Promise.all(recipients.map(async (to) => {
    const unsubUrl = buildUnsubUrl(apiBase, to, await unsubSignature(to, env.UNSUB_SECRET!));
    return {
      from: env.MAIL_FROM || MAIL_FROM_DEFAULT,
      to: [to],
      reply_to: env.CONTACT_NOTIFY_TO,
      subject,
      text: `${text}\n\n―――\n配信停止をご希望の方はこちら（ワンクリックで停止できます）:\n${unsubUrl}\n`,
      headers: {
        'List-Unsubscribe': `<${unsubUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    };
  }));

  // Resendのバッチは1回100件まで
  let sent = 0;
  const errors: string[] = [];
  for (let i = 0; i < emails.length; i += 100) {
    const chunk = emails.slice(i, i + 100);
    const res = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(chunk),
    });
    if (res.ok) {
      sent += chunk.length;
    } else {
      errors.push(`batch ${i / 100 + 1}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
  }
  return json(env, errors.length ? 502 : 200, { sent, total: emails.length, errors });
}

// メールの再発行先は、自社の公開済みページだけに限定する。
const reissueDocsBase = (env:Env) => env.REISSUE_MANUAL_READY==='true'
  ? 'https://con-sche.tatelog.biz/manual' : 'https://con-sche-docs.pages.dev';

/**
 * 管理者用: 接続コード再発行のワンタイムリンクを発行する
 * POST /api/admin/reissue { email } （要 ADMIN_STATS_TOKEN。認証失敗は404で存在を隠す）
 * → 200 { url, email, name, company, expiresAt }
 * コードの平文はメールに載せず、このリンクを利用者に送る運用。
 */
async function handleAdminReissue(request: Request, env: Env, url: URL): Promise<Response> {
  const expected = env.ADMIN_STATS_TOKEN;
  if (!expected || !safeEqual(extractToken(request.headers.get('Authorization'), url), expected)) {
    return json(env, 404, { error: 'Not found' });
  }
  let body: { email?: string };
  try {
    body = await request.json();
  } catch {
    return json(env, 400, { error: 'リクエスト形式が不正です。' });
  }
  const email = (body.email ?? '').trim().toLowerCase();
  if (!email) return json(env, 400, { error: 'email は必須です。' });

  const customer = await env.DB.prepare(
    'SELECT id, name, company FROM customers WHERE email = ?1 AND deleted_at IS NULL'
  ).bind(email).first<{ id: string; name: string; company: string }>();
  if (!customer) return json(env, 404, { error: '該当する登録者が見つかりません。' });

  const token = generateToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + REISSUE_TTL_HOURS * 3600_000);
  await env.DB.prepare(
    'INSERT INTO reissue_tokens (token, customer_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)'
  ).bind(token, customer.id, now.toISOString(), expiresAt.toISOString()).run();

  return json(env, 200, {
    url: buildReissueUrl(reissueDocsBase(env), token),
    email,
    name: customer.name,
    company: customer.company,
    expiresAt: expiresAt.toISOString(),
  });
}

/**
 * 公開: セルフサービス再発行の受付
 * POST /api/reissue/request { email }
 * → 登録メールアドレスなら再発行リンクを自動送信。該当が無くても同じ200を返す（アドレス列挙防止）。
 * 依頼だけでは既存キーに影響しない（無効化はリンクを開いてredeemした時のみ）ため、
 * 第三者が他人のアドレスを入れても実害はない。
 */
async function handleReissueRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.RESEND_API_KEY) {
    return json(env, 500, { error: '現在この機能は利用できません。お問い合わせください。' });
  }
  let body: { email?: string };
  try {
    body = await request.json();
  } catch {
    return json(env, 400, { error: 'リクエスト形式が不正です。' });
  }
  const email = (body.email ?? '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json(env, 400, { error: 'メールアドレスの形式が正しくありません。' });
  }

  // 以降、該当の有無に関わらず同じレスポンスを返す（登録済みかどうかを外部から判別させない）
  const genericOk = () => json(env, 200, { ok: true });

  const customer = await env.DB.prepare(
    env.SHARED_MEMBERS==='true'
      ? "SELECT id,name FROM free_members WHERE email=?1 AND active=1"
      : 'SELECT id, name FROM customers WHERE email = ?1 AND deleted_at IS NULL'
  ).bind(email).first<{ id: string; name: string }>();
  if (!customer) return genericOk();

  const nowIso = new Date().toISOString();
  const active = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM reissue_tokens WHERE customer_id = ?1 AND used_at IS NULL AND expires_at > ?2'
  ).bind(customer.id, nowIso).first<{ n: number }>();
  if (!canIssueReissueToken(active?.n ?? 0)) return genericOk();

  const token = generateToken();
  const expiresAt = new Date(Date.now() + REISSUE_TTL_HOURS * 3600_000).toISOString();
  await env.DB.prepare(
    'INSERT INTO reissue_tokens (token, customer_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)'
  ).bind(token, customer.id, nowIso, expiresAt).run();

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM || MAIL_FROM_DEFAULT,
      to: [email],
      reply_to: env.CONTACT_NOTIFY_TO,
      subject: '【Con-Sche】接続コードの再発行リンク',
      text: buildReissueEmailText(customer.name, buildReissueUrl(reissueDocsBase(env), token)),
    }),
  });
  if (!res.ok) {
    console.error('[reissue] mail send failed:', res.status, (await res.text()).slice(0, 200));
  } else {
    ctx.waitUntil(notifySlack(env, `🔑 接続コード再発行リンクを自動送信: ${customer.name}（${email}）`));
  }
  return genericOk();
}

/**
 * 公開: ワンタイムトークンを引き換えて新しい接続コードを1回だけ返す
 * POST /api/reissue/redeem { token }
 * → 200 { apiKey } / 404 不明トークン / 410 使用済み・期限切れ
 * 共通会員では契約と使用量を維持して接続コードを更新する。
 */
async function handleReissueRedeem(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: { token?: string };
  try {
    body = await request.json();
  } catch {
    return json(env, 400, { error: 'リクエスト形式が不正です。' });
  }
  const token = (body.token ?? '').trim();
  if (!/^[0-9a-f]{64}$/.test(token)) return json(env, 404, { error: 'リンクが正しくありません。' });

  const row = await env.DB.prepare(
    'SELECT token, customer_id, created_at, expires_at, used_at FROM reissue_tokens WHERE token = ?1'
  ).bind(token).first<ReissueTokenRow>();

  const nowIso = new Date().toISOString();
  const state = validateReissueToken(row ?? null, nowIso);
  if (state === 'not_found') return json(env, 404, { error: 'リンクが正しくありません。' });
  if (state === 'used') {
    return json(env, 410, { error: 'このリンクは使用済みです。再発行が必要な場合はもう一度お問い合わせください。' });
  }
  if (state === 'expired') {
    return json(env, 410, { error: `このリンクは期限切れです（有効期限${REISSUE_TTL_HOURS}時間）。もう一度お問い合わせください。` });
  }

  // used_at を条件付きUPDATEで立てる（同時アクセスでも1回しか成功しない）
  if (env.SHARED_MEMBERS==='true') {
    const account=await env.DB.prepare("SELECT id FROM free_members WHERE id=? AND active=1").bind(row!.customer_id).first();
    if (!account) return json(env,410,{error:'このリンクはご利用いただけません。'});
  }
  const marked = await env.DB.prepare(
    'UPDATE reissue_tokens SET used_at = ?1 WHERE token = ?2 AND used_at IS NULL'
  ).bind(nowIso, token).run();
  if (!marked.meta.changes) {
    return json(env, 410, { error: 'このリンクは使用済みです。' });
  }

  const apiKey = generateApiKey();
  const keyHash = await sha256Hex(apiKey);
  if (env.SHARED_MEMBERS==='true') {
    const customerId=row!.customer_id;
    const active=await env.DB.prepare("SELECT id FROM api_keys WHERE customer_id=? AND status='active' LIMIT 2")
      .bind(customerId).all<{id:string}>();
    if(active.results.length>1)return json(env,409,{error:'有効な契約が複数あるため、建ログまでお問い合わせください。'});
    const current=active.results[0];
    const statement=current
      ? env.DB.prepare("UPDATE api_keys SET key_hash=? WHERE id=? AND status='active' AND customer_id IN "+
        "(SELECT id FROM free_members WHERE active=1 AND id=?)").bind(keyHash,current.id,customerId)
      : env.DB.prepare("INSERT INTO api_keys(id,customer_id,key_hash,plan,status,created_at) "+
        "SELECT ?,id,?,'free','active',? FROM free_members WHERE id=? AND active=1 "+
        "AND NOT EXISTS(SELECT 1 FROM api_keys WHERE customer_id=free_members.id)")
        .bind(crypto.randomUUID(),keyHash,nowIso,customerId);
    if(!(await statement.run()).meta.changes)return json(env,409,{error:'登録状況が変わりました。もう一度お試しください。'});
  } else {
    await env.DB.batch([
      env.DB.prepare("UPDATE api_keys SET status = 'suspended' WHERE customer_id = ?1").bind(row!.customer_id),
      env.DB.prepare(
        "INSERT INTO api_keys (id, customer_id, key_hash, plan, status, created_at) VALUES (?1, ?2, ?3, 'free', 'active', ?4)"
      ).bind(crypto.randomUUID(), row!.customer_id, keyHash, nowIso),
    ]);
  }

  const who = await env.DB.prepare(
    'SELECT name, company, email FROM customers WHERE id = ?1'
  ).bind(row!.customer_id).first<{ name: string; company: string; email: string }>();
  ctx.waitUntil(notifySlack(env,
    `✅ 接続コードが再発行されました: ${who?.company ?? '?'} ${who?.name ?? '?'}（${who?.email ?? row!.customer_id}）— 旧キーは無効化済み`));

  return json(env, 200, { apiKey });
}

/**
 * 運営用の読み取り専用集計（Cowork等の定期レポートが叩く）
 * - ADMIN_STATS_TOKEN 未設定なら404（OSSセルフホストでは存在しない扱い）
 * - トークン不一致も404（エンドポイントの存在を隠す）
 */
async function handleAdminStats(request: Request, env: Env, url: URL): Promise<Response> {
  const expected = env.ADMIN_STATS_TOKEN;
  if (!expected) return json(env, 404, { error: 'Not found' });
  if (!safeEqual(extractToken(request.headers.get('Authorization'), url), expected)) {
    return json(env, 404, { error: 'Not found' });
  }

  const customers = await env.DB.prepare(
    'SELECT company, name, email, created_at, deleted_at FROM customers ORDER BY created_at'
  ).all();
  const usage = await env.DB.prepare(
    'SELECT c.email AS email, SUM(l.units) AS pts, COUNT(*) AS calls, MAX(l.created_at) AS last_use ' +
    'FROM usage_logs l JOIN api_keys k ON l.key_id = k.id JOIN customers c ON k.customer_id = c.id GROUP BY c.email'
  ).all();
  const contacts = await env.DB.prepare(
    'SELECT id, company, name, email, topics, message, created_at FROM contacts ORDER BY created_at DESC LIMIT 50'
  ).all();

  return json(env, 200, {
    generated_at: new Date().toISOString(),
    customers: customers.results ?? [],
    usage: usage.results ?? [],
    contacts: contacts.results ?? [],
  });
}

async function handleAnnouncements(env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    'SELECT id, title, body, created_at FROM announcements WHERE published = 1 ORDER BY created_at DESC LIMIT 20'
  ).all<{ id: string; title: string; body: string; created_at: string }>();
  // キャッシュはしない: 既読判定（赤ドット）が古い応答に引きずられるのを避ける。アクセス規模的にも不要
  return json(env, 200, { announcements: rows.results ?? [] });
}

async function handleContact(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError();
  } catch {
    return json(env, 400, { error: 'リクエスト形式が不正です。' });
  }

  const str = (key: string, max: number): string => {
    const v = body[key];
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  };
  const company = str('companyName', 200);
  const name = str('name', 100);
  const email = str('email', 255);
  const message = str('message', 4001);
  const inquiryTypes = Array.isArray(body.inquiryTypes)
    ? body.inquiryTypes.filter((t): t is string => typeof t === 'string' && !!t.trim()).slice(0, 10)
    : [];
  if (!company || !name || !email || !message || inquiryTypes.length === 0) {
    return json(env, 400, { error: '必須項目を入力してください。' });
  }
  if (message.length > 4000 || email.length > 254) {
    return json(env, 400, { error: '本文は4000文字、メールアドレスは254文字以内で入力してください。' });
  }

  const contact = { company, name, email, message };
  const receipt = crypto.randomUUID();
  const block = async (result: BlockedReview) => {
    await reviewRecord(env.DB, receipt, contact, result).run();
    const { status, error } = rejection(result.reason);
    return json(env, status, { error });
  };

  // ブロック済みドメインチェック（登録と同じルール）
  const contactDomain = email.split('@')[1]?.toLowerCase() ?? '';
  const blockedContact = await env.DB.prepare(
    "SELECT domain FROM blocked_domains WHERE ?1 = domain OR ?1 LIKE '%.' || domain LIMIT 1"
  ).bind(contactDomain).first<{ domain: string }>();
  if (blockedContact) {
    return block(localBlock('blocked_domain'));
  }

  // 登録不可の会社名（登録と同じ blocked_companies。部分一致・大小文字無視）
  // ドメインだけ見ていると、登録を塞がれた会社が問い合わせから入ってくる。
  // 登録側に会社名の網を足したとき、この経路を忘れていた（2026-10-18 追加）。
  const contactCompanyRows = await env.DB.prepare(
    'SELECT keyword, note FROM blocked_companies'
  ).all<BlockedCompanyRow>();
  const blockedContactCompany = matchBlockedCompany(company, contactCompanyRows.results ?? []);
  if (blockedContactCompany) {
    ctx.waitUntil(notifySlack(env,
      `:no_entry: *問い合わせブロック（会社名）*\nリスト: ${blockedContactCompany.note ?? blockedContactCompany.keyword}\nメール: ${email}\n会社: ${company} / 氏名: ${name}\nIP: ${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`
    ));
    return block(localBlock('blocked_company'));
  }

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const now = new Date().toISOString();

  // レート制限: 同一IPから1時間にN件まで
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const recent = await env.DB.prepare(
    'SELECT COUNT(*) AS cnt FROM contacts WHERE ip = ?1 AND created_at > ?2'
  ).bind(ip, oneHourAgo).first<{ cnt: number }>();
  if ((recent?.cnt ?? 0) >= RATE_LIMIT_PER_HOUR) {
    return block(localBlock('rate_limit'));
  }

  const result = await env.CONTACT_REVIEW?.review(contact).catch(() => null);
  if (!result || !['blocked', 'review', 'allow'].includes(result.decision)) {
    return json(env, 503, { error: '現在、問い合わせを受け付けられません。時間をおいて再度お試しください。' });
  }
  if (result.decision === 'blocked') return block(result);

  const fingerprint = await sha256Hex(JSON.stringify([
    email.toLowerCase(), message.normalize('NFKC').replace(/\s+/g, ' '),
  ]));
  const topics = [...inquiryTypes, str('otherPurpose', 200)].filter(Boolean).join(', ');
  const contactMethod = [str('contactMethod', 20), str('preferredTime', 50)].filter(Boolean).join(' / ');

  // 同じ投稿が並行して届いても、受付枠を確保したリクエストだけを保存・通知する。
  const writes = [
    env.DB.prepare('DELETE FROM contact_submission_window WHERE expires_at <= unixepoch()'),
    env.DB.prepare(`INSERT INTO contact_submission_window VALUES (?, ?, unixepoch() + 600)
      ON CONFLICT(fingerprint) DO NOTHING RETURNING receipt_id`).bind(fingerprint, receipt),
    env.DB.prepare(
      `INSERT INTO contacts (id, company, name, email, phone, position, department, role, topics, contact_method, message, created_at, ip)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM contact_submission_window WHERE fingerprint = ? AND receipt_id = ?)`
    ).bind(
      receipt, company, name, email, str('phone', 50), str('jobTitle', 100), str('department', 100),
      str('role', 100), topics, contactMethod, message, now, ip, fingerprint, receipt,
    ),
  ];
  if (result.decision === 'review') writes.push(reviewRecord(env.DB, receipt, contact, result));
  const [, claim] = await env.DB.batch(writes);
  if (!claim.results.length) return block(localBlock('duplicate_submission'));

  ctx.waitUntil(notifyContactByEmail(env, { ...contact, topics }));

  return json(env, 201, {});
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // 検索 Worker の設定を誤って渡した場合も、工程表と検索を混在させない。
    if (env.MCP_SERVICE) return new Response(null,{status:503});
    const url = new URL(request.url);

    if (env.SHARED_MEMBERS === 'true') {
      if (url.origin==='https://member-mail.internal' && url.pathname==='/kouji') return deliverKouji(request,env);
      if (url.pathname==='/api/member/pass' && request.method!=='OPTIONS') return memberPass(request,env);
      if (url.pathname==='/api/member/enter' && request.method!=='OPTIONS') return enterFree(request,env);
    }
    if (url.pathname === '/.well-known/openai-apps-challenge' && url.origin === env.MCP_OAUTH_ORIGIN &&
        (request.method === 'GET' || request.method === 'HEAD') && env.OPENAI_APPS_CHALLENGE) {
      return new Response(request.method === 'GET' ? env.OPENAI_APPS_CHALLENGE : null, {
        headers: {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'},
      });
    }

    if (retiredMcpPath(url.pathname)) {
      return Response.json({error:'connector_retired'}, {status:410,headers:{'Cache-Control':'no-store'}});
    }
    if (env.REMOTE_MCP_ENABLED === 'true' && env.MCP_OAUTH_ORIGIN) {
      const response = await oauthRoute(request, env, url);
      if (response) return response;
    }
    if (url.pathname === '/mcp' && env.REMOTE_MCP_ENABLED === 'true') {
      return handleRemoteMcp(request, env);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    if (url.pathname === '/api/companies' && request.method === 'GET') {
      const target = new URL('https://tatelog.biz/api/companies');
      target.searchParams.set('q', url.searchParams.get('q') ?? '');
      const result = await fetch(target);
      return new Response(result.body, {status: result.status, headers: {...corsHeaders(env), 'Content-Type': 'application/json'}});
    }
    // 連携API v1（要認証・従量カウント）
    if (url.pathname.startsWith('/api/v1/')) {
      return handleV1(request, env, url);
    }

    if (url.pathname === '/api/contact' && request.method === 'POST') {
      return handleContact(request, env, ctx);
    }

    if (url.pathname === '/api/announcements' && request.method === 'GET') {
      return handleAnnouncements(env);
    }

    if (url.pathname === '/api/admin/stats' && request.method === 'GET') {
      return handleAdminStats(request, env, url);
    }

    if (url.pathname === '/api/unsubscribe' && (request.method === 'GET' || request.method === 'POST')) {
      return handleUnsubscribe(request, env, url);
    }

    if (url.pathname === '/api/admin/broadcast' && request.method === 'POST') {
      return handleAdminBroadcast(request, env, url);
    }

    if (url.pathname === '/api/admin/reissue' && request.method === 'POST') {
      return handleAdminReissue(request, env, url);
    }

    if (url.pathname === '/api/reissue/request' && request.method === 'POST') {
      return handleReissueRequest(request, env, ctx);
    }

    if (url.pathname === '/api/reissue/redeem' && request.method === 'POST') {
      return handleReissueRedeem(request, env, ctx);
    }

    if (url.pathname === '/api/verify' && request.method === 'POST') {
      return handleVerify(request, env, ctx);
    }

    if (url.pathname === '/api/ping' && request.method === 'POST') {
      return handlePing(request, env, ctx);
    }

    if (url.pathname === '/api/webmcp-event' && request.method === 'POST') {
      return handleWebmcpEvent(request, env, ctx);
    }

    if (url.pathname === '/api/client-error' && request.method === 'POST') {
      return handleClientError(request, env, ctx);
    }

    if (url.pathname === '/api/lookup' && request.method === 'POST') {
      return handleLookup(request, env, ctx);
    }

    // 運営用のエラー確認。stats と同じく未設定・不一致とも404で存在を隠す
    if (url.pathname === '/api/admin/errors' && request.method === 'GET') {
      const expected = env.ADMIN_STATS_TOKEN;
      if (!expected) return json(env, 404, { error: 'Not found' });
      if (!safeEqual(extractToken(request.headers.get('Authorization'), url), expected)) {
        return json(env, 404, { error: 'Not found' });
      }
      return handleAdminErrors(env, url);
    }

    if (url.pathname !== '/api/register' || request.method !== 'POST') {
      return json(env, 404, { error: 'Not found' });
    }

    let body: { name?: string; company?: string; corporateNumber?: string; email?: string };
    try {
      body = await request.json();
    } catch {
      return json(env, 400, { error: 'リクエスト形式が不正です。' });
    }

    const name = (body.name ?? '').trim();
    const corporateNumber = body.corporateNumber ?? null;
    if (corporateNumber !== null && (typeof corporateNumber !== 'string' || !/^\d{13}$/.test(corporateNumber))) return json(env, 400, {error: '法人番号が正しくありません。'});
    const company = (body.company ?? '').trim();
    const email = (body.email ?? '').trim().toLowerCase();

    // バリデーション
    if (!name || !company || !email) {
      return json(env, 400, { error: 'すべての項目を入力してください。' });
    }
    if (name.length > 100 || company.length > 200 || email.length > 254) {
      return json(env, 400, { error: '入力が長すぎます。' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json(env, 400, { error: 'メールアドレスの形式が正しくありません。' });
    }
    const domain = email.split('@')[1];
    if (BLOCKED_DOMAINS.includes(domain)) {
      return json(env, 400, {
        error: 'フリーメール・携帯キャリアのアドレスはご利用いただけません。会社のメールアドレスで登録してください。',
      });
    }

    // 運営管理の登録不可ドメイン（D1の blocked_domains テーブル。サブドメインも一致する）
    const blocked = await env.DB.prepare(
      "SELECT domain, note FROM blocked_domains WHERE ?1 = domain OR ?1 LIKE '%.' || domain LIMIT 1"
    ).bind(domain).first<{ domain: string; note: string | null }>();
    if (blocked) {
      ctx.waitUntil(notifySlack(env,
        `:no_entry: *登録ブロック*\nリスト: ${blocked.note ?? blocked.domain}\nメール: ${email}\n会社: ${company} / 氏名: ${name}\nIP: ${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`
      ));
      return json(env, 400, {
        error: '恐れ入りますが、このドメインからのご登録は現在受け付けておりません。ご不明な点はお問い合わせください。',
      });
    }

    // 運営管理の登録不可の会社名（D1の blocked_companies テーブル。部分一致・大小文字無視）
    // ドメインを変えて登録してくるケースへの二重の網（2026-10-04 追加）
    const companyRows = await env.DB.prepare(
      'SELECT keyword, note FROM blocked_companies'
    ).all<BlockedCompanyRow>();
    const blockedCompany = matchBlockedCompany(company, companyRows.results ?? []);
    if (blockedCompany) {
      ctx.waitUntil(notifySlack(env,
        `:no_entry: *登録ブロック（会社名）*\nリスト: ${blockedCompany.note ?? blockedCompany.keyword}\nメール: ${email}\n会社: ${company} / 氏名: ${name}\nIP: ${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`
      ));
      return json(env, 400, {
        error: '恐れ入りますが、このご登録は現在受け付けておりません。ご不明な点はお問い合わせください。',
      });
    }

    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const now = new Date().toISOString();

    // レート制限: 同一IPから1時間にN件まで
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const recent = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM customers WHERE ip = ?1 AND created_at > ?2'
    ).bind(ip, oneHourAgo).first<{ cnt: number }>();
    if ((recent?.cnt ?? 0) >= RATE_LIMIT_PER_HOUR) {
      return json(env, 429, { error: '登録リクエストが多すぎます。時間をおいて再度お試しください。' });
    }

    // 登録済みチェック
    const existing = await env.DB.prepare(
      'SELECT id FROM customers WHERE email = ?1'
    ).bind(email).first<{ id: string }>();
    if (existing) {
      if (env.SHARED_MEMBERS==='true') {
        const allowed=await env.DB.prepare("SELECT id FROM free_members WHERE id=? AND active=1 AND origin='consche'").bind(existing.id).first();
        if(!allowed)return json(env,403,{error:'登録元のログイン画面からお進みください。ライブラリから登録した場合は、ログイン後に「Con-Sche」を選んでください。'});
      }
      return json(env, 409, { alreadyRegistered: true });
    }

    // メール確認方式（RESEND_API_KEY設定時）: pendingに保存して確認メールを送る。
    // キー発行は /api/verify で行う。未設定環境（セルフホスト等）は従来どおり即時発行。
    if (env.RESEND_API_KEY) {
      // 期限切れpendingの掃除（ついで実行）
      await env.DB.prepare('DELETE FROM pending_registrations WHERE expires_at < ?1').bind(now).run();

      const token = generateToken();
      const expiresAt = new Date(Date.now() + PENDING_TTL_HOURS * 60 * 60 * 1000).toISOString();
      await env.DB.prepare(
        'INSERT INTO pending_registrations (token, name, company, email, created_at, expires_at, ip, corporate_number) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)'
      ).bind(token, name, company, email, now, expiresAt, ip, corporateNumber).run();

      const sent = await sendVerificationEmail(env, email, name, token);
      if (!sent) {
        await env.DB.prepare('DELETE FROM pending_registrations WHERE token = ?1').bind(token).run();
        return json(env, 500, { error: '確認メールを送信できませんでした。メールアドレスをご確認のうえ、時間をおいて再度お試しください。' });
      }
      return json(env, 201, { pendingVerification: true });
    }

    const issued = await issueCustomerKey(env, name, company, email, now, ip, corporateNumber);
    if (issued === 'duplicate') {
      return json(env, 409, { alreadyRegistered: true });
    }
    if (issued === null) {
      return json(env, 500, { error: '登録処理に失敗しました。時間をおいて再度お試しください。' });
    }

    ctx.waitUntil(notifySlack(env,
      `:tada: *新規登録*\n会社: ${company}\n氏名: ${name}\nメール: ${email}`
    ));

    return json(env, 201, { apiKey: issued.apiKey, customerId: issued.customerId });
  },
};
