// @vitest-environment jsdom
import {beforeAll,beforeEach,afterAll,it,expect,vi} from 'vitest';
import fs from 'node:fs';
let State,History,Notes,Settings,UI,Menus,readers,readStarted;
const key=(element,key,options={})=>element.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
beforeAll(async()=>{
 vi.useFakeTimers();
 document.body.innerHTML=new DOMParser().parseFromString(fs.readFileSync(process.cwd()+'/index.html','utf8'),'text/html').body.innerHTML;
 Object.defineProperty(HTMLElement.prototype,'innerText',{configurable:true,get(){return this.textContent;},set(value){this.textContent=value;}});
 HTMLElement.prototype.scrollIntoView=vi.fn();HTMLMediaElement.prototype.pause=vi.fn();HTMLMediaElement.prototype.load=vi.fn();
 HTMLCanvasElement.prototype.getContext=()=>new Proxy({measureText:()=>({width:1}),createLinearGradient:()=>({addColorStop(){}})},{get:(x,key)=>x[key]||(()=>{}),set:(x,key,value)=>(x[key]=value,true)});
 ({State}=await import('../src/state.js'));({History}=await import(process.cwd()+'/src/history.js'));
 Notes=await import(process.cwd()+'/src/notes.js');Settings=await import(process.cwd()+'/src/settings.js');UI=await import(process.cwd()+'/src/ui.js');Menus=await import(process.cwd()+'/src/menus.js');
 vi.stubGlobal('FileReader',class {readAsArrayBuffer(){readers.push(this);readStarted?.();}});
});
beforeEach(()=>{
 vi.advanceTimersByTime(501);document.getElementById('settingsCancelBtn')?.click();UI.closeModal();Menus.hideCtx();
 Object.assign(State,{keymap:{toggle_play_pause:[{key:' '}]},defaultKeymap:{toggle_play_pause:[{key:' '}]},notes:[{id:'note',time:1,text:'original',done:false}],cues:[],tracks:[{visible:true}],clips:[],externalAudioState:[],videoTracks:[{visible:true}],duration:10,fps:25,dropFrame:false});
 History.reset();readers=[];readStarted=null;
});
afterAll(()=>{document.getElementById('settingsCancelBtn')?.click();UI.closeModal();vi.unstubAllGlobals();vi.clearAllTimers();vi.useRealTimers();});
async function beginRead(name){
 let started;const startedPromise=new Promise(resolve=>{started=resolve;});readStarted=started;
 const work=document.getElementById('settingsImportBtn').onclick();
 const input=document.getElementById('settingsImportFile');Object.defineProperty(input,'files',{configurable:true,value:[new File(['unused'],name)]});input.dispatchEvent(new Event('change'));
 await startedPromise;return {work,reader:readers.at(-1)};
}
async function finishRead(request,key){request.reader.result=new TextEncoder().encode(JSON.stringify({keymap:{toggle_play_pause:[{key}]}})).buffer;request.reader.onload();await request.work;}
it('same settings dialog keeps latest import when readers finish in reverse order',async()=>{
 Settings.showSettingsModal();const old=await beginRead('A.json'),latest=await beginRead('B.json');
 await finishRead(latest,'b');await finishRead(old,'a');await document.getElementById('settingsSaveBtn').onclick();
 expect(State.keymap.toggle_play_pause).toEqual([{key:'b'}]);
});
it('manual key recording invalidates a pending import of the same settings draft',async()=>{
 Settings.showSettingsModal();const old=await beginRead('A.json');key(document.getElementById('settings-input-toggle_play_pause-0'),'q');
 await finishRead(old,'a');await document.getElementById('settingsSaveBtn').onclick();expect(State.keymap.toggle_play_pause).toEqual([{key:'q'}]);
});
it('canceling a later import invalidates the earlier read without changing the draft',async()=>{
 Settings.showSettingsModal();const old=await beginRead('A.json');const cancelled=document.getElementById('settingsImportBtn').onclick();
 document.getElementById('settingsImportFile').dispatchEvent(new Event('cancel'));await cancelled;await finishRead(old,'a');
 await document.getElementById('settingsSaveBtn').onclick();expect(State.keymap.toggle_play_pause).toEqual([{key:' '}]);
});
it('Escape in inline note text cannot overwrite a newer committed note text',()=>{
 Notes.renderNotes();const el=document.querySelector('.nt-text');el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));el.innerText='draft';
 State.notes[0].text='background';History.record('background');key(el,'Escape');el.dispatchEvent(new FocusEvent('blur'));
 expect(State.notes[0].text).toBe('background');expect(History.committedSnapshot().notes[0].text).toBe('background');
});
it('untouched inline note blur preserves a newer committed field value',()=>{
 Notes.renderNotes();const el=document.querySelector('.nt-text');el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
 State.notes[0].text='background';History.record('background');el.dispatchEvent(new FocusEvent('blur'));
 expect(State.notes[0].text).toBe('background');
});
it('inline note time rejects a stale edit instead of overwriting a newer time',()=>{
 Notes.renderNotes();document.querySelector('.nt-time').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));const input=document.querySelector('.nt-te');input.value='00:00:02:00';
 State.notes[0].time=3;History.record('background');key(input,'Enter');expect(State.notes[0].time).toBe(3);
});
it('batch note confirmation rejects the whole stale field set atomically',()=>{
 State.notes.push({id:'second',time:2,text:'second',done:false});Notes.renderNotes();
 const rows=[...document.querySelectorAll('.note-item')];rows[0].dispatchEvent(new MouseEvent('click',{bubbles:true}));rows[1].dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));rows[1].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
 [...document.querySelectorAll('.ci')].find(x=>x.textContent.includes('統一編輯文字')).click();document.getElementById('batchNoteInput').value='unified';
 State.notes[0].text='background';History.record('background');[...document.querySelectorAll('#modalFoot button')].find(x=>x.textContent==='儲存變更').click();
 expect(State.notes.map(n=>n.text)).toEqual(['background','second']);
});
it('a normal inline note edit records once and Undo/Redo restore the text',()=>{
 Notes.renderNotes();const el=document.querySelector('.nt-text');el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));el.innerText='edited';el.dispatchEvent(new FocusEvent('blur'));
 expect(State.notes[0].text).toBe('edited');expect(History.stack).toHaveLength(2);History.undo();expect(State.notes[0].text).toBe('original');History.redo();expect(State.notes[0].text).toBe('edited');
});
it('a normal inline note time edit records once and Undo restores the time',()=>{
 Notes.renderNotes();document.querySelector('.nt-time').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));const input=document.querySelector('.nt-te');input.value='00:00:02:12';key(input,'Enter');
 expect(State.notes[0].time).toBe(2.48);expect(History.stack).toHaveLength(2);History.undo();expect(State.notes[0].time).toBe(1);
});
it('備註時間的數字輸入保留全形與正常時碼貼上，文字欄不受限制',()=>{
 Notes.renderNotes();document.querySelector('.nt-time').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));const input=document.querySelector('.nt-te');
 expect(key(input,'a')).toBe(false);expect(key(input,'１')).toBe(true);expect(key(input,'-')).toBe(false);
 const paste=new Event('paste',{bubbles:true,cancelable:true});Object.defineProperty(paste,'clipboardData',{value:{getData:()=> '００：００：０２：１２'}});input.dispatchEvent(paste);
 expect(input.value).toBe('00:00:02:12');key(input,'Enter');expect(State.notes[0].time).toBe(2.48);expect(History.stack).toHaveLength(2);
 const text=document.querySelector('.nt-text');text.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));expect(key(text,'a')).toBe(true);text.innerText='字母 ABC 123';text.dispatchEvent(new FocusEvent('blur'));expect(State.notes[0].text).toBe('字母 ABC 123');
});
it('note Escape and untouched blur record no Undo step',()=>{
 Notes.renderNotes();let el=document.querySelector('.nt-text');el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));el.innerText='discard';key(el,'Escape');
 el=document.querySelector('.nt-text');el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));el.dispatchEvent(new FocusEvent('blur'));
 expect(State.notes[0].text).toBe('original');expect(History.stack).toHaveLength(1);
});
it('History reset invalidates an open note edit even with the same note objects',()=>{
 Notes.renderNotes();const el=document.querySelector('.nt-text');el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));el.innerText='old draft';History.reset();el.dispatchEvent(new FocusEvent('blur'));
 expect(State.notes[0].text).toBe('original');expect(History.stack).toHaveLength(1);
});
it('a changed FPS grid invalidates the note time editor',async()=>{
 Notes.renderNotes();document.querySelector('.nt-time').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));const input=document.querySelector('.nt-te');input.value='00:00:02:12';
 const {setFps}=await import('../src/state.js');setFps('29.97df');key(input,'Enter');expect(State.notes[0].time).toBe(1);expect(History.stack).toHaveLength(1);
});
it('restoring defaults invalidates a pending shortcut import',async()=>{
 Settings.showSettingsModal();const old=await beginRead('A.json');document.getElementById('settingsRestoreBtn').click();await finishRead(old,'a');await document.getElementById('settingsSaveBtn').onclick();expect(State.keymap.toggle_play_pause).toEqual([{key:' '}]);
});
it('latest shortcut import still installs valid normalized keys',async()=>{
 Settings.showSettingsModal();const request=await beginRead('normal.json');await finishRead(request,'Q');await document.getElementById('settingsSaveBtn').onclick();expect(State.keymap.toggle_play_pause).toEqual([{key:'q'}]);
});

