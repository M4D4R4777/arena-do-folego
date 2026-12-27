'use strict';
/* Teste real local: sobe o servidor numa porta livre com dados temporários,
   simula clientes HTTP + WebSocket. Rodar: node test-login-online.js */
process.env.PORT = '18787'; process.env.HOST = '127.0.0.1';
process.env.BOT_FILL_MS = '3000';
process.env.DATA_FILE = require('path').join(__dirname, 'data', 'test-accounts.json');
try { require('fs').unlinkSync(process.env.DATA_FILE); } catch {}
const http = require('http'); const crypto = require('crypto');
const { server } = require('./server');
let pass = 0, fail = 0;
const ok = (name, cond, extra='') => { cond ? pass++ : fail++; console.log((cond?'PASS':'FAIL'), name, extra); };
const req = (method, path, body, token) => new Promise((resolve) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host:'127.0.0.1', port:18787, path, method,
    headers:{ 'Content-Type':'application/json', ...(token?{Authorization:'Bearer '+token}:{}) } },
    (res)=>{ let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve({code:res.statusCode,json:JSON.parse(d||'{}')})); });
  r.end(data);
});
function wsClient() {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const r = http.request({ host:'127.0.0.1', port:18787, path:'/ws',
      headers:{ Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Key':key, 'Sec-WebSocket-Version':'13' } });
    r.on('upgrade', (res, socket, head) => {
      const msgs=[]; const waiters=[];
      let buf=Buffer.alloc(0);
      const onData=(chunk)=>{ buf=Buffer.concat([buf,chunk]);
        for(;;){ if(buf.length<2)break; let len=buf[1]&0x7f,off=2;
          if(len===126){ if(buf.length<4)break; len=buf.readUInt16BE(2); off=4; }
          if(buf.length<off+len)break;
          const opcode=buf[0]&0x0f; const payload=buf.subarray(off,off+len); buf=buf.subarray(off+len);
          if(opcode!==0x1) continue;
          try{ const m=JSON.parse(payload.toString()); msgs.push(m);
            waiters.splice(0).forEach(w=>w(m)); }catch{} } };
      socket.on('data',onData); if(head&&head.length) onData(head);
      const send=(obj)=>{ const p=Buffer.from(JSON.stringify(obj)); const mask=crypto.randomBytes(4);
        const masked=Buffer.from(p.map((b,i)=>b^mask[i%4]));
        const head=p.length<126?Buffer.from([0x81,0x80|p.length]):Buffer.from([0x81,0xfe,p.length>>8,p.length&255]);
        socket.write(Buffer.concat([head,mask,masked])); };
      const waitFor=(type,timeout=8000)=>new Promise((res2,rej)=>{
        const found=msgs.find(m=>m.type===type); if(found)return res2(found);
        const t=setTimeout(()=>rej(new Error('timeout '+type+' got '+msgs.map(m=>m.type))),timeout);
        const check=(m)=>{ if(m.type===type){clearTimeout(t);res2(m);} else waiters.push(check); };
        waiters.push(check); });
      resolve({ send, waitFor, msgs, socket });
    });
    r.end();
  });
}
(async () => {
  await new Promise(r=>server.listen(18787,'127.0.0.1',r));
  let r = await req('GET','/health'); ok('health online=0', r.json.ok && r.json.online===0, JSON.stringify(r.json));
  r = await req('POST','/auth/guest',{name:'DanielTeste',termsAccepted:false});
  ok('sem termos recusa', r.code===400 && r.json.error==='terms_required');
  r = await req('POST','/auth/guest',{name:'DanielTeste',termsAccepted:true});
  ok('visitante criado', r.code===201 && !!r.json.token); const token=r.json.token;
  r = await req('POST','/auth/guest',{name:'danielteste',termsAccepted:true});
  ok('nome duplicado recusado', r.code===400 && r.json.error==='name_taken');
  r = await req('PUT','/me/progress',{progress:{gold:999,skins:['a']}},token);
  ok('progresso salva', r.code===200);
  r = await req('GET','/me',null,token);
  ok('progresso recarrega', r.json.progress && r.json.progress.gold===999);
  r = await req('GET','/me',null,'token-errado'); ok('token errado 401', r.code===401);
  r = await req('POST','/shop/gems/order',{packageId:'gems100'},token);
  ok('visitante nao compra', r.code===403 && r.json.error==='google_login_required_to_buy');
  r = await req('POST','/auth/google',{idToken:'x',termsAccepted:true,name:'NovoNome'});
  ok('google sem client ID = 501 honesto', r.code===501 && r.json.error==='google_not_configured');

  const c1=await wsClient(), c2=await wsClient();
  await c1.waitFor('welcome');
  c1.send({type:'auth',token}); const authed=await c1.waitFor('authed');
  ok('ws auth + presenca', authed.account.name==='DanielTeste' && authed.online===1 /* c2 sem login nao conta como pessoa */, 'online='+authed.online);
  c1.send({type:'join_queue',mode:'custom',character:'berserk'});
  const q=await c1.waitFor('queue_status');
  ok('sala de espera mostra online/fila/segundos', q.online===1 && q.inQueue===1 && q.needed===6 && q.botsInSec<=3, JSON.stringify(q));
  c2.send({type:'join_queue',mode:'custom',name:'Amigo',character:'astra'});
  const found=await c1.waitFor('match_found',9000);
  ok('bots completam apos espera', found.humans===2 && found.bots===4, JSON.stringify({h:found.humans,b:found.bots}));
  ok('times 3v3 com bots marcados', found.room.players.length===6 && found.room.players.filter(p=>p.isBot).length===4);
  await c1.waitFor('match_started'); ok('partida comecou', true);
  r = await req('GET','/status'); ok('status online=1 (pessoa unica; c2 anonimo nao conta)', r.json.online===1);
  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail?1:0);
})().catch(e=>{ console.error('ERRO',e); process.exit(1); });
