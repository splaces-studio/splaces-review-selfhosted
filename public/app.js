import {tr, locale, apiMessage, languagePicker, onLanguageChange} from './i18n.js'
import {ico} from './icons.js'
import {createVoice} from './voice.js'
import {createDrawing} from './drawing.js'
import {upload} from './upload.js'
import {createComparison} from './compare.js'
import {createImages} from './images.js'
import {createPreview} from './preview.js'
import {createChanges} from './changes.js'
import {shareUrl,shareDialog} from './share.js'

const $=id=>document.getElementById(id)
const all=sel=>document.querySelectorAll(sel)
const esc=t=>String(t??'').replace(/[<>"'&]/g,c=>({'<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;','&':'&amp;'}[c]))
const uid=()=>crypto.randomUUID()
const memo=(key,val)=>{try { if(val!==undefined) localStorage.setItem('sp_'+key,val); return localStorage.getItem('sp_'+key)||'' }catch{return ''}}
const initial=new URLSearchParams(location.hash.slice(1))
const device=memo('device')||uid()
memo('device',device)
const video=$('video'),modal=$('modal'),msg=$('message')
let name=memo('name'),review=initial.has('r'),owner=false,project=null,movie=null,comments=[],currentId='',inFlight=false,posting=false
let selected=null,filter='all',order='time',reply=null,tool=null,color='#ff4949',start=null,end=null,draft=[],draftId=uid(),retryTimer,toastTimer,apiRev=0
let visibleMark=null
let access='team'
let outdated=false
const client=()=>access!=='team'
const viewOnly=()=>access==='view'
// Media elements cannot set request headers. Select the same signed session as this tab.
const scoped=path=>client()?path+'?access='+access:path
const choices=()=>[['pen','Pencil',tr('Pencil')],['arrow','ArrowUpRight',tr('Arrow')],['rect','Square',tr('Rectangle')],['ellipse','Circle',tr('Ellipse')]]
const tints=()=>[['#ff4949',tr('Red')],['#ffcf50',tr('Yellow')],['#58f3bc',tr('Mint')],['#6198ff',tr('Blue')],['#ffffff',tr('White')]]
const now=()=>Math.min(last(),Math.max(0,Math.floor(video.currentTime*(movie?.fps||25)+0.001)))
const last=()=>movie?Math.max(0,Math.round(movie.fps*movie.duration)-1):0
const pad=v=>String(v).padStart(2,'0')
function time(sec){const t=Math.floor(sec||0);return (t>=3600?pad(Math.floor(t/3600))+':':'')+pad(Math.floor(t/60)%60)+':'+pad(t%60)}
function tc(f,fps=movie?.fps||25){
 const whole=Math.floor(f/fps+.00001)
 return time(whole)+':'+pad(Math.max(0,f-Math.ceil(whole*fps-.00001)))
}
const clock=(a,b,fps)=>tc(a,fps)+(b!=null?' – '+tc(b,fps):'')
const base=()=> 'api/projects/'+project.id
const resource=(id,ext)=>scoped('media/'+project.id+'/'+id+'.'+ext)
const tones=['#cbaffb','#9cdbcc','#e8bd95','#a6cafe','#ecb5d3']
const initials=s=>s.split(/\s+/).slice(0,2).map(p=>Array.from(p)[0]).join('').toUpperCase()
const busy=()=>['requesting','stopping','recording'].includes(voice.state)
const hasDraft=()=>!!(msg.value.trim()||draft.length||images.count||voice.state!=='idle'||reply||end!==null)
const imagePaths=c=>(c.images||[]).map((_,i)=>scoped('image/'+project.id+'/'+c.id+'/'+i))
const compact=()=>matchMedia('(max-width:880px)').matches
function toast(message){
 $('toast').textContent=message;$('toast').hidden=false
 clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,3600)
}
function failure(e){toast(e?.message||tr('Check your connection and try again.'))}
const protect=fn=>async(...args)=>{try{await fn(...args)}catch(e){failure(e)}}
const on=(id,fn)=>$(id).onclick=protect(fn)
function icon(el,n,title,size=19){
 el.innerHTML=ico(n,size)
 if(title)el.title=title
 if(el.title)el.setAttribute('aria-label',el.title)
}
for(const el of all('[data-i]'))icon(el,el.dataset.i)
for(const el of all('.brand'))el.append($('logo').content.cloneNode(true))
function dialog(title,content){
 if(!modal.open)video.pause()
 modal.innerHTML=`<button type="button" class="close" id="close" title="${tr('Close')}">${ico('X')}</button><h2>${esc(title)}</h2>${content}`
 on('close',()=>modal.close())
 if(!modal.open)modal.showModal()
}
modal.addEventListener('click',e=>{
 if(e.target!==modal)return
 const b=modal.getBoundingClientRect()
 if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)modal.close()
})
function form(title,content,label,fn,id='yes'){
 dialog(title,`<form id="form">${content}<p role="alert" id="invalid" class="warn" hidden></p><footer><button type="button" class="light" id="cancel">${tr('Cancel')}</button><button class="primary" id="${id}">${label}</button></footer></form>`)
 on('cancel',()=>modal.close())
 const clearAlert=()=>{
   if(!$('invalid')||$('invalid').hidden)return
   $('invalid').hidden=true
   for(const input of modal.querySelectorAll('[aria-invalid]')){
    input.removeAttribute('aria-invalid');input.removeAttribute('aria-describedby')
   }
 }
 $('form').oninput=clearAlert
 $('form').onsubmit=async e=>{
   e.preventDefault(); const btn=$(id),err=$('invalid')
   if(btn.disabled)return
   btn.disabled=true;clearAlert()
   try{await fn();if(btn.isConnected)modal.close()}catch(ex){
    err.hidden=false;err.textContent=ex.message||tr('Unable to save')
    if(!ex.status&&ex.name==='Error'){
      const input=ex.field||modal.querySelector('input,textarea')
      if(input){input.setAttribute('aria-invalid','true');input.setAttribute('aria-describedby','invalid');input.focus()}
    }
   }finally{btn.disabled=false}
 }
 modal.querySelector('[autofocus]')?.focus()
}
function identify(after){
 form(tr('Your name'),`<p>${tr('Your name will appear next to your comments.')}</p><label>${tr('Name')}<input id="personName" autocomplete="name" required maxlength="64" value="${esc(name)}" autofocus></label>`,after?tr('Send'):tr('Save'),async()=>{
   let value=$('personName').value.trim()
   if(!value)throw Error(tr('Enter your name.'))
   name=value;memo('name',name);profile();if(after)await after()
 },'acceptName')
}
function profile(){
 const el=$('profile')
 el.innerHTML=name?esc(initials(name)):ico('UserRound',18)
 el.title=(name||tr('Your name'))+(owner?tr(' · Owner'):'')
 el.setAttribute('aria-label',el.title)
}
async function request(path,data,method){
 const headers={'X-Device':device}
 if(review)headers['X-Role']='review'
 if(review&&path!=='api/session')headers['X-Access']=access
 if(data)headers['Content-Type']='application/json'
 const res=await fetch(path,{headers,method:method||(data?'POST':'GET'),body:data?JSON.stringify(data):undefined,redirect:'error',cache:'no-store'})
 let body=await res.json().catch(()=>({}))
 if(!res.ok){const e=new Error(apiMessage(body.error)||tr('Server error. Please try again.')); e.status=res.status;throw e}
 return body
}
function gate(message){
 $('app').hidden=true;$('gate').hidden=false;$('gateTitle').textContent=tr('Private review')
 $('gateNote').textContent=message||tr('Open the review link from the project owner or paste it below.')
 $('enter').hidden=false
}
$('enter').onsubmit=e=>{
 e.preventDefault()
 try{
  const url=new URL($('access').value.trim())
  if(url.origin!==location.origin||url.pathname!==location.pathname||!/^#(r|a)=/.test(url.hash))throw Error()
  location.replace(url.href);location.reload()
 }catch{gate(tr('Paste the full SPLACES project link.'))}
}
async function init(){
 try{
  const token=initial.get('r')||initial.get('a')
  if(initial.has('a'))history.replaceState(null,'',location.pathname)
  const session=await request('api/session',token?{token}:null)
  owner=session.owner;review=!owner
  access=session.access||'team'
  document.body.classList.toggle('viewOnly',viewOnly())
  for(const el of all('aside,#note,#draw,#profile'))el.hidden=viewOnly()
  document.body.classList.toggle('owner',owner);profile()
  if(!owner&&!session.projectId)return gate()
  let id=session.projectId
  if(owner){
    const {projects}=await request('api/projects')
    id=projects.find(p=>p.id===(initial.get('p')||memo('ownerProject')))?.id||projects[0]?.id
  }
  $('gate').hidden=true;$('app').hidden=false
  if(!id){$('projectTitle').textContent=tr('Projects');$('share').hidden=true;$('upload').hidden=true;newProject();return}
  await openProject(id,initial.get('v'),Number(initial.get('f')),initial.get('c'),initial.get('compare'))
 } catch(e){gate(e.status===403?tr('This link does not grant access. Ask the owner for a new one.'):e.message)}
}
window.addEventListener('hashchange',()=>location.reload())
function mainVideos(){
 const titles=new Map()
 for(const v of project.videos)if(!titles.has(v.title))titles.set(v.title,v)
 return [...titles.values()].sort((a,b)=>a.title.localeCompare(b.title,locale(),{numeric:true}))
}
async function openProject(id,vid,f=0,cid=null,compareId=null){
 const data=await request('api/projects/'+id)
 ++apiRev;project=data.project;comments=data.comments
 if(owner)memo('ownerProject',id)
 $('projectTitle').textContent=project.title;$('project').disabled=!owner
 $('share').hidden=!owner&&!initial.has('r');$('upload').hidden=!owner
 const mark=comments.find(c=>c.id===cid)
 const remembered=project.videos.find(v=>v.id===memo('film'+id))
 const linked=client()?project.videos.find(v=>v.filmKey===initial.get('film')):project.videos.find(v=>v.id===vid)
 const v=project.videos.find(v=>v.id===mark?.videoId)||linked||mainVideos().find(v=>v.title===remembered?.title)||mainVideos()[0]
 switchVideo(v,mark?.frame??(client()&&!linked?0:f),client()?null:project.videos.find(p=>p.id===compareId)??null)
 if(mark)showComment(mark)
}
function reel(){
 const el=$('reel'),scroll=el.scrollLeft
 el.innerHTML=mainVideos().map(v=>{
    const current=v.title===movie?.title
    if(current)v=movie
    const n=comments.filter(c=>c.videoId===v.id&&!c.parentId&&!c.resolved).length
    const title=client()?v.title:v.title+' · '+v.version
    return `<button class="movie" title="${esc(title)}" data-id="${v.id}" ${current?'aria-current="true"':''}><span class="preview"><img loading="lazy" src="${resource(v.id,'jpg')}" alt=""><span class="duration">${time(Math.round(v.duration))}</span>${n?'<span class="badge">'+n+'</span>':''}</span><span class="movieName">${esc(v.title)}</span></button>`
 }).join('')
 el.querySelectorAll('img').forEach(im=>im.onerror=()=>im.hidden=true)
 el.scrollLeft=scroll
 el.onclick=e=>{
   const id=e.target.closest('button')?.dataset.id
   if(id&&id!==movie?.id)guard(()=>switchVideo(project.videos.find(v=>v.id===id)))
 }
}
function guard(fn){
 if(posting||busy())return toast(tr('Finish recording or sending your comment first.'))
 if(!hasDraft())return fn()
 form(tr('Discard draft?'),`<p>${tr('Your comment and attachments have not been sent.')}</p>`,tr('Delete'),()=>{reset();fn()})
}
function switchVideo(v,f=0,peer=null){
 outdated=false
 video.pause();stopAudio();reset();selected=null;movie=v;currentId=v?.id||''
 versionButtons(peer);showUndo();$('comments').scrollTop=0
 $('blank').hidden=!!v;$('composer').hidden=!v||viewOnly()
 document.title=project.title+' · SPLACES'
 if(!v){preview.clear();video.removeAttribute('src');video.removeAttribute('poster');video.load();render();return}
 memo('film'+project.id,v.id)
 $('title').textContent=v.title;$('title').title=v.title
 const hash=new URLSearchParams(location.hash.slice(1))
 if(client()&&hash.has('r')){
   if(hash.get('film')!==v.filmKey)hash.delete('f')
   if(!comments.some(c=>c.id===hash.get('c')&&c.videoId===v.id))hash.delete('c')
   hash.set('film',v.filmKey);hash.delete('v');hash.delete('compare')
   history.replaceState(null,'',location.pathname+'#'+hash)
 }else if(hash.has('r')&&hash.get('v')!==v.id&&!comments.some(c=>c.id===hash.get('c')&&c.videoId===v.id)){
   hash.set('v',v.id);hash.delete('f');hash.delete('c')
   history.replaceState(null,'',location.pathname+'#'+hash)
 }
 $('total').textContent=time(Math.round(v.duration));$('seek').max=last()
 video.removeAttribute('poster');$('retry').hidden=true
 video.onloadedmetadata=()=>{
   fit()
   if(f>0)seek(f)
   update()
 }
 // Keep thumbnails in the strip. Only decoded movie frames can be annotated.
 video.preload='auto';video.src=resource(v.id,'mp4');video.load()
 preview.set(resource(v.id,'mp4'),resource(v.id,'preview.mp4'),v.fps,last())
 reel();render();update()
 const el=$('reel').querySelector('[aria-current]')
 if(el)$('reel').scrollLeft=el.offsetLeft-$('reel').offsetLeft-($('reel').clientWidth-el.offsetWidth)/2
}
function fit(){
 let el=$('screen'),box=$('frame')
 const aspect=video.videoWidth?video.videoWidth/video.videoHeight:16/9
 const w=Math.min(el.clientWidth,el.clientHeight*aspect)
 box.style.width=w+'px';box.style.height=w/aspect+'px'
 drawing.resize()
}
const drawing=createDrawing($('canvas'),{
 onStart(){
  if(viewOnly()||posting||!movie||video.readyState<2||video.seeking)return false
  video.pause();lock()
  if(start!==now()){seek(start);toast(tr('This drawing is pinned to the first frame of the comment.'));return false}
  return true
 },
 onChange(){draft=drawing.strokes;showTools();compose();displayOverlay()}
})
const voice=createVoice(recordState,toast)
const images=createImages({
 enabled:()=>!!movie&&!viewOnly()&&!posting&&!$('app').hidden&&!document.querySelector('dialog[open]'),
 lock:()=>{exitFull();lock()}, changed:compose, pause:()=>video.pause(),toast
})
new ResizeObserver(fit).observe($('screen'))
const getComment=id=>comments.find(c=>c.id===id)
function displayOverlay(){
 if(!movie)return
 const mark=getComment(selected)
 const key=draft.length&&start===now()?'draft':mark&&mark.videoId===movie.id&&mark.frame===now()?mark.id:''
 if(key===visibleMark)return
 visibleMark=key
 drawing.load(key==='draft'?draft:key?mark.strokes:[])
}
function update(){
 if(!movie)return
 const f=now(),pct=f/Math.max(1,last())*100+'%'
 $('seek').value=f;$('now').textContent=tc(f)
 $('filled').style.width=pct;$('handle').style.left=pct
 $('seek').setAttribute('aria-valuetext',tc(f));displayOverlay();pin()
}
function seek(f,pause=true){
 if(!movie)return
 changes.close()
 if(pause)video.pause()
 f=Math.min(Math.max(0,Math.round(f)),last())
 if(tool&&start!==null&&start!==f)setTool(null)
 // Seek fractionally inside the chosen frame to avoid landing one sample early.
 video.currentTime=f?(f+.01)/movie.fps:0
 compare.align(true)
 update()
}
let anim=0
function tick(){
 if(!video.paused){compare.align();update();anim=requestAnimationFrame(tick)}
}
function stopAudio(){all('audio').forEach(a=>a.pause())}
function toggle(){
 if(!video.paused)return video.pause()
 if(busy())return toast(tr('Stop recording first.'))
 setTool(null);stopAudio()
 const c=getComment(selected)
 if(c?.endFrame!=null&&now()>=c.endFrame)seek(c.frame)
 video.play().catch(()=>toast(tr('Unable to play the video. Check your connection.')))
 compare.play()
}
video.onplay=()=>{icon($('play'),'Pause',tr('Pause · Space'));cancelAnimationFrame(anim);tick()}
video.onpause=()=>{icon($('play'),'Play',tr('Play · Space'));cancelAnimationFrame(anim);update()}
video.onseeked=video.ontimeupdate=update
video.onwaiting=video.onseeking=()=>{clearTimeout(retryTimer);retryTimer=setTimeout(()=>$('loading').hidden=false,350)}
video.onplaying=video.oncanplay=video.onloadeddata=()=>{clearTimeout(retryTimer);$('loading').hidden=true}
video.onerror=()=>{if(movie&&video.src){clearTimeout(retryTimer);$('loading').hidden=true;$('retry').hidden=false}}
on('retry',()=>{const f=now();$('retry').hidden=true;video.onloadedmetadata=()=>{fit();seek(f)};video.load()})
on('play',toggle);on('video',toggle)
on('prev',()=>seek(now()-1));on('next',()=>seek(now()+1))
on('volume',()=>compare.mute())
on('speed',()=>{const rates=[1,1.25,1.5,2,.5,.75];video.defaultPlaybackRate=video.playbackRate=rates[(rates.indexOf(video.playbackRate)+1)%rates.length];$('speed').textContent=video.playbackRate+'×'})
$('seek').oninput=e=>{selected=null;seek(+e.target.value)}
const preview=createPreview($('track'),$('peek'),tc)
const changes=createChanges({
 clock,attachments:appendAttachments,videoUrl:v=>resource(v.id,'mp4'),
 jump(frame){
   if(busy()||posting){toast(tr('Finish recording or sending your comment first.'));return false}
   if(!video.readyState){toast(tr('Wait for the video to load.'));return false}
   stopAudio();setTool(null);selected=null
   all('.comment.selected,.marker.chosen').forEach(el=>el.classList.remove('selected','chosen'))
   seek(frame)
   return true
 }
})
function exitFull(){
 if(document.fullscreenElement)document.exitFullscreen().catch(()=>{})
 $('theatre').classList.remove('full')
 icon($('fullscreen'),'Maximize',tr('Full screen · F'))
}
on('fullscreen',async()=>{
 let t=$('theatre')
 if(document.fullscreenElement||t.classList.contains('full'))return exitFull()
 try{await t.requestFullscreen()}catch{t.classList.add('full')}
 icon($('fullscreen'),'Minimize',tr('Exit full screen · F'))
})
document.onfullscreenchange=()=>{if(!document.fullscreenElement)exitFull()}
function readTC(v){
 let n=v.trim().replace(/[\s,.]/g,':').split(':')
 if(n.some(k=>!/^\d+$/.test(k))||n.length>4)throw Error(tr('Enter minutes, seconds and frames.'))
 let m=n.map(Number),fr=m.length>=3?m.pop():0,s=m.pop(),min=m.pop()||0,h=m.pop()||0
 let f=Math.ceil((3600*h+60*min+s)*movie.fps-.00001)+fr
 if(f>last()||fr>=Math.ceil(movie.fps)||n.length>=2&&s>59)throw Error(tr('This timecode is outside the video.'))
 return f
}
function timeDialog(range){
 video.pause();exitFull()
 form(range?tr('Comment range'):tr('Go to frame'),`<p>${tr('Enter minutes, seconds and frames at')} ${Number(movie.fps.toFixed(3))} ${tr('fps. You can also enter just minutes and seconds.')}</p><label>${range?tr('Start'):tr('Timecode')}<input id="from" required value="${tc(start??now())}" autofocus></label>${range?`<label>${tr('End')}<input id="until" required value="${tc(end??Math.min(last(),Math.max(now(),(start??now())+Math.round(3*movie.fps))))}"></label><button class="row" id="one" type="button">${tr('Start frame only')}</button>`:''}`,range?tr('Apply'):tr('Go'),()=>{
   let a=readTC($('from').value)
   if(range){
    let b
    try {b=readTC($('until').value);if(b<=a)throw Error(tr('The end must be after the start.'))}
    catch(e){e.field=$('until');throw e}
    start=a;end=b;lock()
   }
   seek(a);compose()
 })
 if(range)on('one',()=>{start=readTC($('from').value);end=null;seek(start);compose();modal.close()})
}
on('time',()=>timeDialog(false));on('range',()=>timeDialog(true))
on('pin',()=>seek(start??now()))


// The draft owns a frame as soon as the first piece of feedback is added.
// Scrubbing while composing never moves an existing drawing to a different shot.
function lock(){
 video.pause()
 if(start===null)start=now()
 if(selected){selected=null;displayOverlay();all('.comment.selected').forEach(el=>el.classList.remove('selected'))}
}
function setTool(t){
 if(t&&viewOnly())return
 if(t){
   video.pause()
   if(start!==null&&start!==now())seek(start)
   selected=null;displayOverlay()
 }
 tool=t;drawing.configure({tool,color,width:.0045});showTools()
}
function showTools(){
 const bar=$('tools');bar.hidden=!tool
 for(let k of ['draw','pencil'])$(k).classList.toggle('active',!!tool)
 if(!tool)return
 bar.innerHTML=choices().map(([val,n,title])=>`<button data-tool="${val}" title="${title}" class="${tool===val?'active':''}">${ico(n,18)}</button>`).join('')+'<b class="divider"></b>'+tints().map(([v,n])=>`<button class="color ${v===color?'on':''}" data-color="${v}" style="--color:${v}" title="${n}"></button>`).join('')+`<b class="divider"></b><button id="undo" title="${tr('Undo stroke')}" ${draft.length?'':'disabled'}>${ico('Undo2',17)}</button><button id="finish" title="${tr('Finish drawing')}" class="purple">${ico('Check')}</button>`
 bar.querySelectorAll('[data-tool]').forEach(b=>b.onclick=()=>setTool(b.dataset.tool))
 bar.querySelectorAll('[data-color]').forEach(b=>b.onclick=()=>{color=b.dataset.color;setTool(tool)})
 on('undo',()=>drawing.undo())
 on('finish',()=>{setTool(null);exitFull();if(compact())$('composer').scrollIntoView({block:'nearest'})})
}
on('draw',()=>setTool(tool?null:'pen'));on('pencil',()=>{if(compact())$('screen').scrollIntoView({block:'nearest'});$('draw').click()})
on('note',()=>{video.pause();exitFull();msg.focus()})
function pin(){
 if(!movie)return
 const f=start??now(),el=$('pin'),b=end!=null
 el.textContent=b?time(f/movie.fps)+' – '+time(end/movie.fps):tc(f)
 el.title=tr('Frame ')+f+(b?' – '+end:'')
 $('range').classList.toggle('active',b)
 const mark=getComment(selected)
 const span=b?[f,end]:mark?.endFrame!=null?[mark.frame,mark.endFrame]:null
 $('span').hidden=!span
 if(span){$('span').style.left=span[0]/last()*100+'%';$('span').style.width=(span[1]-span[0])/last()*100+'%'}
}
function compose(){
 if(!hasDraft())start=null
 pin()
 $('discard').hidden=!hasDraft()
 $('send').disabled=viewOnly()||outdated||!movie||posting||busy()||images.busy||!(voice.state==='ready'||draft.length||images.count||msg.value.trim())
 $('attach').disabled=posting||images.full
 for(const b of all('.removeImage'))b.disabled=posting
 $('strokeN').hidden=!draft.length;$('strokeN').textContent=draft.length
 msg.disabled=posting
 for(const id of ['range','pencil','discard','discardAudio','mic','draw'])$(id).disabled=posting
 $('mic').hidden=voice.state==='ready'
 $('replying').hidden=!reply
 if(reply){
  const audience=reply.clientVisible&&!client()
    ? (versionsOf()[0]?.id===movie.id?tr('The client will see this reply · '):tr('Reply on an older version · '))
    : tr('Reply to ')
  $('replying').innerHTML=ico('Reply',15)+`<span class="ellipsis">${audience}${esc(reply.author)}</span><span class="grow"></span><button id="cancelReply" title="${tr('Cancel reply')}">${ico('X',15)}</button>`
  on('cancelReply',()=>{reply=null;compose()})
 }
}
function reset(){
 reply=null;msg.value='';msg.style.height='';start=end=null;draft=[];draftId=uid()
 setTool(null);visibleMark=null;drawing.load([]);images.clear();voice.clear();compose()
}
msg.onfocus=()=>video.pause()
msg.oninput=()=>{
 if(msg.value.trim())lock()
 compose()
 msg.style.height='';if(msg.scrollHeight>msg.clientHeight)msg.style.height=msg.scrollHeight+'px'
}
on('discard',()=>guard(()=>{}))
on('discardAudio',()=>{voice.clear();compose()})
on('mic',async()=>{
 if(busy())return voice.stop()
 stopAudio();lock();await voice.start();compose()
})
function bars(levels){
 return levels.map(v=>`<b style="height:${Math.max(3,Math.min(30,Math.round(v*31)))}px"></b>`).join('')
}
function audioNode(src,duration,wave=null){
 const row=document.createElement('div')
 row.className='playback'
 row.innerHTML=`<audio preload="none"></audio><button class="primary" title="${tr('Play voice note')}">${ico('Play',15)}</button><div class="wave"></div><span class="voiceTime">${time(Math.ceil(duration))}</span>`
 const a=row.firstChild,b=row.querySelector('button'),w=row.querySelector('.wave'),clock=row.lastChild
 a.src=src
 function plot(samples){
  const n=44,stride=Math.max(1,Math.floor(samples.length/n))
  const levels=Array.from({length:n},(_,i)=>{
   let val=0
   for(let j=i*stride;j<(i+1)*stride;j++)val=Math.max(val,Math.abs(samples[j]||0))
   return val
  })
  let peak=Math.max(...levels,.001)
  w.innerHTML=bars(levels.map(v=>v/peak*.87))
 }
 if(wave?.length)plot(wave);else {
  plot([])
  const ctx=globalThis.AudioContext||globalThis.webkitAudioContext
  async function decode(){
   if(!row.isConnected||!ctx)return
   let c
   try{
    const buffer=await fetch(src).then(r=>r.arrayBuffer())
    if(!row.isConnected)return
    c=new ctx();plot((await c.decodeAudioData(buffer)).getChannelData(0))
   }catch{}finally{c?.close().catch(()=>{})}
  }
  const obs=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){obs.disconnect();decode()}})
  obs.observe(row)
 }
 b.onclick=protect(()=>{if(!a.paused)return a.pause();video.pause();stopAudio();return a.play()})
 a.onplay=()=>{video.pause();icon(b,'Pause',tr('Pause'),15)}
 a.onpause=()=>icon(b,'Play',tr('Play voice note'),15)
 a.onerror=()=>toast(tr('This browser cannot play the voice note.'))
 a.ontimeupdate=()=>{
   clock.textContent=time(Math.ceil(Math.max(0,duration-a.currentTime)))
   Array.from(w.children).forEach((el,k)=>el.classList.toggle('played',k/44<a.currentTime/duration))
 }
 a.onended=()=>{clock.textContent=time(Math.ceil(duration));for(const bar of w.children)bar.classList.remove('played')}
 w.onclick=e=>{if(a.readyState>0)a.currentTime=Math.max(0,Math.min(1,(e.clientX-w.getBoundingClientRect().left)/w.offsetWidth))*duration;else b.click()}
 return row
}
function recordState(){
 const state=voice.state
 $('record').hidden=state==='idle'
 $('mic').classList.toggle('busy',busy())
 icon($('mic'),busy()?'Square':'Mic',busy()?tr('Stop recording'):tr('Record a voice note'))
 const signal=$('signal')
 $('seconds').hidden=state!=='recording'
 if(state==='recording'){
  $('seconds').textContent=time(voice.seconds)
  signal.innerHTML='<div class="wave">'+bars(voice.levels.slice(-45))+'</div>'
 }else if(state==='ready')signal.replaceChildren(audioNode(voice.url,voice.seconds,voice.levels))
 else signal.textContent=state==='requesting'?tr('Waiting for microphone access…'):state==='stopping'?tr('Saving audio…'):''
 compose()
}
async function send(){
 if(viewOnly()||posting||busy()||$('send').disabled)return
 if(!name)return identify(send)
 lock();posting=true;setTool(null);compose()
 try{
  const sound=await voice.payload()
  if(images.bytes+(sound?.data.length||0)*.75>10*1024*1024)throw Error(tr('Images and audio exceed 10 MB in total. Send them separately.'))
  const c=await request(base()+'/comments',{id:draftId,author:name,text:msg.value.trim(),videoId:movie.id,parentId:reply?.id||null,clientReply:!!reply?.clientVisible,frame:start,endFrame:end,strokes:draft,voice:sound,images:await images.payload()})
  ++apiRev
  if(!getComment(c.id))comments.push(c)
  filter='all';reset();reel();showComment(c)
 }finally{posting=false;compose()}
}
on('send',send)
function showComment(c){
 if(!c)return
 if(hasDraft()&&!posting)return guard(()=>showComment(c))
 setTool(null)
 if(movie?.id!==c.videoId)switchVideo(project.videos.find(v=>v.id===c.videoId),c.frame)
 selected=c.id;seek(c.frame);visibleMark=null;displayOverlay();render()
 revealSelected()
 if(compact())$('screen').scrollIntoView({block:'nearest'})
}
function revealSelected(){
 if(!selected)return
 const row=$('c'+selected)
 if(row){
  const container=$('comments')
  const box=row.getBoundingClientRect(),outer=container.getBoundingClientRect()
  if(box.bottom>outer.bottom||box.top<outer.top)container.scrollTop+=box.top-outer.top-14
 }
}
// Keep the selected thread in sight when the layout switches to a phone or tablet.
matchMedia('(max-width:880px)').addEventListener('change',()=>requestAnimationFrame(revealSelected))
function byline(c){
 const date=new Date(c.created)
 return (date.toDateString()===new Date().toDateString()?tr('Today'):date.toLocaleDateString(locale(),{day:'numeric',month:'short'}))+tr(' at ')+date.toLocaleTimeString(locale(),{hour:'2-digit',minute:'2-digit'})
}
const versionsOf=()=>movie?project.videos.filter(v=>v.title===movie.title):[]
const compare=createComparison({video,icon,resource,toggle,change(left,right){
 if(!right||!movie)return
 if(right.id!==movie.id)return chooseVersion(right.id,left)
 video.pause();versionButtons(left)
}})
function versionButtons(peer=compare.left){
 const box=$('versions'),vs=client()?[]:versionsOf()
 compare.configure(movie,vs,peer)
 const hash=new URLSearchParams(location.hash.slice(1))
 if(hash.has('r')&&hash.get('compare')!==(compare.left?.id??null)){
   if(compare.left)hash.set('compare',compare.left.id)
   else hash.delete('compare')
   history.replaceState(null,'',location.pathname+'#'+hash)
 }
 box.hidden=!vs.length||!!compare.left;$('newVersion').hidden=!vs.length||!owner
 if(!vs.length){box.replaceChildren();return}
 const pair=vs.length<=2?vs:vs[0].id===movie.id?vs.slice(0,2):[vs[0],movie]
 box.innerHTML=(vs.length>2?`<button id="older" title="${tr('All versions')}" aria-label="${tr('All versions')}">${ico('MoreHorizontal',16)}</button>`:'')+
   [...pair].reverse().map(v=>`<button id="ver_${v.id}" data-version="${v.id}" title="${esc(v.version)} · ${byline(v)}" aria-pressed="${movie.id===v.id}"><span>${esc(v.version)}</span></button>`).join('')
 if(vs.length>2)on('older',()=>{
   dialog(tr('Video versions'),vs.map(v=>`<button class="row" data-version="${v.id}">${esc(v.version)} · ${byline(v)}<span class="grow"></span>${v.id===movie.id?ico('Check'):''}</button>`).join(''))
   for(const b of modal.querySelectorAll('[data-version]'))b.onclick=()=>{modal.close();chooseVersion(b.dataset.version)}
 })
}
$('versions').addEventListener('click',e=>{
 const id=e.target.closest('[data-version]')?.dataset.version
 if(id)chooseVersion(id)
})
function chooseVersion(id,peer=null){
 const target=versionsOf().find(v=>v.id===id)
 if(!target||target.id===movie.id)return
 guard(()=>switchVideo(target,Math.round(now()*target.fps/movie.fps),peer))
}
let copiedIds=new Set()
function copyControls(){
 const vs=versionsOf(),bar=$('copyBar')
 bar.hidden=!owner||vs.length<2
 if(bar.hidden)return
 const target=vs[0],latest=movie.id===target.id
 copiedIds=new Set(comments.filter(c=>c.videoId===target.id&&c.copiedFrom).map(c=>c.copiedFrom))
 const source=latest?(vs.slice(1).find(v=>comments.some(c=>c.videoId===v.id&&!c.parentId))||vs[1]):movie
 bar.querySelector('span').textContent=tr('Copy comments ')+(latest?tr('from ')+source.version+(vs.length>2?'…':''):tr('to ')+target.version)
 $('copyThreads').onclick=()=>selectThreads(vs,source,target)
}
async function transferThreads(source,target,ids){
 if(!owner||!ids.length)return
 const pid=project.id
 const result=await request(base()+'/videos/'+target.id+'/copy-comments',{sourceId:source.id,ids})
 if(project.id!==pid)return
 ++apiRev
 const seen=new Set(comments.map(c=>c.id))
 for(const c of result.comments)if(!seen.has(c.id))comments.push(c)
 if(movie?.id===target.id)filter='all'
 render();reel()
 toast(result.copied?tr('Copied to ')+target.version+' · '+result.copied:tr('These comments already exist in ')+target.version)
}
function selectThreads(vs,source,target){
 const options=vs.slice(1).map(v=>`<option value="${v.id}" ${source.id===v.id?'selected':''}>${esc(v.version)}</option>`).join('')
 form(tr('Copy to ')+target.version,`
   <label ${vs.length===2?'hidden':''}>${tr('Source version')}<select id="copySource">${options}</select></label>
   <p id="copyHint"></p>
   <div class="selectTools"><button type="button" id="selectAll">${tr('All')}</button><button type="button" id="selectOpen">${tr('Unresolved')}</button><button type="button" id="selectNone">${tr('Clear selection')}</button></div>
   <div id="copyList"></div>`,tr('Copy'),async()=>{
   const ids=[...all('#copyList input:checked')].map(b=>b.value)
   if(ids.length>500)throw Error(tr('Select up to 500 threads at a time.'))
   await transferThreads(source,target,ids)
 },'confirmCopy')
 function amount(){
  const n=all('#copyList input:checked').length
  $('confirmCopy').disabled=!n
  $('confirmCopy').textContent=n?tr('Copy · ')+n:tr('Copy')
 }
 function refresh(){
  source=vs.find(v=>v.id===$('copySource').value)
  $('copyHint').textContent=tr('Select threads from ')+source.version+tr('. Replies, drawings, images and audio keep their timecodes. Originals stay in place.')
  const roots=comments.filter(c=>c.videoId===source.id&&!c.parentId).sort((a,b)=>a.frame-b.frame)
  const replies=new Map()
  for(const c of comments)if(c.parentId)replies.set(c.parentId,(replies.get(c.parentId)||0)+1)
  $('copyList').innerHTML=roots.map(c=>{
    const done=copiedIds.has(c.id)
    const details=[c.author,c.resolved?tr('Resolved'):'',c.strokes.length?tr('Drawing'):'',c.images?.length?tr('Images · ')+c.images.length:'',c.voice?tr('Audio'):'',replies.has(c.id)?tr('Replies · ')+replies.get(c.id):''].filter(Boolean).join(' · ')
    return `<label class="copyItem"><input type="checkbox" value="${c.id}" data-open="${!c.resolved}" ${done?'disabled':''}>
     <span><b>${clock(c.frame,c.endFrame,source.fps)}</b> ${esc(details)}
     ${c.text?`<span>${esc(c.text)}</span>`:''}${done?`<em>${tr('Already copied')}</em>`:''}</span></label>`
  }).join('')||`<p>${tr('This version has no comments yet.')}</p>`
  amount()
 }
 for(const id of ['selectAll','selectOpen','selectNone'])on(id,()=>{
  for(const b of all('#copyList input:enabled'))b.checked=id==='selectAll'||id==='selectOpen'&&b.dataset.open==='true'
  amount()
 })
 $('copySource').onchange=refresh
 $('copyList').onchange=amount
 refresh()
}

