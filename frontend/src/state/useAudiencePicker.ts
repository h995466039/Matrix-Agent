import { useEffect, useState } from 'react'

/**
 * Audience dropdown behaviour: the open flag plus the two global listeners that
 * close it (pointer outside `.wr-audience`, Escape). Extracted so the composer
 * markup only has to read `open` and call `setOpen`.
 */
export function useAudiencePicker() {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.wr-audience')) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [open])

  useEffect(() => {
    if (!open) return
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [open])

  return { open, setOpen }
}