async function withNoteClipboard(work){
 const previous=Object.getOwnPropertyDescriptor(navigator,'clipboard'),requests=[];
 Object.defineProperty(navigator,'clipboard',{configurable:true,value:{readText:vi.fn(()=>new Promise((resolve,reject)=>requests.push({resolve,reject})))}});
 Notes.renderNotes();document.querySelector('.nt-time').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
 const input=document.querySelector('.nt-te');
 const paste=(pointer=false)=>{
  input.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
  const item=[...document.querySelectorAll('#ctxmenu .ci')].find(item=>item.textContent==='貼上');
  if(pointer){
   const event=new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0});item.dispatchEvent(event);
   // jsdom 不實作滑鼠預設焦點轉移；未防止時走 Chromium 的輸入框失焦路徑。
   if(!event.defaultPrevented) input.blur();
  }
  item.click();
 };
 try{await work({input,paste,requests});}
 finally{if(previous)Object.defineProperty(navigator,'clipboard',previous);else delete navigator.clipboard;}
}
it('timecode clipboard completion preserves a newer draft and its actual note History',async()=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();input.value='00:00:03:00';input.setSelectionRange(11,11);input.dispatchEvent(new Event('input',{bubbles:true}));
  requests[0].resolve('00:00:02:00');await Promise.resolve();
  expect(input.value).toBe('00:00:03:00');key(input,'Enter');
  expect(State.notes[0].time).toBe(3);expect(History.stack).toHaveLength(2);
  History.undo();expect(State.notes[0].time).toBe(1);History.redo();expect(State.notes[0].time).toBe(3);
 });
});
it('timecode clipboard completion cannot redirect a paste to a newer selection',async()=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();input.setSelectionRange(6,8);requests[0].resolve('00:00:02:00');await Promise.resolve();
  expect(input.value).toBe('00:00:01:00');expect(input.selectionStart).toBe(6);expect(input.selectionEnd).toBe(8);
  key(input,'Enter');expect(State.notes[0].time).toBe(1);expect(History.stack).toHaveLength(1);
 });
});
it('latest timecode clipboard request wins when reads finish in reverse order',async()=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();paste();requests[1].resolve('00:00:03:00');await Promise.resolve();
  requests[0].resolve('00:00:02:00');await Promise.resolve();
  expect(input.value).toBe('00:00:03:00');key(input,'Enter');expect(State.notes[0].time).toBe(3);expect(History.stack).toHaveLength(2);
 });
});
it('timecode clipboard pointer selection preserves the inline editor until pasted time is accepted',async()=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste(true);expect(document.querySelector('.nt-te')).toBe(input);
  requests[0].resolve('00:00:02:00');await Promise.resolve();key(input,'Enter');
  expect(State.notes[0].time).toBe(2);expect(History.stack).toHaveLength(2);
  History.undo();expect(State.notes[0].time).toBe(1);
 });
});
it.each(['replace','partial','same-value'])('accepted timecode clipboard %s keeps expected selection and note commit semantics',async mode=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  const changed=vi.fn();input.addEventListener('input',changed);
  if(mode==='partial')input.setSelectionRange(6,8);
  paste(true);requests[0].resolve(mode==='partial'?'02':mode==='same-value'?'00:00:01:00':'00:00:02:00');await Promise.resolve();
  expect(input.value).toBe(mode==='same-value'?'00:00:01:00':'00:00:02:00');
  expect(input.selectionStart).toBe(mode==='partial'?8:11);expect(input.selectionEnd).toBe(input.selectionStart);
  expect(changed).toHaveBeenCalledOnce();key(input,'Enter');
  expect(State.notes[0].time).toBe(mode==='same-value'?1:2);expect(History.stack).toHaveLength(mode==='same-value'?1:2);
 });
});
it.each(['Escape','blur','replace'])('timecode clipboard completion after %s cannot edit the next inline session',async action=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();
  if(action==='Escape')key(input,'Escape');else if(action==='blur')input.blur();else {
   // A routine redraw keeps the same editor; replace its owner to model an
   // actual newer editing session without changing the saved note content.
   State.notes=[{...State.notes[0]}];Notes.renderNotes();
  }
  expect(input.isConnected).toBe(false);
  document.querySelector('.nt-time').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));const current=document.querySelector('.nt-te');
  current.value='00:00:03:00';requests[0].resolve('00:00:02:00');await Promise.resolve();
  expect(input.value).toBe('00:00:01:00');expect(current.value).toBe('00:00:03:00');
  key(current,'Enter');expect(State.notes[0].time).toBe(3);expect(History.stack).toHaveLength(2);
 });
});
it('timecode clipboard remains usable when redraw preserves the same note editor',async()=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();Notes.renderNotes();expect(document.querySelector('.nt-te')).toBe(input);
  requests[0].resolve('00:00:02:00');await Promise.resolve();
  expect(input.value).toBe('00:00:02:00');key(input,'Enter');
  expect(input.isConnected).toBe(false);expect(State.notes[0].time).toBe(2);
  expect(History.stack).toHaveLength(2);
 });
});
it('a later edit returning to the original timecode still cancels the old clipboard request',async()=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();
  for(const value of ['00:00:03:00','00:00:01:00']){input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));}
  input.select();requests[0].resolve('00:00:02:00');await Promise.resolve();
  expect(input.value).toBe('00:00:01:00');key(input,'Enter');expect(State.notes[0].time).toBe(1);expect(History.stack).toHaveLength(1);
 });
});
it.each(['readOnly','disabled'])('timecode clipboard cannot write after the input becomes %s',async property=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();input[property]=true;requests[0].resolve('00:00:02:00');await Promise.resolve();
  expect(input.value).toBe('00:00:01:00');expect(History.stack).toHaveLength(1);
 });
});
it('rejecting a newer timecode clipboard read does not revive the older paste and permits retry',async()=>{
 await withNoteClipboard(async({input,paste,requests})=>{
  paste();paste();requests[1].reject(new Error('clipboard denied'));await Promise.resolve();
  requests[0].resolve('00:00:02:00');await Promise.resolve();expect(input.value).toBe('00:00:01:00');
  paste();requests[2].resolve('00:00:03:00');await Promise.resolve();key(input,'Enter');
  expect(State.notes[0].time).toBe(3);expect(History.stack).toHaveLength(2);
 });
});
it('ordinary context menus keep their existing pointer focus behavior',()=>{
 Menus.showCtx(0,0,[{label:'普通選單',act:()=>{}}]);
 const event=new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0});document.querySelector('#ctxmenu .ci').dispatchEvent(event);
 expect(event.defaultPrevented).toBe(false);
});

