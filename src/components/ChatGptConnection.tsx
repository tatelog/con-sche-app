import { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, KeyRound } from 'lucide-react';
import { REGISTRATION_STORAGE_KEY } from './RegistrationGate';

const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '';
const sources = {
  library: { origin: 'https://library.tatelog.biz', name: '建設AIライブラリ' },
  kouji: { origin: 'https://kouji.tatelog.biz', name: '建ログ 工事公告ライブラリ' },
} as const;

type Source = keyof typeof sources;
type Status = 'start' | 'busy' | 'existing' | 'login' | 'different' | 'failed' | 'ready' | 'closed';
type Outcome = { status: 'ready'; code: string } | { status: Exclude<Status, 'ready'> };

export function connectionSource(location: Pick<Location, 'search' | 'hash'>): Source | null {
  if (new URLSearchParams(location.search).get('connect') !== 'chatgpt') return null;
  if (location.hash === '#from=library') return 'library';
  if (location.hash === '#from=kouji') return 'kouji';
  return null;
}

// 会員の照合と初回発行は別々の引換券を使う。発行した接続コードは保存しない。
export async function firstConnection(source: Source, localId?: string): Promise<Outcome> {
  const pass = async () => {
    const response = await fetch(sources[source].origin + '/api/member/pass', {
      method: 'POST', headers: { 'X-Member-Transfer': '1' }, credentials: 'include', cache: 'no-store',
    });
    if (response.status === 401 || response.status === 403) return null;
    if (!response.ok) throw Error();
    const { code } = await response.json();
    if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) throw Error();
    return code;
  };
  const enter = (code: string, customerId?: string) => fetch(API_BASE + '/api/member/enter', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
    body: JSON.stringify({ code, ...(customerId ? { customerId, firstCode: true } : {}) }),
  });
  try {
    const verify = await pass();
    if (!verify) return { status: 'login' };
    const member = await enter(verify);
    if (!member.ok) return { status: member.status === 410 ? 'login' : 'failed' };
    const { customerId } = await member.json();
    if (!customerId || typeof customerId !== 'string') return { status: 'failed' };
    if (localId && localId !== customerId) return { status: 'different' };
    const ticket = await pass();
    if (!ticket) return { status: 'login' };
    const issued = await enter(ticket, customerId);
    if (issued.status === 409) return { status: 'existing' };
    if (issued.status === 403) return { status: 'different' };
    if (!issued.ok) return { status: 'failed' };
    const { apiKey } = await issued.json();
    if (typeof apiKey !== 'string' || !/^cs_live_[a-f0-9]{48}$/.test(apiKey)) return { status: 'failed' };
    return { status: 'ready', code: apiKey };
  } catch {
    return { status: 'failed' };
  }
}

export function ChatGptConnection({ source }: { source: Source }) {
  const [state, setState] = useState<Outcome>({ status: 'start' });
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const { name, origin } = sources[source];
  const busy = state.status === 'busy';
  const button = 'mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-blue-700 px-4 py-3 font-semibold text-white hover:bg-blue-800 focus-visible:outline-blue-700 disabled:opacity-60';
  const link = 'inline-flex items-center gap-1 text-blue-700 underline underline-offset-4';
  useEffect(() => {
    const title = document.title;
    document.title = name + ' | ChatGPTとの連携';
    return () => { document.title = title; };
  }, [name]);
  useEffect(() => {
    const clear = () => setState({ status: 'closed' });
    window.addEventListener('pagehide', clear);
    return () => window.removeEventListener('pagehide', clear);
  }, []);
  async function issue() {
    if (busy || state.status === 'ready') return;
    setState({ status: 'busy' });
    try {
      const local = JSON.parse(localStorage.getItem(REGISTRATION_STORAGE_KEY) || 'null');
      setState(await firstConnection(source, local?.customerId));
    } catch {
      setState({ status: 'failed' });
    }
  }
  async function copy() {
    if (state.status !== 'ready') return;
    try {
      await navigator.clipboard.writeText(state.code);
      setCopied(true);
    } catch {
      setManual(true);
    }
  }
  return (
    <main className="grid min-h-screen place-items-center bg-slate-50 px-4 py-8 text-slate-900">
      <section className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8" aria-live="polite">
        <div className="flex items-center gap-3 font-bold">
          <span className="rounded-xl bg-blue-50 p-2 text-blue-700"><KeyRound aria-hidden size={22}/></span>
          {name}
        </div>
        <h1 className="mb-3 mt-6 text-xl font-bold">ChatGPT との連携</h1>
        {state.status === 'ready' ? <>
          <p className="text-sm leading-6 text-slate-700">以下のコードをコピーして、元の「ChatGPT と連携する」画面に入力してください。チャット欄には貼らないでください。</p>
          <input className="my-4 w-full rounded-lg border bg-slate-50 px-3 py-2 font-mono" type="password" readOnly autoComplete="off" aria-label="接続コード" value={state.code} onFocus={e => e.target.select()} />
          <p className="text-sm text-slate-600">このコードを確認できるのは今回だけです。安全な場所に保管してください。</p>
          {manual && <p role="alert">入力欄を選択して、手動でコピーしてください。</p>}
          <button className={button} type="button" onClick={() => void copy()}>{copied ? <><Check size={18}/>コピーしました</> : <><Copy size={18}/>接続コードをコピー</>}</button>
          <button className="mt-3 w-full py-2 text-sm text-slate-600 underline" type="button" onClick={() => setState({status:'closed'})}>控えたのでコードを消す</button>
        </> : state.status === 'closed' ?
          <p>このタブを閉じて、元の連携画面に戻ってください。</p> :
          state.status === 'existing' ? <>
            <p className="text-sm leading-6 text-slate-700">この会員にはすでに接続コードを発行しています。元の連携画面で、以前のコードを入力してください。</p>
            <p className="mt-4 text-sm leading-6">紛失した場合は<a className={link} href="https://con-sche-docs.pages.dev/reissue/" target="_blank" rel="noopener noreferrer">再発行<ExternalLink size={14}/></a>できます。以前のコードと、そのコードによる連携は無効になります。</p>
          </> : <>
            <p className="text-sm leading-6 text-slate-700">{name}にログイン中のアカウントで、建ログ共通の接続コードを発行します。再登録は不要です。</p>
            {state.status === 'login' && <p role="alert" className="mt-4 text-sm leading-6"><a className={link} href={origin + '/#login'} target="_blank" rel="noopener noreferrer">{name}にログイン<ExternalLink size={14}/></a>してから、もう一度お試しください。</p>}
            {state.status === 'different' && <p role="alert" className="mt-4 text-sm text-red-800">この端末で利用中の会員情報と一致しません。ログイン中のアカウントを確認してください。</p>}
            {state.status === 'failed' && <p role="alert" className="mt-4 text-sm text-red-800">接続コードを取得できませんでした。通信状態と会員の利用状況を確認してください。</p>}
            <button type="button" className={button} disabled={busy} onClick={() => void issue()}>{busy ? '会員を確認中…' : 'ChatGPT接続コードの初回発行'}</button>
            <p className="mt-4 text-xs leading-5 text-slate-500">発行済みのコードや現在の契約は変更しません。連携は元の画面で許可したときに始まります。</p>
          </>}
      </section>
    </main>
  );
}
