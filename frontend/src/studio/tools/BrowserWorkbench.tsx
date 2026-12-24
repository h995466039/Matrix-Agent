import { Globe } from 'lucide-react'
import { NoConversation } from './shared'

export default function BrowserWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可查看浏览器工具状态。" />
  }
  return (
    <div className="mt" aria-label="浏览器工作台">
      <div className="mt-scroll">
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon">
            <Globe size={22} aria-hidden="true" />
          </span>
          <strong>浏览器不可用</strong>
          <span>
            当前服务未配置隔离浏览器执行器，页面导航、元素选区、注释与 Console/Network 记录不可用；
            不会伪造页面记录或加载状态。请在工程任务中执行受控网页验证。
          </span>
        </div>
      </div>
    </div>
  )
}
