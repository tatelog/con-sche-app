import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom/server';
import { Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import PublicLayout from '@/layouts/PublicLayout';
import TermsPage from '@/pages/public/TermsPage';
import PrivacyPolicyPage from '@/pages/public/PrivacyPolicyPage';
import { COMPANY_PRIVACY_URL, TERMS_SECTIONS } from './publicLegal.mjs';

describe('申請済みURLをアプリ内から開く場合', () => {
  it.each(['/terms', '/privacy'])('%s のヘッダーと本文とフッターを表示する', path => {
    const html = renderToStaticMarkup(
      <StaticRouter location={path}>
        <Routes>
          <Route element={<PublicLayout />}>
            <Route path="/terms" element={<TermsPage />} />
            <Route path="/privacy" element={<PrivacyPolicyPage />} />
          </Route>
        </Routes>
      </StaticRouter>
    );
    expect(html).toContain('<header');
    expect(html).toContain('<footer');
    expect(html).toContain(path === '/terms' ? TERMS_SECTIONS[11].title : COMPANY_PRIVACY_URL);
  });
});
