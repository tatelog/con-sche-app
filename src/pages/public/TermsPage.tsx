import LPHeader from '@/components/lp/LPHeader';
import LPFooter from '@/components/lp/LPFooter';

import { TERMS_LAST_UPDATED, TERMS_SECTIONS } from '@/legal/publicLegal.mjs';

export default function TermsPage() {
  return (
    <div className="min-h-screen flex flex-col">
      <LPHeader />

      <main className="flex-1 max-w-4xl mx-auto px-6 py-12 w-full">
        <h1 className="text-3xl font-black text-slate-800 mb-2">利用規約</h1>
        <p className="text-sm text-slate-400 mb-10">最終更新日: {TERMS_LAST_UPDATED}</p>

        <div className="space-y-8">
          {TERMS_SECTIONS.map((s) => (
            <section key={s.title}>
              <h2 className="text-lg font-bold text-slate-700 mb-2">{s.title}</h2>
              <p className="text-sm text-slate-600 leading-relaxed whitespace-pre-line">{s.body}</p>
            </section>
          ))}
        </div>
      </main>

      <LPFooter />
    </div>
  );
}
