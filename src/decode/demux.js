/* ==============================================================================
   SUB Tool — Module Architecture Protection ("src/decode/demux.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作。
============================================================================== */
/* mp4box 封裝：把 MP4／proxy 容器 demux 成 WebCodecs 可解的素材。
   兩條路：
   ① demuxIndex(url)：【串流式，v4.29 起的主路】只讀 moov 建「索引」（每 sample 的
      offset/size/cts/is_sync 全在 stco/stsz/stts/ctts/stss 裡，不需要 mdat），位元組留在
      磁碟上、播到哪抓哪 → 記憶體與影片長度脫鉤。長片 proxy 實測 2.6–4.25Mbps，
      2 小時＝2.3–3.7GB，整檔路完全吃不下（舊上限 1.5GB）；索引則僅約 10MB。
   ② demuxFile(arrayBuffer)：整檔抽出（PoC／小檔的退路）。
   兩者都回 { config, index/chunks, info }；player.js 以 SampleReader 統一取位元組。 */
import { createFile, DataStream, MP4BoxBuffer, Endianness } from 'mp4box';
import { evictWindows, planWindow, sliceBounds, touchWindow, windowByteRange } from './sample-index.js';
import { readMediaBytes } from './response-reader.js';

/* 從 trak 的 stsd entry 抽 avcC/hvcC 當 VideoDecoderConfig.description（去掉 8-byte box header）。
   av1/vp9 或 in-band（avc3）通常不需 description → 回 undefined。 */
function extractDescription(file, trackId){
  const trak = file.getTrackById(trackId);
  const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
  for(const e of entries){
    const box = e.avcC || e.hvcC || e.vpcC || e.av1C;
    if(box){
      const ds = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
      box.write(ds);
      return new Uint8Array(ds.buffer, 8); // 跳過 box 的 size(4)+type(4)
    }
  }
  return undefined;
}

export function demuxFile(arrayBuffer){
  return new Promise((resolve, reject)=>{
    const file = createFile();
    const chunks = [];
    let config = null, vtrack = null, done = false;
    const finish = ()=>{
      if(done) return; done = true;
      if(!config){ reject(new Error('demux：找不到視訊軌')); return; }
      resolve({ config, chunks, info:{
        width: vtrack.video.width, height: vtrack.video.height,
        codec: vtrack.codec, timescale: vtrack.timescale, nbSamples: vtrack.nb_samples,
        durationUs: Math.round((vtrack.movie_duration / (vtrack.movie_timescale||vtrack.timescale||1)) * 1e6),
        presentationOffsetUs: presentationEdit(vtrack)?.offsetUs ?? null,
        presentationOffsetExactUs: presentationEdit(vtrack)?.offsetExactUs ?? null,
      }});
    };
    file.onError = (msg)=>{ if(!done){ done=true; reject(new Error('mp4box：'+msg)); } };
    file.onReady = (info)=>{
      vtrack = info.videoTracks && info.videoTracks[0];
      if(!vtrack){ finish(); return; }
      config = {
        codec: vtrack.codec,
        codedWidth: vtrack.video.width,
        codedHeight: vtrack.video.height,
        description: extractDescription(file, vtrack.id),
      };
      file.setExtractionOptions(vtrack.id, null, { nbSamples: Infinity });
      file.start();
    };
    file.onSamples = (id, user, samples)=>{
      for(const s of samples){
        const scale = s.timescale || (vtrack && vtrack.timescale) || 1;
        chunks.push({
          type: s.is_sync ? 'key' : 'delta',
          timestamp: Math.round(s.cts / scale * 1e6),
          timestampExactUs: s.cts / scale * 1e6,
          duration: Math.round((s.duration||0) / scale * 1e6),
          data: s.data,
        });
      }
    };
    try{
      const buf = MP4BoxBuffer.fromArrayBuffer(arrayBuffer, 0);
      file.appendBuffer(buf, true); // last=true：整個檔一次餵入
      file.flush();
    }catch(err){ if(!done){ done=true; reject(err); } return; }
    finish(); // onReady/onSamples 於 appendBuffer/flush 內同步觸發
  });
}

/* ===================== 串流式：索引 + 按需取位元組（v4.29） ===================== */

/* 取 [start,end) 的位元組。
   ── 鐵律：不可看 HTTP 狀態碼。實測 Chromium 的 file:// loader 會【套用 Range 但回 200
      且不給 Content-Range】，而真正忽略 Range 的實作會回「整個檔案」。兩者狀態碼相同，
      只有長度能分辨。長度不符一律報錯——絕不把「整檔」當成「某一段」餵進 decoder
      （那會解出花屏，而且錯得很安靜）。 */
async function fetchRange(url, start, end, allowShort, signal){
  const want = end - start;
  const r = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal });
  const ab = await readMediaBytes(r, want);
  if(ab.byteLength !== want && !(allowShort && ab.byteLength < want))
    throw new Error(`Range 未生效（要 ${want} bytes、得 ${ab.byteLength}）`);
  return ab;
}

