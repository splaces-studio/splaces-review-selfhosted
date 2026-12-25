// Real browser sessions against a temporary project. No external credentials.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { randomUUID, randomBytes } = require('node:crypto')
const { spawn, execFileSync } = require('node:child_process')
const { chromium } = require('playwright')

async function main(){
  process.umask(0o077)
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'splaces-client-'))
  const key=randomBytes(32).toString('base64url')
  await fs.writeFile(path.join(tmp,'owner.key'),key,{mode:0o600})
  const server=spawn('python3',['-B','server.py','--data',tmp,'--port','0'],{
    cwd:path.resolve(__dirname,'..'),env:{...process.env,KADR_PREFIX:''},stdio:['ignore','pipe','inherit']})
  let browser
  try {
    const [line]=await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('Server error')})])
    const origin='http://127.0.0.1:'+String(line).match(/127\.0\.0\.1:(\d+)/)[1]
    const errors=[]
    const post=async (tail,body,type='application/json')=>{
      const r=await fetch(origin+'/api/projects'+tail,{method:'POST',
        headers:{authorization:'Bearer '+key,'Content-Type':type},
        body:Buffer.isBuffer(body)?body:JSON.stringify(body)})
      assert.ok(r.ok,'HTTP '+r.status)
      return r.json()
    }
    const project=await post('',{title:'Summer campaign'})
    const root='/'+project.id
    const ff=(...args)=>execFileSync('ffmpeg',['-v','error','-nostdin',...args],{maxBuffer:3e6})
    const file=path.join(tmp,'film.mp4')
    ff('-f','lavfi','-i','testsrc2=size=480x270:rate=25:duration=5','-an','-pix_fmt','yuv420p',
      '-c:v','libx264','-preset','ultrafast','-movflags','+faststart',file)
    const image=ff('-i',file,'-frames:v','1','-c:v','mjpeg','-f','image2pipe','-')
    const upload=async(n,title='02 — The studio')=>{
      const args=new URLSearchParams({title,version:'v'+n,fps:25,duration:5,filename:'test.mp4'})
      const res=await post(root+'/videos?'+args,await fs.readFile(file),'video/mp4')
      await post(root+'/videos/'+res.id+'/poster',image,'image/jpeg')
      return res
    }
    const note=(v,text)=>post(root+'/comments',{id:randomUUID(),videoId:v.id,author:'Edit',frame:1,text})
    const v1=await upload(1)
    await note(v1,'First cut')
    const v2=await upload(2)
    await note(v2,'Internal discussion')
    await fs.mkdir(path.join(tmp,'changes'))
    await fs.writeFile(path.join(tmp,'changes',project.id+'.json'),
      JSON.stringify({[v2.id]:[{frame:15,text:'New dialogue'}]}))
    const first=await upload(3,'01 — Introducing the team')
    await upload(4,'03 — On location')
    browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking',
      '--disable-component-update','--no-proxy-server','--no-first-run','--disable-sync','--mute-audio',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
    async function open(url,ctx=null,mobile=false){
      assert.equal(new URL(url).origin,origin)
      if(!ctx){
        ctx=await browser.newContext({serviceWorkers:'block',locale:'ru-RU',isMobile:mobile,hasTouch:mobile,
          viewport:mobile?{width:390,height:844}:{width:1440,height:900}})
        await ctx.route('**/*',route=>{
          const dest=new URL(route.request().url())
          return dest.origin===origin||['data:','blob:','about:'].includes(dest.protocol)?route.continue():route.abort()
        })
      }
      const p=await ctx.newPage()
      p.setDefaultTimeout(11000)
      p.on('pageerror',e=>errors.push(e.message))
      await p.goto(url,{waitUntil:'domcontentloaded'})
      return p
    }
    const shot=async(p,id)=>{
      if(process.env.CLIENT_SHOTS)await p.screenshot({path:path.join(process.env.CLIENT_SHOTS,id+'.jpg'),quality:83})
    }
    async function ready(p,v){
      await p.waitForFunction(id=>{
        const video=document.querySelector('#video')
        return video.readyState>=2 && video.currentSrc && new URL(video.currentSrc).pathname.endsWith('/'+id+'.mp4')
      },v.id)
      assert.equal(await p.locator('.movie').count(),3)
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    }
    const owner=await open(origin+'/#a='+key+'&p='+project.id+'&v='+v1.id+'&f=25')
    await ready(owner,v1)
    await owner.click('#share')
    const team=await owner.inputValue('#shareUrl')
    await owner.click('#forClient')
    const client=await owner.inputValue('#shareUrl')
    assert.ok(!client.includes(v1.id)&&!client.includes(v2.id)&&!client.includes(project.token))
    assert.ok(await owner.locator('#startHere').isHidden())
    await shot(owner,'share')
    await owner.locator('#viewOnly').check()
    const view=await owner.inputValue('#shareUrl')
    assert.equal(new Set([team,client,view]).size,3)
    await owner.click('#close')
    console.log('· An older link opens the latest cut of the same video')
    const a=await open(client,owner.context())
    const b=await open(view,owner.context())
    const t=await open(team,owner.context())
    await ready(a,v2);await ready(b,v2);await ready(t,v1)
    for(const p of [a,b]){
      for(const id of ['#versions','#newVersion','#compare','#upload','#export','#changeControls','#changeLane','#changeCard'])assert.ok(await p.locator(id).isHidden())
      assert.equal(await p.locator('.changePoint').count(),0)
      assert.equal(await p.locator('.comment,.marker').count(),0)
      await p.click('#share')
      assert.equal(await p.inputValue('#shareUrl'),p===a?client:view)
      assert.equal(await p.locator('#forTeam').count(),0)
      await p.click('#close')
    }
    await t.getByText('First cut',{exact:true}).waitFor()
    await a.click('#reel [data-id="'+first.id+'"]')
    await ready(a,first)
    await a.click('#reel [data-id="'+v2.id+'"]');await ready(a,v2)
    await a.setInputFiles('#imagePicker',{name:'shot.jpg',mimeType:'image/jpeg',buffer:image})
    await a.locator('.imageDraft img').waitFor()
    await a.fill('#message','Client request')
    await a.click('#send');await a.fill('#personName','Reviewer');await a.click('#acceptName')
    await a.getByText('Client request',{exact:true}).waitFor()
    await a.waitForFunction(()=>document.querySelector('.imageGrid img')?.naturalWidth>0)
    await a.click('.imageGrid button')
    await a.waitForFunction(()=>document.querySelector('#imageArea img')?.naturalWidth===480)
    await a.click('#imageClose')
    await owner.click('#ver_'+v2.id);await ready(owner,v2)
    assert.equal(await owner.locator('.changePoint').count(),1)
    assert.equal(await owner.locator('#changeSource').inputValue(),'chat')
    const sync=async p=>{await p.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))}
    await sync(owner)
    await owner.locator('.clientNote').waitFor()
    await owner.getByText('Internal discussion',{exact:true}).waitFor()
    await owner.locator('.comment').filter({hasText:'Internal discussion'}).locator('[data-action=more]').click()
    assert.equal(await owner.locator('#clientLink').count(),0)
    await owner.click('#close')
    await owner.locator('.comment').filter({hasText:'Client request'}).locator('[data-action=more]').click()
    await owner.locator('#clientLink').waitFor()
    await owner.click('#close')
    await owner.getByRole('button',{name:'Reply to client',exact:true}).click()
    await owner.getByText(/The client will see this reply/).waitFor()
    await shot(owner,'reply')
    await owner.fill('#message','Will do')
    await owner.click('#send')
    if(await owner.locator('#personName').isVisible()){await owner.fill('#personName','Editor');await owner.click('#acceptName')}
    await owner.getByText('Will do',{exact:true}).waitFor()
    await sync(a)
    await a.getByText('Will do',{exact:true}).waitFor()
    assert.equal(await a.locator('.comment').count(),2)
    await sync(b)
    console.log('· Owner, team, client and view-only tabs remain isolated')
    const phone=await open(view,null,true)
    await ready(phone,v2)
    for(const p of [b,phone]){
      for(const id of ['aside','#profile','#note','#draw','#composer'])assert.ok(await p.locator(id).isHidden())
      await p.keyboard.press('d');await p.keyboard.press('c')
      assert.ok(await p.locator('#tools').isHidden())
      assert.equal(await p.locator('.comment,.marker').count(),0)
      await p.click('#play');await p.waitForFunction(()=>document.querySelector('#video').currentTime>.08)
      await p.click('#play')
    }
    await shot(b,'watch');await shot(phone,'watch-phone')
    const mobile=await open(client,null,true)
    await ready(mobile,v2)
    await mobile.getByText('Will do',{exact:true}).waitFor()
    await shot(mobile,'comments-phone')
    await owner.setViewportSize({width:375,height:740})
    await owner.click('#share');await owner.locator('#viewOnly').waitFor()
    await shot(owner,'share-phone')
    await owner.click('#close')
    console.log('· Update the video and start a new thread, keeping older notes for the team')
    await mobile.fill('#message','Unfinished draft')
    const v3=await upload(3)
    await note(v3,'Internal note')
    for(const p of [a,b,phone,mobile])await sync(p)
    for(const p of [a,b,phone]){
      await ready(p,v3)
      assert.equal(await p.locator('.comment,.marker').count(),0)
    }
    await mobile.locator('#latestCut').waitFor()
    assert.equal(await mobile.inputValue('#message'),'Unfinished draft')
    assert.ok(await mobile.locator('#send').isDisabled())
    await mobile.click('#latestCut');await mobile.click('#yes')
    await ready(mobile,v3)
    await a.goto(client);await ready(a,v3)
    await sync(owner)
    await owner.getByText('Client request',{exact:true}).waitFor()
    await owner.click('#share')
    await owner.locator('#viewOnly').uncheck()
    await owner.click('#rotate');await owner.click('#yes')
    await owner.locator('#shareUrl').waitFor()
    const newLink=await owner.inputValue('#shareUrl')
    assert.notEqual(newLink,client)
    await a.reload();await a.locator('#enter').waitFor()
    await b.reload();await ready(b,v3)
    await t.reload();await ready(t,v1)
    await a.goto(newLink);await ready(a,v3)
    assert.deepEqual(errors,[])
    console.log('OK · Playback, revoking one link and preserving the others')
  }finally{
    await browser?.close()
    if(server.exitCode===null){server.kill();await once(server,'exit')}
    await fs.rm(tmp,{recursive:true,force:true})
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})