it('F2 opens a note time edit, commits once, and returns focus after sorting',()=>{
 State.notes.push({id:'second',time:2,text:'second',done:false});History.reset();Notes.renderNotes();
 const field=document.querySelector('[data-id="note"] .nt-time');field.focus();
 expect(document.activeElement).toBe(field);key(field,'Enter');expect(field.querySelector('input')).toBeNull();key(field,'F2');
 const input=field.querySelector('input');expect(input).not.toBeNull();expect(document.activeElement).toBe(input);
 input.value='00:00:03:12';key(input,'Enter');
 expect(State.notes.map(note=>[note.id,note.time])).toEqual([['second',2],['note',3.48]]);
 expect(document.activeElement).toBe(document.querySelector('[data-id="note"] .nt-time'));
 expect(History.stack).toHaveLength(2);History.undo();expect(State.notes.find(note=>note.id==='note').time).toBe(1);
});

it('F2 opens a note text edit and Enter commits without losing field focus',()=>{
 Notes.renderNotes();const field=document.querySelector('.nt-text');field.focus();
 expect(document.activeElement).toBe(field);key(field,'Enter');expect(field.contentEditable).not.toBe('true');key(field,'F2');
 expect(field.contentEditable).toBe('true');expect(field.getAttribute('role')).toBe('textbox');
 field.innerText='鍵盤編輯內容';key(field,'Enter');
 expect(State.notes[0].text).toBe('鍵盤編輯內容');expect(field.contentEditable).toBe('false');
 expect(document.activeElement).toBe(field);expect(History.stack).toHaveLength(2);
 History.undo();expect(State.notes[0].text).toBe('original');History.redo();expect(State.notes[0].text).toBe('鍵盤編輯內容');
});

