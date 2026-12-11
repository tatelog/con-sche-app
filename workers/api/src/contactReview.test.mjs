import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import api from './index';

function setup(decision = 'allow', reason = null) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const review = vi.fn(async () => ({ decision, reason, matches: {}, scores: null, ruleVersion: 'test' }));
  const notify = vi.fn();
  const db = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        first: () => statement.get(...params),
        all: () => ({ results: statement.all(...params) }),
        run: () => statement.run(...params),
      };
    },
    batch(writes) {
      sqlite.exec('BEGIN');
      try {
        const results = writes.map(write => write.all());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const send = (params = {}) => api.fetch(new Request('https://example.org/api/contact', {
    method: 'POST',
    body: JSON.stringify({
      companyName: '試験建設', name: '担当者', email: 'staff@example.org',
      inquiryTypes: ['アプリ内お問い合わせ'], message: '工程表の導入を検討しています。', ...params,
    }),
  }), { DB: db, CONTACT_REVIEW: { review } }, { waitUntil: notify });
  return { sqlite, review, send, notify };
}

afterEach(() => vi.restoreAllMocks());

it('本文の末尾まで判定し、拒否時には履歴だけを残す', async () => {
  const { sqlite, review, send, notify } = setup('blocked', 'seo_inquiry');
  const message = 'あ'.repeat(3997) + 'SEO';
  expect((await send({ message })).status).toBe(403);
  expect(review).toHaveBeenCalledWith(expect.objectContaining({ message }));
  expect(sqlite.prepare('SELECT reason FROM contact_review_history').get().reason).toBe('seo_inquiry');
  expect(sqlite.prepare('SELECT * FROM contacts').get()).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
});

it('要確認は通知し、同じ投稿は10分間拒否して別の理由で記録する', async () => {
  const { sqlite, send, notify } = setup('review');
  const responses = await Promise.all([send({ message: 'Ａ 社の導入相談です' }), send({ message: 'A  社の導入相談です', email: 'STAFF@example.org' })]);
  expect(responses.map(r => r.status).sort()).toEqual([201, 429]);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(sqlite.prepare('SELECT decision, reason FROM contact_review_history ORDER BY decision').all()).toEqual([
    { decision: 'blocked', reason: 'duplicate_submission' },
    { decision: 'review', reason: null },
  ]);
  expect(sqlite.prepare('SELECT count(*) AS n FROM contacts').get().n).toBe(1);
  sqlite.exec('UPDATE contact_submission_window SET expires_at=unixepoch()-1');
  expect((await send({ message: 'A 社の導入相談です' })).status).toBe(201);
});

it('判定先が応答しなければ再送を促し、受付枠を消費しない', async () => {
  const { review, send, notify } = setup();
  review.mockRejectedValueOnce(new Error('unavailable'));
  expect((await send()).status).toBe(503);
  expect(notify).not.toHaveBeenCalled();
  expect((await send()).status).toBe(201);
});

it('Con-Sche独自のドメイン・会社名制限を適用する', async () => {
  const { sqlite, send, review } = setup();
  sqlite.exec("INSERT INTO blocked_domains VALUES ('example.org',NULL,'now')");
  sqlite.exec("INSERT INTO blocked_companies VALUES ('試験建設',NULL,'now')");
  expect((await send()).status).toBe(403);
  expect((await send({ email: 'staff@other.example' })).status).toBe(403);
  expect(review).not.toHaveBeenCalled();
  expect(sqlite.prepare('SELECT reason FROM contact_review_history ORDER BY reason').all()).toEqual([
    { reason: 'blocked_company' }, { reason: 'blocked_domain' },
  ]);
});
