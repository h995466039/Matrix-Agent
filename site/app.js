(() => {
  const root = document.documentElement
  const storageKey = 'matrix-landing-theme'
  const toggle = document.getElementById('themeToggle')

  const applyTheme = (theme) => {
    if (theme === 'dark') root.dataset.theme = 'dark'
    else delete root.dataset.theme
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0a1213' : '#f5f8f6')
  }

  let saved = null
  try {
    saved = localStorage.getItem(storageKey)
  } catch {}
  if (saved === 'dark' || saved === 'light') {
    applyTheme(saved)
  } else {
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    applyTheme(prefersDark ? 'dark' : 'light')
  }

  toggle?.addEventListener('click', () => {
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark'
    applyTheme(next)
    try {
      localStorage.setItem(storageKey, next)
    } catch {}
  })

  const menuToggle = document.getElementById('menuToggle')
  const nav = document.getElementById('nav')
  menuToggle?.addEventListener('click', () => {
    const open = nav?.classList.toggle('open')
    menuToggle.setAttribute('aria-expanded', String(Boolean(open)))
  })
  nav?.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => {
      nav.classList.remove('open')
      menuToggle?.setAttribute('aria-expanded', 'false')
    })
  })

  const header = document.querySelector('.site-header')
  const onScroll = () => header?.classList.toggle('scrolled', window.scrollY > 8)
  onScroll()
  window.addEventListener('scroll', onScroll, { passive: true })

  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.querySelector(btn.dataset.copy)
      if (!target) return
      const text = target.innerText
      try {
        await navigator.clipboard.writeText(text)
        const old = btn.textContent
        btn.textContent = '已复制'
        setTimeout(() => (btn.textContent = old), 1600)
      } catch {
        const range = document.createRange()
        range.selectNodeContents(target)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        btn.textContent = '已选中'
        setTimeout(() => (btn.textContent = '复制'), 1600)
      }
    })
  })

  const lightbox = document.getElementById('lightbox')
  const lightboxImg = document.getElementById('lightboxImg')
  const lightboxTitle = document.getElementById('lightboxTitle')
  const lightboxCaption = document.getElementById('lightboxCaption')
  const lightboxClose = document.getElementById('lightboxClose')
  document.querySelectorAll('.shot-card[data-full]').forEach((card) => {
    card.addEventListener('click', () => {
      if (!lightbox || !lightboxImg) return
      lightboxImg.src = card.dataset.full || ''
      lightboxImg.alt = card.dataset.title || ''
      if (lightboxTitle) lightboxTitle.textContent = card.dataset.title || ''
      if (lightboxCaption) lightboxCaption.textContent = card.dataset.caption || ''
      if (typeof lightbox.showModal === 'function') lightbox.showModal()
    })
  })
  lightboxClose?.addEventListener('click', () => lightbox?.close())
  lightbox?.addEventListener('click', (event) => {
    if (event.target === lightbox) lightbox.close()
  })

  const revealItems = document.querySelectorAll('.reveal')
  if (!('IntersectionObserver' in window)) {
    revealItems.forEach((item) => item.classList.add('visible'))
  } else {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('visible')
            observer.unobserve(entry.target)
          }
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.08 },
    )
    revealItems.forEach((item, index) => {
      item.style.transitionDelay = `${Math.min(index % 3, 2) * 60}ms`
      observer.observe(item)
    })
  }
})()
