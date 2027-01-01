import { $ } from './dom.js';

const entries=[];
const limit=100;
const detailEntries=new WeakMap();
const copyTimers=new WeakMap();
const IPC_ERROR_PREFIX=/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i;
const LOG_PATH_MARKER=/\[LOG_PATH\]((?:[a-z]:[\\/]|\\\\|\/)[^\r\n]+?)\[\/LOG_PATH\]/i;
const LOG_PATH_STRIP_RE=/\[LOG_PATH\][\s\S]*?\[\/LOG_PATH\]/gi;
let currentAttempt=0;
let lastAnnouncement='';
let activeCopyButton=null;

function stripLogPathTags(text){
  return String(text||'').replace(LOG_PATH_STRIP_RE,'').trim();
}

function normalizeCause(text){
  return stripLogPathTags(text).replace(IPC_ERROR_PREFIX,'').trim();
}

function extractSourceName(label){
  const separator=label.indexOf('：');
  if(separator<=0)return null;
  const prefix=label.slice(0,separator).trim();
  return /\.[a-z0-9]{2,5}$/i.test(prefix)?prefix:null;
}

function entryContext({message,detail,labels}){
  const cleanMsg=stripLogPathTags(message);
  const context=[];
  for(const rawLabel of labels){
    const label=stripLogPathTags(rawLabel);
    if(label&&label!==cleanMsg&&!context.includes(label))context.push(label);
  }
  const cleanDetail=stripLogPathTags(detail);
  if(cleanDetail&&cleanDetail!==cleanMsg&&!context.includes(cleanDetail))context.push(cleanDetail);
  return context;
}

export function formatStatusErrorReport(){
  return entries.map(entry=>{
    const lines=[
      entry.at.toLocaleString('zh-TW',{hour12:false}),
      stripLogPathTags(entry.message)||entry.message,
    ];
    const context=entryContext(entry);
    if(entry.logPath&&!context.some(item=>item.includes(entry.logPath))){
      context.push(`記錄檔：${entry.logPath}`);
    }
    if(context.length)lines.push('技術詳情',context.join('\n'));
    return lines.join('\n');
  }).join('\n\n');
}

export function separateStatusErrorAttempt(){
  currentAttempt++;
}

function legacyCopy(text){
  const previousFocus=document.activeElement;
  const field=Object.assign(document.createElement('textarea'),{value:text});
  field.setAttribute('readonly','');
  field.style.cssText='position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try{
    return document.execCommand?.('copy')===true;
  }catch{
    return false;
  }finally{
    field.remove();
    previousFocus?.focus?.({preventScroll:true});
  }
}

function reportCopyOutcome(button,ok){
  const tip=$('statusErrorCopyTip');
  clearTimeout(copyTimers.get(button));
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let message=ok?'已複製全部錯誤訊息':'複製失敗，請重試';
  if(message===lastAnnouncement)message+='\u00A0';
  lastAnnouncement=message;
  if(tip){
    tip.textContent='';
    tip.removeAttribute('data-visible');
  }
  void button.offsetWidth;
  button.setAttribute(ok?'data-copied':'data-failed','');
  requestAnimationFrame(()=>{
    if(!button.isConnected||!tip?.isConnected)return;
    tip.textContent=message;
    tip.setAttribute('data-visible','');
  });
  copyTimers.set(button,setTimeout(()=>{
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    if(tip){
      tip.removeAttribute('data-visible');
      tip.textContent='';
    }
  },2000));
}

async function copyStatusErrors(button,target){
  const text=entries.length?formatStatusErrorReport():(target?.innerText||'').trim();
  if(!text)return;
  try{
    if(!navigator.clipboard?.writeText)throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(text);
    reportCopyOutcome(button,true);
  }catch{
    reportCopyOutcome(button,legacyCopy(text));
  }
}