/* 開場探針：先用 1KB 確認此 url 真的支援 Range，之後的取用才可信。
   （檔案必大於 1KB——不到 1KB 的不會是影片。） */
const ISO_BMFF_TOP_BOXES = new Set([
  'ftyp', 'styp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'pict', 'uuid', 'pdin', 'meta', 'jP  ',
]);

function assertIsoBmffHeader(buffer){
  if(!buffer || buffer.byteLength < 16) return;
  const view = new DataView(buffer);
  const size32 = view.getUint32(0);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const type = String.fromCharCode(view.getUint8(4), view.getUint8(5), view.getUint8(6), view.getUint8(7));
  const badMagic = magic === 'RIFF' || magic === 'RF64' || magic === 'OggS' || magic === 'fLaC'
    || magic.startsWith('ID3') || magic.startsWith('FLV') || size32 === 0x060e2b34;
  const badBox = !/^[\x20-\x7e]{4}$/.test(type) || !ISO_BMFF_TOP_BOXES.has(type)
    || (size32 !== 0 && size32 !== 1 && size32 < 8)
    || (size32 === 1 && Number(view.getBigUint64(8)) < 16);
  if(badMagic || badBox){
    throw Object.assign(new Error('不支援的容器格式'), { unsupportedContainer: true });
  }
}

async function probeRange(url, signal){
  try{
    const r = await fetch(url, { headers: { Range: 'bytes=0-1023' }, signal });
    const contentRange = r.headers?.get?.('content-range') || '';
    const liveGrowing = /^bytes\s+\d+-\d+\/\*/i.test(contentRange);
    const sizeMatch = /^bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
    const totalSize = sizeMatch ? Number(sizeMatch[1]) : null;
    const ab = await readMediaBytes(r, 1024);
    const ok = ab.byteLength === 1024 || (r.status === 206 && ab.byteLength > 0 && ab.byteLength < 1024);
    return { ok, totalSize, liveGrowing, head: ok ? ab : null };
  }catch(e){
    if(signal?.aborted) throw e;
    return { ok: false, totalSize: null, liveGrowing: false, head: null };
  }
}

async function rangeWorks(url, signal){
  try{ return (await fetchRange(url, 0, 1024, false, signal)).byteLength === 1024; }
  catch(e){ if(signal?.aborted) throw e; return false; }
}

/* Bound container IO before handing moov to MP4Box. Its stsz parser expands
   even constant-size PCM tables, and appendBuffer builds every track's sample
   list before onReady. Project the private header first; original source bytes
   and absolute stco/co64 payload addresses never change. */
const INDEX_BYTE_LIMIT = 24 << 20;
const HEADER_BYTES = 64 << 10;
const INDEX_BYTES = 4 << 20;
const DENSE_FRAGMENT_WINDOW_BYTES = 512 << 10;
const FRAGMENT_REQUEST_LIMIT = 16384;
const HEADER_REQUEST_LIMIT = 4096;

async function readMovieHeader(url, signal){
  let position=0,readBytes=0,requests=0,brand=null;
  const read=async(start,length)=>{
    if(++requests>HEADER_REQUEST_LIMIT||length>INDEX_BYTE_LIMIT-readBytes)
      throw new Error('moov 索引超出有界讀取範圍');
    const bytes=await fetchRange(url,start,start+length,true,signal);
    readBytes+=bytes.byteLength;
    return bytes;
  };
  while(readBytes<INDEX_BYTE_LIMIT){
    const bytes=await read(position,Math.min(HEADER_BYTES,INDEX_BYTE_LIMIT-readBytes));
    if(bytes.byteLength<8) throw new Error('找不到完整 moov header');
    const box=movieBox(new DataView(bytes),0,bytes.byteLength,true);
    if(box.type==='ftyp'||box.type==='moov'){
      if(box.size>INDEX_BYTE_LIMIT)throw new Error('moov 索引超出有界讀取範圍');
      const complete=new Uint8Array(box.size);
      let copied=Math.min(box.size,bytes.byteLength);
      complete.set(new Uint8Array(bytes,0,copied));
      while(copied<box.size){
        const part=await read(position+copied,Math.min(INDEX_BYTES,box.size-copied));
        if(!part.byteLength)throw new Error('找不到完整 moov header');
        complete.set(new Uint8Array(part),copied);copied+=part.byteLength;
      }
      if(box.type==='moov'){
        if(!brand)throw new Error('找不到 ftyp');
        return {brand,movie:complete.buffer,afterMoov:position+box.size};
      }
      brand=complete.buffer;
    }
    const next=position+box.size;
    if(!Number.isSafeInteger(next)||next<=position)throw new Error('moov 索引解析沒有進展');
    position=next;
  }
  throw new Error('moov 索引超出有界讀取範圍');
}