it.each(['time','text'])('Space on a read-only note %s reaches workspace playback without seeking or editing',async kind=>{
 const {Media}=await import('../src/media.js');const seek=vi.spyOn(Media,'seek').mockResolvedValue(true);
 const play=vi.spyOn(Media,'play').mockResolvedValue(true);Media.playing=false;
 try{
  Notes.renderNotes();const field=document.querySelector('.nt-'+kind);field.focus();
  const event=new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true});field.dispatchEvent(event);
  await Promise.resolve();
  expect(play).toHaveBeenCalledOnce();
  expect(event.defaultPrevented).toBe(true);expect(seek).not.toHaveBeenCalled();
  expect(document.querySelector('.nt-te')).toBeNull();expect(field.contentEditable).not.toBe('true');
  expect(document.activeElement).toBe(field);expect(State.notes[0]).toMatchObject({time:1,text:'original'});
  expect(History.stack).toHaveLength(1);
 }finally{seek.mockRestore();play.mockRestore();}
});

it.each(['time','text'])('Space and composition stay inside an active note %s editor',kind=>{
 Notes.renderNotes();const field=document.querySelector('.nt-'+kind);field.focus();key(field,'F2');
 const editor=kind==='time'?field.querySelector('input'):field;
 const workspaceKey=vi.fn();window.addEventListener('keydown',workspaceKey);
 try{
  for(const options of [{},{isComposing:true},{keyCode:229}]){
   key(editor,' ',options);key(editor,'Enter',{...options,isComposing:true});
  }
  expect(workspaceKey).not.toHaveBeenCalled();expect(document.activeElement).toBe(editor);
  if(kind==='text')expect(field.contentEditable).toBe('true');else expect(editor.isConnected).toBe(true);
  expect(State.notes[0]).toMatchObject({time:1,text:'original'});expect(History.stack).toHaveLength(1);
 }finally{window.removeEventListener('keydown',workspaceKey);key(editor,'Escape');}
});

