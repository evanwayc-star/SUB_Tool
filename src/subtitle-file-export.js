import { IS_DESKTOP, DESK } from './state.js';
import { renderASS, SubFormats } from './formats.js';
import { ASS_PLAY_RES, assPlayResX } from './substyle.js';
import { buildXLSX } from './xlsx-export.js';
import { measureSubtitleBackgroundLayouts } from './subtitle-background-layout.js';
import { allocateExportFileNames } from './export-job-engine.js';
import { secToEncore } from './time.js';
import { encodeUTF16LE, encodeUTF8BOM, bytesToB64, b64ToBytes, downloadBytes, baseName } from './util.js';
import audioGroups from '../shared/audio-groups.cjs';
import { buildSubtitleGroups, isMultiLanguageSubtitleTracks, resolveSubtitleTrackMeta } from './subtitle-groups.js';

const { audioLanguageLabel, subtitleLanguageLabel } = audioGroups;

function formatSubtitleLangSuffix(subtitleLanguage, audioLanguage) {
  const subLabel = subtitleLanguage ? (subtitleLanguageLabel(subtitleLanguage) || subtitleLanguage) : '';
  const audLabel = audioLanguage ? (audioLanguageLabel(audioLanguage) || audioLanguage) : '';
  const parts = [subLabel, audLabel].filter(Boolean);
  if (!parts.length) return '';
  const safeTag = parts.join('-').replace(/[\\/:*?"<>|]/g, '_');
  return `_[${safeTag}]`;
}

function trackExportLangSuffix(track) {
  if (!track) return '';
  const meta = resolveSubtitleTrackMeta(track);
  return formatSubtitleLangSuffix(meta.subtitleLanguage, meta.audioLanguage);
}

function mergedTracksLangSuffix(tracks) {
  const suffixes = [...new Set((tracks || []).map(trackExportLangSuffix).filter(Boolean))];
  return suffixes.length === 1 ? suffixes[0] : '';
}

function textFile(name, text, ext, mime='text/plain;charset=utf-16le') {
  return {name, content:bytesToB64(encodeUTF16LE(text)), ext, mime};
}

// ASS 採業界標準 UTF-8 with BOM + CRLF，確保 MPC-HC／MPC-BE（VSFilter / ISR）、PotPlayer、mpv／libass 與 Aegisub 一致解碼。
function assFile(name, text) {
  const crlf = String(text || '').replace(/\r?\n/g, '\r\n');
  return {name, content:bytesToB64(encodeUTF8BOM(crlf)), ext:'ass', mime:'text/plain;charset=utf-8'};
}

function subtitleFile(kind, cues, trackName, document, langSuffix = '') {
  const name=String(trackName || '軌道').replace(/[\\/:*?"<>|]/g,'_');
  const prefix=`ST_${document.name}_SUB_${name}${langSuffix}`;
  if(kind==='srt') return textFile(`${prefix}.srt`,SubFormats.toSRT(cues),'srt');
  if(kind==='ass') {
    const vww = assPlayResX(document.canvasW, document.canvasH);
    return assFile(`${prefix}.ass`,renderASS(cues,{
      fps:document.fps, dropFrame:document.dropFrame, tracks:document.tracks,
      vww, vwh:ASS_PLAY_RES.y, includeHidden:true,
      includeMetadata:true, backgroundLayouts:measureSubtitleBackgroundLayouts(cues,document.tracks,{vww,vwh:ASS_PLAY_RES.y}),
    }));
  }
  if(kind==='encore') return textFile(`${prefix}.txt`,SubFormats.toEncore(cues,document.fps,document.dropFrame),'txt');
  return textFile(`${prefix}-NoTC.txt`,SubFormats.toTXT(cues),'txt');
}

function noteFile(kind, document) {
  const {notes,fps,dropFrame,name}=document;
  if(!notes.length) return null;
  if(kind==='general') {
    const csv=value=>{const text=String(value);return /[,"\n]/.test(text)?`"${text.replace(/"/g,'""')}"`:text;};
    const lines=['狀態,時間,內容',...notes.map(note=>[
      note.done?'V':'K',secToEncore(note.time,fps,dropFrame),(note.text||'').replace(/\r\n?|\n/g,' '),
    ].map(csv).join(','))];
    return textFile(`ST_${name}_notes.csv`,lines.join('\r\n'),'csv','text/csv;charset=utf-16le');
  }
  const date=new Date();
  const days=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'],months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const pad=value=>String(value).padStart(2,'0');
  const created=`${days[date.getDay()]} ${months[date.getMonth()]} ${String(date.getDate()).padStart(2,' ')} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${date.getFullYear()}`;
  const lines=['# EDIUS Marker list','# Format Version 2',`# Created Date : ${created}`,'#','# No, Position, Duration, Comment',
    ...notes.map((note,index)=>`${index+1},"${secToEncore(note.time,fps,dropFrame)}", ,"${(note.text||'').replace(/"/g,'""')}"`)];
  return textFile(`ST_${name}_notes_Edius.csv`,lines.join('\r\n'),'csv','text/csv;charset=utf-16le');
}

async function writeFiles(files, desktop, desk) {
  if(!files.length) return {status:'empty',count:0};
  try {
    if(!desktop) {
      for(const file of files) downloadBytes(b64ToBytes(file.content),file.name,file.mime);
      const message=`已下載 ${files.length} 個檔案`;
      return {status:'downloaded',count:files.length,message,toast:message,kind:'ok'};
    }
    const file=files[0];
    const destination=files.length===1
      ? await desk.exportSub(file.name,file.content,file.ext)
      : await desk.exportDirectory(files);
    if(!destination) return {status:'cancelled',count:0};
    return {status:'written',count:files.length,destination,kind:'ok',
      message:files.length===1?`已匯出：${destination}`:`已批次匯出 ${files.length} 個檔案至：${destination}`,
      toast:files.length===1?`已匯出 ${baseName(destination)}`:`已批次匯出 ${files.length} 個檔案`};
  } catch(error) {
    const message='匯出失敗：'+(error?.message||String(error));
    return {status:'failed',count:0,message,toast:message,kind:'err'};
  }
}

function sanitizeDocumentPrefix(mediaName) {
  const rawBase = mediaName ? String(mediaName).replace(/\.[^.]+$/, '') : '';
  const tokens = rawBase.split('_').map(s => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^_+|_+$/g, '').trim()).filter(Boolean);
  return tokens[0] || 'subtitle';
}

// snapshot 由編輯 owner 排除未提交預覽並收尾暫存字幕時間；這個 module
// 只接收該份內容，不反查 live State。所有格式成功後才可關閉選項及寫出，
// 因此 ASS 保真失敗不會留下半批成品。字幕與備註跨同一個完成 seam。
export function prepareSubtitleFileExport(snapshot, {
  formats=[],trackIndices=(snapshot.tracks||[]).map((_,index)=>index),
  mergeFormats=[],groupMergeFormats=[],includeTrackNames=true,noteFormats=[],
}={}) {
  const document=structuredClone({cues:snapshot.cues||[],tracks:snapshot.tracks||[],notes:snapshot.notes||[],
    fps:snapshot.fps,dropFrame:snapshot.dropFrame,canvasW:snapshot.canvasW,canvasH:snapshot.canvasH,
    name:sanitizeDocumentPrefix(snapshot.mediaName)});
  const selected=[...new Set(trackIndices)];
  if(formats.length && selected.some(index=>!Number.isInteger(index)||index<0||index>=document.tracks.length))
    throw new Error('所選字幕軌已變更，請重新開啟匯出視窗');
  const selectedSet=new Set(selected);
  const subGroups=buildSubtitleGroups(document.tracks);
  const files=[];
  for(const kind of new Set(formats)) {
    if(!['srt','ass','encore','txt','xlsx'].includes(kind)) throw new Error('不支援的字幕格式：'+kind);
    const groups=selected.map(index=>({index,name:document.tracks[index]?.name||`軌道${index+1}`,
      cues:document.cues.filter(cue=>(cue.track||0)===index)})).filter(group=>group.cues.length);
    if(!groups.length) continue;
    const multiLangSelection=isMultiLanguageSubtitleTracks(groups.map(group=>document.tracks[group.index]).filter(Boolean));
    const effectiveGroupMerge=groupMergeFormats.includes(kind)||(multiLangSelection&&mergeFormats.includes(kind));
    if(kind==='xlsx') {
      files.push({name:`ST_${document.name}_SUB.xlsx`,content:bytesToB64(buildXLSX(groups,document.fps,document.dropFrame)),
        ext:'xlsx',mime:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
    } else if(!multiLangSelection&&mergeFormats.includes(kind)) {
      const suffix=mergedTracksLangSuffix(groups.map(group=>document.tracks[group.index]));
      files.push(subtitleFile(kind,groups.flatMap(group=>group.cues).sort((a,b)=>a.start-b.start),groups.map(group=>group.name).join('+'),document,suffix));
    } else if(effectiveGroupMerge && subGroups.groups.length) {
      const coveredIndices=new Set();
      for(const grp of subGroups.groups){
        const activeIdx=grp.trackIndices.filter(idx=>selectedSet.has(idx));
        if(!activeIdx.length) continue;
        // 防護：即使手動指定相同分組名，不同語言簽章的軌道也絕不跨語言合併成單一檔案
        const byLangSig=new Map();
        for(const idx of activeIdx){
          const meta=resolveSubtitleTrackMeta(document.tracks[idx]);
          const sig=`${meta.subtitleLanguage}|${meta.audioLanguage}`;
          if(!byLangSig.has(sig)) byLangSig.set(sig, { indices:[], meta });
          byLangSig.get(sig).indices.push(idx);
        }
        for(const { indices, meta } of byLangSig.values()){
          indices.forEach(idx=>coveredIndices.add(idx));
          const mergedCues=indices.flatMap(idx=>document.cues.filter(cue=>(cue.track||0)===idx)).sort((a,b)=>a.start-b.start);
          const subLang=byLangSig.size>1 ? meta.subtitleLanguage : (grp.subtitleLanguage||meta.subtitleLanguage);
          const audLang=byLangSig.size>1 ? meta.audioLanguage : (grp.audioLanguage||meta.audioLanguage);
          const suffix=formatSubtitleLangSuffix(subLang,audLang);
          const exportGrpName=byLangSig.size>1 && indices.length===1
            ? (document.tracks[indices[0]]?.name||grp.name)
            : grp.name;
          if(mergedCues.length) files.push(subtitleFile(kind,mergedCues,exportGrpName,document,suffix));
        }
      }
      for(const group of groups){
        if(!coveredIndices.has(group.index)){
          const suffix=trackExportLangSuffix(document.tracks[group.index]);
          files.push(subtitleFile(kind,group.cues,includeTrackNames?group.name:undefined,document,suffix));
        }
      }
    } else {
      for(const group of groups) {
        const suffix=trackExportLangSuffix(document.tracks[group.index]);
        files.push(subtitleFile(kind,group.cues,includeTrackNames?group.name:undefined,document,suffix));
      }
    }
  }
  for(const kind of new Set(noteFormats)) {
    if(!['general','edius'].includes(kind)) throw new Error('不支援的備註格式：'+kind);
    const file=noteFile(kind,document);if(file) files.push(file);
  }
  const artifacts=Object.freeze(allocateExportFileNames(files).map(file=>Object.freeze(file)));
  const desktop=IS_DESKTOP,desk=DESK;
  let completion;
  return Object.freeze({files:artifacts,write:()=>completion??=(writeFiles(artifacts,desktop,desk))});
}