function movieBox(view,position,end,partial=false){
  if(position+8>end)throw new Error('不完整的 moov box');
  let size=view.getUint32(position),header=8;
  if(size===1){
    if(position+16>end)throw new Error('不完整的 moov extended box');
    size=Number(view.getBigUint64(position+8));header=16;
  }
  const type=String.fromCharCode(...new Uint8Array(view.buffer,view.byteOffset+position+4,4));
  if(!size&&!partial)size=end-position;
  if(!Number.isSafeInteger(size)||size<header||(!partial&&position+size>end))
    throw new Error('無效或超出範圍的 moov box');
  return {type,position,size,body:position+header,end:position+size};
}

function movieChildren(view,box){
  const result=[];
  for(let position=box.body;position<box.end;){
    const child=movieBox(view,position,box.end);result.push(child);position=child.end;
  }
  return result;
}

function movieSampleTables(movie){
  const view=new DataView(movie),moov=movieBox(view,0,view.byteLength),tables=[];
  for(const trak of movieChildren(view,moov).filter(box=>box.type==='trak')){
    const children=movieChildren(view,trak),tkhd=children.find(box=>box.type==='tkhd');
    const mdia=children.find(box=>box.type==='mdia');
    if(!tkhd||!mdia)throw new Error('moov 軌道缺少 metadata');
    const idPosition=tkhd.body+(view.getUint8(tkhd.body)===1?20:12);
    if(idPosition+4>tkhd.end)throw new Error('不完整的 tkhd');
    const minf=movieChildren(view,mdia).find(box=>box.type==='minf');
    const stbl=minf&&movieChildren(view,minf).find(box=>box.type==='stbl');
    if(!stbl)throw new Error('moov 軌道缺少 sample table');
    const sizes=movieChildren(view,stbl).filter(box=>box.type==='stsz'||box.type==='stz2');
    if(sizes.some(box=>box.body+12>box.end))throw new Error('不完整的 sample size table');
    const sizeTable=sizes.find(box=>box.type==='stsz')||sizes[0];
    tables.push({id:view.getUint32(idPosition),sizes,count:sizeTable?view.getUint32(sizeTable.body+8):0});
  }
  return tables;
}

function movieTrackExtends(movie){
  const view=new DataView(movie),moov=movieBox(view,0,view.byteLength);
  const mvex=movieChildren(view,moov).find(box=>box.type==='mvex');
  const trexByTrack=new Map();
  let fragmentDuration=0;
  if(!mvex) return {hasMvex:false,trexByTrack,fragmentDuration};
  for(const child of movieChildren(view,mvex)){
    if(child.type==='trex'&&child.body+24<=child.end){
      const trackId=view.getUint32(child.body+4);
      trexByTrack.set(trackId,{
        defaultSampleDescriptionIndex:view.getUint32(child.body+8),
        defaultSampleDuration:view.getUint32(child.body+12),
        defaultSampleSize:view.getUint32(child.body+16),
        defaultSampleFlags:view.getUint32(child.body+20),
      });
    }else if(child.type==='mehd'&&child.body+8<=child.end){
      const ver=view.getUint8(child.body);
      if(ver===1&&child.body+12<=child.end) fragmentDuration=Number(view.getBigUint64(child.body+4));
      else if(ver===0) fragmentDuration=view.getUint32(child.body+4);
    }
  }
  return {hasMvex:true,trexByTrack,fragmentDuration};
}