it.each(['time','text'])('keyboard Escape cancels the %s draft, preserves a newer committed value and returns to its field',kind=>{
 Notes.renderNotes();const field=document.querySelector('.nt-'+kind);field.focus();key(field,'F2');
 const editor=kind==='time'?field.querySelector('input'):field;expect(editor).not.toBeNull();
 if(kind==='time')editor.value='00:00:02:00';else editor.innerText='discard';
 State.notes[0][kind]=kind==='time'?3:'background';History.record('background');
 key(editor,'Escape');editor.dispatchEvent(new FocusEvent('blur'));
 expect(State.notes[0][kind]).toBe(kind==='time'?3:'background');expect(History.stack).toHaveLength(2);
 expect(document.activeElement).toBe(field);expect(field.textContent).toBe(kind==='time'?'00:00:03:00':'background');
 expect(field.getAttribute('role')).toBe('button');expect(field.getAttribute('aria-label')).toContain(kind==='time'?'00:00:03:00':'background');
});

it.each(['time','text'])('stale keyboard %s editor cannot write into a replacement workspace or steal its focus',kind=>{
 Notes.renderNotes();const field=document.querySelector('.nt-'+kind);field.focus();key(field,'F2');
 const editor=kind==='time'?field.querySelector('input'):field;expect(editor).not.toBeNull();
 if(kind==='text')expect(editor.contentEditable).toBe('true');
 if(kind==='time')editor.value='00:00:04:00';else editor.innerText='old draft';
 State.notes=[{id:'note',time:5,text:'new workspace',done:false}];History.reset();Notes.renderNotes();
 const current=document.querySelector('.nt-'+kind);current.focus();key(editor,'Enter');
 expect(State.notes).toEqual([{id:'note',time:5,text:'new workspace',done:false}]);
 expect(document.activeElement).toBe(current);expect(History.stack).toHaveLength(1);
});

