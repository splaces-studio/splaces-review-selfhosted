// Run with node tests/compare.cjs. The only server is a fresh fixture bound to loopback.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { randomBytes, randomUUID } = require('node:crypto')
const { spawn, execFileSync } = require('node:child_process')
const { chromium } = require('playwright')
const base = path.resolve(__dirname, '..')
const errors = []
let origin, stage = 'Start'
function step(action) {
  stage = action
  console.log('·', action)
}

async function start(dir, key) {
  await fs.writeFile(path.join(dir, 'owner.key'), key, {mode:0o600, flag:'wx'})
  const server = spawn('python3', ['-B','server.py','--data',dir,'--port','0'], {
    cwd:base, env:{...process.env,KADR_PREFIX:''}, stdio:['ignore','pipe','ignore']
  })
  try {
    const line = await new Promise((resolve,reject) => {
      const timer = setTimeout(()=>reject(new Error('Server timeout')), 12000)
      server.once('error', reject)
      server.once('exit', ()=>{ clearTimeout(timer); reject(new Error('No server')) })
      server.stdout.once('data', data=>{ clearTimeout(timer); resolve(data.toString()) })
    })
    const port = line.match(/127\.0\.0\.1:(\d+)/)
    assert.ok(port)
    origin = 'http://127.0.0.1:'+port[1]
    return server
  } catch (e) { server.kill(); throw e }
}

