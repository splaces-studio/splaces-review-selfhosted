import russian from './ru.js'

// Only the application shell is bound here, before any project data is loaded.
// Never translate text from a video, project, display name or review thread.
const root = document.documentElement
const key = 'sp_language'
const supported = ['en', 'ru']
let language = root.dataset.defaultLanguage === 'ru' ? 'ru' : 'en'
try {
  const saved = localStorage.getItem(key)
  if (supported.includes(saved)) language = saved
} catch { /* Private browsing can disable local storage. */ }

export const locale = () => language === 'ru' ? 'ru-RU' : 'en-US'
export function tr(english) {
  if (language === 'en') return english
  const label = english.trim()
  return Object.hasOwn(russian, label) ? english.replace(label, russian[label]) : english
}

// Older servers may send a Russian validation message.
const english = new Map(Object.entries(russian).map(([en, ru]) => [ru, en]))
export function apiMessage(message) {
  return typeof message === 'string' ? tr(english.get(message) ?? message) : ''
}

const bindings = []
const text = document.createTreeWalker(document, NodeFilter.SHOW_TEXT)
while (text.nextNode()) {
  const node = text.currentNode, source = node.data
  if (Object.hasOwn(russian, source.trim())) bindings.push(() => { node.data = tr(source) })
}
for (const el of document.querySelectorAll('[title],[aria-label],[placeholder],[alt]')) {
  for (const attr of ['title','aria-label','placeholder','alt']) {
    const source = el.getAttribute(attr)
    if (!source || !Object.hasOwn(russian, source)) continue
    bindings.push(() => {
      el.setAttribute(attr, tr(source))
      if (attr === 'title' && el.matches('button[data-i]')) el.setAttribute('aria-label', tr(source))
    })
  }
}
function refresh() {
  root.lang = language
  for (const apply of bindings) apply()
  document.querySelectorAll('.locale').forEach(languagePicker)
}
export function languagePicker(el) {
  el.setAttribute('role', 'group')
  el.setAttribute('aria-label', tr('Language'))
  if (!el.childElementCount) {
    for (const lang of supported) {
      const button = document.createElement('button')
      button.type = 'button'
      button.lang = lang
      button.textContent = lang.toUpperCase()
      button.title = lang === 'ru' ? 'Русский' : 'English'
      button.setAttribute('aria-label', button.title)
      button.onclick = () => {
        if (lang === language) return
        language = lang
        try { localStorage.setItem(key, lang) } catch {}
        refresh()
        root.dispatchEvent(new Event('review-language'))
      }
      el.append(button)
    }
  }
  for (const button of el.children) button.setAttribute('aria-pressed', String(button.lang === language))
}
export function onLanguageChange(fn) {
  root.addEventListener('review-language', fn)
}
refresh()
