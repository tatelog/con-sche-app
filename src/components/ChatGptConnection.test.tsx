import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatGptConnection, connectionSource, firstConnection } from './ChatGptConnection';

afterEach(() => vi.unstubAllGlobals());

const ticket = (letter: string) => Response.json({code: letter.repeat(64)});
function fake(...responses: Response[]) {
  const send = vi.fn(async (_url: string, _options: RequestInit) => {
    const result = responses.shift();
    if (!result) throw new Error('予定外の呼び出し');
    return result;
  });
  vi.stubGlobal('fetch', send);
  return send;
}

describe('ChatGPT 連携の初回コード', () => {
  it.each(['library','kouji'] as const)('%s から開いただけでは発行しない', (source) => {
    const send=fake();
    expect(connectionSource(new URL('https://con-sche.tatelog.biz/start?connect=chatgpt#from='+source))).toBe(source);
    const html=renderToStaticMarkup(<ChatGptConnection source={source}/>);
    expect(html).toContain('ChatGPT接続コードの初回発行');
    expect(html).toContain(source==='library'?'建設AIライブラリ':'建ログ 工事公告ライブラリ');
    expect(html).toContain('建ログ共通の接続コード');
    expect(html).not.toContain('Con-Sche');
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['?connect=chatgpt#from=other','?connect=chatgpt#from=kouji&next=library','#from=library','?connect=chatgpt'])('接続元を限定する %s', params=>{
    expect(connectionSource(new URL('https://con-sche.tatelog.biz/start'+params))).toBeNull();
  });
  it('本人確認と発行で別の引換券を使い、認証情報をURLに含めない', async () => {
    const apiKey='cs_live_'+'0'.repeat(48);
    const send=fake(ticket('a'),Response.json({customerId:'A'}),ticket('b'),Response.json({apiKey},{status:201}));
    expect(await firstConnection('library')).toEqual({status:'ready',code:apiKey});
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[0][0]).toBe('https://library.tatelog.biz/api/member/pass');
    expect(send.mock.calls[2][1].credentials).toBe('include');
    expect(JSON.parse(String(send.mock.calls[1][1].body))).toEqual({code:'a'.repeat(64)});
    expect(JSON.parse(String(send.mock.calls[3][1].body))).toEqual({code:'b'.repeat(64),customerId:'A',firstCode:true});
    for (const [url, init] of send.mock.calls) {
      expect(url).not.toContain('?');
      expect(init.method).toBe('POST');
      expect(init.cache).toBe('no-store');
    }
    expect(JSON.stringify(send.mock.calls)).not.toContain(apiKey);
  });
  it('会員が異なれば発行しない', async () => {
    const send=fake(ticket('a'),Response.json({customerId:'B'}));
    expect(await firstConnection('kouji','A')).toEqual({status:'different'});
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('ログイン期限が切れたらログインへ案内する', async () => {
    const send=fake(new Response(null,{status:403}));
    expect(await firstConnection('kouji')).toEqual({status:'login'});
    expect(send.mock.calls[0][0]).toBe('https://kouji.tatelog.biz/api/member/pass');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('発行済みなら既存コードを維持し、自動再発行しない', async () => {
    const send=fake(ticket('a'),Response.json({customerId:'A'}),ticket('b'),new Response(null,{status:409}));
    expect(await firstConnection('library','A')).toEqual({status:'existing'});
    expect(send).toHaveBeenCalledTimes(4);
  });
});