let deleting=0
const undoStack=[]
function showUndo(){
 const item=undoStack.slice().reverse().find(x=>x.videoId===movie?.id&&x.expires>Date.now())
 $('undoBar').hidden=!item
 if(!item)return
 $('undoBar').querySelector('span').textContent=tr('Deleted · ')+tc(item.frame)
 $('undoDelete').disabled=!!item.pending
 on('undoDelete',async()=>{
  item.pending=true;showUndo()
  try{
   const restored=await request(item.path+'/restore',{undo:item.token})
   if(project.id!==item.project)return
   ++apiRev
   if(!getComment(restored.id))comments.push(restored)
   for(const child of comments)if(!child.parentId&&item.children.get(child.id)===child.created)child.parentId=restored.id
   item.expires=0
   render();reel();sync()
  }finally{item.pending=false;showUndo()}
 })
}
async function removeNote(c){
 if(posting||!getComment(c.id))return
 const item={project:project.id,videoId:c.videoId,frame:c.frame,path:base()+'/comments/'+c.id,
  children:new Map(comments.filter(x=>x.parentId===c.id).map(x=>[x.id,x.created]))}
 deleting++;++apiRev
 comments=comments.filter(x=>x.id!==c.id)
 for(const x of comments)if(x.parentId===c.id)x.parentId=null
 if(selected===c.id){selected=null;displayOverlay();pin()}
 if(reply?.id===c.id){reply=null;compose()}
 render();reel()
 try{
  const result=await request(item.path,null,'DELETE')
  if(!result.undo)return
  item.token=result.undo;item.expires=Date.now()+9000
  undoStack.push(item);showUndo()
  setTimeout(()=>{undoStack.splice(undoStack.indexOf(item),1);showUndo()},9000)
 }catch(e){
  if(project.id===item.project&&e.status!==404){
   if(!getComment(c.id))comments.push(c)
   for(const x of comments)if(item.children.get(x.id)===x.created)x.parentId=c.id
   render();reel()
  }
  throw e
 }finally{deleting--;++apiRev}
}
function appendAttachments(el,c){
 if(c.images?.length)el.append(images.gallery(imagePaths(c)))
 if(c.voice)el.append(audioNode(scoped('voice/'+project.id+'/'+c.id),c.voice.duration))
}
function commentNode(c){
 const el=document.createElement('div')
 el.id='c'+c.id;el.className='comment'+(selected===c.id?' selected':'')
 el.dataset.id=c.id
 const tone=tones[[...c.author].reduce((s,l)=>s+l.codePointAt(0),0)%tones.length]
 const btn=(action,n,title,txt='')=>`<button data-action="${action}" title="${esc(title)}" aria-label="${esc(title)}">${ico(n,action==='resolve'?18:16)}${esc(txt)}</button>`
 const pencil=c.strokes.length?ico('PenLine',14):''
 el.innerHTML=`<span class="avatar" style="background:${tone}">${esc(initials(c.author))}</span>
 <div class="by"><strong title="${esc(c.author)}">${esc(c.author)}</strong><span class="grow"></span>
 ${!c.parentId&&owner?btn('resolve',c.resolved?'CheckCheck':'CircleCheck',c.resolved?tr('Reopen'):tr('Mark as resolved')):''}${c.resolved?'<span class="resolved">✓</span>':''}
 ${owner||c.mine?btn('delete','Trash2',tr('Delete comment')):''}
 ${(owner||c.mine||initial.has('r'))?btn('more','MoreHorizontal',tr('Actions')):''}</div>
 <button class="stamp" title="${tr('Go to frame')} ${c.frame}">${clock(c.frame,c.endFrame)}${pencil}</button><time>${byline(c)}</time>
 ${c.text?'<p>'+esc(c.text)+'</p>':''}`
 appendAttachments(el,c)
 if(!c.parentId){
  const latest=versionsOf()[0]
  let forward=''
  if(owner&&latest&&movie.id!==latest.id){
    const label=tr('to ')+latest.version
    forward=copiedIds.has(c.id)?`<span class="carried">${ico('Check',14)} ${tr('Already in')} ${esc(latest.version)}</span>`:
      btn('forward','Copy',tr('Copy thread ')+label,tr('Copy ')+label)
  }
  const label=c.clientVisible&&!client()&&movie.id===latest?.id?tr('Reply to client'):tr('Reply')
  if(c.clientVisible&&!client())el.querySelector('time').insertAdjacentHTML('afterend',`<span class="clientNote">${tr('Client')}</span>`)
  el.insertAdjacentHTML('beforeend','<div class="actions">'+btn('reply','Reply',label,label)+forward+'</div>')
 }
 el.onclick=protect(async e=>{
  if(e.target.closest('.playback,.imageGrid'))return
  const action=e.target.closest('button')?.dataset.action
  if(!action)return showComment(c)
  if(action==='reply')return guard(()=>{showComment(c);reply=c;lock();compose();msg.focus()})
  if(action==='resolve')return change(c,{resolved:!c.resolved})
  if(action==='delete')return removeNote(c)
  if(action==='forward'){
    const button=e.target.closest('button');button.disabled=true
    try{await transferThreads(movie,versionsOf()[0],[c.id])}finally{button.disabled=false}
    return
  }
  if(action==='more'){
   const edit=c.mine||owner
   const canShareNote=owner&&c.clientVisible&&versionsOf()[0]?.id===movie.id
   const canLink=owner||initial.has('r')
   dialog(tr('Comment'),`${canLink?`<button class="row" id="deepLink">${ico('Link')} ${client()?tr('Copy link to frame'):tr('Copy team link')}</button>`:''}
     ${canShareNote?`<button class="row" id="clientLink">${ico('Link')} ${tr('Copy client link')}</button>`:''}
     ${edit?`<button class="row" id="edit">${ico('PenLine')} ${tr('Edit text')}</button>`:''}`)
   if(canLink)on('deepLink',()=>copy(link(c)))
   if(canShareNote)on('clientLink',()=>copy(link(c,'client')))
   if(edit){
    on('edit',()=>form(tr('Edit text'),`<textarea id="newText" rows="5" maxlength="12000" autofocus>${esc(c.text)}</textarea>`,tr('Save'),()=>change(c,{text:$('newText').value.trim()})))
   }
  }
 })
 return el
}
async function change(c,data){
 const result=await request(base()+'/comments/'+c.id,data,'PATCH')
 ++apiRev
 const active=getComment(c.id)
 if(active)Object.assign(active,result)
 render();reel()
}
function render(){
 copyControls()
 changes.update(client()?null:movie,versionsOf(),comments,project?.changes?.[movie?.id])
 const list=$('comments'),old=list.scrollTop,markers=$('markers')
 list.replaceChildren();markers.replaceChildren()
 const rows=comments.filter(c=>c.videoId===movie?.id),roots=rows.filter(c=>!c.parentId)
 const threads=roots.filter(c=>filter==='all'||(filter==='done'?c.resolved:!c.resolved))
 $('filter').classList.toggle('active',filter!=='all'||order!=='time')
 $('count').textContent=threads.length||''
 if(!threads.length){
  list.innerHTML=`<div class="empty">${ico('MessagesSquare',32)}<strong>${filter==='all'?tr('No comments yet'):tr('No matching comments')}</strong>${filter==='all'?(movie?tr('Pause on a frame and add a comment, drawing, screenshot or voice note.'):tr('Video feedback will appear here.')):tr('Try a different filter.')}</div>`
  return
 }
 const children=new Map()
 for(const c of rows)if(c.parentId){if(!children.has(c.parentId))children.set(c.parentId,[]);children.get(c.parentId).push(c)}
 for(const c of threads.sort((a,b)=>order==='time'?a.frame-b.frame:b.created.localeCompare(a.created))){
  const item=document.createElement('article')
  item.className='thread'+(c.resolved?' done':'')
  item.append(commentNode(c))
  for(let child of children.get(c.id)||[])item.append(commentNode(child))
  list.append(item)
  const marker=document.createElement('button')
  marker.className='marker'+(c.resolved?' done':'')+(selected===c.id?' chosen':'')
  marker.title=tc(c.frame)+' · '+c.author+' · '+(c.text||tr('Attachment')).slice(0,90)
  marker.style.left=c.frame/Math.max(1,last())*100+'%'
  if(c.endFrame!==null)marker.style.setProperty('--len',(c.endFrame-c.frame)/Math.max(1,last())*$('track').offsetWidth+'px')
  marker.onclick=()=>showComment(c);markers.append(marker)
 }
 list.scrollTop=old
}
on('filter',()=>{
 const groups=[['all',tr('All')],['open',tr('Unresolved')],['done',tr('Resolved')],['time',tr('By timecode')],['latest',tr('Newest first')]]
 dialog(tr('Comments'),groups.map(([k,label],i)=>(i===3?'<hr>':'')+`<button class="row" id="opt_${k}">${label}<span class="grow"></span>${[order,filter].includes(k)?ico('Check'):''}</button>`).join(''))
 groups.forEach(([k],i)=>on('opt_'+k,()=>{if(i>2)order=k;else filter=k;render();modal.close()}))
})


