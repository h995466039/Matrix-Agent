import { Terminal } from 'lucide-react'
import { NoConversation } from './shared'

export default function TerminalWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可查看终端工具状态。" />
  }
  return (
    <div className="mt" aria-label="终端工作台">
      <div className="mt-scroll">
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon">
            <Terminal size={22} aria-hidden="true" />
          </span>
          <strong>终端不可用</strong>
          <span>
            当前服务未配置受控终端执行器（PTY/ConPTY），不会创建或回显伪造的终端输出。
            请在工程任务中使用受控命令执行，或在本机终端中操作。
          </span>
        </div>
      </div>
    </div>
  )
}
