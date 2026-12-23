# 前端素材与动效资源索引（AI Quick Index）

- 最后核对：2026-12-21
- 适用范围：Matrix Agent / RELAY 前端改造、视觉升级、动效升级
- 当前技术栈：React 19 + TypeScript + Vite + Tauri 2 + 原生 CSS（无 Tailwind）
- 已在使用：`lucide-react`、`@fontsource-variable/instrument-sans`、`@fontsource/ibm-plex-mono`
- 使用原则：默认深色、Calm control plane、状态驱动动效、不引入 3D/WebGL
- 检索标签：`icon` `illustration` `asset` `component` `motion` `animation` `design token` `license` `图标` `插画` `素材` `组件` `动效` `许可`

> 这份文档给 AI 和人共同使用。改造前先读“AI 快速使用协议”和“30 秒选型表”，再按需跳转到对应分类；不要一次把所有库都装进来。

## 0. AI 快速使用协议

1. **先查现有依赖**：先看 `frontend/package.json` 和现有 CSS 变量，不要重复引入同功能库或第二套 token 体系。
2. **优先小依赖**：先用原生 CSS / View Transitions API，再选 headless 组件，最后才考虑完整 UI 库。
3. **保持视觉基线**：默认深色、克制、信息优先；动效必须表达状态变化或因果关系，不做无意义装饰。
4. **遵守无障碍**：所有动效同时支持 `prefers-reduced-motion` 和应用内的“减少动效”设置；交互组件必须有键盘焦点与可读标签。
5. **许可先于安装**：优先 MIT / Apache-2.0 / ISC / CC0；CC BY 4.0 必须记录署名；CC BY-SA 4.0 注意传染性；非开源或混合授权资源先确认。
6. **记录来源**：新增依赖或素材时，在 PR 或对应文档里写清名称、许可、来源链接和用途。
7. **不要引入 3D**：Three.js、WebGL、3D 素材和 3D 动效当前不在范围内，除非用户明确要求。

## 1. 30 秒选型表

| 需求 / 检索关键词 | 首选 | 备选 | 注意 |
|---|---|---|---|
| 操作图标 / 工具图标 (`icon`, `svg`, `toolbar`) | `lucide-react`（ISC，已装） | Tabler Icons、Phosphor、Iconoir（均 MIT） | Font Awesome 图标需 CC BY 4.0 署名 |
| 品牌 / 平台 logo (`brand`, `logo`, `social`) | Simple Icons（CC0，商标仍受保护） | Iconify 聚合查询 | 不要用来历不明的品牌 SVG |
| 空状态 / 引导插画 (`illustration`, `empty state`, `onboarding`) | Open Peeps、Humaaans（CC0） | illlustrations 旧版（CC0）、unDraw（自定义免费） | unDraw 禁止 AI 训练/打包转售 |
| 头像 (`avatar`, `identicon`, `profile`) | DiceBear（核心 MIT，风格多为 CC0 / CC BY 4.0） | 本地生成 SVG | 逐个 avatar style 看许可 |
| Emoji (`emoji`, `unicode`, `reaction`) | OpenMoji（CC BY-SA 4.0） | Noto Emoji（OFL 1.1） | CC BY-SA 有相同方式共享要求 |
| 背景 / 纹理 (`pattern`, `background`, `texture`) | Hero Patterns（CC BY 4.0，需署名） | Paper Shaders（Apache-2.0，动态背景） | 桌面工作台优先静态、低干扰背景 |
| 配色 / 设计变量 (`color`, `token`, `theme`) | 现有 CSS 变量 + Radix Colors（MIT） | Open Props、Open Color（均 MIT） | 不要并存两套语义色 |
| 字体 (`font`, `type`, `variable`) | Fontsource（已装） | Google Fonts | 逐字体核对 OFL / Apache 等许可 |
| 无样式交互组件 (`headless`, `dialog`, `menu`, `a11y`) | Radix Primitives（MIT） | Base UI（MIT）、React Aria Components（Apache-2.0）、Ariakit（MIT） | 不要重复造焦点管理和键盘交互 |
| 复制即用组件 (`copy-paste`, `shadcn`, `form`) | shadcn/ui（MIT） | Origin UI、Magic UI、HyperUI（均 MIT） | 本项目无 Tailwind，复制后需改原生 CSS |
| 完整 UI 组件库 (`ui kit`, `enterprise`, `table`) | Mantine（MIT） | Chakra UI、MUI、Ant Design（MIT）、HeroUI（Apache-2.0） | 整库会改变视觉语言，慎用 |
| 桌面工作台能力 (`command`, `toast`, `drawer`, `resize`, `virtual`) | cmdk、Sonner、Vaul、react-resizable-panels（均 MIT） | Floating UI、TanStack Virtual（均 MIT） | 先复用现有状态与路由 |
| 图表 / 数据面板 (`chart`, `dashboard`, `kpi`) | Tremor（Apache-2.0） | 现有 SVG / Canvas | 不引入重型图表库，除非确有多图表需求 |
| React 动效 (`animation`, `transition`, `micro-interaction`) | Motion（MIT） | AutoAnimate（MIT）、GSAP（免费但非 OSI，已有 skills） | 优先 `transform` / `opacity`，遵守减少动效 |
| 滚动动效 (`scroll`, `parallax`, `pin`) | GSAP ScrollTrigger（已有 skills） | Lenis（MIT） | 桌面工作台慎用全局滚动劫持 |
| 页面 / 路由转场 (`page transition`, `route`) | View Transitions API（原生） | Motion；Barba.js（MIT，多页站） | 先确认 Tauri/WebView 兼容性 |
| 插画 / 图标动效 (`lottie`, `rive`, `loading`) | Lottie Web / lottie-react（MIT） | Rive React（MIT runtime） | 素材逐个看作者授权，控制体积 |
| 轮播 (`carousel`, `slider`, `swipe`) | Embla Carousel（MIT） | Swiper（MIT） | 桌面工作台优先列表或分栏 |
| CSS 小动效 (`hover`, `fade`, `shake`) | 手写 CSS | Animate.css（MIT） | 少用预设弹跳，避免廉价感 |

