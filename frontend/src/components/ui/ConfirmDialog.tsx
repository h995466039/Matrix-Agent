import { AlertTriangle } from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useRef,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useFocusTrap } from '../../hooks'

export interface ConfirmOptions {
  title: string
  body?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>

const ConfirmContext = createContext<ConfirmFn>(() => Promise.resolve(false))

interface PendingConfirm {
  options: ConfirmOptions
  resolve: (value: boolean) => void
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<PendingConfirm | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const bodyId = useId()

  const confirm = useCallback<ConfirmFn>(
    (options) =>
      new Promise<boolean>((resolve) => {
        setPending((current) => {
          current?.resolve(false)
          return { options, resolve }
        })
      }),
    [],
  )

  const resolve = useCallback(
    (value: boolean) => {
      setPending((current) => {
        current?.resolve(value)
        return null
      })
    },
    [],
  )

  useFocusTrap(Boolean(pending), panelRef, () => resolve(false))

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {pending
        ? createPortal(
            <div className="app-modal-layer" role="presentation">
              <div className="app-modal-scrim" aria-hidden="true" />
              <div
                ref={panelRef}
                className="app-confirm"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={pending.options.body ? bodyId : undefined}
                tabIndex={-1}
              >
                <span className="app-confirm__mark" aria-hidden="true">
                  <AlertTriangle size={18} />
                </span>
                <div className="app-confirm__copy">
                  <h2 id={titleId}>{pending.options.title}</h2>
                  {pending.options.body ? (
                    <p id={bodyId}>{pending.options.body}</p>
                  ) : null}
                </div>
                <div className="app-confirm__actions">
                  <button
                    type="button"
                    className="button button--ghost"
                    onClick={() => resolve(false)}
                  >
                    {pending.options.cancelLabel ?? '取消'}
                  </button>
                  <button
                    type="button"
                    className={`button ${
                      pending.options.danger ? 'button--danger' : 'button--primary'
                    }`}
                    onClick={() => resolve(true)}
                  >
                    {pending.options.confirmLabel ?? '确认'}
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </ConfirmContext.Provider>
  )
}

export function useConfirm() {
  return useContext(ConfirmContext)
}
