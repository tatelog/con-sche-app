type ReviewOutcome =
  | { decision: 'allow' | 'review'; reason: null }
  | { decision: 'blocked'; reason: string };

export type Review = ReviewOutcome & {
  matches: Record<string, string[]>;
  scores: Record<string, unknown> | null;
  ruleVersion: string;
};

interface Contact {
  name: string;
  company: string;
  email: string;
  message: string;
}

export interface ContactReviewService {
  review(input: Contact): Promise<Review>;
}

export type BlockedReview = Extract<Review, { decision: 'blocked' }>;

export function localBlock(reason: string): BlockedReview {
  return { decision: 'blocked', reason, matches: {}, scores: null, ruleVersion: 'con-sche-2026-12-11' };
}

export function reviewRecord(db: D1Database, receipt: string, contact: Contact, result: Review) {
  const domain = /^[^@]+@([^@]+)$/.exec(contact.email)?.[1].toLowerCase() ?? '';
  const statement = db.prepare(`INSERT INTO contact_review_history
    (receipt_id, domain, company, message, decision, reason, evidence, scores, rule_version)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
    WHERE ?5 = 'blocked' OR EXISTS (SELECT 1 FROM contacts WHERE id = ?1)`);
  return statement.bind(
    receipt, domain, contact.company, contact.message, result.decision, result.reason,
    JSON.stringify(result.matches), result.scores ? JSON.stringify(result.scores) : null, result.ruleVersion,
  );
}

export function rejection(reason: string): { status: number; error: string } {
  switch (reason) {
    case 'rate_limit':
      return { status: 429, error: '送信リクエストが多すぎます。時間をおいて再度お試しください。' };
    case 'duplicate_submission':
      return { status: 429, error: '同じ内容はすでに送信されています。' };
    case 'invalid_format':
      return { status: 400, error: 'メールアドレスの形式と使用できる記号をご確認ください。' };
    case 'free_email':
    case 'role_address':
      return { status: 403, error: '担当者個人の会社メールアドレスをご入力ください。' };
    case 'japanese_required':
      return { status: 403, error: 'お問い合わせ内容を日本語でご記入ください。' };
    default:
      return { status: 403, error: 'このお問い合わせは受け付けできませんでした。' };
  }
}
