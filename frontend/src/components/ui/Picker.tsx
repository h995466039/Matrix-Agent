import { Check, ChevronDown, Search } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

export interface PickerOption<T extends string = string> {
  value: T
  label: string
  description?: string
  disabled?: boolean
}

interface PickerProps<T extends string = string> {
  value: T
  options: Array<PickerOption<T>>
  onChange: (value: T) => void
  ariaLabel?: string
  id?: string
  placeholder?: string
  disabled?: boolean
  invalid?: boolean
  className?: string
  searchable?: boolean
  emptyLabel?: string
}

interface PopoverPosition {
  left: number
  top: number
  width: number
  maxHeight: number
}

const POPOVER_GAP = 6
const POPOVER_MAX_HEIGHT = 340
const VIEWPORT_MARGIN = 10

export function Picker<T extends string = string>({
  value,
  options,
  onChange,
  ariaLabel,
  id,
  placeholder = '—',
  disabled = false,
  invalid = false,
  className = '',
  searchable,
  emptyLabel = 'No options',
}: PickerProps<T>) {
  const generatedId = useId()
  const triggerId = id ?? `picker-${generatedId}`
  const listboxId = `${triggerId}-listbox`

  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [position, setPosition] = useState<PopoverPosition | null>(null)

  const selected = options.find((option) => option.value === value)
  const showSearch = searchable ?? options.length > 10
  // A native <dialog> is promoted to the top layer, so a portal into <body>
  // renders underneath it and cannot receive pointer events. Re-parent the
  // popover into the owning dialog while keeping fixed viewport coordinates.
  const portalTarget =
    triggerRef.current?.closest('dialog[open]') ?? document.body

  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    if (!normalized) return options
    return options.filter((option) =>
      `${option.label} ${option.description ?? ''}`.toLocaleLowerCase().includes(normalized),
    )
  }, [options, query])

  const enabledIndexes = useMemo(
    () => filtered.map((option, index) => (option.disabled ? -1 : index)).filter((index) => index >= 0),
    [filtered],
  )

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const desiredWidth = Math.max(rect.width, 210)
    const width = Math.min(desiredWidth, window.innerWidth - VIEWPORT_MARGIN * 2)
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, rect.left),
      window.innerWidth - width - VIEWPORT_MARGIN,
    )
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN
    const spaceAbove = rect.top - VIEWPORT_MARGIN
    const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow
    const maxHeight = Math.max(120, Math.min(POPOVER_MAX_HEIGHT, openAbove ? spaceAbove : spaceBelow))
    const top = openAbove ? rect.top - Math.min(maxHeight, POPOVER_MAX_HEIGHT) - POPOVER_GAP : rect.bottom + POPOVER_GAP
    setPosition({
      left,
      top: Math.max(VIEWPORT_MARGIN, top),
      width,
      maxHeight,
    })
  }, [])

  const close = useCallback((focusTrigger = true) => {
    setOpen(false)
    setQuery('')
    if (focusTrigger) window.requestAnimationFrame(() => triggerRef.current?.focus())
  }, [])

  const openMenu = useCallback(() => {
    if (disabled) return
    setQuery('')
    const selectedIndex = options.findIndex((option) => option.value === value)
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
    setOpen(true)
  }, [disabled, options, value])

  useEffect(() => {
    if (!open) return
    updatePosition()
    const frame = window.requestAnimationFrame(() => {
      updatePosition()
      if (showSearch) searchRef.current?.focus()
      else popoverRef.current?.focus()
    })
    const handleResize = () => updatePosition()
    const handleScroll = () => updatePosition()
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      close(false)
    }
    window.addEventListener('resize', handleResize)
    window.addEventListener('scroll', handleScroll, true)
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', handleResize)
      window.removeEventListener('scroll', handleScroll, true)
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [close, open, showSearch, updatePosition])

  useEffect(() => {
    if (!open) return
    const node = listRef.current?.querySelector<HTMLElement>(
      `[data-picker-index="${activeIndex}"]`,
    )
    node?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  const moveActive = (direction: 1 | -1) => {
    if (enabledIndexes.length === 0) return
    const current = enabledIndexes.indexOf(activeIndex)
    const next =
      current < 0
        ? enabledIndexes[0]
        : enabledIndexes[(current + direction + enabledIndexes.length) % enabledIndexes.length]
    if (next !== undefined) setActiveIndex(next)
  }

  const choose = (index: number) => {
    const option = filtered[index]
    if (!option || option.disabled) return
    onChange(option.value)
    close()
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        openMenu()
      }
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Tab') {
      close(false)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveActive(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveActive(-1)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      if (enabledIndexes[0] !== undefined) setActiveIndex(enabledIndexes[0])
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      const last = enabledIndexes[enabledIndexes.length - 1]
      if (last !== undefined) setActiveIndex(last)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      choose(activeIndex)
    }
  }

  return (
    <span className={`picker ${className}`.trim()}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className={`picker__trigger ${open ? 'is-open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={handleKeyDown}
      >
        <span className={`picker__value ${selected ? '' : 'is-placeholder'}`}>
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown size={14} aria-hidden="true" className="picker__chevron" />
      </button>

      {open && position
        ? createPortal(
            <div
              ref={popoverRef}
              className="picker-popover"
              style={{
                left: position.left,
                top: position.top,
                width: position.width,
                maxHeight: position.maxHeight,
              }}
              onKeyDown={handleKeyDown}
              tabIndex={-1}
            >
              {showSearch ? (
                <label className="picker-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    ref={searchRef}
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value)
                      setActiveIndex(0)
                    }}
                    placeholder="Search"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              ) : null}
              <ul
                ref={listRef}
                id={listboxId}
                role="listbox"
                aria-label={ariaLabel}
                className="picker-list"
              >
                {filtered.length === 0 ? (
                  <li className="picker-empty">{emptyLabel}</li>
                ) : (
                  filtered.map((option, index) => {
                    const isSelected = option.value === value
                    const isActive = index === activeIndex
                    return (
                      <li
                        key={option.value}
                        id={`${listboxId}-${index}`}
                        role="option"
                        aria-selected={isSelected}
                        aria-disabled={option.disabled || undefined}
                        data-picker-index={index}
                        className={`picker-option ${isSelected ? 'is-selected' : ''} ${
                          isActive ? 'is-active' : ''
                        } ${option.disabled ? 'is-disabled' : ''}`}
                        onPointerEnter={() => {
                          if (!option.disabled) setActiveIndex(index)
                        }}
                        onClick={() => choose(index)}
                      >
                        <span className="picker-option__copy">
                          <span className="picker-option__label">{option.label}</span>
                          {option.description ? (
                            <span className="picker-option__description">
                              {option.description}
                            </span>
                          ) : null}
                        </span>
                        {isSelected ? <Check size={14} aria-hidden="true" /> : null}
                      </li>
                    )
                  })
                )}
              </ul>
            </div>,
            portalTarget,
          )
        : null}
    </span>
  )
}