## 2. 图标

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| Lucide | ISC（部分 Feather 衍生 MIT） | `icon` `svg` `outline` `toolbar` | https://lucide.dev | 项目已用 `lucide-react`；优先继续使用 |
| Tabler Icons | MIT | `icon` `dense` `outline` `dashboard` | https://tabler.io/icons | 数量大、线性风格统一，适合高密度工作台 |
| Phosphor Icons | MIT | `icon` `weight` `fill` `duotone` | https://phosphoricons.com | 多字重，适合状态与空态图标 |
| Iconoir | MIT | `icon` `minimal` `line` | https://iconoir.com | 极简线性图标 |
| Remix Icon | Apache-2.0 | `icon` `system` `media` `map` | https://remixicon.com | 系统 / 媒体类覆盖全 |
| Heroicons | MIT | `icon` `tailwind` `solid` `outline` | https://heroicons.com | Tailwind 生态常用，但 SVG 可独立使用 |
| Material Symbols | Apache-2.0 | `icon` `google` `variable` | https://fonts.google.com/icons | Google 风格，支持可变字重 |
| Fluent UI System Icons | MIT | `icon` `windows` `fluent` | https://github.com/microsoft/fluentui-system-icons | 适合 Windows / Tauri 桌面质感 |
| Simple Icons | CC0-1.0（商标另计） | `brand` `logo` `social` | https://simpleicons.org | 品牌图标；商标权不随 CC0 授予 |
| Iconify | MIT（聚合器） | `icon` `aggregate` `api` | https://iconify.design | 聚合 200+ 图标集；各集合许可不同，逐项确认 |
| Font Awesome Free | 图标 CC BY 4.0 / 字体 OFL 1.1 / 代码 MIT | `icon` `fa` `brand` | https://fontawesome.com/license/free | 图标必须署名；优先用 Lucide 替代 |
| SVG Repo | 混合许可 | `svg` `download` `aggregate` | https://www.svgrepo.com | 下载前按 CC0 / MIT / Apache 过滤 |

## 3. 素材、插画、背景、配色、字体

### 3.1 插画 / Emoji / 头像

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| Open Peeps | CC0 | `illustration` `people` `hand-drawn` | https://www.openpeeps.com | 人物拼装插画，适合空状态 / 引导页 |
| Humaaans | CC0 | `illustration` `people` `mix-match` | https://www.humaaans.com | 可混搭人物与场景 |
| illlustrations | 旧版 CC0；新版另授权 | `illustration` `open-source` `legacy` | https://illlustrations.co | 只选明确标注 Legacy / CC0 的包 |
| unDraw | 自定义免费许可 | `illustration` `empty-state` `onboarding` | https://undraw.co/license | 产品界面可用；禁止 AI 训练、打包转售 |
| OpenMoji | CC BY-SA 4.0 | `emoji` `icon` `unicode` | https://openmoji.org | 修改 / 衍生需同协议共享 |
| Noto Emoji | OFL 1.1 | `emoji` `google` `font` | https://github.com/googlefonts/noto-emoji | Google 风格 emoji 字体 / 矢量 |
| DiceBear | 核心 MIT；风格多为 CC0 / CC BY 4.0 | `avatar` `identicon` `profile` | https://www.dicebear.com | 逐个 style 看许可；有少量作者自定义条款 |