function link(note=null,mode=access,frame=null){
 return shareUrl({project,owner,token:initial.get('r'),movie,reference:compare.left,mode,note,frame})
}
async function copy(value){
 try{await navigator.clipboard.writeText(value);modal.close();toast(tr('Link copied'))}
 catch{dialog(tr('Copy this link'),`<input readonly id="manual" value="${esc(value)}">`);$('manual').select()}
}
function share(){
 shareDialog({owner,access,project,movie,reference:compare.left,now,tc,link,
  memo,dialog,form,esc,ico,on,copy,rotate:async scope=>{
    project=await request(base()+'/rotate',{scope});++apiRev;share()
  }})
}
function newProject(){
 form(tr('New project'),`<label>${tr('Project name')}<input id="newName" autofocus required maxlength="200" placeholder="${tr('For example, Summer campaign')}"></label>`,tr('Create'),async()=>{
  const p=await request('api/projects',{title:$('newName').value.trim()});await openProject(p.id)
 })
 const picker=document.createElement('div')
 picker.className='locale'
 modal.querySelector('h2').after(picker)
 languagePicker(picker)
}
on('project',async()=>{
 const {projects}=await request('api/projects')
 dialog(tr('Projects'),projects.map(p=>`<button class="row" id="pr_${p.id}">${ico('Folder')} ${esc(p.title)} <span class="grow"></span>${project?.id===p.id?ico('Check'):''}</button>`).join('')+`<footer><button class="primary" id="new">${tr('New project')}</button></footer>`)
 projects.forEach(p=>on('pr_'+p.id,()=>{modal.close();guard(protect(()=>openProject(p.id)))}))
 on('new',()=>{modal.close();guard(newProject)})
})
function addVideo(versionOnly=false){
 guard(()=>{
   video.pause()
   upload({project,current:versionsOf()[0],versionOnly,onDone:async v=>{await openProject(project.id,v.id)},toast})
 })
}
on('upload',()=>addVideo());on('firstUpload',()=>addVideo());on('newVersion',()=>addVideo(true))
on('share',share);on('profile',()=>identify())
on('export',()=>{
 const data={title:project.title,videos:project.videos.map(v=>({...v,comments:comments.filter(c=>c.videoId===v.id).map(c=>({...c,tc:clock(c.frame,c.endFrame,v.fps),voicePath:c.voice?'voice/'+project.id+'/'+c.id:null,imagePaths:imagePaths(c)}))}))}
 const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'})
 const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=project.title.replace(/[^\p{L}\p{N}_ -]/gu,'_')+tr(' — feedback.json');a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500)
 toast(tr('Saved the list and drawings. Open the links in the project for images and audio.'))
})
on('keys',()=>dialog(tr('Shortcuts'),[
 [tr('Paste image'),'⌘ / Ctrl + V'],
 [tr('Play or pause'),tr('Space')],[tr('One frame'),'←   →'],[tr('One second'),'Shift + ←   →'],[tr('Draw'),'D'],[tr('Undo stroke'),'⌘ / Ctrl + Z'],[tr('Comment'),'C'],[tr('Send'),'⌘ / Ctrl + Enter'],[tr('Sound'),'M'],[tr('Full screen'),'F']
].filter(([,key])=>!viewOnly()||[tr('Space'),'←   →','Shift + ←   →','M','F'].includes(key))
 .map(([key,val])=>`<div class="line"><span>${key}</span><kbd>${val}</kbd></div>`).join('')))
