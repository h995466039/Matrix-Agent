import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react'

interface PageErrorBoundaryProps {
  children: ReactNode
  resetKey: string
}

interface PageErrorBoundaryState {
  error: Error | null
}

/**
 * Keeps one broken page from blanking the whole console. The boundary is keyed
 * by route, so navigating away and back resets it; the fallback also offers an
 * explicit retry.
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
    console.error('RELAY page render failed', error, info.componentStack)
  }

  private retry = () => {
    this.setState({ error: null })
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="page-error" role="alert">
        <div className="page-error__icon">
          <AlertTriangle size={22} aria-hidden="true" />
        </div>
        <div className="page-error__copy">
          <span className="mono-label">PAGE RENDER ERROR</span>
          <h1>这个页面没有正常加载</h1>
          <p>
            页面渲染时出现异常。其他页面和后台任务不受影响；可以重试当前页面或刷新控制台。
          </p>
          <pre>{this.state.error.message}</pre>
          <div className="page-error__actions">
            <button type="button" className="button button--primary" onClick={this.retry}>
              <RotateCcw size={14} aria-hidden="true" />
              重试页面
            </button>
            <button
              type="button"
              className="button"
              onClick={() => window.location.reload()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新控制台
            </button>
          </div>
        </div>
      </div>
    )
  }
}
