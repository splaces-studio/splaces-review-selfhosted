// Run with node tests/flow.cjs. Creates its own unseeded service and fixtures.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { execFileSync, spawn } = require('node:child_process')
const { chromium } = require('playwright')
const base = path.resolve(__dirname, '..')
const origin = 'http://127.0.0.1:18655'
const title = 'Ocean <frame> & 2026'
const errors = []
let stage = 'Start'

function step(label) {
  stage = label
  console.log('·', label)
}

function fixtures(dir) {
  const horizontal = path.join(dir, 'Bay 2026.mp4')
  const vertical = path.join(dir, 'Bay, new version.mp4')
  const run = args => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args])
  run(['-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=25:duration=5', '-an',
    '-vf', "drawbox=x=160:y=80:w=160:h=110:t=fill:color=red:enable='lt(n,62)',drawbox=x=160:y=80:w=160:h=110:t=fill:color=blue:enable='gte(n,62)'",
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', horizontal])
  run(['-display_rotation:v:0', '90', '-i', horizontal, '-map', '0:v:0', '-c', 'copy',
    '-movflags', '+faststart', vertical])
  return [horizontal, vertical]
}

async function open(browser, url) {
  assert.ok(new URL(url).origin === origin)
  const ctx = await browser.newContext({
    serviceWorkers: 'block', locale: 'ru-RU', viewport: { width: 1440, height: 900 }
  })
  await ctx.route('**/*', route => {
    const target = new URL(route.request().url())
    return target.origin === origin || ['blob:', 'data:', 'about:'].includes(target.protocol)
      ? route.continue() : route.abort('blockedbyclient')
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(7500)
  page.on('pageerror', e => { errors.push(e.name); console.log('JS error', e.name) })
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  return page
}

async function post(page, tail, button) {
  const [response] = await Promise.all([
    page.waitForResponse(resp => new URL(resp.url()).pathname.endsWith(tail) && resp.request().method() === 'POST'),
    page.locator(button).click()
  ])
  if (!response.ok()) console.log('HTTP status', response.status(), tail)
  assert.ok(response.ok(), 'HTTP ' + response.status())
  if (tail === '/videos') {
    const url = new URL(response.url()).pathname.slice(0, -tail.length)
    return page.evaluate(async path => {
      const { project } = await (await fetch(path)).json()
      return project.videos[0]
    }, url)
  }
  return response.json()
}

async function displayed(page, video) {
  await page.waitForFunction(id => [...document.querySelectorAll('video')].some(v =>
    v.currentSrc.endsWith('/' + id + '.mp4') && v.readyState >= 2 && v.clientWidth > 0), video.id)
}

async function upload(page, file, version, vertical) {
  await page.locator(vertical ? '#newVersion' : '#firstUpload').click()
  const modal = page.locator('dialog[open]:has(input[type=file])')
  await modal.locator('input[type=file]').setInputFiles(file)
  await modal.locator('button[type=submit]:enabled').waitFor()
  const label = await modal.locator('[data-info]').textContent()
  assert.ok(label.includes(vertical ? 'Portrait' : 'Landscape'))
  assert.equal(await modal.locator('[name=fps]').inputValue(), '25')
  if (!vertical) await modal.locator('[name=title]').fill(title)
  else {
    assert.equal(await modal.locator('[name=mode]').inputValue(), 'version')
    assert.equal(await modal.locator('[name=title]').inputValue(), title)
  }
  assert.equal(await modal.locator('[name=version]').inputValue(), version)
  const posterReady = page.waitForResponse(resp => resp.url().endsWith('/poster') && resp.request().method() === 'POST')
  posterReady.catch(() => {})
  const video = await post(page, '/videos', 'dialog[open] button[type=submit]')
  assert.ok((await posterReady).ok())
  assert.equal(video.title, title)
  assert.equal(video.version, version)
  assert.equal(video.duration, 5)
  assert.equal(video.fps, 25)
  await displayed(page, video)
  await page.waitForFunction(([id,w,h]) => [...document.querySelectorAll('#reel img')].some(im =>
    im.src.endsWith('/' + id + '.jpg') && im.naturalWidth === w && im.naturalHeight === h),
    [video.id, vertical ? 270 : 480, vertical ? 480 : 270])
  assert.equal(await page.locator('#reel .movie').count(), 1)
  return video
}

async function checkHover(page, proxy = true) {
  const track = await page.locator('#track').boundingBox()
  const before = await page.locator('#video').evaluate(v => v.currentTime)
  const hover = async index => {
    await page.mouse.move(track.x + track.width * index / 124, track.y + 24)
    await page.waitForFunction(i => {
      const el = document.querySelector('#peek canvas')
      return !el.hidden && el.dataset.frame === String(i)
    }, index)
    const [r, , b] = await page.locator('#peek canvas').evaluate(el =>
      Array.from(el.getContext('2d').getImageData(96,54,1,1).data))
    assert.ok(index < 62 ? r > 210 && b < 45 : r < 45 && b > 210, 'wrong frame ' + index + ': ' + r + ',' + b)
  }
  await hover(25)
  if (proxy) await page.waitForFunction(() => document.querySelector('#peek canvas').dataset.source === 'preview')
  else assert.equal(await page.locator('#peek canvas').getAttribute('data-source'),'original')
  await hover(61)
  await hover(62)
  assert.equal(await page.locator('#peek span').textContent(), '00:02:12')
  await hover(0)
  const left = await page.locator('#peek').boundingBox()
  assert.ok(left.x >= track.x - 1)
  await hover(124)
  const right = await page.locator('#peek').boundingBox()
  assert.ok(right.x + right.width <= track.x + track.width + 1)
  const start = Date.now()
  for (const i of [87, 2, 114, 7, 45, 80, 105, 32, 63, 54, 95, 4]) await hover(i)
  console.log('  12 pixel-checked seeks in', Date.now() - start, 'ms')
  for (const i of [38, 101, 28, 12, 118, 77]) await page.mouse.move(track.x + track.width * i / 124, track.y + 24)
  await hover(23)
  assert.equal(await page.locator('#video').evaluate(v => v.currentTime), before)
  if (process.env.REVIEW_EVIDENCE && proxy) await page.screenshot({path:path.join(process.env.REVIEW_EVIDENCE,'hover.png')})
  await page.mouse.move(8, 8)
  assert.ok(await page.locator('#peek').isHidden())
}

async function checkImages(page, original) {
  const data = await page.locator('#video').evaluate(v => {
    const canvas = document.createElement('canvas')
    canvas.width = v.videoWidth
    canvas.height = v.videoHeight
    canvas.getContext('2d').drawImage(v, 0, 0)
    return canvas.toDataURL('image/png')
  })
  const file = {name:'screen.png', mimeType:'image/png', buffer:Buffer.from(data.split(',')[1], 'base64')}
  const paste = type => page.evaluate(async ({data,type}) => {
    const transfer = new DataTransfer()
    const binary = await (await fetch(data)).blob()
    transfer.items.add(new File([binary],'clipboard.png',{type:'image/png'}))
    const event = type === 'paste' ? new ClipboardEvent(type,{bubbles:true,cancelable:true,clipboardData:transfer})
      : new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:transfer})
    document.getElementById('message').dispatchEvent(event)
  },{data,type})
  await page.locator('#video').evaluate(v => {v.currentTime = 3.42})
  await page.locator('#now').getByText('00:03:10').waitFor()
  await paste('paste')
  await page.locator('#attached img').waitFor()
  await page.locator('#next').click()
  await paste('drop')
  const chooser = page.waitForEvent('filechooser')
  await page.locator('#attach').click()
  await (await chooser).setFiles([file, file])
  await page.locator('#attached img').nth(3).waitFor()
  assert.ok(await page.locator('#attach').isDisabled())
  await page.locator('.removeImage').last().click()
  assert.equal(await page.locator('#attached img').count(),3)
  const note = await post(page,'/comments','#send')
  assert.equal(note.videoId,original.id)
  assert.equal(note.frame,85)
  assert.equal(note.text,'')
  assert.equal(note.images.length,3)
  await page.reload()
  await displayed(page,original)
  const selector = '#c' + note.id
  await page.locator(selector + ' .imageGrid button').first().click()
  await page.waitForFunction(() => document.querySelector('#imageArea img').naturalWidth > 0)
  assert.equal(await page.locator('#imageArea img').evaluate(i=>i.naturalWidth),270)
  await page.keyboard.press('ArrowRight')
  assert.match(await page.locator('.viewBar span').textContent(), /2 of 3/)
  await page.locator('#imageZoom').click()
  assert.ok(await page.locator('#imageArea.zoomed').isVisible())
  await page.keyboard.press('Escape')
  assert.ok(await page.locator('#viewer').isHidden())
  await page.setViewportSize({width:375,height:812})
  await page.locator(selector + ' [data-action=reply]').click()
  await page.locator('#imagePicker').setInputFiles(file)
  await page.locator('#attached img').waitFor()
  await page.locator('#message').fill('This frame')
  assert.ok(await page.locator('#composer').evaluate(el=>el.scrollWidth <= el.clientWidth))
  if (process.env.REVIEW_EVIDENCE) await page.screenshot({path:path.join(process.env.REVIEW_EVIDENCE,'mobile.png')})
  const reply = await post(page,'/comments','#send')
  assert.equal(reply.parentId, note.id)
  assert.equal(reply.images.length,1)
  await page.setViewportSize({width:1440,height:900})
}

async function run() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kadr-isolated-'))
  let server, browser
  try {
    const [first, second] = fixtures(dir)
    const data = path.join(dir, 'data')
    server = spawn('python3', ['-B', 'server.py', '--data', data, '--port', '18655'], {
      cwd: base, env: { ...process.env, KADR_PREFIX: '' }, stdio: ['ignore', 'pipe', 'ignore'],
    })
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout')), 6000)
      server.once('error', reject)
      server.once('exit', () => { clearTimeout(timer); reject(new Error('Server unavailable')) })
      server.stdout.once('data', line => {
        clearTimeout(timer)
        if (line.toString().includes('127.0.0.1:18655')) resolve()
        else reject(new Error('Unexpected server'))
      })
    })
    const key = (await fs.readFile(path.join(data, 'owner.key'), 'utf8')).trim()
    browser = await chromium.launch({
      headless: true, channel: 'chrome',
      args: ['--disable-background-networking', '--disable-component-update', '--no-proxy-server',
        '--no-first-run', '--disable-sync', '--disable-default-apps',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
    })
    step('Owner creates an empty project')
    const primary = 'en', secondary = primary === 'en' ? 'ru' : 'en'
    const login = await open(browser, origin + '/')
    await login.locator('#enter').waitFor()
    const active = page => page.locator('html').getAttribute('lang')
    const switchTo = (page, area, lang) => page.click(area+' .locale button[lang="'+lang+'"]')
    const gateTitles = {en:'Private review', ru:'Закрытый просмотр'}
    assert.equal(await active(login), primary)
    assert.equal(await login.innerText('#gateTitle'), gateTitles[primary])
    await login.fill('#access','draft')
    await switchTo(login,'#gate',secondary)
    assert.equal(await login.inputValue('#access'),'draft')
    assert.equal(await login.innerText('#gateTitle'), gateTitles[secondary])
    await login.reload()
    await login.locator('#enter').waitFor()
    assert.equal(await active(login),secondary)
    assert.equal(await login.innerText('#gateTitle'), gateTitles[secondary])
    await login.context().close()
    const owner = await open(browser, origin + '/#a=' + encodeURIComponent(key))
    await owner.fill('#newName','Comments')
    assert.equal(await active(owner),primary)
    await switchTo(owner,'#modal',secondary)
    assert.equal(await owner.inputValue('#newName'),'Comments')
    assert.equal(await owner.innerText('#modal h2'),secondary==='ru'?'Новый проект':'New project')
    await switchTo(owner,'#modal',primary)
    await owner.locator('#newName').fill('New project 2026')
    const project = await post(owner, '/api/projects', '#yes')
    await switchTo(owner,'header',secondary)
    assert.equal(await owner.innerText('#projectTitle'),project.title)
    assert.equal(await owner.innerText('#firstUpload'), secondary==='ru'?'Загрузить MP4':'Upload MP4')
    await switchTo(owner,'header',primary)
    assert.equal(project.videos.length, 0)
    step('First MP4, 25 frames per second, poster 480 × 270')
    const v1 = await upload(owner, first, 'v1', false)
    step('Fast previews, first and last frames, color change at frame 62')
    await checkHover(owner)
    await owner.locator('#message').fill('Change background')
    await owner.locator('#send').click()
    await owner.locator('#personName').fill('Edit')
    const original = await post(owner, '/comments', '#acceptName')
    await owner.locator('#c' + original.id).waitFor()
    await owner.locator('#share').click()
    const pinnedV1 = await owner.locator('#shareUrl').inputValue()
    await owner.locator('#close').click()
    step('Second cut with a rotation matrix and poster 270 × 480')
    const v2 = await upload(owner, second, 'v2', true)
    assert.notEqual(v1.id, v2.id)
    step('Versions grouped by title and guest playback')
    assert.equal(await owner.locator('.comment').count(), 0)
    assert.equal(await owner.locator('#versions [aria-pressed=true]').textContent(), 'v2')
    await owner.locator('#video').evaluate(v => {v.currentTime = 2.01})
    await owner.locator('#now').getByText('00:02:00').waitFor()
    await owner.locator('#ver_' + v1.id).click()
    await displayed(owner, v1)
    await owner.locator('#now').getByText('00:02:00').waitFor()
    await owner.locator('#c' + original.id).waitFor()
    await owner.locator('#ver_' + v2.id).click()
    await displayed(owner, v2)
    step('Copy to a new version, delete and undo without a dialog')
    await owner.locator('#copyThreads').click()
    assert.ok(await owner.locator('#confirmCopy').isDisabled())
    await owner.locator('#selectAll').click()
    const result = await post(owner, '/copy-comments', '#confirmCopy')
    const clone = result.comments[0]
    assert.equal(clone.copiedFrom, original.id)
    assert.notEqual(clone.id, original.id)
    assert.equal(clone.videoId, v2.id)
    await owner.locator('#c'+clone.id+' [data-action=delete]').click()
    assert.equal(await owner.locator('dialog[open]').count(), 0)
    assert.equal(await owner.locator('.comment').count(), 0)
    await post(owner, '/restore', '#undoDelete')
    await owner.locator('#c'+clone.id).waitFor()
    await owner.locator('#ver_' + v1.id).click()
    await displayed(owner, v1)
    await owner.locator('#c'+original.id+' .carried').waitFor()
    step('Copy a single thread with a reply and link to an earlier cut')
    await owner.locator('#message').fill('Keep this frame')
    const single = await post(owner, '/comments', '#send')
    await owner.locator('#c'+single.id+' [data-action=reply]').click()
    await owner.locator('#message').fill('And the previous one')
    const response = await post(owner, '/comments', '#send')
    const direct = await post(owner, '/copy-comments', '#c'+single.id+' [data-action=forward]')
    assert.equal(direct.comments.length, 2)
    assert.equal(direct.comments[1].parentId, direct.comments[0].id)
    assert.equal(direct.comments[1].copiedFrom, response.id)
    const anchored = await open(browser, pinnedV1)
    await displayed(anchored, v1)
    step('Use the original for frame previews when the proxy is unavailable')
    await anchored.route('**/*.preview.mp4', route => route.fulfill({ status:204 }))
    await anchored.reload()
    await displayed(anchored, v1)
    await checkHover(anchored,false)
    await anchored.locator('#c'+response.id).waitFor()
    await anchored.locator('#ver_'+v2.id).click()
    await displayed(anchored, v2)
    await anchored.reload()
    await displayed(anchored, v2)
    assert.equal(await anchored.locator('#c'+response.id).count(), 0)
    await anchored.context().close()
    await owner.locator('#ver_' + v2.id).click()
    await displayed(owner, v2)
    await owner.locator('#share').click()
    const oldLink = await owner.locator('#shareUrl').inputValue()
    const guest = await open(browser, oldLink)
    await displayed(guest, v2)
    assert.ok(await guest.locator('#upload').isHidden())
    assert.ok(await guest.locator('#newVersion').isHidden())
    assert.ok(await guest.locator('#copyThreads').isHidden())
    assert.equal(await guest.locator('[data-action=delete]').count(), 0)
    step('Guest comments on a range of frames 28–57')
    await guest.locator('#range').click()
    await guest.locator('#from').fill('00:01:03')
    await guest.locator('#until').fill('00:02:07')
    await guest.locator('#yes').click()
    const text = 'Hold this shot'
    await guest.locator('#message').fill(text)
    await guest.locator('#send').click()
    await guest.locator('#personName').fill('Guest')
    const note = await post(guest, '/comments', '#acceptName')
    assert.equal(note.videoId, v2.id)
    assert.equal(note.frame, 28)
    assert.equal(note.endFrame, 57)
    await guest.getByText(text, { exact: true }).waitFor()
    await guest.locator('#c'+note.id+' [data-action=delete]').waitFor()
    await guest.locator('#c'+note.id+' [data-action=delete]').click()
    assert.equal(await guest.locator('dialog[open]').count(), 0)
    const restored = await post(guest, '/restore', '#undoDelete')
    assert.equal(restored.id, note.id)
    assert.equal(restored.endFrame, 57)
    step('A guest attaches screenshots via paste, drop and file picker. Reply with an image on mobile')
    await checkImages(guest, v2)
    step('Revoke the old link through the UI')
    await owner.locator('#rotate').click()
    const rotated = await post(owner, '/rotate', '#yes')
    assert.ok(rotated.token !== project.token)
    const newLink = await owner.locator('#shareUrl').inputValue()
    assert.ok(oldLink !== newLink)
    const denied = await guest.evaluate(async id =>
      (await fetch('api/projects/' + id, {headers: {'X-Role':'review'}})).status, project.id)
    assert.equal(denied, 403)
    await guest.reload({ waitUntil: 'domcontentloaded' })
    await guest.locator('#enter').waitFor()
    step('New link keeps the version and discussion')
    const replacement = await open(browser, newLink)
    await displayed(replacement, v2)
    await replacement.getByText(text, { exact: true }).waitFor()
    step('Third version from the first, selecting an older cut from the menu')
    await owner.locator('#close').click()
    await owner.locator('#ver_'+v1.id).click()
    await displayed(owner,v1)
    const v3=await upload(owner,second,'v3',true)
    assert.equal(await owner.locator('.comment').count(),0)
    await owner.locator('#older').click()
    await owner.locator('#modal [data-version="'+v1.id+'"]').click()
    await displayed(owner,v1)
    await owner.locator('#ver_'+v3.id).click()
    await displayed(owner,v3)
    await owner.locator('#copyThreads').click()
    await owner.locator('#copySource').selectOption(v1.id)
    assert.equal(await owner.locator('#copyList input').count(), 2)
    assert.equal(errors.length, 0)
    console.log('OK · Local review checks passed')
  } finally {
    if (browser) await browser.close()
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit')
      server.kill('SIGTERM')
      await exited
    }
    await fs.rm(dir, { recursive: true, force: true })
  }
}

// Never echo URLs, page content, credentials, command lines or browser traces.
run().catch(error => {
  console.error(stage, '·', error.name, '·', String(error.stack).split('\n').find(s => /at .*flow\.cjs:\d+:/.test(s))?.match(/flow\.cjs:\d+:/)?.[0])
  process.exitCode = 1
})