### 3.2 背景 / 纹理 / 配色 / 设计变量

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| Hero Patterns | CC BY 4.0 | `pattern` `svg` `background` | https://heropatterns.com | 可平铺 SVG 背景；必须署名 |
| Paper Shaders | Apache-2.0 | `shader` `gradient` `animated background` | https://shaders.paper.design | `@paper-design/shaders-react`；动效要克制 |
| Open Props | MIT | `tokens` `css` `variables` | https://open-props.style | 原生 CSS 设计变量，适合无 Tailwind 项目 |
| Radix Colors | MIT | `color` `scale` `dark-mode` `a11y` | https://www.radix-ui.com/colors | 深色 / 浅色语义色阶，优先复用 |
| Open Color | MIT | `color` `palette` | https://yeun.github.io/open-color/ | 简洁调色板，适合快速起稿 |

### 3.3 字体 / 图片

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| Fontsource | MIT 包；字体各自授权 | `font` `self-host` `variable` | https://fontsource.org | 项目已用；`@fontsource-variable/...` |
| Google Fonts | 逐字体 OFL / Apache 等 | `font` `display` `text` | https://fonts.google.com | 下载前看具体字体许可 |
| Unsplash | Unsplash License（非开源） | `photo` `hero` `editorial` | https://unsplash.com/license | 免费但有平台限制；注意人物 / 商标 |
| Pexels | Pexels License（非开源） | `photo` `stock` | https://www.pexels.com/license/ | 免费图库；不可暗示背书或转售原图 |
| Openverse | 开放搜索；媒体逐项授权 | `cc` `image` `audio` | https://openverse.org | 搜 CC / 公有领域素材，逐条核对 |

## 4. 组件

### 4.1 Headless / 无障碍底座

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| Radix Primitives | MIT | `headless` `dialog` `menu` `a11y` | https://www.radix-ui.com/primitives | React 无样式底座；`@radix-ui/react-*` |
| Base UI | MIT | `headless` `react` `accessible` | https://base-ui.com | React 19 友好；`@base-ui/react` |
| React Aria Components | Apache-2.0 | `a11y` `aria` `combobox` `keyboard` | https://react-spectrum.adobe.com/react-aria/ | 复杂交互 / 键盘 / 焦点；`react-aria-components` |
| Ariakit | MIT | `a11y` `combobox` `dialog` `tooltip` | https://ariakit.com | React 无障碍组件；`@ariakit/react` |
| Headless UI | MIT | `tailwind` `dialog` `listbox` | https://headlessui.com | React / Vue 无样式组件；`@headlessui/react` |
| Ark UI | MIT | `multi-framework` `headless` | https://ark-ui.com | React / Vue / Solid / Svelte；`@ark-ui/react` |

### 4.2 复制即用 / 设计感组件

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| shadcn/ui | MIT | `copy-paste` `radix` `tailwind` | https://ui.shadcn.com | 高质量组件源码；本项目无 Tailwind，复制后需改原生 CSS |
| Origin UI | MIT | `copy-paste` `forms` `variants` | https://originui.com | 表单 / 变体丰富；基于 Tailwind |
| Magic UI | MIT | `animated` `marketing` `effects` | https://magicui.design | 营销页 / 动效组件；基于 Tailwind + Motion |
| HyperUI | MIT | `tailwind` `marketing` `sections` | https://www.hyperui.dev | 营销页区块；Tailwind |
| DaisyUI | MIT | `tailwind` `components` `theme` | https://daisyui.com | Tailwind 组件类；非 Tailwind 项目不建议引入 |

### 4.3 完整组件库

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| Mantine | MIT | `react` `ui-kit` `hooks` | https://mantine.dev | React 完整组件库 + hooks |
| Chakra UI | MIT | `react` `ui-kit` `theme` | https://chakra-ui.com | 主题系统完整 |
| MUI | MIT | `react` `material` `enterprise` | https://mui.com | Material Design 生态 |
| Ant Design | MIT | `react` `enterprise` `table` | https://ant.design | 企业中后台 / 表格密集场景 |
| HeroUI | Apache-2.0 | `react` `modern` `accessible` | https://www.heroui.com | 原 NextUI，现代 React 组件库 |
| Radix Themes | MIT | `radix` `theme` `ready-made` | https://www.radix-ui.com/themes | Radix 的成品主题层 |