document.addEventListener('keydown',e=>{
 if(!movie||document.querySelector('dialog[open]')||e.isComposing)return
 if(e.code==='Escape'&&!$('changeCard').hidden){changes.close();e.preventDefault();return}
 if(e.code==='Space'&&e.target.closest('#changeControls,#changeLane,#changeCard'))return
 if(e.target.matches('input,textarea,select')){
   if(e.target===msg&&e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();$('send').click()}
   if(e.target!==$('seek')||!['ArrowRight','ArrowLeft',' '].includes(e.key))return
 }
 if(e.ctrlKey||e.metaKey){
   if(e.code==='KeyZ'&&draft.length){e.preventDefault();drawing.undo()}
   return
 }
 const keys={Space:'play',KeyD:'draw',KeyC:'note',KeyF:'fullscreen',KeyM:'volume'}
 if(viewOnly()&&['KeyD','KeyC'].includes(e.code))return
 if(keys[e.code]){e.preventDefault();if(!e.repeat)$(keys[e.code]).click()}
 if(e.code==='Escape'){
  if(tool)setTool(null)
  else if(document.fullscreenElement||$('theatre').classList.contains('full'))exitFull()
  else if(compare.left)$('compare').click()
 }
 if(['ArrowRight','ArrowLeft'].includes(e.code)){
  e.preventDefault();seek(now()+(e.code==='ArrowRight'?1:-1)*(e.shiftKey?Math.round(movie.fps):1))
 }
})
window.addEventListener('beforeunload',e=>{if(hasDraft()){e.preventDefault();e.returnValue=''}})
async function sync(){
 if(!project||inFlight||posting||deleting||document.hidden||$('app').hidden)return
 const rev=apiRev;inFlight=true
 try{
  const fresh=await request(base())
  if(rev!==apiRev||posting||deleting)return
  $('offline').hidden=true
  if(owner&&(project.token!==fresh.project.token||JSON.stringify(project.clientTokens)!==JSON.stringify(fresh.project.clientTokens))){
    project.token=fresh.project.token;project.clientTokens=fresh.project.clientTokens
    if(modal.open&&$('shareUrl'))share()
  }
  if(client()&&movie&&!fresh.project.videos.some(v=>v.id===movie.id)){
    const latest=fresh.project.videos.find(v=>v.filmKey===movie.filmKey)
    if(!latest)return
    const loadLatest=()=>{
      ++apiRev;project=fresh.project;comments=fresh.comments
      $('offline').hidden=true;$('viewer').close();modal.close()
      switchVideo(latest,Math.round(now()*latest.fps/movie.fps))
      toast(tr('Opened the new version'))
    }
    if(!hasDraft())return loadLatest()
    // Never submit an old drawing or draft reply against a replacement cut.
    outdated=true;video.pause();compose()
    $('offline').hidden=false
    $('offline').innerHTML=`${tr('A new version is available. Your draft belongs to the previous one.')} <button class="light" id="latestCut">${tr('Open new version')}</button>`
    on('latestCut',()=>guard(loadLatest))
    return
  }
  if(tool||[...all('audio')].some(a=>!a.paused))return
  const videosChanged=JSON.stringify(fresh.project.videos)!==JSON.stringify(project.videos)
  if(videosChanged||JSON.stringify(fresh.project.changes)!==JSON.stringify(project.changes)||JSON.stringify(fresh.comments)!==JSON.stringify(comments)){
    project=fresh.project;comments=fresh.comments
    if(!movie&&project.videos.length)switchVideo(mainVideos()[0])
    else {
      if(videosChanged)versionButtons()
      if(selected&&!getComment(selected))selected=null
      if(reply&&!getComment(reply.id)){reply=null;compose()}
      reel();render();visibleMark=null;displayOverlay();pin()
    }
  }
 }catch(e){
  if(e.status===403){video.pause();preview.clear();compare.configure(null,[],null);stopAudio();video.removeAttribute('src');video.load();voice.clear();images.clear();$('viewer').close();modal.close();gate(tr('This link has expired. Ask the owner for a new one.'))}
  else{$('offline').hidden=false;$('offline').textContent=tr('Connection lost. Reconnecting…')}
 }finally{inFlight=false}
}
onLanguageChange(()=>{
 if(!$('gate').hidden && !$('enter').hidden){
   gate(apiMessage($('gateNote').textContent))
   return
 }
 if(!$('app').hidden){
   profile()
   if(!project)$('projectTitle').textContent=tr('Projects')
 }
 if(modal.open && $('newName')){
   const field=$('newName')
   field.placeholder=tr('For example, Summer campaign')
   modal.querySelector('h2').textContent=tr('New project')
   field.parentNode.firstChild.data=tr('Project name')
   $('yes').textContent=tr('Create')
   $('cancel').textContent=tr('Cancel')
   $('close').title=tr('Close')
   $('invalid').textContent=apiMessage($('invalid').textContent)
 }
 if(!project)return
 $('toast').hidden=true
 if(!$('offline').hidden){
   if(outdated && $('latestCut')){
     $('offline').firstChild.data=tr('A new version is available. Your draft belongs to the previous one. ')
     $('latestCut').textContent=tr('Open new version')
   }else $('offline').textContent=tr('Connection lost. Reconnecting…')
 }
 // Keep both playing videos, the current frame and all unsent inputs intact.
 icon($('play'),video.paused?'Play':'Pause',video.paused?tr('Play · Space'):tr('Pause · Space'))
 versionButtons()
 if(images.count)images.refresh()
 recordState()
 showTools()
 showUndo()
 reel()
 render()
 update()
 revealSelected()
})
setInterval(sync,6200)
document.addEventListener('visibilitychange',sync)
init()
