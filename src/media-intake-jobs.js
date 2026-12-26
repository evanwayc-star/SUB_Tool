/* Desktop intake lifetime: one project session, many queued native requests.
   Cancellation revokes renderer results immediately; native cleanup owns the
   writer barrier, so a fresh project never waits for the old encode to finish. */
import { DESK } from './state.js';
import { emit } from './events.js';
import { separateStatusErrorAttempt } from './status-error-report.js';

function cancelled(){
  const error=new Error('媒體處理已取消');error.name='AbortError';return error;
}

const IPC_ERROR_PREFIX=/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i;

export function intakeCacheLabel({proxy,audio}){
  if(proxy)return audio?'Proxy 與音軌快取':'Proxy 快取';
  return audio?'音軌快取':'媒體快取';
}

export function intakeErrorSummary(label,detail){
  const clean=String(detail||'').replace(IPC_ERROR_PREFIX,'');
  return !clean||clean===label||/[\r\n]|\[LOG_PATH\]/.test(clean)?label:label+'：'+clean;
}

function markRecoveryFailed(entry,error,summary){
  const detail=error?.message||String(error);
  entry.status='failed';
  entry.message=summary?intakeErrorSummary(summary,detail):detail;
  entry.detail=summary?detail:null;
}

export function createMediaIntakeJobs({bridge,changed=()=>{},id=()=>globalThis.crypto.randomUUID()}){
  let session={id:id(),used:false};
  const pending=new Map();
  const recoveries=new Map();
  const proxyStates=new Map();
  const updateProxy=(job,state,pct=null)=>{
    const entry=proxyStates.get(job.path);
    if(job.owner!==session||entry?.requestId!==job.requestId)return;
    entry.state=state;entry.pct=typeof pct==='number'&&Number.isFinite(pct)?Math.max(0,Math.min(100,pct)):null;
  };
  // 終態事件可能早於 IPC 回覆：畫面可移除已完成工作，交接仍由 session 持有。
  const awaitingReply=new Set();
  const snapshot=()=>({sessionId:session.id,count:pending.size,hasProxy:[...pending.values()].some(job=>job.proxy),
    jobs:[...pending.values()].map(job=>({requestId:job.requestId,path:job.path,proxy:job.proxy,local:job.local,duration:job.duration,
      progress:job.progress?{...job.progress}:null})),
    recoveries:[...recoveries.values()].filter(entry=>entry.owns()&&entry.status!=='working').map(entry=>({
      id:entry.id,path:entry.path,status:entry.status,message:entry.message,saved:entry.saved||null,
      ...(entry.detail?{detail:entry.detail}:{}),
    }))});
  const publish=()=>changed(snapshot());
  const finish=job=>{if(pending.get(job.requestId)===job){pending.delete(job.requestId);publish();}};
  function run(method,options,owner=session,action=null,onWaveform=null,{signal,onProgress}={}){
    if(owner!==session||signal?.aborted) return Promise.reject(cancelled());
    const requestId=id();
    let abort,cancelledByJob=false;
    const aborted=new Promise((_,reject)=>{abort=()=>{cancelledByJob=true;reject(cancelled());};});
    const local=method==='prepareWaveform',sourceWave=method==='prepareSourceWaveform';
    const channel=options.channel;
    const waveStage=channel?'source-channel-waveform':local?'waveform':'source-waveform';
    const job={owner,requestId,path:options.path||null,duration:options.duration,recoveryId:channel?null:recoveries.get(options.path)?.id,proxy:!sourceWave&&(method==='streamIngest'||!!options.needsProxy),local,abort,terminal:false,onWaveform,onProgress,
      progress:local?{stage:waveStage,label:channel?'讀取聲道波形':'準備波形',pct:null}:sourceWave?{stage:waveStage,label:channel?'檢查聲道波形快取':'等候優先產生波形',pct:null,queued:true}:null};
    if(job.proxy&&job.path)proxyStates.set(job.path,{requestId,recoveryId:job.recoveryId,state:'preparing',pct:null});
    if(!local) owner.used=true;
    pending.set(requestId,job);awaitingReply.add(job);publish();
    // A synchronous observer may already have replaced the session in publish().
    if(owner!==session){awaitingReply.delete(job);return aborted;}
    if(signal?.aborted){awaitingReply.delete(job);finish(job);return Promise.reject(cancelled());}
    const cancelRequest=()=>{
      abort();
      if(!local)Promise.resolve().then(()=>bridge.cancelMediaIntake?.({sessionId:owner.id,requestId})).catch(()=>{});
    };
    signal?.addEventListener('abort',cancelRequest,{once:true});
    let native;
    try{native=local?action({
      owns:()=>owner===session&&pending.get(requestId)===job,
      report(data){
        if(owner!==session||pending.get(requestId)!==job) return false;
        job.progress={stage:waveStage,label:data?.label||'準備波形',pct:data?.pct,
          overall:!!data?.overall,queued:!!data?.queued};publish();
        return owner===session&&pending.get(requestId)===job;
      },
    }):bridge[method]({...options,sessionId:owner.id,requestId});}
    catch(error){native=Promise.reject(error);}
    let delivered,discarded=false;
    const discard=result=>{
      if(discarded||!result) return;
      if(method==='streamIngest'&&result.streamLeaseId){
        discarded=true;
        Promise.resolve().then(()=>bridge.releaseStream?.(result.streamLeaseId)).catch(error=>console.warn('過期預覽串流清理失敗:',error));
        return;
      }
      if(!sourceWave||!result.temporary||!result.wave) return;
      discarded=true;
      Promise.resolve().then(()=>bridge.cleanupAudio(result.wave)).catch(error=>console.warn('過期暫存波形清理失敗:',error));
    };
    const isCancelled=()=>owner!==session||cancelledByJob||!!signal?.aborted;
    // 取消先回應 caller；原生結果晚到或在 Promise 交接間失權，仍需清掉本次私有波形。
    const resultPromise=Promise.resolve(native).then(result=>{
      delivered=result;if(isCancelled()) discard(result);return result;
    });
    return Promise.race([resultPromise,aborted]).then(result=>{
      signal?.removeEventListener('abort',cancelRequest);
      awaitingReply.delete(job);
      if(isCancelled()){discard(result);throw cancelled();}
      if(result?.proxy&&(!job.terminal||job.outcome==='success')
        &&(method!=='streamIngest'||result.cached||job.terminal))updateProxy(job,'ready');
      if(method!=='streamIngest'||result?.cached||job.terminal) finish(job);
      // finish() synchronously notifies observers; they can replace the
      // workspace before this result is handed over to its original caller.
      if(isCancelled()){discard(result);throw cancelled();}
      if(job.progressError){discard(result);throw job.progressError;}
      return result;
    },error=>{
      signal?.removeEventListener('abort',cancelRequest);
      awaitingReply.delete(job);if(isCancelled()) discard(delivered);
      if(!job.terminal)updateProxy(job,job.progress?.outputs?.proxy===false?'original':'failed');
      finish(job);throw error;
    });
  }
  return {
    ingest:(options,controls)=>run('ingest',options,session,null,null,controls),
    streamIngest:(options,controls)=>run('streamIngest',options,session,null,null,controls),
    prepareSourceWaveform:(options,onWaveform,controls)=>run('prepareSourceWaveform',options,session,null,onWaveform,controls),
    prepareWaveform:(action,options={},controls)=>run('prepareWaveform',options,session,action,null,controls),
    registerRecovery({path,owns,retry}){
      const entry={id:id(),path,owns,retry,status:'working',message:''};
      recoveries.set(path,entry);
      const current=()=>recoveries.get(path)===entry&&owns();
      return {
        fail(error,summary){if(current()){markRecoveryFailed(entry,error,summary);publish();}},
        complete(){if(current()){recoveries.delete(path);publish();}},
      };
    },
    hasRecovery(path){return !!recoveries.get(path)?.owns();},
    async refreshRecoveryInfo(){
      if(typeof bridge?.cacheInfo!=='function')return;
      const owner=session;
      await Promise.all([...recoveries.values()].map(async entry=>{
        if(!entry.owns()||entry.status==='working')return;
        try{
          const info=await bridge.cacheInfo(entry.path);
          if(owner===session&&recoveries.get(entry.path)===entry&&entry.owns()&&entry.status!=='working'
            &&info?.source?.path===entry.path){entry.saved=info.source;publish();}
        }catch(_){/* No evidence is safer than inferring a saved prefix from displayed peaks. */}
      }));
    },
    failRecovery(path,error){
      const entry=recoveries.get(path);
      if(entry?.owns()){markRecoveryFailed(entry,error);publish();}
    },
    async retry(recoveryId){
      const entry=[...recoveries.values()].find(value=>value.id===recoveryId);
      if(!entry||!entry.owns()||entry.status==='working')return false;
      const owner=session;
      const owns=()=>owner===session&&recoveries.get(entry.path)===entry&&entry.owns();
      separateStatusErrorAttempt();
      entry.status='working';entry.retrying=true;publish();
      try{if(!owns())return false;await entry.retry(owns);if(owns()&&entry.status==='working'){recoveries.delete(entry.path);publish();}return entry.status!=='failed';}
      catch(error){if(owns()){markRecoveryFailed(entry,error);publish();}return false;}
    },
    capture(){
      const owner=session;
      return {ingest:options=>run('ingest',options,owner)};
    },
    snapshot,
    proxyState(path){
      const entry=proxyStates.get(path);
      if(!entry)return null;
      const state={state:entry.state,pct:entry.pct};
      if(entry.state==='failed'){
        const recovery=recoveries.get(path);
        if(recovery&&recovery.id===entry.recoveryId&&recovery.owns()){
          if(recovery.status==='failed')state.retryId=recovery.id;
          else if(recovery.status==='working'&&recovery.retrying)state.state='preparing';
        }
      }
      return state;
    },
    progress(payload){
      if(!payload||payload.sessionId!==session.id) return false;
      const job=pending.get(payload.requestId);
      if(!job||job.owner!==session) return false;
      // Peak batches belong to this request; do not retain them in status snapshots.
      const {waveform,...status}=payload;
      if(!payload.done) job.onProgress?.(status);
      if(waveform&&!job.progressError&&typeof job.onWaveform==='function'){
        try{job.onWaveform(waveform);}catch(error){job.progressError=error;}
      }
      if(job.owner!==session||pending.get(payload.requestId)!==job) return false;
      if(payload.proxyReady===true)updateProxy(job,'ready');
      else if(payload.done&&payload.outcome==='failed')updateProxy(job,payload.outputs?.proxy===false?'original':'failed');
      else if(!payload.done&&payload.stage==='transcoding'&&payload.outputs?.proxy===true)
        updateProxy(job,'encoding',payload.pct);
      if(payload.done){
        const recovery=recoveries.get(job.path);
        // The source-waveform owner reports its own failure after removing any
        // unverified peaks. A later ingest can still finish this source.
        if(payload.outcome==='failed'&&payload.stage!=='source-waveform'&&recovery&&recovery.id===job.recoveryId&&recovery.owns()){
          const summary=payload.outputs?intakeCacheLabel(payload.outputs)+'未完成':null;
          markRecoveryFailed(recovery,payload.errorMsg||`${payload.label||'背景處理'}失敗`,summary);
        }
        job.terminal=true;job.outcome=payload.outcome;finish(job);
      }
      else {job.progress=status;publish();}
      return job.owner===session;
    },
    reset({retainRecovery=false}={}){
      const previous=session;session={id:id(),used:false};
      if(retainRecovery){
        for(const entry of proxyStates.values())if(entry.state==='preparing'||entry.state==='encoding'){
          entry.state='stopped';entry.pct=null;
        }
      }else proxyStates.clear();
      if(retainRecovery){for(const entry of recoveries.values())if(entry.owns()){
        entry.status='stopped';entry.detail=null;entry.message='背景處理已停止；已保存的快取會在繼續時重新驗證。';
      }}else recoveries.clear();
      for(const job of new Set([...pending.values(),...awaitingReply])) job.abort();
      pending.clear();publish();
      if(!previous.used||!bridge?.cancelMediaIntake) return Promise.resolve();
      try{return Promise.resolve(bridge.cancelMediaIntake({sessionId:previous.id}));}
      catch(error){return Promise.reject(error);}
    },
  };
}

export const MediaIntakeJobs=createMediaIntakeJobs({bridge:DESK,
  changed:state=>emit('media:intakeJobs',state),
});