### 4.4 桌面工作台 / 数据组件

| 资源 | 许可 | 关键词 / 最适合 | 入口 | 备注 |
|---|---|---|---|---|
| Floating UI | MIT | `positioning` `tooltip` `popover` | https://floating-ui.com | 浮层定位；`@floating-ui/react` |
| cmdk | MIT | `command palette` `search` `shortcut` | https://cmdk.paco.me | ⌘K 命令面板；`cmdk` |
| Sonner | MIT | `toast` `notification` `feedback` | https://sonner.emilkowal.ski | 轻量 toast；`sonner` |
| Vaul | MIT | `drawer` `bottom-sheet` `mobile` | https://vaul.emilkowal.ski | 抽屉 / 底部面板；`vaul` |
| TanStack Virtual | MIT | `virtual list` `table` `performance` | https://tanstack.com/virtual | 长列表虚拟化；`@tanstack/react-virtual` |
| react-resizable-panels | MIT | `split pane` `resizable` `layout` | https://react-resizable-panels.vercel.app | 可拖拽分栏；桌面工作台适合 |
| Tremor | Apache-2.0 | `chart` `dashboard` `kpi` | https://tremor.so | 仪表盘 / 图表；`@tremor/react` |

### 4.5 Vue / Svelte（非当前栈，备用）

| 资源 | 许可 | 关键词 / 最适合 | 入口 |
|---|---|---|---|
| Nuxt UI | MIT | `vue` `nuxt` `ui-kit` | https://ui.nuxt.com |
| Reka UI | MIT | `vue` `headless` `a11y` | https://reka-ui.com |
| shadcn-vue | MIT | `vue` `copy-paste` | https://www.shadcn-vue.com |
| Bits UI | MIT | `svelte` `headless` `a11y` | https://bits-ui.com |
| Melt UI | MIT | `svelte` `headless` | https://melt-ui.com |
| Skeleton | MIT | `svelte` `ui-kit` | https://www.skeleton.dev |

## 5. 动效库

| 库 | 许可 | 关键词 / 用途 | 安装 / 入口 | 备注 |
|---|---|---|---|---|
| Motion | MIT | `react` `spring` `gesture` `layout` `presence` | `npm --prefix frontend install motion` | React 19 首选；原 Framer Motion 新包名 |
| Anime.js | MIT | `timeline` `keyframes` `svg` `vanilla` | `npm --prefix frontend install animejs` | 轻量时间线，不依赖框架 |
| GSAP | Standard no-charge license（免费，非 OSI） | `timeline` `scrolltrigger` `splittext` `flip` | 已有官方 8 个 skills；`gsap` | 复杂滚动 / 时间线强；注意不是开源许可证 |
| Lenis | MIT | `smooth scroll` `inertia` | `npm --prefix frontend install lenis` | 只做平滑滚动；桌面工作台慎用全局滚动劫持 |
| AutoAnimate | MIT | `list` `reorder` `enter` `exit` | `npm --prefix frontend install @formkit/auto-animate` | 零配置列表 / 状态过渡 |
| Theatre.js | core Apache-2.0 / studio AGPL-3.0-only | `timeline` `editor` `sequence` | `@theatre/core`；studio 仅开发期 | `@theatre/studio` 不要打进闭源产品 |
| Lottie Web / lottie-react | MIT | `after-effects` `json` `icon animation` | `npm --prefix frontend install lottie-react` | 注意体积；素材授权逐条看 |
| Rive React | MIT runtime | `interactive` `state machine` `vector` | `npm --prefix frontend install @rive-app/react-canvas` | 编辑器 / 素材授权另算 |
| Swiper | MIT | `carousel` `slider` `touch` | `npm --prefix frontend install swiper` | 功能全、体积较大 |
| Embla Carousel | MIT | `carousel` `lightweight` `touch` | `npm --prefix frontend install embla-carousel-react` | 更轻量的轮播 |
| Barba.js | MIT | `mpa` `page transition` | `npm --prefix frontend install @barba/core` | 仅多页站；当前 SPA 不优先 |
| Animate.css | MIT | `css` `preset` `fade` `bounce` | `npm --prefix frontend install animate.css` | 预设感强，少用 |
| View Transitions API | 浏览器原生 | `route` `page transition` `morph` | 无依赖 | 先确认 Tauri / WebView 兼容性 |