function parseMoofBox(view,moofBox,moofFileOffset,{trexByTrack,trackState,collectTrackId,samples}){
  let isFirstTraf=true;
  let prevTrafDataEnd=moofFileOffset;
  for(const traf of movieChildren(view,moofBox).filter(box=>box.type==='traf')){
    const children=movieChildren(view,traf);
    const tfhd=children.find(box=>box.type==='tfhd');
    if(!tfhd||tfhd.body+8>tfhd.end) continue;
    const tfhdFlags=(view.getUint8(tfhd.body+1)<<16)|(view.getUint8(tfhd.body+2)<<8)|view.getUint8(tfhd.body+3);
    let p=tfhd.body+4;
    const trackId=view.getUint32(p);p+=4;
    const trex=trexByTrack.get(trackId);
    let baseDataOffset=null;
    if(tfhdFlags&0x000001){
      if(p+8>tfhd.end) throw new Error('不完整的 tfhd');
      baseDataOffset=Number(view.getBigUint64(p));p+=8;
    }
    if(tfhdFlags&0x000002) p+=4;
    let defDuration=trex?.defaultSampleDuration??0;
    if(tfhdFlags&0x000008){
      if(p+4>tfhd.end) throw new Error('不完整的 tfhd');
      defDuration=view.getUint32(p);p+=4;
    }
    let defSize=trex?.defaultSampleSize??0;
    if(tfhdFlags&0x000010){
      if(p+4>tfhd.end) throw new Error('不完整的 tfhd');
      defSize=view.getUint32(p);p+=4;
    }
    let defFlags=trex?.defaultSampleFlags??0;
    if(tfhdFlags&0x000020){
      if(p+4>tfhd.end) throw new Error('不完整的 tfhd');
      defFlags=view.getUint32(p);p+=4;
    }
    const defaultBaseIsMoof=(tfhdFlags&0x020000)!==0;
    const baseOffset=baseDataOffset!==null?baseDataOffset:((defaultBaseIsMoof||isFirstTraf)?moofFileOffset:prevTrafDataEnd);
    isFirstTraf=false;

    let st=trackState.get(trackId);
    if(!st){
      st={nextDts:0,minCts:Infinity,maxEndTicks:0,count:0};
      trackState.set(trackId,st);
    }
    const tfdt=children.find(box=>box.type==='tfdt');
    let dts=st.nextDts;
    if(tfdt){
      if(tfdt.body+8>tfdt.end) throw new Error('不完整的 tfdt');
      const tfdtVer=view.getUint8(tfdt.body);
      if(tfdtVer===1){
        if(tfdt.body+12>tfdt.end) throw new Error('不完整的 tfdt');
        dts=Number(view.getBigUint64(tfdt.body+4));
      }else dts=view.getUint32(tfdt.body+4);
    }

    let trafDataCursor=baseOffset;
    for(const trun of children.filter(box=>box.type==='trun')){
      if(trun.body+8>trun.end) throw new Error('不完整的 trun');
      const trunVer=view.getUint8(trun.body);
      const trunFlags=(view.getUint8(trun.body+1)<<16)|(view.getUint8(trun.body+2)<<8)|view.getUint8(trun.body+3);
      let tp=trun.body+4;
      const sampleCount=view.getUint32(tp);tp+=4;
      if(trunFlags&0x000001){
        if(tp+4>trun.end) throw new Error('不完整的 trun');
        trafDataCursor=baseOffset+view.getInt32(tp);tp+=4;
      }
      let firstSampleFlags=defFlags;
      if(trunFlags&0x000004){
        if(tp+4>trun.end) throw new Error('不完整的 trun');
        firstSampleFlags=view.getUint32(tp);tp+=4;
      }
      const hasDur=(trunFlags&0x000100)!==0;
      const hasSize=(trunFlags&0x000200)!==0;
      const hasFlags=(trunFlags&0x000400)!==0;
      const hasCto=(trunFlags&0x000800)!==0;
      const bytesPerSample=(hasDur?4:0)+(hasSize?4:0)+(hasFlags?4:0)+(hasCto?4:0);
      if(tp+sampleCount*bytesPerSample>trun.end) throw new Error('不完整的 trun sample table');
      for(let i=0;i<sampleCount;i++){
        const duration=hasDur?(tp+=4,view.getUint32(tp-4)):defDuration;
        const size=hasSize?(tp+=4,view.getUint32(tp-4)):defSize;
        const sflags=hasFlags?(tp+=4,view.getUint32(tp-4)):(i===0&&(trunFlags&0x000004)?firstSampleFlags:defFlags);
        const cto=hasCto?(tp+=4,trunVer===0?view.getUint32(tp-4):view.getInt32(tp-4)):0;
        const cts=dts+cto;
        const isSync=((sflags>>>16)&0x1)===0;
        const offset=trafDataCursor;
        trafDataCursor+=size;
        dts+=duration;
        st.count++;
        if(cts<st.minCts) st.minCts=cts;
        if(cts+duration>st.maxEndTicks) st.maxEndTicks=cts+duration;
        if(dts>st.maxEndTicks) st.maxEndTicks=dts;
        if(collectTrackId===trackId){
          samples.push({offset,size,cts,duration,is_sync:isSync});
        }
      }
    }
    st.nextDts=dts;
    prevTrafDataEnd=trafDataCursor;
  }
}

async function fetchFragmentWindow(url,start,length,signal){
  const r=await fetch(url,{headers:{Range:`bytes=${start}-${start+length-1}`},signal});
  if(r.status===416){
    try{await r.body?.cancel?.();}catch(_){}
    return new ArrayBuffer(0);
  }
  const ab=await readMediaBytes(r,length);
  if(ab.byteLength>length) throw new Error(`Range 未生效（要 ${length} bytes、得 ${ab.byteLength}）`);
  return ab;
}