it.each(['time','text'])('Escape cancels a %s edit before a second Escape reaches the panel',kind=>{
 Notes.renderNotes();const field=document.querySelector('.nt-'+kind);field.focus();key(field,'F2');
 const panelEscape=vi.fn();field.closest('.note-item').parentElement.addEventListener('keydown',panelEscape,{once:true});
 const editor=kind==='time'?field.querySelector('input'):field;
 key(editor,'Escape');expect(panelEscape).not.toHaveBeenCalled();
 expect(document.activeElement).toBe(field);expect(State.notes[0].text).toBe('original');
 key(field,'Escape');expect(panelEscape).toHaveBeenCalledOnce();
 expect(History.stack).toHaveLength(1);
});

it('Shift+F10 keeps note multi-selection and enters the existing actionable menu, Escape restores focus',()=>{
 State.notes.push({id:'second',time:2,text:'second',done:false});History.reset();Notes.renderNotes();
 const rows=[...document.querySelectorAll('.note-item')];
 rows[0].dispatchEvent(new MouseEvent('click',{bubbles:true}));rows[1].dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));
 const field=rows[1].querySelector('.nt-text');field.focus();key(field,'F10',{shiftKey:true});
 expect(document.querySelector('#ctxmenu.show .lbl').textContent).toBe('已選 2 條備註');
 expect(document.activeElement.getAttribute('role')).toBe('menu');
 key(document.activeElement,'Escape');expect(document.activeElement).toBe(field);
 key(field,'F10',{shiftKey:true});
 const done=[...document.querySelectorAll('#ctxmenu .ci')].find(item=>item.textContent.includes('全部標記完成'));
 key(document.activeElement,'Enter');expect(State.notes.map(note=>note.done)).toEqual([false,false]);done.click();
 expect(State.notes.map(note=>note.done)).toEqual([true,true]);expect(History.stack).toHaveLength(2);
 History.undo();expect(State.notes.map(note=>note.done)).toEqual([false,false]);
});

it('composition Enter does not open or commit a note keyboard editor',()=>{
 Notes.renderNotes();const field=document.querySelector('.nt-text');field.focus();key(field,'Enter',{isComposing:true});
 expect(field.contentEditable).not.toBe('true');key(field,'F2');expect(field.contentEditable).toBe('true');
 field.innerText='輸入中';key(field,'Enter',{isComposing:true});
 expect(State.notes[0].text).toBe('original');expect(field.contentEditable).toBe('true');expect(History.stack).toHaveLength(1);
 key(field,'Escape');
});

it('explicit Add blocks duplicate same-category note at the same playhead, and keeps existing note when adding a different category reversibly',async()=>{
 const {Media}=await import('../src/media.js');const display=vi.spyOn(Media,'displayTime').mockReturnValue(1);
 try{
  const original=structuredClone(State.notes);
  Notes.addNote({toggle:false,category:'note'});
  expect(State.notes).toEqual(original);
  expect(History.stack).toHaveLength(1);

  Notes.addNote({toggle:false,category:'card'});
  expect(State.notes).toHaveLength(2);expect(State.notes[0]).toEqual(original[0]);
  expect(State.notes[1]).toMatchObject({time:1,text:'',done:false,category:'card'});expect(State.notes[1].id).not.toBe('note');
  expect(History.stack).toHaveLength(2);History.undo();expect(State.notes).toEqual(original);
 }finally{display.mockRestore();}
});
