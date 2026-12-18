// Activity describes observed application work; no stage is advanced by a timer.
export const activityTimeoutMs = 90000;

// Only retry the session lookup during startup. Never replay a conversation
// creation, send or other write when a proxy loses its response.
export async function openSession(read, signal, delay = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (const wait of [0, 800, 1600, 3200, 6400]) {
    if (wait) await delay(wait);
    signal.throwIfAborted();
    try { return await read(signal); }
    catch (error) {
      if (wait === 6400 || signal.aborted || ![502, 503, 504].includes(error.status)) throw error;
    }
  }
}
const stages = new Set(['searching','retrieved','generating','checking','repairing','complete','failed']);
const validEvent = event => event && typeof event.turnId === 'string' && Number.isInteger(event.attempt) && event.attempt > 0 &&
  Number.isInteger(event.sequence) && event.sequence > 0 && event.sequence <= 16 && stages.has(event.stage) &&
  typeof event.message === 'string' && event.message.length <= 300 && Number.isFinite(event.elapsedMs) && event.elapsedMs >= 0;

export async function readRagStream(body, onStage) {
  const reader = body.getReader(), decoder = new TextDecoder(); let buffer = '', turn;
  const parse = line => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.type === 'stage') onStage(message);
    if (message.type === 'result') turn = message.turn;
    if (message.type === 'error') throw new Error('Request failed');
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) { parse(buffer.slice(0,index)); buffer = buffer.slice(index+1); }
      if (buffer.length > 250000) throw new Error('Response too large');
    }
    buffer += decoder.decode(); if (buffer.trim()) parse(buffer);
    if (!turn) throw new Error('Incomplete response');
    return turn;
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}

export class ActivityRun {
  constructor(turn, { read, update, finish, now = Date.now }) {
    this.turn=turn; this.read=read; this.update=update; this.onFinish=finish; this.now=now;
    this.attempt=turn.attempt; this.startedAt=Date.parse(turn.activity?.startedAt) || now();
    this.deadline=this.startedAt+activityTimeoutMs; this.lastStream=now(); this.lastPoll=0;
    this.stopped=false; this.polling=false; this.controller=new AbortController();
    turn.activity ||= { startedAt:new Date(this.startedAt).toISOString(),elapsedMs:0,events:[] };
  }
  elapsed() {
    return this.stopped ? this.turn.activity.elapsedMs : Math.max(this.turn.activity.elapsedMs,Math.min(activityTimeoutMs,this.now()-this.startedAt));
  }
  stage(event) {
    if (this.stopped || !validEvent(event) || event.turnId!==this.turn.id || event.attempt!==this.attempt) return;
    this.turn.recordedAttempt=event.attempt;
    this.lastStream=this.now();
    const events=this.turn.activity.events;
    if (event.sequence <= (events.at(-1)?.sequence || 0)) return;
    events.push(event); this.turn.activity.elapsedMs=Math.max(this.turn.activity.elapsedMs,event.elapsedMs);
    this.update(event);
  }
  snapshot(result) {
    if (this.stopped || result?.id!==this.turn.id || result.attempt!==this.attempt) return;
    this.turn.recordedAttempt=result.attempt;
    // Poll snapshots fill sequence gaps without regressing a newer streamed stage.
    const prior=this.turn.activity.events.at(-1)?.sequence || 0;
    const incoming=result.activity?.events?.filter(e=>validEvent(e)&&e.turnId===this.turn.id&&e.attempt===this.attempt) || [];
    const merged=new Map(this.turn.activity.events.map(e=>[e.sequence,e]));
    incoming.forEach(e=>{if(!merged.has(e.sequence))merged.set(e.sequence,e);});
    this.turn.activity.events=[...merged.values()].sort((a,b)=>a.sequence-b.sequence);
    const latest=this.turn.activity.events.at(-1);
    this.turn.activity.elapsedMs=Math.max(this.turn.activity.elapsedMs,latest?.elapsedMs || 0);
    if (result.activity?.startedAt && Number.isFinite(Date.parse(result.activity.startedAt))) this.turn.activity.startedAt=result.activity.startedAt;
    if (result.status==='complete'||result.status==='failed') { this.finish(result); return; }
    if ((latest?.sequence || 0)>prior) this.update(latest);
  }
  finish(result) {
    if (this.stopped || result?.id!==this.turn.id || result.attempt!==this.attempt || !['complete','failed'].includes(result.status)) return;
    Object.assign(this.turn,result);
    this.turn.recordedAttempt=result.attempt;
    this.stop(); this.onFinish();
  }
  async interrupted(error) {
    if (this.stopped) return;
    // An interrupted stream is not proof of a failed turn. If the server
    // accepted it, let the normal bounded observer retrieve its final state.
    if (![400, 401, 403, 413, 429].includes(error?.status)) {
      try { this.snapshot(await this.read(this.controller.signal)); } catch { /* Keep the original deadline. */ }
      if (this.stopped || this.turn.recordedAttempt === this.attempt) return;
    }
    this.turn.error = error?.status === 401 || error?.status === 403
      ? 'Your session has expired or changed. Start a new conversation to continue.'
      : error?.status === 429 ? 'The demo has reached a request limit. Please wait before trying again.'
      : 'Pathway couldn’t confirm delivery. Your question is still here in this tab.';
    this.fail();
  }
  fail() {
    if(this.stopped)return;
    this.turn.activity.elapsedMs=this.elapsed(); this.turn.activity.finishedAt=new Date(this.now()).toISOString();
    this.turn.error ||= 'Pathway hasn’t confirmed an answer yet. Reload to check for a saved reply.';
    this.turn.status='failed'; this.stop(); this.onFinish();
  }
  stop() { this.stopped=true; this.controller.abort(); }
  async tick() {
    if (this.stopped) return;
    if (this.now()>=this.deadline) { this.fail(); return; }
    this.update();
    if (this.polling || this.now()-this.lastStream<3000 || this.now()-this.lastPoll<3000) return;
    this.polling=true; this.lastPoll=this.now();
    try { this.snapshot(await this.read(this.controller.signal)); }
    catch { /* A read failure does not resubmit generation or hide an active stream. */ }
    finally { this.polling=false; }
  }
}
