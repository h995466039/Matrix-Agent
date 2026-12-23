import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  Bot,
  Boxes,
  ChevronDown,
  Clock,
  Cpu,
  Globe,
  Keyboard,
  Library,
  PanelLeft,
  Search,
  Shield,
  Sun,
  Terminal,
  Users,
  Workflow,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import type { StudioPage } from '../types'
import SshSettings from '../tools/SshSettings'
import { PageDialog } from './ui'
import { AccessSettings } from './settings/SettingsAccess'
import { ModelsSettings, ProfilesSettings, ProvidersSettings } from './settings/SettingsCatalog'
import { KeysSettings, LayoutSettings, LookSettings } from './settings/SettingsLook'

interface SettingsNavItem {
  key: string
  label: string
  icon: LucideIcon
  keywords: string
  external?: StudioPage
}

interface SettingsNavGroup {
  heading: string
  items: SettingsNavItem[]
}

const SETTINGS_GROUPS: SettingsNavGroup[] = [
  {
    heading: '界面',
    items: [
      {
        key: 'look',
        label: '外观',
        icon: Sun,
        keywords: '主题 白色 深色 跟随系统 字号 文字大小 阅读 动效 动画 reduced motion',
      },
      {
        key: 'layout',
        label: '窗口与侧栏',
        icon: PanelLeft,
        keywords: '导航 工作台 左侧栏 右侧栏 侧边栏 展开 宽度 面板 终端 抽屉',
      },
      {
        key: 'keys',
        label: '快捷键',
        icon: Keyboard,
        keywords: '键盘 命令 搜索 切换 发送 引用 插话',
      },
    ],
  },
  {
    heading: '智能与模型',
    items: [
      {
        key: 'agents',
        label: '智能体 · Agents',
        icon: Users,
        keywords: 'Agent 成员 引擎 harness 职责 提示词 权限 请求',
      },
      {
        key: 'bots',
        label: 'Bots',
        icon: Bot,
        keywords: '机器人 助手 角色 模板 提示词 工具 项目 权限',
      },
      {
        key: 'models',
        label: '模型',
        icon: Cpu,
        keywords: '模型 引擎 GPT DeepSeek 多模态 推理强度 视觉 图片 探测 上下文',
      },
      {
        key: 'providers',
        label: '供应商',
        icon: Globe,
        keywords: '探测 导入 接口 密钥 API OpenAI Anthropic Gemini Ollama DeepSeek provider',
      },
    ],
  },
  {
    heading: '协作',
    items: [
      {
        key: 'spaces',
        label: '协作空间',
        icon: Boxes,
        keywords: '项目 工作树 交换 目录 成员 绑定',
        external: 'spaces',
      },
      {
        key: 'orchestration',
        label: '编排',
        icon: Workflow,
        keywords: '流程 节点 依赖 运行 审批 多智能体 工作流',
        external: 'orchestration',
      },
      {
        key: 'automations',
        label: '自动化',
        icon: Clock,
        keywords: '提醒 Bot 通知 任务 触发 定时',
        external: 'automations',
      },
    ],
  },
  {
    heading: '开发环境',
    items: [
      {
        key: 'ssh',
        label: 'SSH 主机',
        icon: Terminal,
        keywords: '终端 远程 连接 主机 密钥 ssh',
      },
      {
        key: 'library',
        label: '技能库',
        icon: Library,
        keywords: 'Skills MCP 服务器 工具 命令 作用范围 授权',
        external: 'library',
      },
      {
        key: 'access',
        label: '权限与连接',
        icon: Shield,
        keywords: 'MCP 范围 安全 工作树 授权 离线 项目 成员 权限 连接',
      },
    ],
  },
]

const ALL_ITEMS = SETTINGS_GROUPS.flatMap((group) => group.items)

