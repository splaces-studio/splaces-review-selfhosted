import {tr} from './i18n.js'
// B owns the timeline, drawing canvas and discussion. A follows B in seconds,
// so frame numbers can differ for two exports with different frame rates.
export function createComparison({video,icon,resource,toggle,change}){
 const $=id=>document.getElementById(id)
 const ref=$('reference'),a=$('compareLeft'),b=$('compareRight')
 const soundA=$('soundLeft'),soundB=$('soundRight'),button=$('compare')
 let left=null,right=null,versions=[],audioA=false,muted=video.muted
 let loadingTimer,pending=null,waiting=false,failed=false

 function audio(){
   ref.muted=true
   video.muted=muted||audioA
   if(audioA&&!muted)ref.muted=false
   icon($('volume'),muted?'VolumeX':'Volume2')
   for(const [el,source] of [[soundA,audioA],[soundB,!audioA]]){
     const active=source&&!muted
     el.classList.toggle('active',active)
     el.setAttribute('aria-pressed',String(active))
     icon(el,active?'Volume2':'VolumeX',undefined,17)
   }
 }
 soundA.onclick=()=>{audioA=true;muted=false;audio()}
 soundB.onclick=()=>{audioA=false;muted=false;audio()}
 function loading(on){
   clearTimeout(loadingTimer)
   if(on&&!failed)loadingTimer=setTimeout(()=>$('referenceLoading').hidden=false,320)
   else $('referenceLoading').hidden=true
 }
 function fail(){
   if(!left)return
   failed=true;video.pause();ref.pause();loading(false)
   $('referenceRetry').hidden=false
 }
 function load(){
   failed=false;pending=null
   $('referenceRetry').hidden=$('referenceEnd').hidden=true
   loading(true)
   ref.preload='auto';ref.src=resource(left.id,'mp4');ref.load()
 }
 function play(){
   if(!left||failed||pending||!ref.paused||video.paused||waiting||video.seeking||!$('referenceEnd').hidden)return
   const task=ref.play()
   pending=task
   task.catch(err=>{
     if(task===pending&&err.name!=='AbortError')fail()
   }).finally(()=>{if(task===pending)pending=null})
 }
 function align(exact=false){
   if(!left||failed||!ref.readyState)return
   const t=video.currentTime,ended=t>=ref.duration
   const target=ended?Math.max(0,(Math.round(ref.duration*left.fps)-1+.01)/left.fps):t
   const hold=ended||video.paused||video.seeking||waiting
   if(hold&&!ref.paused)ref.pause()
   $('referenceEnd').hidden=!ended
   const drift=target-ref.currentTime,delta=Math.abs(drift)
   // Use precise seeks when stopped. During playback trim small clock
   // differences without repeatedly dropping the decoder's current buffer.
   const fromFrame=Math.floor(ref.currentTime*left.fps+.001)
   const toFrame=Math.floor(target*left.fps+.001)
   const jump=hold||exact ? delta>.0005||fromFrame!==toFrame :
     delta>.105&&!ref.seeking&&ref.readyState>=2
   if(jump)ref.currentTime=target
   const rate=video.playbackRate*(hold||jump||delta<.018?1:1+Math.sign(drift)*.055)
   if(ref.playbackRate!==rate)ref.playbackRate=rate
   if(!hold)play()
 }
 ref.onclick=toggle
 $('referenceRetry').onclick=load
 ref.onloadedmetadata=()=>align(true)
 ref.onwaiting=ref.onseeking=()=>{if(left)loading(true)}
 ref.oncanplay=ref.onplaying=ref.onseeked=()=>{loading(false);align()}
 ref.onerror=()=>{if(ref.hasAttribute('src'))fail()}
 video.addEventListener('waiting',()=>{waiting=true;if(left)ref.pause()})
 for(const event of ['playing','canplay','seeked','pause','ratechange']){
   video.addEventListener(event,()=>{waiting=false;align(event==='seeked')})
 }
 video.addEventListener('seeking',()=>align(true))
 video.addEventListener('error',()=>ref.pause())
 function select(side){
   const next=versions.find(v=>v.id===side.value)
   // Keep the old selectors in sync if the draft guard cancels a change.
   a.value=left.id;b.value=right.id;side.blur()
   if(!next||next.id===(side===a?left:right).id)return
   if(next.id===(side===a?right:left).id)change(right,left)
   else if(side===a)change(next,right)
   else change(left,next)
 }
 a.onchange=()=>select(a);b.onchange=()=>select(b)
 $('swapVersions').onclick=()=>change(right,left)
 button.onclick=()=>{
   const index=versions.findIndex(v=>v.id===right.id)
   change(left?null:versions[index+1]||versions[0],right)
 }
 function configure(current,items,peer){
   const old=left
   versions=items;right=current
   left=items.find(v=>v.id===peer?.id&&v.id!==current?.id)||null
   const active=!!left
   button.hidden=items.length<2
   button.setAttribute('aria-pressed',String(active))
   button.title=active?tr('Close comparison'):tr('Compare versions')
   button.querySelector('span').textContent=active?tr('Close comparison'):tr('Compare')
   $('theatre').classList.toggle('comparing',active)
   $('compareBar').hidden=$('referenceScreen').hidden=$('commentVersion').hidden=!active
   if(!active){
     if(old){
       ref.pause();pending=null;loading(false);ref.removeAttribute('src');ref.load()
       audioA=false;audio()
     }
     return
   }
   for(const [el,v] of [[a,left],[b,right]]){
     el.replaceChildren(...items.map(item=>new Option(item.version,item.id)))
     el.value=v.id;el.title=v.version
   }
   $('commentVersion').textContent='B · '+right.version
   $('commentVersion').title=tr('Comments on the right version')
   audio()
   if(old?.id!==left.id)load()
 }
 return {get left(){return left},configure,align,play,
   mute(){muted=!muted;audio()}}
}
