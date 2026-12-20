import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react'

interface PageErrorBoundaryProps {
  children: ReactNode
  /**
   * Identity of the view being guarded (mission id, drawer mode, ...). When it
   * changes the boundary clears its error so navigating away from a broken view
   * recovers without a full reload.
   */
  resetKey: string
}

interface PageErrorBoundaryState {
  error: Error | null
}

function isEnglish(): boolean {
  try {
    return window.localStorage.getItem('relay.locale') === 'en'
  } catch {
    return false
  }
}

function copy() {
  return isEnglish()
    ? {
        kicker: 'VIEW RENDER ERROR',
        title: 'This view failed to render',
        detail:
          'Something threw while rendering this view. Other views and background runs are unaffected. Retry the view, or reload the console.',
        retry: 'Retry view',
        reload: 'Reload console',
      }
    : {
        kicker: 'VIEW RENDER ERROR',
        title: '这个视图没有正常加载',
        detail:
          '视图渲染时出现异常。其他视图和后台任务不受影响；可以重试当前视图，或刷新控制台。',
        retry: '重试视图',
        reload: '刷新控制台',
      }
}

/**
 * Keeps one broken view (the war-room canvas, a drawer) from blanking the whole
 * console. Mount it once at the root and once around the canvas, keyed by the
 * current mission.
 */
export class PageErrorBoundary extends Component<
  PageErrorBoundaryProps,
  PageErrorBoundaryState
> {
  state: PageErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): PageErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Matrix Agent view render failed', error, info.componentStack)
  }

  componentDidUpdate(previous: PageErrorBoundaryProps): void {
    if (this.state.error && previous.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  private retry = () => {
    this.setState({ error: null })
  }

  render() {
    if (!this.state.error) return this.props.children
    const text = copy()
    return (
      <div className="page-error" role="alert" aria-live="assertive">
        <div className="page-error__card">
          <span className="page-error__icon" aria-hidden="true">
            <AlertTriangle size={20} />
          </span>
          <span className="mono-label">{text.kicker}</span>
          <h1>{text.title}</h1>
          <p>{text.detail}</p>
          <pre>{this.state.error.message}</pre>
          <div className="page-error__actions">
            <button type="button" className="button button--primary" onClick={this.retry}>
              <RotateCcw size={14} aria-hidden="true" />
              {text.retry}
            </button>
            <button type="button" className="button" onClick={() => window.location.reload()}>
              <RefreshCw size={14} aria-hidden="true" />
              {text.reload}
            </button>
          </div>
        </div>
      </div>
    )
  }
}