if(typeof window!=='undefined'&&typeof document!=='undefined'){
  if('CommandEvent' in window){
    document.addEventListener('command',event=>{
      if(event.command==='--copy-errors'&&event.source===activeCopyButton){
        void copyStatusErrors(event.source,event.target);
      }
    },true);
  }else{
    document.addEventListener('click',event=>{
      if(event.defaultPrevented)return;
      const button=event.target?.closest?.('button[command="--copy-errors"]');
      if(!button||button!==activeCopyButton)return;
      const target=document.getElementById(button.getAttribute('commandfor'));
      if(target)void copyStatusErrors(button,target);
    });
  }
}

function syncActionButtons(){
  const empty=!entries.length;
  const copyBtn=$('statusErrorCopyBtn');
  if(copyBtn)copyBtn.disabled=empty;
  const clearBtn=$('statusErrorClearBtn');
  if(clearBtn)clearBtn.disabled=empty;
}

function syncStatusIndicator(){
  const button=$('stErrorsBtn'),count=$('stErrorCount');
  if(!entries.length){
    if(count){count.textContent='';count.hidden=true;}
    if(button){
      button.classList.remove('has-errors');
      button.setAttribute('aria-label','查看錯誤回報');
      button.title='查看錯誤回報';
    }
    return;
  }
  if(count){count.textContent=String(entries.length);count.hidden=false;}
  if(button){
    button.classList.add('has-errors');
    button.setAttribute('aria-label',`查看最近 ${entries.length} 筆錯誤回報`);
    button.title=button.getAttribute('aria-label');
  }
}

export function clearStatusErrors(){
  entries.length=0;
  syncStatusIndicator();
  renderReport();
}

function openLogFile(logPath){
  if(!logPath)return;
  const bridge=typeof window!=='undefined'?window.subtool:null;
  if(typeof bridge?.openPath==='function'){
    void Promise.resolve(bridge.openPath(logPath)).catch(()=>{});
  }else if(typeof bridge?.showItemInFolder==='function'){
    void Promise.resolve(bridge.showItemInFolder(logPath)).catch(()=>{});
  }
}

function renderReport(){
  syncActionButtons();
  const list=$('statusErrorList');
  if(!list)return;
  if(!entries.length){
    const empty=document.createElement('li');
    empty.textContent='本次使用尚未收到錯誤回報。';
    list.replaceChildren(empty);
    return;
  }
  const bridge=typeof window!=='undefined'?window.subtool:null;
  const canOpenDesktopLog=typeof bridge?.openPath==='function'||typeof bridge?.showItemInFolder==='function';
  const expanded=new Set(Array.from(list.querySelectorAll('details[open]'),view=>detailEntries.get(view)));
  const rows=entries.map(entry=>{
    const {at,message}=entry;
    const row=document.createElement('li');
    const time=document.createElement('time');
    time.dateTime=at.toISOString();
    time.textContent=at.toLocaleString('zh-TW',{hour12:false});
    const summary=document.createElement('strong');
    summary.textContent=stripLogPathTags(message)||message;
    row.append(time,summary);
    const context=entryContext(entry);
    const hasLogAction=Boolean(entry.logPath&&canOpenDesktopLog);
    if(context.length||hasLogAction){
      const details=document.createElement('details');
      details.open=expanded.has(entry);
      detailEntries.set(details,entry);
      const heading=document.createElement('summary');
      heading.textContent='技術詳情';
      details.append(heading);
      if(context.length){
        const description=document.createElement('p');
        description.textContent=context.join('\n');
        details.append(description);
      }
      if(hasLogAction){
        const actions=document.createElement('div');
        actions.className='status-error-actions';
        actions.style.marginTop='8px';
        const logBtn=document.createElement('button');
        logBtn.type='button';
        logBtn.className='status-error-open-log-btn';
        logBtn.dataset.action='open-log';
        logBtn.textContent='開啟完整記錄';
        logBtn.onclick=()=>openLogFile(entry.logPath);
        actions.append(logBtn);
        details.append(actions);
      }
      row.append(details);
    }
    return row;
  });
  list.replaceChildren(...rows);
}

