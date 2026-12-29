import {json, sha256Hex, type Env} from './index';

const site='https://con-sche.tatelog.biz';

// 公示情報側で作成した、未使用の確認リンクだけを固定の送信先に届ける。
export async function deliverKouji(request:Request,env:Env) {
  if(request.method!=='POST'||!env.RESEND_API_KEY)return new Response(null,{status:503});
  const {token}=await request.json<{token?:string}>();
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))return new Response(null,{status:400});
  const row=await env.DB.prepare('SELECT email FROM member_mail WHERE token_hash=? AND expires_at>?')
    .bind(await sha256Hex(token),Date.now()).first<{email:string}>();
  if(!row)return new Response(null,{status:404});
  const result=await fetch('https://api.resend.com/emails',{
    method:'POST',headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':'kouji-'+await sha256Hex(token)},
    body:JSON.stringify({from:env.MAIL_FROM||'建ログ <noreply@tatelog.biz>',to:[row.email],
      subject:'【建ログ】工事公告ライブラリのメール確認',
      text:['次のリンクから工事公告ライブラリにお進みください。登録済みの方はそのままログインできます。','https://kouji.tatelog.biz/#verify='+token,
        'リンクは1時間有効です。心当たりのない場合は開かずに削除してください。','株式会社建ログ'].join('\n')})
  });
  return new Response(null,{status:result.ok?204:503});
}

// 既存のメール検索や端末内の表示フラグを他サービスの認証には使わない。
export async function enterFree(request:Request,env:Env) {
  if(request.method!=='POST'||request.headers.get('Origin')!==site)return json(env,403,{error:'接続元が異なります。'});
  const data=await request.json<{code?:string;firstCode?:boolean;customerId?:string}>().catch(()=>null);
  if(typeof data?.code!=='string'||!/^[a-f0-9]{64}$/.test(data.code))return json(env,400,{error:'連携をやり直してください。'});
  const pass=await env.DB.prepare("DELETE FROM member_passes WHERE token_hash=? AND target='consche' AND expires_at>? RETURNING customer_id,source")
    .bind(await sha256Hex(data.code),Date.now()).first<{customer_id:string;source:string}>();
  if(!pass)return json(env,410,{error:'元のサービスから開き直してください。'});
  const result=await env.DB.prepare(`INSERT INTO member_services(customer_id,service,subject,first_used_at)
    SELECT f.id,'consche',f.id,? FROM free_members f JOIN member_services s ON s.customer_id=f.id
     WHERE f.id=? AND f.active=1 AND f.verified_at IS NOT NULL AND s.service=? AND s.withdrawn_at IS NULL AND s.suspended_at IS NULL
    ON CONFLICT(customer_id,service) DO UPDATE SET subject=excluded.subject
    WHERE suspended_at IS NULL AND withdrawn_at IS NULL RETURNING customer_id`)
     .bind(Date.now(),pass.customer_id,pass.source).first<{customer_id:string}>();
  if(!result)return json(env,403,{error:'登録状況をご確認ください。'});
  if (data.firstCode===true) {
    if (data.customerId!==result.customer_id) return json(env,403,{error:'利用中の会員が異なります。'});
    const bytes=crypto.getRandomValues(new Uint8Array(24));
    const key='cs_live_'+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
    const created=await env.DB.prepare("INSERT INTO api_keys(id,customer_id,key_hash,plan,status,created_at) "+
      "SELECT ?,id,?,'free','active',? FROM free_members WHERE id=? AND active=1 AND verified_at IS NOT NULL "+
      "AND NOT EXISTS(SELECT 1 FROM api_keys WHERE customer_id=free_members.id) RETURNING id")
      .bind(crypto.randomUUID(),await sha256Hex(key),new Date().toISOString(),result.customer_id).first();
    if(!created) return json(env,409,{error:'接続コードはすでに発行されています。以前のコードをお使いください。'});
    const out=json(env,201,{apiKey:key});
    out.headers.set('Cache-Control','no-store');
    out.headers.set('Access-Control-Allow-Origin',site);
    return out;
  }
  const reply=json(env,200,{found:true,customerId:result.customer_id});
  reply.headers.set('Cache-Control','no-store');
  return reply;
}

function opaque() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)),v=>v.toString(16).padStart(2,'0')).join('');
}

// 確認メール経由の登録時だけ発行する。工程表の API キーは移動に使用しない。
export async function verifiedSession(env:Env,id:string) {
  const token=opaque(),now=Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM consche_sessions WHERE expires_at<=?').bind(now),
    env.DB.prepare("INSERT INTO consche_sessions SELECT ?,customer_id,version,? FROM member_services WHERE service='consche' AND customer_id=?")
      .bind(await sha256Hex(token),now+3600000,id)
  ]);
  return token;
}

export async function memberPass(request:Request,env:Env) {
  const deny=()=>json(env,403,{error:'登録済みのメールで本人確認をお願いします。'});
  if(request.method!=='POST'||request.headers.get('Origin')!==site)return deny();
  const data=await request.json<{session?:string,customerId?:string,target?:string}>().catch(()=>null);
  if(!data||typeof data.session!=='string'||!/^[a-f0-9]{64}$/.test(data.session)||
     typeof data.customerId!=='string'||(data.target!=='library'&&data.target!=='kouji'))return deny();
  const code=opaque(), now=Date.now();
  await env.DB.prepare('DELETE FROM member_passes WHERE expires_at<=?').bind(now).run();
  const issued=await env.DB.prepare("INSERT INTO member_passes SELECT ?,f.id,'consche',?,? FROM consche_sessions a "+
    "JOIN free_members f ON a.customer_id=f.id JOIN member_services s ON f.id=s.customer_id AND s.service='consche' "+
    "WHERE a.token_hash=? AND a.expires_at>? AND a.version=s.version AND f.active=1 AND f.verified_at IS NOT NULL "+
    "AND f.id=? AND s.withdrawn_at IS NULL AND s.suspended_at IS NULL "+
    "AND NOT EXISTS(SELECT 1 FROM member_services b WHERE b.customer_id=f.id AND b.service=? "+
    "AND (b.withdrawn_at IS NOT NULL OR b.suspended_at IS NOT NULL)) RETURNING customer_id")
    .bind(await sha256Hex(code),data.target,now+60000,await sha256Hex(data.session),now,data.customerId,data.target).first();
  if(!issued)return deny();
  const res=json(env,200,{code});
  res.headers.set('Cache-Control','no-store');
  return res;
}
