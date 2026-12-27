(() => {
  const header = document.querySelector('.site-header')
  const onScroll = () => header?.classList.toggle('scrolled', window.scrollY > 8)
  onScroll()
  window.addEventListener('scroll', onScroll, { passive: true })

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

  // Product tour tabs
  const tabs = Array.from(document.querySelectorAll('.tour-tab'))
  const tourImage = document.getElementById('tourImage')
  const tourTitle = document.getElementById('tourTitle')
  const tourCaption = document.getElementById('tourCaption')
  const tourMediaBtn = document.getElementById('tourMediaBtn')
  let currentShot = {
    src: tourImage?.getAttribute('src') || '',
    title: tourTitle?.textContent || '',
    caption: tourCaption?.textContent || '',
  }

  const selectTab = (tab) => {
    if (!tab) return
    tabs.forEach((item) => {
      const active = item === tab
      item.classList.toggle('is-active', active)
      item.setAttribute('aria-selected', String(active))
      item.tabIndex = active ? 0 : -1
    })
    const kind = tab.dataset.kind || 'image'
    const src = kind === 'gif' ? 'assets/demo.gif' : tab.dataset.src || ''
    const title = tab.dataset.title || ''
    const caption = tab.dataset.caption || ''
    if (tourImage) {
      tourImage.src = src
      tourImage.alt = title
    }
    if (tourTitle) tourTitle.textContent = title
    if (tourCaption) tourCaption.textContent = caption
    currentShot = { src, title, caption }
    if (tourMediaBtn) {
      tourMediaBtn.style.cursor = kind === 'gif' ? 'default' : 'zoom-in'
      tourMediaBtn.setAttribute('aria-label', kind === 'gif' ? '当前为操作演示动图' : '放大查看当前截图')
    }
  }

  tabs.forEach((tab, index) => {
    tab.tabIndex = tab.classList.contains('is-active') ? 0 : -1
    tab.addEventListener('click', () => selectTab(tab))
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(event.key)) return
      event.preventDefault()
      const dir = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1
      const next = tabs[(index + dir + tabs.length) % tabs.length]
      next?.focus()
      selectTab(next)
    })
  })
  if (tabs.length) {
    const initial = tabs.find((tab) => tab.classList.contains('is-active')) || tabs[0]
    selectTab(initial)
  }

  // Lightbox
  const lightbox = document.getElementById('lightbox')
  const lightboxImg = document.getElementById('lightboxImg')
  const lightboxTitle = document.getElementById('lightboxTitle')
  const lightboxCaption = document.getElementById('lightboxCaption')
  const lightboxClose = document.getElementById('lightboxClose')

  const openLightbox = ({ src, title, caption }) => {
    if (!lightbox || !lightboxImg || !src) return
    lightboxImg.src = src
    lightboxImg.alt = title || ''
    if (lightboxTitle) lightboxTitle.textContent = title || ''
    if (lightboxCaption) lightboxCaption.textContent = caption || ''
    if (typeof lightbox.showModal === 'function') lightbox.showModal()
  }

  document.querySelectorAll('[data-full]').forEach((card) => {
    card.addEventListener('click', () => {
      openLightbox({
        src: card.dataset.full,
        title: card.dataset.title,
        caption: card.dataset.caption,
      })
    })
  })

  tourMediaBtn?.addEventListener('click', () => {
    const active = tabs.find((tab) => tab.classList.contains('is-active'))
    if (active?.dataset.kind === 'gif') return
    openLightbox(currentShot)
  })
  lightboxClose?.addEventListener('click', () => lightbox?.close())
  lightbox?.addEventListener('click', (event) => {
    if (event.target === lightbox) lightbox.close()
  })

  // Hero inline demo video: pause offscreen and respect reduced motion
  const heroDemo = document.getElementById('heroDemo')
  let heroDemoVisible = true
  const syncHeroDemo = () => {
    if (!heroDemo) return
    if (heroDemoVisible) heroDemo.play().catch(() => {})
    else heroDemo.pause()
  }
  if (heroDemo) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      heroDemo.pause()
      heroDemo.removeAttribute('autoplay')
    } else if ('IntersectionObserver' in window) {
      const demoObserver = new IntersectionObserver(
        (entries) => {
          heroDemoVisible = entries[0]?.isIntersecting ?? true
          syncHeroDemo()
        },
        { threshold: 0.08 },
      )
      demoObserver.observe(heroDemo)
    }
  }

  // On-demand demo video dialog
  const demoDialog = document.getElementById('demoDialog')
  const demoVideo = document.getElementById('demoVideo')
  const demoClose = document.getElementById('demoClose')
  let demoDialogOpen = false
  document.querySelectorAll('.js-play-demo').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!demoDialog || !demoVideo) return
      heroDemo?.pause()
      const source = demoVideo.querySelector('source[data-src]')
      if (source && !source.getAttribute('src')) {
        source.setAttribute('src', source.dataset.src || '')
        demoVideo.load()
      }
      if (typeof demoDialog.showModal === 'function') demoDialog.showModal()
      demoDialogOpen = true
      demoVideo.play().catch(() => {})
    })
  })
  demoClose?.addEventListener('click', () => demoDialog?.close())
  demoDialog?.addEventListener('click', (event) => {
    if (event.target === demoDialog) demoDialog.close()
  })
  demoDialog?.addEventListener('close', () => {
    demoDialogOpen = false
    demoVideo?.pause()
    if (demoVideo) demoVideo.currentTime = 0
    if (!demoDialogOpen) {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
      syncHeroDemo()
    }
  })

  // Pointer spotlight on cards (hover devices only)
  if (window.matchMedia && window.matchMedia('(hover: hover)').matches) {
    document.querySelectorAll('.adv-card, .card').forEach((card) => {
      card.addEventListener('pointermove', (event) => {
        const rect = card.getBoundingClientRect()
        card.style.setProperty('--mx', `${event.clientX - rect.left}px`)
        card.style.setProperty('--my', `${event.clientY - rect.top}px`)
      })
    })
  }

  // Copy buttons
  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.querySelector(btn.dataset.copy)
      if (!target) return
      const text = target.innerText
      const old = btn.textContent
      try {
        await navigator.clipboard.writeText(text)
        btn.textContent = '已复制'
      } catch {
        const range = document.createRange()
        range.selectNodeContents(target)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        btn.textContent = '已选中'
      }
      setTimeout(() => (btn.textContent = old), 1600)
    })
  })

  // Reveal on scroll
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
      { rootMargin: '0px 0px -6% 0px', threshold: 0.06 },
    )
    revealItems.forEach((item, index) => {
      item.style.transitionDelay = `${Math.min(index % 3, 2) * 55}ms`
      observer.observe(item)
    })
  }
})()