export function recordStatusError(message,detail){
  const summary=String(message||'').trim();
  if(!summary)return;
  const diagnostic=String(detail||'').trim();
  // Each FFmpeg execution writes a unique log. Progress, recovery and the
  // invoking operation can all report the same failure before the UI settles.
  const inline=summary.match(LOG_PATH_MARKER);
  const logPath=(diagnostic.match(LOG_PATH_MARKER)||inline)?.[1];
  const label=inline?summary.slice(0,inline.index).replace(/[：:\s]+$/u,'').trim():stripLogPathTags(summary);
  const cleanLabel=label.replace(/：Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i,'：');
  const cause=logPath?'':normalizeCause(diagnostic);
  const sourceName=extractSourceName(cleanLabel);
  const now=new Date();
  let previous=logPath?entries.findIndex(entry=>entry.logPath===logPath):-1;
  if(previous<0&&cause){
    previous=entries.findIndex(entry=>!entry.logPath&&entry.attempt===currentAttempt
      &&entry.cause===cause&&(now.getTime()-entry.at.getTime())<1500
      &&(!sourceName||!entry.sourceName||sourceName===entry.sourceName));
  }
  const entry=previous>=0?entries.splice(previous,1)[0]:{labels:[],detail:'',logPath,cause,sourceName,attempt:currentAttempt};
  if(logPath&&!entry.logPath)entry.logPath=logPath;
  if(sourceName&&!entry.sourceName)entry.sourceName=sourceName;
  if(cleanLabel&&!entry.labels.includes(cleanLabel))entry.labels.push(cleanLabel);
  entry.at=now;
  if(!entry.message||!inline)entry.message=cleanLabel||'FFmpeg 工作失敗';
  const evidence=diagnostic||(inline?summary.slice(inline.index):'');
  if(evidence.length>entry.detail.length)entry.detail=evidence;
  entries.unshift(entry);
  if(entries.length>limit)entries.pop();
  syncStatusIndicator();
  renderReport();
}

export function openStatusErrorReport(openModal){
  let session=null;
  let modalCopyBtn=null;
  const releaseActiveCopy=()=>{
    if(modalCopyBtn)clearTimeout(copyTimers.get(modalCopyBtn));
    if(activeCopyButton===modalCopyBtn)activeCopyButton=null;
  };
  session=openModal(
    '錯誤回報',
    '<ol class="status-error-list" id="statusErrorList" aria-label="本次使用的錯誤，最新在前"></ol>',
    [
      {label:'清除紀錄',id:'statusErrorClearBtn',className:'mfoot-util-end',act:()=>clearStatusErrors()},
      {label:'複製訊息',id:'statusErrorCopyBtn',className:'status-error-copy-btn',act:null},
      {label:'關閉',primary:true,enterDefault:true,act:()=>session?.close()},
    ],
    {width:'min(560px, 94vw)',onDismiss:releaseActiveCopy,onReplaced:releaseActiveCopy},
  );
  const copyBtn=$('statusErrorCopyBtn'),foot=$('modalFoot');
  activeCopyButton=modalCopyBtn=copyBtn||null;
  if(copyBtn){
    copyBtn.setAttribute('command','--copy-errors');
    copyBtn.setAttribute('commandfor','statusErrorList');
    const icon=document.createElement('span');
    icon.className='status-error-copy-icon';
    icon.setAttribute('aria-hidden','true');
    icon.innerHTML='<svg class="icon-copy" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/></svg>'+
      '<svg class="icon-check" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3.2 3.2L13 4.8"/></svg>';
    copyBtn.prepend(icon);
  }
  if(foot&&copyBtn){
    const tip=document.createElement('span');
    tip.id='statusErrorCopyTip';
    tip.className='status-error-copy-tip';
    tip.setAttribute('role','status');
    foot.insertBefore(tip,copyBtn);
  }
  renderReport();
}
