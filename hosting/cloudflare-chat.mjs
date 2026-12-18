// Native chat backend. The independent Render proxy remains available for rollback.
import { env, waitUntil } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { isIP } from 'node:net';
import { z } from 'zod';
import { apiOrigin, staticOrigin, handlePathwayRequest } from './cloudflare-worker.mjs';
import { Database } from '../src/db/database.ts';
import { inspectDatabaseProfile } from '../src/db/profile.ts';
import { Sessions, HttpError } from '../src/app/session.ts';
import { providerConfiguration } from '../src/agent/runtime.ts';
import { RagService, providerDailyCeiling } from '../src/rag/service.ts';
import { passages } from '../src/rag/corpus.ts';
import { ragHttp } from '../src/rag/http.ts';
import { embeddingModel } from '../src/rag/retrieval.ts';

const port = 8080;
const expectedIds = passages.map(p=>p.id);
const protections = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://gateway.umami.is; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function json(res, status, data) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
}

async function body(req, limit = 12000) {
  const chunks = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > limit) throw new HttpError(413, 'Request is too large.');
    chunks.push(part);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Invalid JSON request.'); }
}

// Hyperdrive pools by transaction. Retain the same conversation lock key as
// Render, using a transaction solely for locks. Stage writes commit separately.
class WorkerChat extends RagService {
  constructor(db, sessions, gate) {
    super(db, sessions);
    this.gate = gate;
  }
  async lock(session, conversationId, fn) {
    const key = 'rag.' + session.token_hash + '.' + conversationId;
    const lock = await this.gate.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired',[key]);
    if (!lock.rows[0].acquired) throw new HttpError(409, 'An answer is still being prepared. Please wait a moment.');
    return fn();
  }
}

async function guard(client, needsIndex) {
  // No administrator or schema owner may run requests. Do not let a public
  // Worker index an empty or partially initialized hosted corpus.
  const check = await client.query(`SELECT current_user='pathway_app' AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolinherit)
    AND NOT EXISTS(SELECT FROM pg_namespace WHERE nspname IN ('portfolio','rag','pathway') AND nspowner=r.oid) AS restricted,
    CASE WHEN $1::boolean THEN (SELECT count(*)=cardinality($3::text[]) AND bool_and(id=ANY($3::text[])
      AND embedding IS NOT NULL AND embedding_model IS NOT DISTINCT FROM $2)
      FROM rag.passages) ELSE true END AS ready FROM pg_roles r WHERE rolname=current_user`,
      [needsIndex,embeddingModel,needsIndex?expectedIds:[]]);
  if (!check.rows[0]?.restricted || !check.rows[0]?.ready) throw new HttpError(503, 'Pathway is temporarily unavailable.');
}

async function serve(req,res) {
  for (const [name,value] of Object.entries(protections)) res.setHeader(name,value);
  let db, gate;
  try {
    const url = new URL(req.url,apiOrigin);
    if (url.origin !== apiOrigin || !env.PATHWAY_DB) throw new HttpError(503,'Pathway is temporarily unavailable.');
    // One pool per invocation. No client or session crosses isolate requests.
    db = new Database({connectionString:env.PATHWAY_DB.connectionString,max:3,connectionTimeoutMillis:10000});
    gate = await db.pool.connect();
    await gate.query('BEGIN');
    const health = url.pathname === '/healthz';
    await guard(gate,health || url.pathname === '/api/rag/send');
    if (health) {
      const config = providerConfiguration();
      if (!config.enabled || !providerDailyCeiling(undefined,config.daily)) throw new HttpError(503,'Chat is not configured.');
      await inspectDatabaseProfile(gate);
      await gate.query('SELECT 1 FROM portfolio.sessions, rag.conversations, rag.turns, portfolio.provider_budget WHERE false');
      json(res,200,{status:'ok',synthetic:true,service:'pathway-agent',version:'worker-chat-v1'});
      return;
    }
    // Two slots across isolates, including reads. The legacy app is not mounted.
    const slots = await gate.query('SELECT CASE WHEN pg_try_advisory_xact_lock(402063,0) THEN true ELSE pg_try_advisory_xact_lock(402063,1) END AS acquired');
    if (!slots.rows[0].acquired) throw new HttpError(503,'The demo is busy. Please retry in a moment.');
    const sessions = new Sessions(db,req.headers['x-pathway-edge-address'] || 'unknown');
    await ragHttp(req,res,url,new WorkerChat(db,sessions,gate),body,json);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 503;
    const failure = {error:error instanceof HttpError ? error.message : 'Pathway could not complete this request.',
      code:status===503?'SERVICE_UNAVAILABLE':'REQUEST_REJECTED'};
    if (res.headersSent) { if (!res.destroyed) res.end(JSON.stringify({type:'error',...failure})+'\n'); }
    else json(res,status,failure);
  } finally {
    if (gate) {
      try { await gate.query('ROLLBACK'); } catch { /* The connection will be destroyed. */ }
      gate.release(true);
    }
    await db?.close().catch(()=>{});
  }
}
// Let database cleanup complete after the response and keep a short generation
// alive if its browser disconnects partway through the progress stream.
const server = createServer((req,res)=>waitUntil(serve(req,res)));
server.listen(port);

export default {
  fetch(request) {
    // Apply the exact same mount, origin, headers, cookie, path and method
    // restrictions as the original proxy. Neither branch fetches Render.
    return handlePathwayRequest(request,async (target,init)=>{
      const url = new URL(target);
      if (url.origin === apiOrigin) {
        const address = request.headers.get('CF-Connecting-IP');
        init.headers.set('X-Pathway-Edge-Address',address && isIP(address) ? address : 'unknown');
        return handleAsNodeRequest(port,new Request(url,init));
      }
      if (url.origin !== staticOrigin) throw new Error('Unknown destination');
      if (url.pathname === '/') url.pathname='/index.html';
      const asset = await env.ASSETS.fetch(new Request(url,init));
      const headers = new Headers(asset.headers);
      for (const [name,value] of Object.entries(protections)) headers.set(name,value);
      headers.set('Cache-Control','no-cache');
      return new Response(asset.body,{status:asset.status,headers});
    });
  },
};