async function readFragmentedSamples(url,{startOffset,totalSize=null,trexByTrack,collectTrackId=null,signal}={}){
  const samples=[];
  const trackState=new Map();
  let filePos=startOffset,moofBytes=0,requests=0,windowBytes=HEADER_BYTES;
  while(totalSize===null||filePos<totalSize){
    if(++requests>FRAGMENT_REQUEST_LIMIT) throw new Error('moof 分段索引超出有界請求範圍');
    const want=totalSize!==null?Math.min(windowBytes,totalSize-filePos):windowBytes;
    if(want<=0) break;
    const chunk=await fetchFragmentWindow(url,filePos,want,signal);
    const bufLen=chunk.byteLength;
    if(bufLen<8) break;
    const reachedEof=(totalSize!==null&&filePos+bufLen>=totalSize)||bufLen<want;
    const view=new DataView(chunk);
    let localPos=0,moofsInWindow=0,advanced=false;
    while(localPos<bufLen){
      if(bufLen-localPos<8){
        if(reachedEof) localPos=bufLen;
        break;
      }
      let boxSize=view.getUint32(localPos),headerLen=8;
      const type=String.fromCharCode(...new Uint8Array(chunk,localPos+4,4));
      if(boxSize===1){
        if(bufLen-localPos<16){
          if(reachedEof) localPos=bufLen;
          break;
        }
        boxSize=Number(view.getBigUint64(localPos+8));
        headerLen=16;
      }else if(boxSize===0){
        if(type!=='moof'){
          return {samples,tracks:trackState};
        }
        boxSize=totalSize!==null?(totalSize-(filePos+localPos)):(bufLen-localPos);
      }
      if(!Number.isSafeInteger(boxSize)||boxSize<headerLen) throw new Error('無效或超出範圍的 moof box');
      const boxFileOffset=filePos+localPos;
      if(type==='moof'){
        if(boxSize>INDEX_BYTE_LIMIT-moofBytes) throw new Error('moof 分段索引超出有界讀取範圍');
        if(localPos+boxSize<=bufLen){
          const moofView=new DataView(chunk,localPos,boxSize);
          const moof=movieBox(moofView,0,boxSize);
          parseMoofBox(moofView,moof,boxFileOffset,{trexByTrack,trackState,collectTrackId,samples});
          moofBytes+=boxSize;
          moofsInWindow++;
          localPos+=boxSize;
          advanced=true;
          continue;
        }
        if(boxSize>windowBytes){
          const complete=new Uint8Array(boxSize);
          let copied=Math.min(boxSize,bufLen-localPos);
          complete.set(new Uint8Array(chunk,localPos,copied));
          while(copied<boxSize){
            if(++requests>FRAGMENT_REQUEST_LIMIT) throw new Error('moof 分段索引超出有界請求範圍');
            const part=await fetchFragmentWindow(url,boxFileOffset+copied,Math.min(INDEX_BYTES,boxSize-copied),signal);
            if(!part.byteLength) throw new Error('找不到完整 moof box');
            complete.set(new Uint8Array(part),copied);
            copied+=part.byteLength;
          }
          const moofView=new DataView(complete.buffer);
          const moof=movieBox(moofView,0,boxSize);
          parseMoofBox(moofView,moof,boxFileOffset,{trexByTrack,trackState,collectTrackId,samples});
          moofBytes+=boxSize;
          moofsInWindow++;
          filePos=boxFileOffset+boxSize;
          advanced=true;
          localPos=bufLen;
          break;
        }
        break;
      }
      if(localPos+boxSize<=bufLen){
        localPos+=boxSize;
        advanced=true;
      }else{
        filePos=boxFileOffset+boxSize;
        advanced=true;
        localPos=bufLen;
        break;
      }
    }
    if(moofsInWindow>=2) windowBytes=DENSE_FRAGMENT_WINDOW_BYTES;
    if(localPos<bufLen){
      const nextPos=filePos+localPos;
      if(nextPos<=filePos&&!advanced) throw new Error('moof 分段索引解析沒有進展');
      filePos=nextPos;
    }else if(reachedEof){
      break;
    }
  }
  return {samples,tracks:trackState};
}

function parseMovieHeader(brand,movie,tables,selectedId=null){
  const projected=movie.slice(0),bytes=new Uint8Array(projected);
  for(const track of tables){
    if(track.id===selectedId)continue;
    for(const box of track.sizes)bytes.set([102,114,101,101],box.position+4); // free: no index for this track
  }
  const file=createFile();let ready=null,ferr=null;
  file.onReady=info=>{ready=info;};file.onError=message=>{ferr=message;};
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(brand.slice(0),0),false);
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(projected,brand.byteLength),false);
  if(ferr)throw new Error('mp4box：'+ferr);
  if(!ready)throw new Error('找不到完整 moov');
  return {file,ready};
}

/* Find the first presented audio CTS in O(STTS runs + CTTS runs), without
   allocating one PCM entry per sample. Within each intersection DTS increases,
   so only its first CTS can lower the minimum. Keep integer container ticks. */