export default function SettingsPage() {
  const actions = useStudioActions()
  const section = useStudio((s) => s.settingsSection)
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    const media = window.matchMedia('(max-width: 555px)')
    const update = () => setCollapsed(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  const currentItem = ALL_ITEMS.find((item) => item.key === section) ?? ALL_ITEMS[0]
  const activeKey = currentItem.key

  const normalized = query.trim().toLowerCase()
  const visibleGroups = useMemo(
    () =>
      SETTINGS_GROUPS.map((group) => ({
        heading: group.heading,
        items: group.items.filter(
          (item) =>
            !normalized ||
            `${item.label} ${item.keywords} ${item.key}`.toLowerCase().includes(normalized),
        ),
      })).filter((group) => group.items.length > 0),
    [normalized],
  )

  const selectItem = (item: SettingsNavItem) => {
    if (item.external) actions.openPage(item.external)
    else actions.setSettingsSection(item.key)
  }

  const renderContent = (): ReactNode => {
    if (currentItem.external) {
      return (
        <section>
          <h3>{currentItem.label}</h3>
          <div className="pref-group">
            <div className="pref-row">
              <div className="stack flex">
                <b>{currentItem.label}已移至独立页面</b>
                <small>该工作区使用整页布局，包含列表、详情与新建表单。</small>
              </div>
              <button
                type="button"
                className="btn primary"
                onClick={() => actions.openPage(currentItem.external!)}
              >
                打开{currentItem.label}
              </button>
            </div>
          </div>
        </section>
      )
    }
    switch (activeKey) {
      case 'look':
        return <LookSettings />
      case 'layout':
        return <LayoutSettings />
      case 'keys':
        return <KeysSettings />
      case 'agents':
        return <ProfilesSettings kind="agent" />
      case 'bots':
        return <ProfilesSettings kind="bot" />
      case 'models':
        return <ModelsSettings />
      case 'providers':
        return <ProvidersSettings />
      case 'ssh':
        return <SshSettings />
      case 'access':
        return <AccessSettings />
      default:
        return <LookSettings />
    }
  }

  return (
    <PageDialog className="preferences">
      <div className="modal-body">
        <div className={`prefs-shell ${collapsed ? 'short-nav' : ''}`}>
          <nav aria-label="设置分类" className="prefs-nav">
            <div className="between">
              <b>设置</b>
              <button
                type="button"
                className="icon"
                aria-label={collapsed ? '展开设置导航' : '收起设置导航'}
                aria-expanded={!collapsed}
                title={collapsed ? '展开设置导航' : '收起设置导航'}
                onClick={() => setCollapsed((value) => !value)}
              >
                <PanelLeft size={16} />
              </button>
            </div>
            <label className="pref-search">
              <Search size={16} />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索设置"
                aria-label="搜索设置"
                autoComplete="off"
              />
            </label>
            <div className="pref-categories">
              {visibleGroups.map((group) => (
                <details
                  className="pref-category"
                  open
                  key={`${group.heading}-${normalized || 'all'}`}
                >
                  <summary>
                    {group.heading}
                    <ChevronDown size={12} />
                  </summary>
                  {group.items.map((item) => {
                    const ItemIcon = item.icon
                    return (
                      <button
                        type="button"
                        key={item.key}
                        title={item.label}
                        aria-label={item.label}
                        aria-current={activeKey === item.key ? 'true' : undefined}
                        onClick={() => selectItem(item)}
                      >
                        <ItemIcon size={17} />
                        <span>{item.label}</span>
                      </button>
                    )
                  })}
                </details>
              ))}
              {visibleGroups.length === 0 ? (
                <p className="page-nav-empty">没有匹配的设置</p>
              ) : null}
            </div>
            <button
              type="button"
              className="pref-back"
              aria-label="返回工作区"
              title="返回工作区"
              onClick={actions.closePage}
            >
              <ArrowLeft size={16} />
              <span>返回工作区</span>
              <kbd>Esc</kbd>
            </button>
          </nav>

          <div className="prefs-main">
            <header className="between">
              <h2 id="prefTitle">{currentItem.label}</h2>
              <button
                type="button"
                className="icon"
                aria-label="关闭设置"
                title="关闭设置"
                onClick={actions.closePage}
              >
                <X size={18} />
              </button>
            </header>
            <div id="prefContent" data-page={activeKey}>
              {renderContent()}
            </div>
          </div>
        </div>
      </div>
    </PageDialog>
  )
}
