// Offline Worker integration test. Uses a fresh, private PostgreSQL cluster,
// a synthetic model transport and the actual Wrangler bundle. No cloud account.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import pg from 'pg';
import { migrate } from '../src/db/database.ts';
import { hash } from '../src/integrity.ts';
import { packs, passages } from '../src/rag/corpus.ts';
import { dimensions, embeddingModel, caseRecordIds } from '../src/rag/retrieval.ts';

const [bundle, tools] = process.argv.slice(2);
if (!bundle || !tools || !process.env.PATHWAY_PG_BIN) throw Error('Supply a Wrangler bundle, tools directory and PATHWAY_PG_BIN.');
const { Miniflare, convertV4MiniflareOptions } = createRequire(resolve(tools,'package.json'))('miniflare');
const config = JSON.parse(readFileSync('hosting/wrangler-chat.jsonc','utf8'));
const dir = mkdtempSync('/tmp/pathway-worker-'), data = join(dir,'pg');
const run = (tool,...args)=>execFileSync(join(process.env.PATHWAY_PG_BIN,tool),args,{stdio:'pipe',env:{...process.env,LC_ALL:'C'}});
const listener = createServer();
await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
const port = listener.address().port;
await new Promise(resolve=>listener.close(resolve));
run('initdb','-D',data,'-U','pathway_owner','--locale=C','--encoding=UTF8','--auth-local=trust','--auth-host=scram-sha-256');
run('pg_ctl','-D',data,'-l',join(dir,'server.log'),'-o',`-p ${port} -k ${dir} -h 127.0.0.1`,'-w','start');
const db = {host:dir,port,database:'postgres',user:'pathway_owner'};
const admin = new pg.Client(db);
let worker;
try {
  await migrate(db);
  await admin.connect();
  const password = randomBytes(32).toString('hex');
  await admin.query("ALTER ROLE pathway_app PASSWORD '"+password+"'");
  const localDB = new URL('postgresql://127.0.0.1/postgres');
  localDB.port=String(port);
  localDB.username='pathway_app';
  localDB.password=password;
  const vector = Array.from({length:dimensions},(_,i)=>i===0?1:0);
  for (const p of passages) await admin.query(`INSERT INTO rag.passages
    (id,pack_id,case_id,source_status,body,content_hash,search,embedding,embedding_model)
    VALUES($1,$2,$3,$4,$5,$6,to_tsvector('english',$7),$8::vector,$9)`,
    [p.id,p.packId,p.caseId,p.status,p,hash(p),p.text,JSON.stringify(vector),embeddingModel]);
  let generations=0, embeddings=0;
  const firstGeneration=Promise.withResolvers(),release=Promise.withResolvers();
  const origin='https://kaitakeuchi.com', base=origin+'/projects/pathway';
  worker=new Miniflare(convertV4MiniflareOptions({cf:false,workers:[{
    name:config.name,
    modules:true,script:readFileSync(bundle,'utf8'),compatibilityDate:config.compatibility_date,compatibilityFlags:config.compatibility_flags,
    bindings:{...config.vars,PATHWAY_DATABASE_PROFILE:'local-pg18-vector086',OPENAI_API_KEY:'synthetic-only'},
    hyperdrives:{PATHWAY_DB:localDB},
    assets:{directory:resolve('dist/worker-assets'),binding:'ASSETS',run_worker_first:true,routerConfig:{has_user_worker:true},assetConfig:{html_handling:'none'}},
    outboundService:async request=>{
      const input=await request.json();
      if (request.url==='https://api.openai.com/v1/embeddings') {
        embeddings++;
        return Response.json({model:embeddingModel,data:input.input.map((_,index)=>({index,embedding:vector})),usage:{prompt_tokens:8,total_tokens:8}});
      }
      assert.equal(request.url,'https://api.openai.com/v1/responses');
      assert.equal(input.model,'gpt-6-luna');
      const sources=JSON.parse(input.input).retrievedPassages;
      generations++;
      if(generations===1){
        firstGeneration.resolve();
        await Promise.race([release.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('No early progress received')),8000).unref())]);
      }
      if(generations===4)return new Response('Synthetic upstream outage',{status:503});
      const answer={answer:'Local fixture reply.',citations:[sources[0].id],workProduct:null,suggestedFollowups:[],retrievalContext:'Synthetic'};
      return Response.json({status:'completed',usage:{input_tokens:100,output_tokens:10},output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(answer)}]}]});
    },
  }]}));
  const call=async(path,status=200,session={},input,extra={})=>{
    const res=await worker.dispatchFetch(base+path,{method:input?'POST':'GET',redirect:'manual',
      headers:{Origin:origin,...(session.cookie?{Cookie:session.cookie}:{}),
        ...(input?{'Content-Type':'application/json','X-CSRF-Token':session.csrf}:{}),...extra},
      body:input?JSON.stringify(input):undefined});
    assert.equal(res.status,status,path.split('?')[0]+' HTTP '+res.status);
    if(path.startsWith('/api/'))assert.equal(res.headers.get('cache-control'),'no-store');
    return res;
  };
  const home=await call('/');
  assert.match(home.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.match(await home.text(),/rag-app\.js/);
  assert.equal(await (await call('/rag-app.js')).text(),readFileSync('dist/web/rag-app.js','utf8'));
  await call('/app.js',404);await call('/api/rag/prepare-evaluation',404);
  await call('/api/rag/session',403,{},null,{Origin:'https://invalid.example'});
  console.log('Assets and public route restrictions passed.');
  await call('/healthz');
  async function visitor(){
    const response=await call('/api/rag/session'),cookie=response.headers.get('set-cookie');
    assert.match(cookie,/Path=\/projects\/pathway\/; HttpOnly; Secure; SameSite=Strict; Max-Age=14400/);
    const {csrf,model,live,limits}=await response.json();
    assert(live);assert.equal(model,config.vars.PATHWAY_RAG_MODEL);assert.deepEqual(limits,{dailyRequests:1000,sessionRequests:40});
    return {cookie:cookie.split(';')[0],csrf};
  }
  const a=await visitor(), b=await visitor();
  await call('/api/rag/start',403,{...a,csrf:b.csrf},{scenarioId:'alder'});
  for (const pack of packs) {
    const {id}=await (await call('/api/rag/start',201,a,{scenarioId:pack.id})).json();
    const read='/api/rag/conversation?id='+id;
    await call(read,404,b);
    const payload={conversationId:id,requestId:randomUUID(),text:pack.prompts[0]};
    const res=await call('/api/rag/send',200,a,payload,{Accept:'application/x-ndjson'});
    const reader=res.body.getReader();
    let raw=new TextDecoder().decode((await reader.read()).value);
    if(pack.id==='alder'){
      try{
        await Promise.race([firstGeneration.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('Generation did not start')),5000).unref())]);
        assert.match(raw,/"stage":"searching"/);
        await call('/api/rag/send',409,a,payload);
        assert.equal((await (await call(read,200,a)).json()).turns[0].status,'pending');
        assert.equal(generations,1);
        console.log('Progress before generation, duplicate lock and concurrent status read passed.');
      }finally{release.resolve();}
    }
    const decoder=new TextDecoder();
    for (;;) {
      const next=await reader.read();
      if(next.done)break;
      raw+=decoder.decode(next.value,{stream:true});
    }
    const frames=(raw+decoder.decode()).trim().split('\n').map(l=>JSON.parse(l));
    const turn=frames.at(-1).turn;
    assert.equal(turn.status,'complete');
    assert.equal(turn.response.citations[0],caseRecordIds(pack.id)[0]);
    assert.deepEqual(frames.slice(0,-1).map(f=>f.stage),['searching','retrieved','generating','checking','complete']);
    assert.deepEqual(await (await call('/api/rag/send',200,a,payload)).json(),turn);
    assert.deepEqual((await (await call(read,200,a)).json()).turns,[turn]);
    await call('/api/rag/configure',200,a,{conversationId:id,channel:'email'});
    await call('/api/rag/feedback',200,a,{conversationId:id,turnId:turn.id,value:'helpful'});
    console.log(pack.id,'stream, primary source, duplicate, reload, configuration and feedback passed.');
  }
  assert.equal(generations,3);assert.equal(embeddings,3);
  const usage=await admin.query("SELECT requests FROM portfolio.provider_budget WHERE bucket LIKE 'daily.%'");
  assert.equal(usage.rows[0].requests,6);
  const {id}=await (await call('/api/rag/start',201,a,{scenarioId:packs[0].id})).json();
  const retry={conversationId:id,requestId:randomUUID(),text:packs[0].prompts[0]};
  const failed=await (await call('/api/rag/send',200,a,retry)).json();
  assert.equal(failed.status,'failed');
  assert.equal(failed.response,null);
  assert(failed.trace.passages.length);
  assert.deepEqual(failed.trace.citations,[]);
  const fixed=await (await call('/api/rag/send',200,a,{...retry,retry:true})).json();
  assert.equal(fixed.status,'complete');
  assert.equal(fixed.attempt,2);
  assert.deepEqual((await (await call('/api/rag/conversation?id='+id,200,a)).json()).turns,[fixed]);
  assert.equal(generations,5);assert.equal(embeddings,3);
  // Only this disposable database is touched. A denied reservation must not
  // consume another bucket or reach the simulated provider.
  for (const [bucket,limit] of [['session',40],['daily',1000]]) {
    const initial=await admin.query('SELECT bucket,requests FROM portfolio.provider_budget WHERE bucket LIKE $1',[bucket+'.%']);
    assert.equal(initial.rowCount,1);
    const row=initial.rows[0];
    await admin.query('UPDATE portfolio.provider_budget SET requests=$1 WHERE bucket=$2',[limit,row.bucket]);
    const denied=await (await call('/api/rag/send',200,a,{...retry,requestId:randomUUID(),text:'Budget test '+bucket})).json();
    assert.equal(denied.status,'failed');assert.equal(denied.response,null);
    await admin.query('UPDATE portfolio.provider_budget SET requests=$1 WHERE bucket=$2',[row.requests,row.bucket]);
    const counts=await admin.query('SELECT requests FROM portfolio.provider_budget');
    assert.deepEqual(counts.rows.map(b=>b.requests),[8,8]);
    assert.equal(generations,5);assert.equal(embeddings,3);
  }
  console.log('Outage, explicit retry, single saved answer and both request limits passed.');
  await admin.query('BEGIN');
  try {
    await admin.query('SELECT pg_advisory_xact_lock(402063,0),pg_advisory_xact_lock(402063,1)');
    await call('/api/rag/session',503,a);
  } finally { await admin.query('ROLLBACK'); }
  await call('/api/rag/session',200,a);
  await admin.query("UPDATE rag.passages SET embedding=NULL WHERE id='alder.N-101.1'");
  await call('/healthz',503);
  await call('/api/rag/send',503,a,{conversationId:randomUUID(),requestId:randomUUID(),text:'Check readiness'});
  assert.equal(embeddings,3);assert.equal(generations,5);
  console.log('Session isolation, CSRF, capacity recovery and incomplete index refusal passed.');
} finally {
  try { await worker?.dispose(); }
  finally {
    await admin.end();
    run('pg_ctl','-D',data,'-m','fast','-w','stop');
    rmSync(dir,{recursive:true});
  }
}