function minimumCompositionTime(table,count){
  const stts=table.stts,ctts=table.ctts;
  if(!count||!stts||(ctts&&ctts.version!==0&&ctts.version!==1))return null;
  let timingRun=0,compositionRun=0,timingLeft=0,compositionLeft=0;
  let remaining=count,dts=0,minimum=Infinity;
  while(remaining>0){
    while(!timingLeft&&timingRun<stts.sample_counts.length)timingLeft=stts.sample_counts[timingRun++];
    while(ctts&&!compositionLeft&&compositionRun<ctts.sample_counts.length)compositionLeft=ctts.sample_counts[compositionRun++];
    if(!timingLeft||(ctts&&!compositionLeft))return null;
    const delta=stts.sample_deltas[timingRun-1];
    let offset=ctts?ctts.sample_offsets[compositionRun-1]:0;
    // MP4Box reads v0 offsets as signed; ISO BMFF defines them as unsigned.
    if(ctts?.version===0&&offset<0)offset+=0x100000000;
    if(!Number.isSafeInteger(delta)||delta<0||!Number.isSafeInteger(offset))return null;
    const length=Math.min(remaining,timingLeft,ctts?compositionLeft:remaining);
    minimum=Math.min(minimum,dts+offset);dts+=length*delta;
    if(!Number.isSafeInteger(dts)||!Number.isSafeInteger(minimum))return null;
    remaining-=length;timingLeft-=length;if(ctts)compositionLeft-=length;
  }
  return minimum;
}

/* 只讀有界容器 header 建索引，moov 可位於檔頭或檔尾。
   回 { config, index:[{type,timestamp,duration,offset,size}], keyIdx:[], info, maxEnd }。
   metadataOnly 音訊來源只回真實 metadata；視訊仍建立實際逐格證據。 */