## 6. 动效素材

| 资源 | 许可 | 关键词 / 用途 | 入口 | 备注 |
|---|---|---|---|---|
| LottieFiles Free | 逐条授权 | `lottie` `json` `loading` `success` `empty` | https://lottiefiles.com/free-animations | 下载前看单个作者许可；控制体积 |
| Rive Community | 逐条授权 | `rive` `interactive` `illustration` | https://rive.app/community/ | 下载前看单个资产许可 |

## 7. 许可与风险速查

| 类型 | 使用规则 | 本项目处理 |
|---|---|---|
| MIT / Apache-2.0 / ISC | 可商用、可修改；保留版权与许可声明 | 首选 |
| CC0 | 可商用、可修改；通常无需署名 | 首选素材 |
| CC BY 4.0 | 可商用，必须署名（Hero Patterns、Font Awesome 图标、部分 DiceBear 风格） | 在 PR / 文档记录 attribution |
| CC BY-SA 4.0 | 可商用，修改 / 衍生需同协议共享（OpenMoji） | 谨慎，避免混入闭源资产 |
| 自定义免费许可 | unDraw：可商用免署名，但禁止 AI 训练、打包转售 | 先读条款，再用于产品界面 |
| 免费但非 OSI 开源 | GSAP Standard no-charge license | 可用，但不要称为开源；已有官方 skills |
| AGPL-3.0-only | `@theatre/studio` | 仅开发期使用，不要打进闭源产品 |
| 混合授权 / 聚合站 | Iconify、React Icons、SVG Repo、LottieFiles、Rive Community、Unsplash、Pexels、Openverse | 逐项核对，不按站点默认许可 |
| 商业授权限制 | Hover.css：个人 / 开源 MIT，商业闭源需付费 | 默认不引入 |
| 3D / WebGL | 当前项目不考虑 3D | 不引入 Three.js、WebGL、3D 素材 |
| 商标 / 肖像 | Simple Icons、Font Awesome brands、图库人物 / 品牌 | 开源许可不自动授予商标权或肖像权 |

## 8. 当前项目落地建议

当前 `frontend/package.json` 已有 `lucide-react`、Fontsource 字体和 Node Playwright 声明；以下只在确有缺口时添加。

1. **图标**：继续用 `lucide-react`；需要更多线性图标时加 `@tabler/icons-react` 或 `@phosphor-icons/react`；品牌图标用 `simple-icons`。
2. **组件底座**：优先 `@radix-ui/react-*` 或 `@base-ui/react`；复杂键盘 / 无障碍控件用 `react-aria-components`。
3. **桌面工作台**：按需加 `cmdk`、`sonner`、`vaul`、`react-resizable-panels`、`@floating-ui/react`、`@tanstack/react-virtual`。
4. **动效**：优先 `motion` + `@formkit/auto-animate`；复杂时间线 / ScrollTrigger 继续用已安装的 GSAP skills；页面转场先尝试原生 View Transitions API。
5. **视觉素材**：空状态用 Open Peeps / Humaaans（CC0）；背景用 Hero Patterns（署名）或 Paper Shaders（克制）；配色与 token 用现有 CSS 变量 + Radix Colors / Open Props。
6. **图表**：先评估现有 SVG / Canvas 是否足够；确需多图表再引入 Tremor。
7. **代码规则**：动效只动 `transform` / `opacity`；尊重 `prefers-reduced-motion` 和设置里的“减少动效”；不要为单页引入整套 Tailwind 或完整 UI 库。

示例安装命令（按需执行，不要整组盲装）：

```bash
# 桌面工作台与动效
npm --prefix frontend install motion @formkit/auto-animate cmdk sonner vaul react-resizable-panels @floating-ui/react @tanstack/react-virtual

# 无样式组件底座
npm --prefix frontend install @radix-ui/react-dialog @radix-ui/react-dropdown-menu

# 动态背景（可选）
npm --prefix frontend install @paper-design/shaders-react
```

## 9. 维护与验证

- 许可和版本会变化；新增依赖前检查仓库 `LICENSE` 与 npm 的 `license` 字段。
- 新增或替换资源时同步更新本文件的“30 秒选型表”和对应分类表。
- 涉及素材署名时，把 attribution 放进对应页面文档或项目许可说明中。
- 相关文档：`README.md`、`docs/PRODUCT_REDESIGN.md`、`docs/COCKPIT_USAGE_AUDIT.md`、`docs/DESIGN_ARCHIVE.md`。