async function open(browser, url, mobile=false) {
  assert.ok(new URL(url).origin===origin)
  const context = await browser.newContext({
    serviceWorkers:'block', locale:'ru-RU', isMobile:mobile, hasTouch:mobile,
    viewport:mobile ? {width:390,height:844} : {width:1440,height:900}
  })
  await context.route('**/*', route=>{
    const dst = new URL(route.request().url())
    if (dst.origin===origin || ['blob:','data:','about:'].includes(dst.protocol)) return route.continue()
    errors.push('nonlocal request')
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', e=>errors.push(e.name))
  page.setDefaultTimeout(15000)
  await page.goto(url,{waitUntil:'domcontentloaded'})
  return page
}

async function single(page, right, f) {
  await page.waitForFunction(([id,f])=>{
    const v=document.querySelector('#video'), a=document.querySelector('#reference')
    return v.currentSrc.endsWith('/'+id+'.mp4') && v.readyState>=2 && v.paused && !v.seeking &&
      Math.floor(v.currentTime*25+.001)===f && !document.querySelector('#theatre.comparing') &&
      !a.getClientRects().length && a.paused
  }, [right.id,f])
}

async function pair(page, left, right, frame) {
  assert.notEqual(left.id, right.id)
  await page.locator('#theatre.comparing #compareBar').waitFor()
  await page.waitForFunction(([a,b,frame])=>{
    const at = (sel,id,f)=>{
      const v=document.querySelector(sel)
      return v.currentSrc.endsWith('/'+id+'.mp4') && v.readyState>=2 && v.paused && !v.seeking &&
        v.getBoundingClientRect().width>0 && Math.floor(v.currentTime*25+.001)===f
    }
    return document.querySelector('#compareLeft').value===a.id &&
      document.querySelector('#compareRight').value===b.id && +document.querySelector('#seek').value===frame &&
      at('#reference',a.id,Math.min(frame, a.duration*25-1)) && at('#video',b.id,frame)
  }, [left,right,frame])
  assert.equal(await page.locator('#theatre video:visible').count(),2)
  assert.equal(await page.locator('#comments .comment').count(),1)
  await page.locator('#c'+right.note).waitFor()
  assert.equal(await page.locator('#c'+left.note).count(),0)
}

async function seek(page,f) {
  await page.locator('#seek').evaluate((el,val)=>{
    el.value=String(val)
    el.dispatchEvent(new Event('input',{bubbles:true}))
  },f)
}

async function layout(page, mode, videos) {
  for (const id of ['compareLeft','compareRight']) {
    const values=await page.locator('#'+id+' option').evaluateAll(nodes=>nodes.map(el=>el.value))
    assert.deepEqual(values.sort(), videos.map(v=>v.id).sort())
  }
  const ok=await page.evaluate(()=>{
    const rect=sel=>document.querySelector(sel).getBoundingClientRect()
    const l=rect('#reference'), r=rect('#video')
    return l.width>100 && r.width>100 && l.right<=r.left+1 &&
      Math.abs((l.top+l.bottom)-(r.top+r.bottom))<4 &&
      ['#compare','#compareBar','#swapVersions','#compareLeft','#compareRight','#video','#reference','#play','#seek'].every(sel=>{
        const el=rect(sel)
        return el.left>=-1 && el.right<=innerWidth+1 && el.height>0
      }) && document.documentElement.scrollWidth<=innerWidth+1
  })
  assert.ok(ok, 'side by side '+mode)
  const png=await page.screenshot({animations:'disabled'})
  await fs.mkdir(path.join(base,'.private'),{recursive:true,mode:0o700})
  await fs.writeFile(path.join(base,'.private','compare-local-'+mode+'.png'),png,{mode:0o600})
}

async function playback(page, left, right) {
  await page.locator('#play').click()
  await page.waitForFunction(()=>{
    const a=document.querySelector('#reference'), b=document.querySelector('#video')
    return !a.paused && !b.paused && a.currentTime>1.3 && b.currentTime>1.3 &&
      Math.abs(a.currentTime-b.currentTime)<.11
  })
  await page.locator('#play').click()
  await page.waitForFunction(()=>['reference','video'].every(id=>document.getElementById(id).paused))
  const f=await page.locator('#video').evaluate(v=>Math.floor(v.currentTime*25+.001))
  await pair(page,left,right,f)
  await seek(page,25)
  await pair(page,left,right,25)
  await page.locator('#next').click()
  await pair(page,left,right,26)
  await page.locator('#prev').click()
  await pair(page,left,right,25)
}

async function exercise(page, mode, versions) {
  const [a,b,c]=versions
  step(mode+' · Left and right order, both versions and the correct discussion')
  await pair(page,b,c,25)
  await layout(page,mode,versions)
  step(mode+' · Previous comments in comparison mode')
  assert.ok(await page.locator('#changeLane').isHidden())
  await page.click('#changeToggle')
  assert.equal(await page.inputValue('#changeSource'),b.id)
  await seek(page,50)
  await page.click('.changePoint')
  await pair(page,b,c,25)
  assert.match(await page.innerText('#changeCard'),/Check the frame in version v2/)
  await page.click('#changeToggle')
  assert.ok(await page.locator('#changeCard').isHidden())
  step(mode+' · Synchronized play, pause, seek and frame step')
  await playback(page,b,c)
  for(const [button,expected] of [['soundLeft',[false,true]],['volume',[true,true]],['soundRight',[true,false]]]) {
    await page.locator('#'+button).click()
    assert.deepEqual(await page.evaluate(()=>['reference','video'].map(id=>document.getElementById(id).muted)),expected)
  }
  step(mode+' · Choosing any two versions, swapping and a shorter video')
  await page.selectOption('#compareLeft',a.id)
  await pair(page,a,c,25)
  await page.selectOption('#compareRight',b.id)
  await pair(page,a,b,25)
  await page.locator('#swapVersions').click()
  await pair(page,b,a,25)
  await page.selectOption('#compareLeft',a.id)
  await pair(page,a,b,25)
  await seek(page,110)
  await pair(page,a,b,110)
  await page.locator('#referenceEnd').waitFor()
  await seek(page,25)
  await pair(page,a,b,25)
  await page.locator('#referenceEnd').waitFor({state:'hidden'})
  await page.selectOption('#compareRight',c.id)
  await pair(page,a,c,25)
  await page.selectOption('#compareLeft',b.id)
  await pair(page,b,c,25)
  await page.locator('#compare').click()
  await single(page,c,25)
  await page.locator('#versions').waitFor()
  step(mode+' · Draft, cancelling a switch on the right, shared audio and speed')
  const text='Leave on version v3'
  await page.fill('#message',text)
  await page.click('#compare')
  await page.selectOption('#compareLeft',a.id)
  await pair(page,a,c,25)
  const original = await page.locator('html').getAttribute('lang')
  const note = await page.innerText('#comments')
  for (const lang of [original==='ru'?'en':'ru',original]) {
    const control=page.locator('header .locale button[lang="'+lang+'"]')
    await control.click()
    assert.equal(await control.getAttribute('aria-pressed'),'true')
    assert.equal(await page.getAttribute('#compare','title'),lang==='ru'?'Закрыть сравнение':'Close comparison')
    assert.equal(await page.getAttribute('#message','placeholder'),lang==='ru'?'Добавить комментарий…':'Add a comment…')
    assert.equal(await page.inputValue('#message'),text)
    await pair(page,a,c,25)
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
  }
  assert.equal(await page.innerText('#comments'),note)
  await page.selectOption('#compareRight',b.id)
  await page.click('#cancel')
  await pair(page,a,c,25)
  assert.equal(await page.inputValue('#message'),text)
  await page.click('#soundLeft')
  await page.click('#speed')
  await page.waitForFunction(()=>['reference','video'].every(id=>document.getElementById(id).playbackRate===1.25))
  await page.click('#compare')
  await single(page,c,25)
  assert.equal(await page.inputValue('#message'),text)
  assert.ok(await page.evaluate(()=>!document.querySelector('#video').muted &&
    !document.querySelector('#reference').hasAttribute('src')))
  await page.fill('#message','')
}

async function changes(page, mode, a, b, c, e) {
  step(mode+' · Chat edits, comments, attachments and different frame rates')
  const tap = async loc => mode==='mobile' ? loc.tap() : loc.click()
  await page.waitForFunction(()=>document.querySelector('#video').readyState>=2)
  const dots=page.locator('.changePoint'), card=page.locator('#changeCard')
  assert.equal(await page.inputValue('#changeSource'),'chat')
  assert.deepEqual(await page.locator('#changeSource option').evaluateAll(nodes=>nodes.map(el=>el.value)),['chat',c.id,b.id,a.id])
  assert.equal(await dots.count(),2)
  await page.fill('#message','Draft at the original frame')
  if(mode==='desktop'){
    await dots.first().hover()
    assert.match(await card.innerText(),/First replacement/)
    assert.equal(await page.inputValue('#seek'),'0')
  }
  await tap(dots.first())
  assert.equal(await page.inputValue('#seek'),'14')
  assert.equal(await page.innerText('#changeCard time'),'00:00:14')
  if(mode==='desktop')assert.ok(await page.locator('aside>#changeCard').isVisible())
  await page.screenshot({path:path.join(base,'.private','changes-chat-'+mode+'.png')})
  await tap(card.getByTitle('Next edit'))
  assert.equal(await page.inputValue('#seek'),'68')
  assert.equal(await card.locator('script').count(),0)
  assert.match(await card.innerText(),/<script>/)
  await page.keyboard.press('Escape')
  assert.ok(await card.isHidden())
  await tap(page.locator('#changeToggle'))
  assert.equal(await dots.count(),0)
  await tap(page.locator('#changeToggle'))
  await page.selectOption('#changeSource',c.id)
  assert.equal(await dots.count(),3)
  await tap(dots.nth(1))
  assert.equal(await page.inputValue('#seek'),'30')
  assert.equal(await page.innerText('#changeCard time'),'00:01:00 – 00:01:12')
  assert.match(await card.innerText(),/Reply to edit/)
  await card.locator('canvas[data-ready=true]').waitFor()
  await page.waitForFunction(()=>document.querySelector('#changeCard .imageGrid img')?.naturalWidth>0)
  await tap(card.locator('.playback button'))
  await page.waitForFunction(()=>document.querySelector('#changeCard audio')?.readyState>=2)
  assert.equal(await card.locator('[data-action]').count(),0)
  assert.equal(await page.locator('#comments .comment, .marker').count(),0)
  assert.equal(await page.inputValue('#message'),'Draft at the original frame')
  assert.ok(await page.locator('#video').evaluate((v,id)=>v.paused&&v.currentSrc.endsWith(id+'.mp4'),e.id))
  await page.screenshot({path:path.join(base,'.private','changes-local-'+mode+'.png')})
  await tap(dots.last())
  assert.match(await card.innerText(),/last frame/)
  assert.equal(await page.inputValue('#seek'),'89')
  if(mode==='mobile'){
    for (const width of [320,366,375,390,428,500,820,881,1040,1140]){
      await page.setViewportSize({width,height:800})
      assert.ok(await page.evaluate(()=>['#changeControls','#changeCard','#fullscreen','#play','#time'].every(sel=>{
        const box=document.querySelector(sel).getBoundingClientRect()
        return box.width>0 && box.left>=-1 && box.right<=innerWidth+1 && box.bottom<=innerHeight+1
      }) && document.querySelector('.transport').scrollWidth<=document.querySelector('.transport').clientWidth+1),'width '+width)
    }
  }
  await page.fill('#message','')
  await page.click('#play')
  await card.waitFor({state:'hidden'})
  await page.click('#play')
  await page.selectOption('#changeSource',b.id)
  assert.equal(await dots.count(),1)
  await page.click('#changeToggle')
  assert.equal(await page.locator('#comments .comment, .marker').count(),0)
}

async function run(){
  process.umask(0o077)
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'splaces-compare-'))
  let server,browser
  try {
    // No production credentials, project files or existing application state are used.
    const key=randomBytes(32).toString('base64url')
    server=await start(dir,key)
    async function post(api,body,type='application/json') {
      const res=await fetch(origin+'/api/projects'+api,{method:'POST',redirect:'error',
        headers:{'Authorization':'Bearer '+key,'Content-Type':type},
        body:Buffer.isBuffer(body)?body:JSON.stringify(body)})
      assert.ok(res.ok,'local fixture HTTP '+res.status)
      return res.json()
    }
    const project=await post('',{title:'Comparison test'})
    const root='/'+project.id
    async function fixture(n,duration,source,fps=25) {
      const file=path.join(dir,'test'+n+'.mp4')
      const ff=(...args)=>execFileSync('ffmpeg',['-v','error','-nostdin',...args],{maxBuffer:2e6})
      ff('-f','lavfi','-i','testsrc2=size=480x270:rate='+fps,'-f','lavfi','-i','sine=frequency='+n*220,
        '-t',String(duration),'-vf','hue=h='+110*n,'-pix_fmt','yuv420p','-c:v','libx264','-preset','ultrafast',
        '-g','25','-c:a','aac','-movflags','+faststart',file)
      const meta=new URLSearchParams({title:'On location',fps,duration,version:'v'+n,filename:'test.mp4'})
      if(source)meta.set('sourceId',source.id)
      const movie=await post(root+'/videos?'+meta, await fs.readFile(file),'video/mp4')
      const photo=ff('-i',file,'-frames:v','1','-c:v','mjpeg','-f','image2pipe','-')
      await post(root+'/videos/'+movie.id+'/poster',photo,'image/jpeg')
      if(n>3)return movie
      movie.note=randomUUID()
      await post(root+'/comments',{id:movie.note,videoId:movie.id,author:'Sam',frame:25,text:'Check the frame in version '+movie.version})
      return movie
    }
    browser=await chromium.launch({headless:true,
      channel:'chrome',
      args:['--disable-background-networking','--disable-component-update','--no-proxy-server',
        '--no-first-run','--disable-sync','--disable-default-apps','--mute-audio',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
    step('Hide comparison when only one version exists')
    const a=await fixture(1,3)
    const solo=await open(browser,origin+'/#a='+key+'&p='+project.id+'&v='+a.id)
    await single(solo,a,0)
    assert.ok(await solo.locator('#compare').isHidden())
    assert.ok(await solo.locator('#changeControls').isHidden())
    await solo.context().close()
    const b=await fixture(2,7,a),c=await fixture(3,9,b)
    const page=await open(browser,origin+'/#a='+key+'&p='+project.id+'&v='+c.id+'&f=25')
    await single(page,c,25)
    await page.locator('#compare').click()
    await exercise(page,'desktop',[a,b,c])
    step('Guest link with two versions and the selected frame')
    await page.locator('#compare').click()
    await pair(page,b,c,25)
    await page.locator('#share').click()
    await page.locator('#startHere').check()
    const url=new URL(await page.locator('#shareUrl').inputValue()), params=new URLSearchParams(url.hash.slice(1))
    assert.ok(params.get('r')===project.token && !params.has('a'))
    assert.equal(params.get('compare'),b.id)
    assert.equal(params.get('v'),c.id)
    assert.equal(params.get('f'),'25')
    const mobile=await open(browser,url.href,true)
    await exercise(mobile,'mobile',[a,b,c])
    await page.context().close()
    await mobile.context().close()
    const d=await fixture(4,5,c), e=await fixture(5,3,d,30)
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const audio=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=1','-f','wav','-']).toString('base64')
    const note={id:randomUUID(),videoId:c.id,author:'Editor',frame:25,endFrame:37,text:'Fix line'}
    await post(root+'/comments',{...note,images:[{mime:'image/png',data:png}],voice:{duration:1,mime:'audio/wav',data:audio},
      strokes:[{tool:'arrow',color:'#ff4422',width:.01,points:[[.2,.3],[.6,.6]]}]})
    await post(root+'/comments',{...note,id:randomUUID(),parentId:note.id,text:'Reply to edit'})
    await post(root+'/comments',{...note,id:randomUUID(),frame:180,endFrame:null,text:'After the new cut ends'})
    await fs.mkdir(path.join(dir,'changes'))
    const empty=await open(browser,origin+'/#r='+project.token+'&v='+e.id)
    await empty.locator('#changeToggle').waitFor()
    assert.ok(await empty.locator('#changeLane').isHidden())
    await empty.click('#changeToggle')
    assert.equal(await empty.inputValue('#changeSource'),c.id)
    await empty.context().close()
    await fs.writeFile(path.join(dir,'changes',project.id+'.json'),JSON.stringify({
      [e.id]:[{frame:14,text:'First replacement'},{frame:68,text:'Second replacement <script>'}]
    }))
    for(const mode of ['desktop','mobile']){
      const p=await open(browser,origin+'/#r='+project.token+'&v='+e.id,mode==='mobile')
      await changes(p,mode,a,b,c,e)
      await p.context().close()
    }
    assert.equal(errors.length,0)
    console.log('OK · Local version comparison on desktop and mobile')
  } finally {
    if(browser)await browser.close()
    if(server && server.exitCode===null && server.signalCode===null){
      const ended=once(server,'exit')
      server.kill('SIGTERM')
      await ended
    }
    await fs.rm(dir,{recursive:true,force:true})
  }
}
run().catch(e=>{
  console.error(stage,e.name,(String(e.stack).match(/compare\.cjs:\d+:\d+/g)||[]).join(' → '))
  process.exitCode=1
})