export async function demuxIndex(url,{allowAudio=false,metadataOnly=false,signal}={}){
  const probe=await probeRange(url,signal);
  if(!probe.ok) throw new Error('此來源不支援 Range（無法串流式讀取）');
  assertIsoBmffHeader(probe.head);
  const {brand,movie,afterMoov}=await readMovieHeader(url,signal),tables=movieSampleTables(movie);
  // First let the actual parser identify supported sample entries and edits,
  // without materializing any samples. Restore only the selected decoder table.
  const metadata=parseMovieHeader(brand,movie,tables);
  const ready=metadata.ready;

    // MOV ProRes/PCM sample entries may be reported as otherTracks. Their
    // actual media handler identifies the track even without a codec adapter.
    // Native playback/probe uses the first visual source in container order.
    // A later registered codec must not replace an earlier ProRes source.
    const videoTrack = ready.tracks.find(track=>metadata.file.getTrackById(track.id)?.mdia?.hdlr?.handler==='vide')||ready.videoTracks?.[0];
    const audioTracks=ready.tracks.filter(track=>metadata.file.getTrackById(track.id)?.mdia?.hdlr?.handler==='soun');
    const audioTrack=audioTracks[0];
    const vt = videoTrack || (allowAudio && audioTrack);
    if(!vt) throw new Error('demux：找不到視訊軌'); // 有 moov 卻無視訊軌＝加大檔頭也沒用

    const audioMetadataOnly=metadataOnly&&!videoTrack;
    const {file}=audioMetadataOnly?metadata:parseMovieHeader(brand,movie,tables,vt.id);
    let samples=audioMetadataOnly?[]:file.getTrackSamplesInfo(vt.id);
    const ext=movieTrackExtends(movie);
    const vtStblCount=tables.find(track=>track.id===vt.id)?.count||0;
    const vtHasSamples=audioMetadataOnly?vtStblCount>0:!!(samples&&samples.length);
    const needsFragments=!vtHasSamples||(ext.hasMvex&&audioTracks.some(track=>!(tables.find(item=>item.id===track.id)?.count>0)));
    let frag=null;
    if(needsFragments){
      if(probe.liveGrowing) throw new Error('直播串流尚未完成，無法建立完整分段索引');
      frag=await readFragmentedSamples(url,{
        startOffset:afterMoov,
        totalSize:probe.totalSize,
        trexByTrack:ext.trexByTrack,
        collectTrackId:audioMetadataOnly?null:vt.id,
        signal,
      });
      if(!vtHasSamples&&!audioMetadataOnly) samples=frag.samples;
    }
    if(!audioMetadataOnly&&(!samples||!samples.length))throw new Error('取不到 sample 索引');

    const scale = vt.timescale || 1;
    const index = new Array(samples.length);
    const keyIdx = [];
    let maxEnd = 0;
    for(let i = 0; i < samples.length; i++){
      const s = samples[i];
      if(s.is_sync) keyIdx.push(i);
      index[i] = {
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round(s.cts / scale * 1e6),
        timestampExactUs: s.cts / scale * 1e6,
        duration: Math.round((s.duration || 0) / scale * 1e6),
        offset: s.offset, size: s.size,
      };
      const e = s.offset + s.size; if(e > maxEnd) maxEnd = e;
    }
    if(samples.length&&!keyIdx.length) keyIdx.push(0); // 無 stss＝全部都是關鍵幀（罕見）；至少讓 0 可當起點
    // 索引與 avcC 已複製成獨立資料，最多 24MB 的索引緩衝就此可回收。
    const description = extractDescription(file, vt.id);
    const edit = presentationEdit(vt);
    // Each decoder begins at its active edit, including an edit that cuts
    // through an AAC priming packet. Do not move that origin to the next
    // packet grid or retain encoded preroll that decodeAudioData discards.
    const audioOffsets=audioTracks.map(track=>{
      const active=presentationEdit(track),table=metadata.file.getTrackById(track.id)?.mdia?.minf?.stbl;
      const stblCount=tables.find(item=>item.id===track.id)?.count||0;
      const fragMinCts=frag?.tracks.get(track.id)?.minCts;
      const cts=stblCount>0&&table?minimumCompositionTime(table,stblCount):(Number.isFinite(fragMinCts)?fragMinCts:null);
      if(!active||!Number.isFinite(cts)||!(track.timescale>0)) return null;
      const origin=Math.max(active.startExactUs/1e6,cts/track.timescale+active.offsetExactUs/1e6);
      return -origin||0;
    });

    return {
      config: videoTrack ? { codec: vt.codec, codedWidth: vt.video?.width||vt.track_width, codedHeight: vt.video?.height||vt.track_height, description } : null,
      index, keyIdx, maxEnd,
      info: {
        width: videoTrack?(vt.video?.width||vt.track_width):0, height: videoTrack?(vt.video?.height||vt.track_height):0, codec: vt.codec, hasVideo:!!videoTrack,
        timescale: scale, nbSamples: audioMetadataOnly?(vtStblCount||frag?.tracks.get(vt.id)?.count||0):samples.length,
        durationUs: (()=>{
          const movieDurUs=Math.round((vt.movie_duration/(vt.movie_timescale||scale))*1e6);
          if(movieDurUs>0) return movieDurUs;
          const fragEnd=frag?.tracks.get(vt.id)?.maxEndTicks||0;
          if(fragEnd>0) return Math.round((fragEnd/scale)*1e6);
          return ext.fragmentDuration>0&&ready.timescale>0?Math.round((ext.fragmentDuration/ready.timescale)*1e6):0;
        })(),
        containerDurationUs: (()=>{
          const rawDurUs=ready.timescale>0?Math.round(ready.duration/ready.timescale*1e6):0;
          if(rawDurUs>0) return rawDurUs;
          let maxEndUs=ext.fragmentDuration>0&&ready.timescale>0?Math.round((ext.fragmentDuration/ready.timescale)*1e6):0;
          if(frag){
            for(const t of ready.tracks){
              const st=frag.tracks.get(t.id);
              if(st?.maxEndTicks>0&&t.timescale>0) maxEndUs=Math.max(maxEndUs,Math.round((st.maxEndTicks/t.timescale)*1e6));
            }
          }
          return maxEndUs;
        })(),
        // Container CTS includes decoder preroll. Native/HTML media time follows
        // the edit list instead; only a single rate-1 media edit is supported.
        presentationOffsetUs: edit?.offsetUs ?? null,
        presentationOffsetExactUs: edit?.offsetExactUs ?? null,
        presentationStartUs: edit?.startUs ?? null,
        audioPresentationTimestampOffset: audioOffsets[0]??null,
        audioPresentationTimestampOffsets: audioOffsets,
        ...(audioTrack?.audio?.channel_count>0 ? {audioChannels:audioTrack.audio.channel_count} : {}),
        decoderAudioPresentationTimestampOffsets: audioOffsets,
      },
    };
}

function presentationEdit(track){
  const edits=track.edits||[];
  if(!edits.length) return {offsetUs:0,offsetExactUs:0,startUs:0,startExactUs:0};
  let emptyDuration=0,media=null;
  for(const edit of edits){
    if(edit.media_rate_integer!==1||edit.media_rate_fraction!==0||
      !Number.isSafeInteger(edit.media_time)||!Number.isSafeInteger(edit.segment_duration)||edit.segment_duration<0) return null;
    if(edit.media_time<0){
      if(media||edit.media_time!==-1) return null;
      emptyDuration+=edit.segment_duration;if(!Number.isSafeInteger(emptyDuration))return null;
    }
    else {if(media) return null;media=edit;}
  }
  if(!media) return null;
  const startExactUs=emptyDuration/(track.movie_timescale||track.timescale)*1e6;
  const startUs=Math.round(startExactUs);
  const offsetExactUs=(emptyDuration/(track.movie_timescale||track.timescale)-media.media_time/track.timescale)*1e6;
  return {startUs,startExactUs,offsetExactUs,offsetUs:Math.round(offsetExactUs)};
}

