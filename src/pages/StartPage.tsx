import { useEffect, useSyncExternalStore } from 'react';
import { RegistrationGate } from '@/components/RegistrationGate';
import { ChatGptConnection, connectionSource } from '@/components/ChatGptConnection';

function watchConnectionSource(update: () => void) {
  window.addEventListener('hashchange', update);
  return () => window.removeEventListener('hashchange', update);
}

function RegisteredStart() {
  useEffect(() => {
    document.dispatchEvent(new Event('consche:registration-ready'));
  }, []);
  return <main className="min-h-screen flex items-center justify-center bg-slate-100"><a href="/app" className="text-primary-600 underline">アプリへ進む</a></main>;
}

/** 登録が終わるまでアプリ本体をマウントしない開始ページ。 */
export default function StartPage() {
  const source = useSyncExternalStore(
    watchConnectionSource,
    () => connectionSource(window.location),
    () => null,
  );
  // サービスを切り替えたら、表示中のコードと発行処理の状態を引き継がない。
  if (source) return <ChatGptConnection key={source} source={source} />;
  return <RegistrationGate><RegisteredStart /></RegistrationGate>;
}
