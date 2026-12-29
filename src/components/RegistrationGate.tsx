/**
 * 初回利用時の利用者登録ゲート
 * 氏名・会社名・メールアドレス（会社ドメイン）を登録するとエディタが使えるようになる。
 * 登録情報は登録APIに送信され、APIキーが1回だけ表示される。
 * 登録済みかどうかは localStorage のフラグで判定する。
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { isBlockedDomain } from '@/config/blockedDomains';
import { lookupRegistration } from '@/lib/registrationLookup';

import { attachCompanyLookup } from '@/lib/attachCompanyLookup';

export const REGISTRATION_STORAGE_KEY = 'consche_registration';
const STORAGE_KEY = REGISTRATION_STORAGE_KEY;
const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '';

interface RegistrationState {
  registeredAt: string;
  customerId?: string;
  source?: 'library'|'kouji';
}

function loadRegistration(): RegistrationState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as RegistrationState) : null;
  } catch {
    return null;
  }
}

export function RegistrationGate({ children }: { children: ReactNode }) {
  // VITE_SKIP_REGISTRATION=true でゲートを無効化（登録APIが無い環境でのプレビュー確認用）
  const skipGate = import.meta.env.VITE_SKIP_REGISTRATION === 'true';
  const [registered, setRegistered] = useState(() => skipGate || loadRegistration() !== null);
  const [name, setName] = useState('');
  const companyField = useRef<HTMLInputElement | null>(null);
  const [company, setCompany] = useState('');
  const [email, setEmail] = useState('');
  const [contactConsent, setContactConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issuedKey, setIssuedKey] = useState<string | null>(null);
  const [pendingSent, setPendingSent] = useState(false);
  const [copied, setCopied] = useState(false);
  // 別の端末から入り直す人向けの照合。端末が変わると登録画面が毎回出てしまうため
  const [lookupOpen, setLookupOpen] = useState(false);
  const [lookupEmail, setLookupEmail] = useState('');
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);

  const attempted = useRef(false);
  const [transferring, setTransferring] = useState(() => !registered && /^#from=(library|kouji)$/.test(window.location.hash));
  async function continueFrom(source:'library'|'kouji') {
    setTransferring(true);
    setError(null);
    try {
      const pass = await fetch('https://' + source + '.tatelog.biz/api/member/pass', {
        method:'POST', headers:{'X-Member-Transfer':'1'}, credentials:'include',
      });
      if (!pass.ok) throw Error();
      const {code} = await pass.json();
      const result = await fetch(API_BASE + '/api/member/enter', {
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({code}),
      });
      if (!result.ok) throw Error();
      const {customerId} = await result.json();
      if (!customerId) throw Error();
      localStorage.setItem(STORAGE_KEY,JSON.stringify({customerId,source,registeredAt:new Date().toISOString()}));
      setRegistered(true);
    } catch {
      setError('登録済みのライブラリにログインし、そこから「Con-Sche」を開いてください。再登録は不要です。');
    } finally { setTransferring(false); }
  }
  useEffect(() => {
    if (attempted.current) return;
    const from=new URLSearchParams(location.hash.slice(1)).get('from');
    if(from!=='library'&&from!=='kouji')return;
    attempted.current=true;
    history.replaceState(null,'',location.pathname+location.search);
    if(!registered)void continueFrom(from);
  }, []);
  const complete = () => {
    // 氏名・会社名・メールも保存しておく（アプリ内お問い合わせフォームの自動入力に使う。端末外には出ない）
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      registeredAt: new Date().toISOString(),
      name: name.trim(),
      company: company.trim(),
      email: email.trim().toLowerCase(),
    }));
    setRegistered(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = name.trim();
    const trimmedCompany = company.trim();
    const trimmedEmail = email.trim().toLowerCase();

    if (!trimmedName || !trimmedCompany || !trimmedEmail) {
      setError('すべての項目を入力してください。');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError('メールアドレスの形式が正しくありません。');
      return;
    }
    if (isBlockedDomain(trimmedEmail)) {
      setError('フリーメール・携帯キャリアのアドレスはご利用いただけません。会社のメールアドレスで登録してください。');
      return;
    }
    if (!contactConsent) {
      setError('ヒアリング等のご連絡についてご同意ください。');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/api/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmedName, company: trimmedCompany, corporateNumber: companyField.current?.dataset.corporateNumber, email: trimmedEmail }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        apiKey?: string;
        customerId?: string;
        pendingVerification?: boolean;
        alreadyRegistered?: boolean;
        error?: string;
      };

      if (res.ok && body.pendingVerification) {
        // メール確認方式: 確認リンクのクリックで登録完了（/verify ページでキー表示）
        window.gtag?.('event', 'sign_up', { method: 'email_pending' });
        setPendingSent(true);
        return;
      }
      if (res.ok && body.apiKey) {
        window.gtag?.('event', 'sign_up', { method: 'direct' });
        if (body.customerId) {
          const state: RegistrationState = { registeredAt: new Date().toISOString(), customerId: body.customerId };
          localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        }
        setIssuedKey(body.apiKey);
        return;
      }
      if (res.status === 409 || body.alreadyRegistered) {
        // 登録済みメールアドレス: ゲートは通過させる（キーの再発行はしない）
        complete();
        return;
      }
      setError(body.error ?? `登録に失敗しました（${res.status}）。時間をおいて再度お試しください。`);
    } catch {
      setError('登録サーバーに接続できませんでした。ネットワーク接続を確認して再度お試しください。');
    } finally {
      setSubmitting(false);
    }
  };

  /** 別端末から入り直す: メールアドレスだけで登録の有無を確かめる */
  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    setLookupError(null);

    const target = lookupEmail.trim().toLowerCase();
    if (!target) {
      setLookupError('メールアドレスを入力してください。');
      return;
    }

    setLookupBusy(true);
    try {
      const result = await lookupRegistration(target, API_BASE);
      if (result === 'found') {
        window.gtag?.('event', 'login', { method: 'email_lookup' });
        setRegistered(true);
        return;
      }
      if (result === 'not_found') {
        // ご登録がまだの方。入力済みのアドレスを引き継いで登録フォームへ戻す
        setEmail(target);
        setLookupOpen(false);
        setError('このメールアドレスのご登録は見つかりませんでした。お手数ですが、下記からご登録ください。');
        return;
      }
      if (result === 'invalid') {
        setLookupError('メールアドレスの形式が正しくありません。');
        return;
      }
      if (result === 'rate_limited') {
        setLookupError('確認の回数が上限に達しました。しばらく時間をおいてお試しください。');
        return;
      }
      setLookupError('確認できませんでした。通信状況をご確認のうえ、再度お試しください。');
    } finally {
      setLookupBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!issuedKey) return;
    try {
      await navigator.clipboard.writeText(issuedKey);
      setCopied(true);
    } catch {
      // クリップボード不可の環境では手動コピーしてもらう
    }
  };

  if (registered) return <>{children}</>;
  if (transferring) return <main role="status" className="p-8">登録済みのアカウントを確認しています。</main>;

  return (
    <div className="h-screen">
      <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 max-h-[90vh] overflow-y-auto">
          {pendingSent ? (
            <>
              <h2 className="text-xl font-black text-slate-800 mb-2">確認メールを送信しました</h2>
              <p className="text-sm text-slate-600 mb-4 leading-relaxed">
                <span className="font-bold">{email.trim().toLowerCase()}</span> 宛に確認メールをお送りしました。
                メール内のリンクをクリックすると登録が完了し、エディタをご利用いただけます（リンクの有効期限は24時間です）。
              </p>
              <div className="bg-slate-50 rounded-lg p-3 text-xs text-slate-500 leading-relaxed">
                メールが届かない場合は、迷惑メールフォルダをご確認ください。
                アドレスの入力間違いの場合は、このページを再読み込みして再度ご登録ください。
              </div>
            </>
          ) : issuedKey ? (
            <>
              <h2 className="text-xl font-black text-slate-800 mb-2">登録が完了しました</h2>
              <p className="text-sm text-slate-600 mb-3 leading-relaxed">
                あなたのAPIコードを発行しました。外部システム連携・AI連携（API）で使用します。
                エディタを使うだけならこのコードは不要です。
              </p>
              <div className="bg-amber-50 border border-amber-300 rounded-lg p-3 mb-4 text-xs text-amber-800 leading-relaxed">
                <span className="font-bold">このコードを確認できるのは、この画面だけです。</span>
                紛失したときは<a href="https://con-sche-docs.pages.dev/reissue/" target="_blank" rel="noopener noreferrer" className="underline">再発行</a>できます。以前のコードとそのコードを使った連携は無効になります。
                <span className="font-bold">AI連携・システム連携を使う予定がある方は、必ずこの場でコードを控えて安全な場所に保存してください。</span>
              </div>
              <div className="bg-slate-100 rounded-lg p-3 font-mono text-xs break-all mb-3 select-all">
                {issuedKey}
              </div>
              <p className="text-xs text-slate-500 mb-3">
                使い方は
                <a href="/api-docs" target="_blank" className="underline text-primary-600">APIドキュメント</a>
                をご覧ください。
              </p>
              <button
                onClick={handleCopy}
                className="w-full mb-3 rounded-xl px-4 py-2.5 text-sm font-bold border-2 border-primary-600 text-primary-600 hover:bg-primary-50 transition-colors"
              >
                {copied ? 'コピーしました ✓' : 'コードをコピー'}
              </button>
              <button
                onClick={() => complete()}
                className="w-full rounded-xl px-4 py-3 text-sm font-bold bg-primary-600 text-white hover:bg-primary-700 transition-colors"
              >
                エディタを使い始める
              </button>
            </>
          ) : lookupOpen ? (
            <>
              <h2 className="text-xl font-black text-slate-800 mb-2">ご登録済みの方</h2>
              <p className="text-sm text-slate-600 mb-6 leading-relaxed">
                ご登録時のメールアドレスを入力してください。確認できましたら、そのままご利用いただけます。
                この端末に記録されますので、次回からは入力不要です。
              </p>
              <form onSubmit={handleLookup} className="space-y-4">
                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-1">メールアドレス</label>
                  <input
                    type="email"
                    value={lookupEmail}
                    onChange={(e) => setLookupEmail(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                    placeholder="taro@example.co.jp"
                    maxLength={254}
                    autoFocus
                  />
                </div>
                {lookupError && (
                  <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-600 leading-relaxed">
                    {lookupError}
                  </div>
                )}
                <button
                  type="submit"
                  disabled={lookupBusy}
                  className="w-full rounded-xl px-4 py-3 text-sm font-bold bg-primary-600 text-white hover:bg-primary-700 transition-colors disabled:opacity-50"
                >
                  {lookupBusy ? '確認中...' : '確認して使い始める'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLookupOpen(false);
                    setLookupError(null);
                  }}
                  className="w-full rounded-xl px-4 py-2.5 text-sm font-bold text-slate-600 hover:bg-slate-100 transition-colors"
                >
                  新規登録に戻る
                </button>
              </form>
            </>
          ) : (
            <>
              <h2 className="text-xl font-black text-slate-800 mb-2">はじめる前に</h2>
              <p className="text-sm text-slate-600 mb-4 leading-relaxed">
                建設AIライブラリ、工事公告ライブラリと共通の無料登録です。
                工程表データはお使いの端末にのみ保存され、サーバーには送信されません。
              </p>
              {/* 別の端末で開いた登録済みの方の逃げ道。フォームより先に目に入る位置に置く
                  （下に置くとスクロールしないと見えず、結局また登録し直されてしまう） */}
              <div className="mb-6 rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 flex items-center justify-between gap-3">
                <span className="text-xs text-slate-600 leading-relaxed">
                  すでにご登録済みの方
                  <br />
                  （別の端末でご利用の場合）
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setLookupEmail(email.trim());
                    setLookupOpen(true);
                    setError(null);
                  }}
                  className="shrink-0 rounded-lg border-2 border-primary-600 px-3 py-2 text-xs font-bold text-primary-600 hover:bg-primary-50 transition-colors"
                >
                  メールで確認
                </button>
              </div>
              <div className="mb-5 text-sm">
                <p className="mb-2 font-semibold">ログイン中のサービスから続ける</p>
                <div className="flex flex-wrap gap-3 text-primary-700">
                  <button type="button" className="underline" onClick={()=>void continueFrom('library')}>建設AIライブラリ</button>
                  <button type="button" className="underline" onClick={()=>void continueFrom('kouji')}>工事公告ライブラリ</button>
                </div>
              </div>
              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-1">氏名</label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                    placeholder="建設 太郎"
                    maxLength={100}
                  />
                </div>
                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-1">会社名</label>
                  <input
                    type="text"
                    ref={field => { companyField.current = field; attachCompanyLookup(field, API_BASE + '/api/companies'); }}
                    value={company}
                    onChange={(e) => setCompany(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                    placeholder="株式会社〇〇工務店"
                    maxLength={200}
                  />
                </div>
                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-1">メールアドレス（会社ドメイン）</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                    placeholder="taro@example.co.jp"
                    maxLength={254}
                  />
                  <p className="text-xs text-slate-400 mt-1">
                    フリーメール（Gmail・Yahoo等）・携帯キャリアのアドレスはご利用いただけません。
                  </p>
                </div>
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={contactConsent}
                    onChange={(e) => setContactConsent(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-primary-600"
                  />
                  <span className="text-xs text-slate-600 leading-relaxed">
                    サービス改善のため、ご登録のメールアドレス宛に利用状況のヒアリング等のご連絡をさせていただく場合があります。
                  </span>
                </label>
                {error && (
                  <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-600 leading-relaxed">
                    {error}
                  </div>
                )}
                <button
                  type="submit"
                  disabled={submitting || !contactConsent}
                  className="w-full rounded-xl px-4 py-3 text-sm font-bold bg-primary-600 text-white hover:bg-primary-700 transition-colors disabled:opacity-50"
                >
                  {submitting ? '登録中...' : '登録して無料で使う'}
                </button>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  登録により
                  <a href="/terms" target="_blank" className="underline hover:text-slate-600">利用規約</a>
                  および
                  <a href="https://tatelog.biz/privacy/" target="_blank" rel="noreferrer" className="underline hover:text-slate-600">プライバシーポリシー</a>
                  に同意したものとみなします。
                </p>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