/* CTS 是容器座標；decoder 與 HTML/mpv 都使用 edit-list 定義的來源呈現時間。
   保留 decode 順序、位元組 offset 與 payload，只在這個 seam 換一次時間域。 */
export function presentationSamples(samples,info){
  const offset=info?.presentationOffsetUs;
  if(!Number.isFinite(offset)) return null;
  const exactOffset=info?.presentationOffsetExactUs??offset;
  // CTS and edit-list ticks can each contain fractional microseconds. Rounding
  // them separately moves CFR/NTSC boundaries by one tick before frame lookup.
  const result=samples.map(sample=>({...sample,timestamp:Math.round((sample.timestampExactUs??sample.timestamp)+exactOffset)}));
  // stts duration follows decode order. With VFR B-frames it is not the
  // displayed frame's hold time; adjacent CTS define that interval.
  const ordered=[...result].sort((a,b)=>a.timestamp-b.timestamp);
  for(let index=0;index<ordered.length-1;index++){
    ordered[index].duration=ordered[index+1].timestamp-ordered[index].timestamp;
  }
  return result;
}

/* 位元組視窗讀取器：一次抓「一段連續樣本」進記憶體，播過就丟。
   視窗怎麼切、位移怎麼算、誰先被丟——全部在 sample-index.js（純函式，有測試）。
   這裡只剩「發 Range 請求」與「把位元組掛回視窗」這些真正需要 IO 的部分。 */
export class SampleReader {
  constructor(url, index, maxEnd, { onReady = null } = {}){
    this._onReady = typeof onReady === 'function' ? onReady : null;
    this.url = url; this.index = index; this.maxEnd = maxEnd;
    this.wins = new Map();  // startIdx → {from,to,bytes:Uint8Array|null,base,promise}
    this.order = [];        // LRU（最舊在前）
    this._disposed = false;
  }
  /* 位元組已就位 → Uint8Array；否則 null（呼叫端應先 ensure()、本幀先跳過） */
  data(i){
    if(this._disposed || i < 0 || i >= this.index.length) return null;
    const w = this.wins.get(planWindow(this.index, i).from);
    if(!w || !w.bytes) return null;
    const b = sliceBounds(this.index, i, w);
    return b ? w.bytes.subarray(b.off, b.end) : null;
  }
  // 失敗與尚未到達不同；重試期間保留證據，直到該視窗成功、淘汰或卸載。
  failure(i){
    if(this._disposed || i < 0 || i >= this.index.length) return null;
    return this.wins.get(planWindow(this.index, i).from)?.error || null;
  }
  /* 觸發抓取（非同步、不等待）。同一視窗重覆呼叫只會抓一次。 */
  ensure(i){
    if(this._disposed || i < 0 || i >= this.index.length) return;
    const { from, to } = planWindow(this.index, i);
    let w = this.wins.get(from);
    if(w){
      this.order = touchWindow(this.order, from);
      if(w.promise || w.bytes) return;
    }
    const { base, end } = windowByteRange(this.index, from, to, this.maxEnd);
    w = { from, to, base, bytes: null, error:w?.error||null, controller: new AbortController() };
    this.wins.set(from, w); if(!this.order.includes(from)) this.order.push(from);
    w.promise = fetchRange(this.url, base, end, false, w.controller.signal)
      .then(ab => {
        if(this.wins.get(from) !== w) return;
        const loaded = { ...w, bytes: new Uint8Array(ab) };
        // Range 長度正確仍可能只覆蓋被 maxEnd 截短的樣本；完整准入後才發布。
        for(let sample=from;sample<to;sample++){
          if(!sliceBounds(this.index,sample,loaded)) throw new Error('樣本位元組不完整');
        }
        w.bytes=loaded.bytes;w.error=null;
      })
      .catch(e => {
        // 同一位置可能已被淘汰再重抓；舊 IO 失敗不可污染新視窗。
        if(this.wins.get(from) !== w) return;
        w.error=e;
        console.warn('[WC] 取位元組失敗:', e && (e.message || e)); })
      .finally(()=>{
        if(this.wins.get(from) === w) w.promise=null;
        if(!this._disposed) this._onReady?.();
      });
    const { keep, drop } = evictWindows(this.order);
    for(const k of drop){
      const evicted = this.wins.get(k);
      this.wins.delete(k);
      evicted?.controller.abort();
    }
    this.order = keep;
  }
  dispose(){
    this._disposed = true;
    for(const w of this.wins.values()) w.controller.abort();
    this.wins.clear(); this.order = [];
  }
}

/* 整檔路的同介面讀取器（位元組已全在記憶體）：讓 player.js 兩條路共用同一段程式碼 */
export class MemReader {
  constructor(chunks){ this.chunks = chunks; }
  data(i){ const c = this.chunks[i]; return c ? c.data : null; }
  failure(){ return null; }
  ensure(){}
  dispose(){ this.chunks = null; }
}

