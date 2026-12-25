import {tr} from './i18n.js'
// Separate server credentials for each audience. A client link follows the
// film across replacements. An internal link keeps the selected cut or pair.
export function shareUrl({project, owner, token, movie, reference, mode, note, frame}) {
  const internal = mode === 'team'
  const r = owner ? (internal ? project.token : project.clientTokens[mode]) : token
  if (!r) throw Error(tr('Link unavailable. Refresh the page.'))
  const params = new URLSearchParams({r})
  if (!internal && movie) params.set('film', movie.filmKey)
  if (note) params.set('c', note.id)
  else if (internal && movie) {
    params.set('v', movie.id)
    if (reference) params.set('compare', reference.id)
  }
  if (frame) params.set('f', frame)
  return location.origin + location.pathname + '#' + params
}

export function shareDialog({owner, access, project, movie, reference, now, tc, link, rotate,
                             memo, dialog, form, esc, ico, on, copy}) {
  const details = {
    team: tr('All versions and discussions in this project. Viewers can compare versions and leave comments.'),
    client: tr('Latest versions only. Clients see feedback and replies shared through this link. Team discussions stay private.'),
    view: tr('Latest versions only. Viewers cannot see or add comments.')
  }
  const names = {team:tr('Team'), client:tr('Client review'), view:tr('View only')}
  const $ = id => document.getElementById(id)
  const key = 'audience_' + project.id
  const saved = memo(key)
  let mode = owner ? (['client','view'].includes(saved) ? saved : 'team') : access
  const at = now()
  const latest = movie && project.videos.find(v => v.title === movie.title)
  const canChoose = owner && !!project.clientTokens
  dialog(tr('Share project'), `
    ${canChoose ? `<div class="audience" role="group" aria-label="${tr('Audience')}">
      <button id="forTeam" type="button">${ico('Check',16)}${tr('Team')}</button>
      <button id="forClient" type="button">${ico('Check',16)}${tr('Client review')}</button>
    </div>
    <label id="viewOption" hidden>${tr('View only')}<input id="viewOnly" type="checkbox" role="switch" ${mode==='view'?'checked':''}></label>` : ''}
    <p id="shareHint" aria-live="polite"></p>
    <label><span id="shareLabel"></span><input id="shareUrl" readonly spellcheck="false"></label>
    ${movie && at ? `<label class="atFrame"><input id="startHere" type="checkbox">${tr('Start at frame')} ${tc(at)}</label>` : ''}
    <footer><button class="light" id="nativeShare" ${navigator.share?'':'hidden'}>${tr('Send')}</button>
    <button class="primary" id="copy">${ico('Copy',16)} ${tr('Copy')}</button></footer>
    ${owner ? `<button class="row" id="rotate" type="button">${tr('Replace link and revoke the old one')}</button>` : ''}`)
  function show(next) {
    mode = next
    const team = mode === 'team'
    if (canChoose) {
      $('forTeam').setAttribute('aria-pressed',String(team))
      $('forClient').setAttribute('aria-pressed',String(!team))
      $('viewOption').hidden = team
    }
    $('shareHint').textContent = details[mode]
    $('shareLabel').textContent = team && reference
      ? tr('Comparison of ') + reference.version + tr(' and ') + movie.version
      : team ? tr('Team link') : mode === 'view' ? tr('View-only link') : tr('Client review link')
    if ($('startHere')) {
      const wrongCut = !team && latest.id !== movie.id
      $('startHere').parentElement.hidden = wrongCut
      if (wrongCut) $('startHere').checked = false
    }
    $('shareUrl').value = link(null, mode, $('startHere')?.checked ? at : null)
    if (owner) memo(key,mode)
  }
  if (canChoose) {
    const clientMode = () => show($('viewOnly').checked ? 'view' : 'client')
    on('forTeam', () => show('team'))
    on('forClient', clientMode)
    $('viewOnly').onchange = clientMode
  }
  show(mode)
  on('shareUrl', () => $('shareUrl').select())
  if ($('startHere')) $('startHere').onchange = () => show(mode)
  on('copy', () => copy($('shareUrl').value))
  on('nativeShare', async () => {
    try {
      await navigator.share({title:project.title,url:$('shareUrl').value})
      $('modal').close()
    } catch (e) { if (e.name !== 'AbortError') throw e }
  })
  if (owner) on('rotate', () => form(tr('Replace this link?'),
    `<p>${tr('Existing “')}${esc(names[mode])}${tr('” links to this project will stop working. Other links and comments will stay intact.')}</p>`,
    tr('Replace'), () => rotate(mode)))
}
