/**
 * Browser half: mirrors the shell column order while keeping content LTR.
 * The frame has no extension seat for moving columns, so this bundle reuses
 * its stable data markers and reverses the grid's inline axis.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-chat-list-right',
  factory() {
    const css = [
      '/* Mirror the three-column shell: sidebar becomes the rightmost column. */',
      'div:has(> [data-rightbar-col]):has(> [data-shell-overlay]) { direction: rtl; }',
      'div:has(> [data-rightbar-col]):has(> [data-shell-overlay]) > * { direction: ltr; }',
      '',
      '/* The right-hand tools panel now lives on the left, including in fullscreen. */',
      "div:has(> [data-rightbar-col]) > [data-rightbar-col] [data-sidebar-right-panel='fullscreen'] {",
      '  left: 0 !important;',
      '  right: auto !important;',
      '}',
      '/* Slide the tools panel from the left edge now that its column is leftmost. */',
      "div:has(> [data-rightbar-col]) > [data-rightbar-col] [data-sidebar-right-panel]:not([data-sidebar-right-open]) :is([data-dockkit-host='dock'], [data-dockkit-empty], [data-dockkit-divider]) {",
      '  transform: translateX(calc(-1 * var(--dsh-sidebar-width))) !important;',
      '}',
      '',
      '/* Resize handles assume the original column orientation. */',
      'div:has(> [data-rightbar-col]) > [data-side] { display: none !important; }',
      'div:has(> [data-rightbar-col])[data-dsh-resizing] { transition: none !important; }',
      '',
      '/* The navigation sidebar separator belongs on its new left edge. */',
      'div:has(> [data-rightbar-col]) > *:has([data-sidebar-toggle]) {',
      '  border-right: none !important;',
      '  border-left: 0.5px solid var(--dsw-alias-border-l3) !important;',
      '}',
      '',
      '/* Narrow-window drawer: open from and hide toward the right edge. */',
      'div:has(> [data-rightbar-col])[data-sidebar-drawer] > *:has([data-sidebar-toggle]) {',
      '  left: auto !important;',
      '  right: 0 !important;',
      '}',
      'div:has(> [data-rightbar-col])[data-sidebar-drawer][data-sidebar-collapsed] > *:has([data-sidebar-toggle]) {',
      '  transform: translateX(100%) !important;',
      '}',
    ].join('\n')

    function findFrame() {
      const col = document.querySelector('[data-rightbar-col]')
      const frame = col === null ? null : col.parentElement
      return frame !== null && frame.querySelector(':scope > [data-shell-overlay]') !== null ? frame : null
    }

    function attachLayout(ctx, frame) {
      const sidebarCol = Array.from(frame.children).find(child => child.querySelector('[data-sidebar-toggle]') !== null)
      const rightbarCol = frame.querySelector(':scope > [data-rightbar-col]')
      if (sidebarCol === undefined || rightbarCol === null) return null

      let instance
      try {
        const root = ctx.slots.entries('root').find(entry =>
          entry.store !== undefined && entry.children?.['sidebar'] !== undefined && entry.children?.['rightbar'] !== undefined)
        instance = root?.store?.create?.()
      } catch (error) {
        console.warn('chat-list-right: layout store unavailable', error)
        return null
      }
      const actions = instance?.actions
      if (typeof actions?.setSidebar !== 'function' || typeof actions?.setRightbar !== 'function') return null

      const makeHandle = (kind, label) => {
        const handle = document.createElement('div')
        handle.setAttribute('data-dsh-chat-list-resize', kind)
        handle.setAttribute('role', 'separator')
        handle.setAttribute('aria-orientation', 'vertical')
        handle.setAttribute('aria-label', label)
        Object.assign(handle.style, {
          position: 'absolute',
          top: '0',
          bottom: '0',
          width: '8px',
          marginLeft: '-4px',
          cursor: 'col-resize',
          zIndex: '11',
          touchAction: 'none',
          display: 'none',
        })
        frame.appendChild(handle)
        return handle
      }

      const sidebarHandle = makeHandle('sidebar', 'Resize chat list')
      const rightbarHandle = makeHandle('rightbar', 'Resize tools panel')
      let drag = null
      let raf = 0
      let alive = true

      const repairMirroredGrid = () => {
        const frameRect = frame.getBoundingClientRect()
        const sidebarRect = sidebarCol.getBoundingClientRect()
        if (sidebarRect.width > 0.5 && sidebarRect.right > frameRect.right + 1) {
          frame.style.direction = 'ltr'
          void frame.offsetWidth
          frame.style.direction = ''
        }
      }
      const update = () => {
        if (!alive) return
        repairMirroredGrid()
        const frameRect = frame.getBoundingClientRect()
        const sidebarRect = sidebarCol.getBoundingClientRect()
        const showSidebar = !frame.hasAttribute('data-sidebar-drawer')
          && !frame.hasAttribute('data-sidebar-collapsed')
          && sidebarRect.width > 0.5
        sidebarHandle.style.display = showSidebar ? 'block' : 'none'
        sidebarHandle.style.left = `${sidebarRect.left - frameRect.left}px`

        const rightbarRect = rightbarCol.getBoundingClientRect()
        const panel = rightbarCol.querySelector('[data-sidebar-right-panel]')
        const showRightbar = rightbarRect.width > 0.5
          && panel?.hasAttribute('data-sidebar-right-open') === true
          && !frame.hasAttribute('data-rightbar-fullscreen')
        rightbarHandle.style.display = showRightbar ? 'block' : 'none'
        rightbarHandle.style.left = `${rightbarRect.right - frameRect.left}px`
      }
      const scheduleUpdate = () => {
        if (raf !== 0 || !alive) return
        raf = requestAnimationFrame(() => {
          raf = 0
          update()
        })
      }

      const startDrag = (kind, handle) => (event) => {
        if (event.button !== 0 || drag !== null) return
        const source = kind === 'sidebar' ? sidebarCol : rightbarCol
        const base = source.getBoundingClientRect().width
        if (base <= 0.5) return
        drag = { kind, handle, pointerId: event.pointerId, startX: event.clientX, base }
        handle.setPointerCapture(event.pointerId)
        frame.setAttribute('data-dsh-resizing', '')
        event.preventDefault()
        event.stopPropagation()
      }
      const applyDrag = (clientX) => {
        if (drag === null) return
        const next = drag.kind === 'sidebar'
          ? drag.base + (drag.startX - clientX)
          : drag.base + (clientX - drag.startX)
        if (drag.kind === 'sidebar') actions.setSidebar(next)
        else actions.setRightbar(next)
        scheduleUpdate()
      }
      const moveDrag = (event) => {
        if (drag === null || event.pointerId !== drag.pointerId) return
        applyDrag(event.clientX)
      }
      const endDrag = (event) => {
        if (drag === null || event.pointerId !== drag.pointerId) return
        if (event.type === 'pointerup') applyDrag(event.clientX)
        const active = drag
        drag = null
        if (active.handle.hasPointerCapture(active.pointerId)) active.handle.releasePointerCapture(active.pointerId)
        frame.removeAttribute('data-dsh-resizing')
        scheduleUpdate()
      }

      sidebarHandle.addEventListener('pointerdown', startDrag('sidebar', sidebarHandle))
      rightbarHandle.addEventListener('pointerdown', startDrag('rightbar', rightbarHandle))
      for (const handle of [sidebarHandle, rightbarHandle]) {
        handle.addEventListener('pointermove', moveDrag)
        handle.addEventListener('pointerup', endDrag)
        handle.addEventListener('pointercancel', endDrag)
        handle.addEventListener('lostpointercapture', endDrag)
      }

      const resizeObserver = new ResizeObserver(scheduleUpdate)
      resizeObserver.observe(frame)
      resizeObserver.observe(sidebarCol)
      resizeObserver.observe(rightbarCol)
      const attributeObserver = new MutationObserver(scheduleUpdate)
      attributeObserver.observe(frame, {
        attributes: true,
        attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer', 'data-rightbar-fullscreen'],
      })
      const unsubscribe = typeof instance.subscribe === 'function' ? instance.subscribe(scheduleUpdate) : () => {}
      window.addEventListener('resize', scheduleUpdate)
      update()
      // Firefox can keep the mirrored grid tracks offset after its first layout.
      // The watchdog rechecks cheap box geometry so a stale placement self-heals.
      const watchdog = window.setInterval(update, 400)

      return () => {
        alive = false
        if (raf !== 0) cancelAnimationFrame(raf)
        window.clearInterval(watchdog)
        if (drag !== null) {
          const active = drag
          drag = null
          if (active.handle.hasPointerCapture(active.pointerId)) active.handle.releasePointerCapture(active.pointerId)
        }
        frame.removeAttribute('data-dsh-resizing')
        window.removeEventListener('resize', scheduleUpdate)
        unsubscribe()
        resizeObserver.disconnect()
        attributeObserver.disconnect()
        sidebarHandle.remove()
        rightbarHandle.remove()
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (typeof document === 'undefined') return
        ctx.effect(() => {
          const style = document.createElement('style')
          style.id = 'dsh-chat-list-right'
          style.textContent = css
          document.head.appendChild(style)
          let disposed = false
          let attached = false
          let detach = () => {}
          const tryAttach = () => {
            if (disposed || attached) return
            const frame = findFrame()
            if (frame === null) return
            const cleanup = attachLayout(ctx, frame)
            if (cleanup !== null) {
              attached = true
              detach = cleanup
              waiter.disconnect()
            }
          }
          const waiter = new MutationObserver(tryAttach)
          waiter.observe(document.documentElement, { childList: true, subtree: true })
          tryAttach()
          return () => {
            disposed = true
            waiter.disconnect()
            detach()
            style.remove()
          }
        }, 'chat-list-right: mirrored column layout')
      },
    }
  },
})
