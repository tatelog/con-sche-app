import { describe, expect, it } from 'vitest';
import { renderTermsHtml, renderPrivacyHtml, TERMS_SECTIONS, TERMS_LAST_UPDATED, COMPANY_PRIVACY_URL } from './publicLegal.mjs';

describe('public legal HTML', () => {
  it('renders every section of the existing terms without JavaScript', () => {
    const html = renderTermsHtml();
    expect(html).toContain(TERMS_LAST_UPDATED);
    expect(TERMS_SECTIONS).toHaveLength(12);
    for (const section of TERMS_SECTIONS) {
      expect(html).toContain(section.title);
      expect(html).toContain(section.body);
    }
    expect(html).not.toContain('<script');
    expect(html).toContain('https://con-sche.tatelog.biz/terms');
  });
  it('links to the existing company privacy policy without JavaScript', () => {
    const html = renderPrivacyHtml();
    expect(html).toContain(COMPANY_PRIVACY_URL);
    expect(html).toContain('株式会社建ログ');
    expect(html).toContain('勤務先の確認用に名刺画像を任意で添付できます');
    expect(html).toContain('ChatGPTからの検索で名刺画像を取得することはできません');
    expect(html).not.toContain('名刺画像は工事公告ライブラリだけで扱います');
    expect(html).not.toContain('<script');
  });
});