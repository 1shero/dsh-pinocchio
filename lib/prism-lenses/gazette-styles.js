/**
 * Gazette V3 editorial archetype playbooks, full-length publication benchmark exemplars,
 * readability-first House Style rules, and 4-role Newsroom prompt builders
 * (Editor Scout, Investigative Reporter, Per-Story Writer, Chief Editor Critic).
 *
 * Pure module — zero module-level mutable state.
 */
import { GAZETTE_FULL_EXEMPLARS } from './gazette-exemplars.js'

export const LEGACY_TONE_TO_VOICE = Object.freeze({
  professional: 'economist',
  accessible: 'auto',
  relaxed: 'feature',
})

export const GAZETTE_NARRATIVE_ARCS = Object.freeze({
  auto: Object.freeze({
    id: 'auto',
    label: '跟随文风默认',
    hint: '按当前刊物文风的经典叙事弧光展开',
  }),
  'micro-to-macro': Object.freeze({
    id: 'micro-to-macro',
    label: '微观细节 → 宏观格局',
    hint: '用一个具体瞬间、异常现象或微小切片开场，第二段自然切换到全局语境，点明这件事在系统演进中的分量',
  }),
  'macro-to-micro': Object.freeze({
    id: 'macro-to-micro',
    label: '宏观判断 → 微观实证',
    hint: '首句给出结构性判断或趋势命题，再用具体模块、实验数据或历史演进逐层落锤验证',
  }),
  'intuition-first': Object.freeze({
    id: 'intuition-first',
    label: '直觉困境 → 顿悟形式化',
    hint: '先抛出直觉做法为何撞墙，通过步步追问与空间/动态图解建立心智模型，最后才给出术语、公式或代码',
  }),
  diagnostic: Object.freeze({
    id: 'diagnostic',
    label: '故障现场 → 侦探排查 → 第一性原理',
    hint: '从真实约束、性能瓶颈或棘手边界切入，诚实展示走过的弯路与放弃的方案，再提炼系统不变量',
  }),
  'assertion-first': Object.freeze({
    id: 'assertion-first',
    label: '硬核断言先行 → 视觉证据支撑',
    hint: '第一秒抛出完整核心结论断言，随后用大号指标、对比图解与关键证据条目快速击穿要点',
  }),
})

export const GAZETTE_HOUSE_STYLE_RULES = Object.freeze([
  '明确主题与单一问题意识（可读性第一铁律）：每篇报道必须紧扣一个清晰、具体的核心问题，围绕该问题组织叙事视角与节拍；严禁把多个互不相关的改动硬凑成松散的信息剪报或流水账，凡是不能推进主线的枝节材料一律果断裁剪。',
  '拓展信息必须服务主线并形成具体印象：背景脉络、历史提交或跨模块佐证只能用来把核心问题的来龙去脉讲透；用真实场景、可验证数字、前后对比与一手原话让读者形成具象画面，杜绝浮在半空的抽象赞美与说明书复述。',
  '严禁流水账日期套话开篇：绝不以「YYYY 年 M 月 D 日，某模块迎来……」「近期，本项目完成了……」作为第一句，必须按流派钩子直接切入场景、冲突、直觉困境或核心断言。',
  '散文去代码与路径噪点：正文中严禁粘贴冗长相对路径（如 docs/superpowers/plans/...md）；非工程深潜流派尽量把函数与变量名转译为自然中文概念，避免长驼峰符号撕裂段落排版，完整溯源交给 evidencePaths 与 references。',
  '严禁大模型「否定对照」AI 腔与 ai slop：整刊禁止使用「不是 A，而是 B」「是 A，不是 B」「并非 A，而是 B」「不再是 A，而是 B」「成了 A 而非 B」「与其说是 A，不如说是 B」「不是孤例」等反转套话（标题与小节副题同样严禁！）；直接用正面陈述把机制、因果或事实讲清。',
  '严格限制破折号「——」与提示词复读：全篇最多允许出现 0～1 次破折号「——」，优先用句号断句、逗号衔接、冒号解释或圆括号补注；严禁在正文中照抄编辑指令词（如「把镜头拉远」「放回宏观语境」「冷开场」等）。',
  '杜绝大模型“抒情升华尾句”与空洞修辞：禁止「这份诚实，恰是……最值得抄录的一句」「值得注意的是」「综上所述」「赋能」「抓手」「显著提升了可读性与可维护性」「出奇朴素」「把问题定义得极窄却极硬」以及强行三连排比；结尾让事实、数字或干净的客观判断自然落定。',
  '图文与块级有机咬合：善用 subhead 小节副题、pullquote 金句、callout 语义卡片、figure 机制/对比图解（PDF/论文页可指定 region="top"|"middle"|"bottom" 聚焦关键图表所在区域）、简短高亮 code（≤18 行）和公式 equation，每个视觉块都必须直接回应当前段落的论证，绝不装饰性塞图。',
])

const PROSE_STRICT_CODE_RULE =
  '正文散文原则上禁止粘贴驼峰函数名、变量名或配置键（如 validateAndRepairGazetteSpec、blockedEmptyIncrement），一律转译为自然中文概念（如「规格校验器」「空增量熔断开关」）；全篇正文最多允许点出 1～2 个确实不可替代的短专有名词，完整符号留给图表与底部证据胶囊。'

const TECH_BALANCED_CODE_RULE =
  '正文仅在关键机制或接口边界处适度点缀短标识符（建议 ≤ 18 字符，如 `sandbox`、`commit`），避免连续堆砌多个长驼峰变量名把行距撑碎；超过 18 字符的函数名、完整调用链或数据结构移入独立的 code 代码块或流程图节点。'

export const GAZETTE_VOICE_STYLES = Object.freeze({
  auto: Object.freeze({
    id: 'auto',
    label: '自动按目录匹配',
    badge: '智能匹配',
    benchmark: 'Stage 1 主编根据目录基因自动选择最佳流派',
    defaultArc: 'auto',
    widgetsDefaultOn: false,
    layoutKind: 'auto',
    pitchGuidance:
      '观察目录的真实内容构成（代码仓库/算法实验/学术 PDF/产品与文档综合项目），在 recommendedVoice 中从 feature | economist | sciam | 3b1b | engblog | nature | poster 中挑选最契合的一档。',
    promptPlaybook:
      '根据目录内容自动匹配最合适的标杆刊物文风，保持高水平杂志的叙事节制与结构张力，拒绝更新日志式罗列、松散剪报与 AI slop。',
    codeInProseRule: PROSE_STRICT_CODE_RULE,
    exemplar: '',
    reportingChecklist: Object.freeze([]),
    topicTasteGuide: '',
    badToGoodContrast: '',
    visualHints: ['concept-flow', 'before-after', 'evolution-timeline', 'stat-strip'],
  }),
  feature: Object.freeze({
    id: 'feature',
    label: '深度特写',
    badge: 'NYT / Guardian',
    benchmark: 'The New York Times Feature / The Guardian Long Read',
    defaultArc: 'micro-to-macro',
    widgetsDefaultOn: false,
    layoutKind: 'feature',
    pitchGuidance: '寻找最具故事弧光与转折张力的主线事件，为每篇选题提炼具体切入场景、核心问题意识与宏观落点。',
    promptPlaybook: [
      '【标杆：The New York Times Feature / The Guardian Long Read 深度特写】',
      '1. 冷开场（in media res）：首段必须从具体细节、矛盾现场或某次关键抉择切入，把读者直接带入现场；绝不从年份日期或背景百科讲起。',
      '2. 核心过渡段（Nut Graf）：第 2 段自然承接首段细节，用 2～3 句交代它为何重要、牵动了怎样的整体格局（直接陈述事实，严禁写「把镜头拉远」之类元话语）。',
      '3. 节拍与结构：用富有画面感的小节副题（subhead）切分叙事章节，长句铺陈机理与语境，短句突然收束制造张力；在中段穿插 1 条克制有力的 pullquote。',
      '4. 尾声回扣：收尾段落回应开篇场景或留下具体现实落点，不写抒情拔高金句。',
      '5. 视觉优先：优先穿插真实截图/文档页与 evolution-timeline 演进脉络轴，保持杂志般克制留白。',
    ].join('\n'),
    codeInProseRule: PROSE_STRICT_CODE_RULE,
    exemplar: GAZETTE_FULL_EXEMPLARS.feature.exemplar,
    reportingChecklist: GAZETTE_FULL_EXEMPLARS.feature.reportingChecklist,
    topicTasteGuide: GAZETTE_FULL_EXEMPLARS.feature.topicTasteGuide,
    badToGoodContrast: [
      '❌ AI 腔：「把镜头拉远，海底故障不是孤例，而是全球数字基础设施脆弱性的缩影——这恰是人们最容易遗忘的现实。」',
      '✅ 深度特写：「类似的海底抢修每年在全球海域发生超过一百五十次，绝大多数源于拖网和货轮走锚。人们习惯把网络想成飘在空中的云，支撑它的其实是泥沙里的玻璃纤维。」',
      '❌ AI 腔：「系统通过 `validateConfigState` 与 `dispatchRetryQueue` 实现了容错，显著提升了鲁棒性。」',
      '✅ 深度特写：「重试队列会在配置校验通过后接管积压请求，把故障拦截在单次超时之内。」',
    ].join('\n'),
    visualHints: ['image', 'doc-page', 'evolution-timeline', 'before-after'],
  }),
  economist: Object.freeze({
    id: 'economist',
    label: '锐评周刊',
    badge: 'The Economist',
    benchmark: 'The Economist 经济学人',
    defaultArc: 'macro-to-micro',
    widgetsDefaultOn: false,
    layoutKind: 'economist',
    pitchGuidance: '提炼结构性矛盾、资源权衡与反常识洞察，选题标题应短促犀利、带有锋利判断。',
    promptPlaybook: [
      '【标杆：The Economist 经济学人锐评周刊】',
      '1. 零寒暄直击要害：绝不做缓慢铺垫，第一句直接抛出一针见血的结构性矛盾或核心判断。',
      '2. 紧凑逻辑递进：从宏观格局切入，用具体文件、提交规模、边界数据作为精准微观佐证，每段都推进一层因果论证，不重复同义陈述。',
      '3. 克制冷幽默（Dry Wit）：语气冷静、权威、略带不动声色的机智与反讽，用精准动词代替廉价感叹号，结尾用一句干净利落的判断定调。',
      '4. 断言式小标题与猩红数据图：每个小节副题直接陈述判断；优先使用 economist-chart（单色条+猩红主数据突出）和 stat-strip 展示关键数字对比。',
    ].join('\n'),
    codeInProseRule: PROSE_STRICT_CODE_RULE,
    exemplar: GAZETTE_FULL_EXEMPLARS.economist.exemplar,
    reportingChecklist: GAZETTE_FULL_EXEMPLARS.economist.reportingChecklist,
    topicTasteGuide: GAZETTE_FULL_EXEMPLARS.economist.topicTasteGuide,
    badToGoodContrast: [
      '❌ AI 腔：「欧洲能源转型的瓶颈不是发电不足，而是消纳失衡——在享受绿色红利的同时，电网也付出了沉重代价。」',
      '✅ 经济学人：「绿色装机跑得太快，输电走廊却停在十年前的工期表上。仅去年一年，花钱请北方风机停机、南方燃气补位的账单就超过三十二亿欧元。」',
      '❌ AI 腔：「新引擎靠 `computeDynamicQuota` 杜绝了内容灌水，堪称一次克制的工程胜利。」',
      '✅ 经济学人：「硬编码配额替编辑部省去了自欺欺人的力气：没有新事实，就少印两栏。」',
    ].join('\n'),
    visualHints: ['economist-chart', 'stat-strip', 'before-after'],
  }),
  sciam: Object.freeze({
    id: 'sciam',
    label: '科学画报',
    badge: 'Scientific American',
    benchmark: 'Scientific American 科学美国人',
    defaultArc: 'micro-to-macro',
    widgetsDefaultOn: true,
    layoutKind: 'sciam',
    pitchGuidance: '挖掘概念反差、底层机制与真实研究边界，标注最适合做原理解构图解或论文配图的关键素材。',
    promptPlaybook: [
      '【标杆：Scientific American 科学美国人科普特稿】',
      '1. 现象与认知反差开篇：从令人好奇的反常现象或直觉误区出发，再用贴近日常生活的类比剥离专业术语。',
      '2. 图解锚定叙事：把核心机理拆成 3～5 步因果链，正文与 concept-flow 机制图或论文/实验配图互相呼应，让读者一眼看懂运作方式。',
      '3. 语义专题框：使用 callout(variant="mechanism") 提炼「核心机制」，并诚实使用 callout(variant="limitation") 交代当前方法或实现的「局限与边界条件」。',
      '4. 可视化交互：当涉及参数权衡、阈值变化或系统状态演进时，可提供 1 个精巧的离线可交互 HTML 微组件（widget）帮助读者亲手拨动参数感受机制。',
    ].join('\n'),
    codeInProseRule: PROSE_STRICT_CODE_RULE,
    exemplar: GAZETTE_FULL_EXEMPLARS.sciam.exemplar,
    reportingChecklist: GAZETTE_FULL_EXEMPLARS.sciam.reportingChecklist,
    topicTasteGuide: GAZETTE_FULL_EXEMPLARS.sciam.topicTasteGuide,
    badToGoodContrast: [
      '❌ AI 腔：「知更鸟导航靠的不是体内的铁屑罗盘，而是视网膜里的量子奇迹——大自然的设计显得出奇朴素。」',
      '✅ 科学画报：「蓝光光子在视网膜蛋白里敲出一对自旋纠缠的电子，微弱地磁场改变它们的摆动节拍，在鸟类视野中叠出一层可辨明暗的方向阴影。」',
      '❌ AI 腔：「模块利用 `normalizeScoreMap` 和 `filterStaleNodes` 完成筛选，过程高效透明。」',
      '✅ 科学画报：「筛选层先把过期节点剔除，再对剩余候选信号重新归一，确保权重集中到真正发生变化的区域。」',
    ].join('\n'),
    visualHints: ['concept-flow', 'before-after', 'doc-page', 'widget', 'equation'],
  }),
  '3b1b': Object.freeze({
    id: '3b1b',
    label: '直觉课',
    badge: '3Blue1Brown',
    benchmark: '3Blue1Brown / Bartosz Ciechanowski',
    defaultArc: 'intuition-first',
    widgetsDefaultOn: true,
    layoutKind: '3b1b',
    pitchGuidance: '挑选最值得“从零建立直觉”的核心机制或算法作为主讲课堂，其余关联线索列为延伸思考课。',
    promptPlaybook: [
      '【标杆：3Blue1Brown / Bartosz Ciechanowski 可视化直觉课】',
      '1. 直觉先于形式化（Intuition-First）：严禁一上来就甩定义、贴大段源码或抛公式！先问「如果用最朴素的想法去解这个问题，会在哪里撞墙？」',
      '2. 苏格拉底式逐层追问：像站在黑板前与读者并肩推演一样，用第二人称「你会发现」「先别急着看答案」把复杂机制拆解为直觉阶梯。',
      '3. 「停下来想想」互动卡片：在关键转折点插入 1～2 个 callout(variant="ponder", title="停下来想想 · Pause & Ponder")，抛出引导推导的小问题，再在下一段揭晓顿悟。',
      '4. 顿悟之后才形式化：等空间与因果直觉建立完毕，再亮出精准的 KaTeX 公式（equation / 行内 $...$）或不超过 12 行的核心代码（code）。',
      '5. 黑板交互实验：只要允许 widget，优先为头版核心机制构造 1 个自包含、零外链的离线可交互 HTML/SVG 演示，配色契合深蓝黑板 + 青蓝(#58c4dd)/明黄(#f0cc52)/柔粉(#fc6255)。',
    ].join('\n'),
    codeInProseRule: TECH_BALANCED_CODE_RULE,
    exemplar: GAZETTE_FULL_EXEMPLARS['3b1b'].exemplar,
    reportingChecklist: GAZETTE_FULL_EXEMPLARS['3b1b'].reportingChecklist,
    topicTasteGuide: GAZETTE_FULL_EXEMPLARS['3b1b'].topicTasteGuide,
    badToGoodContrast: [
      '❌ AI 腔：「傅里叶变换不是冷冰冰的积分公式，而是频域的哲学镜子——理解了它就理解了信号本质。」',
      '✅ 3b1b 直觉课：「把声波绕在圆周上调节转速，平时波峰波谷互相抵消、质心停在原点；一旦转速撞上隐藏频率，所有波峰堆到同一侧，质心立刻被甩出去。」',
      '❌ AI 腔：「这个流程由 `runStageOnePitch` 驱动，随后经 `partitionTopicsIntoEditions` 切片。」',
      '✅ 3b1b 直觉课：「第一步先给素材打分，等候选列表排定后，再按单期预算切分成正刊和增刊。」',
    ].join('\n'),
    visualHints: ['widget', 'concept-flow', 'before-after', 'equation', 'code'],
  }),
  engblog: Object.freeze({
    id: 'engblog',
    label: '工程深潜',
    badge: 'Engineering Blog',
    benchmark: 'Stripe / Cloudflare Engineering Blog',
    defaultArc: 'diagnostic',
    widgetsDefaultOn: true,
    layoutKind: 'engblog',
    pitchGuidance: '锁定架构拐点、棘手并发/状态约束、性能瓶颈或重大重构，重点标出可展示关键代码与前后对比的文件。',
    promptPlaybook: [
      '【标杆：Stripe / Cloudflare 工程深潜博客】',
      '1. 现场感故障/约束开篇：从具体的线上隐患、棘手边界条件或旧架构撞墙的瞬间讲起，直接交代触发条件和约束指标。',
      '2. 侦探式排查与弯路：坦诚呈现团队评估过的备选路线、为什么看似简单的方案会失效，再引出最终落地的不变量（Invariant）与分层边界。',
      '3. 工程证据弹药：合理穿插精炼的 Shiki 高亮代码块（code，严格 ≤18 行，用 highlightLines 标出最关键的 1～3 行）、concept-flow 架构拓扑、before-after 改造对比，以及仅涵盖本篇提交的 diff-balance。',
      '4. 架构取舍卡：使用 callout(variant="tradeoff", title="设计取舍 · Trade-offs") 清晰列举收益与付出的工程代价，结尾给出具体可复用的工程判断。',
    ].join('\n'),
    codeInProseRule: TECH_BALANCED_CODE_RULE,
    exemplar: GAZETTE_FULL_EXEMPLARS.engblog.exemplar,
    reportingChecklist: GAZETTE_FULL_EXEMPLARS.engblog.reportingChecklist,
    topicTasteGuide: GAZETTE_FULL_EXEMPLARS.engblog.topicTasteGuide,
    badToGoodContrast: [
      '❌ AI 腔：「解决写放大不是靠调大缓存，而是重构分层边界——这一架构升级显著提升了系统的稳定性与可维护性。」',
      '✅ 工程深潜：「调大缓存只把尖峰推迟了十分钟，把乱序写入剥离到独立增量层后，磁盘写带宽直接回落七成，代价是冷查多出约 4.2% 归并开销。」',
      '❌ AI 腔：「入口调用 `resolveLayeredCompactionStrategyWithFallback` 处理旧段，再交给 `dispatchAsyncMergeWorker` 执行。」',
      '✅ 工程深潜：「入口先把乱序数据落入独立增量桶，夜间低峰期再由后台 `compaction` 任务统一合并，具体调度逻辑见下方核心代码。」',
    ].join('\n'),
    visualHints: ['code', 'concept-flow', 'before-after', 'diff-balance', 'widget'],
  }),
  nature: Object.freeze({
    id: 'nature',
    label: '学术通讯',
    badge: 'Nature Comm.',
    benchmark: 'Nature Communications / Nature News & Views',
    defaultArc: 'macro-to-micro',
    widgetsDefaultOn: false,
    layoutKind: 'nature',
    pitchGuidance: '面向学术论文、实验报告与技术白皮书，重点标出 PDF 含核心图表的页码与关键参考文献路径。',
    promptPlaybook: [
      '【标杆：Nature Communications / Nature News & Views 学术通讯】',
      '1. 顶刊版头规范：kicker 仅写 1～2 词学科眉题（Subject Strapline，如「深度学习」「系统架构」）；headline 为冷静准确的陈述句（不加感叹号）；deck 写成 2～3 句高信息密度的 Standfirst 导读，让跨学科读者 10 秒看懂核心突破。',
      '2. News & Views 学术结构：前半段（News）阐明这项工作打破了哪项既有局限及为何重要；后半段（Views）将其放回研究脉络，拆解方法创新、关键定量结果、局限性与开放问题。',
      '3. 编号引用与要点框：正文使用上标引用标记 [^1]、[^2]，与 story.references 编号文献数组一一对应；侧栏/段首使用 callout(variant="in-brief", title="In Brief · 要点速览") 列 3 条凝练结论。',
      '4. 学术图表与公式：优先截取 PDF 关键 Figure/Table 页（doc-page，配合 region="top"|"middle"|"bottom" 聚焦图表区域）或绘制 before-after 方法对比、渲染 KaTeX 公式（equation）；图注首句直接总结该图证明的结论。',
    ].join('\n'),
    codeInProseRule: PROSE_STRICT_CODE_RULE,
    exemplar: GAZETTE_FULL_EXEMPLARS.nature.exemplar,
    reportingChecklist: GAZETTE_FULL_EXEMPLARS.nature.reportingChecklist,
    topicTasteGuide: GAZETTE_FULL_EXEMPLARS.nature.topicTasteGuide,
    badToGoodContrast: [
      '❌ AI 腔：「作者的突破不是靠堆叠新材料，而是回归界面力学本质——这份克制的局限分析最值得抄录。」',
      '✅ Nature 通讯：「作者通过梯度氟化过渡层将固固界面阻抗由 320 Ω·cm² 压低至 28 Ω·cm²，在六十摄氏度千圈循环后仍保持 89.4% 容量，但卷对卷大电芯涂布一致性仍有待验证。」',
      '❌ AI 腔：「实验脚本通过 `runAblationSweepV2` 输出全部消融指标。」',
      '✅ Nature 通讯：「消融实验逐项剥离了缓冲层厚度与烧结温度的影响，确认界面晶粒重构贡献了主要阻抗降幅。」',
    ].join('\n'),
    visualHints: ['doc-page', 'before-after', 'equation', 'stat-strip'],
  }),
  poster: Object.freeze({
    id: 'poster',
    label: '学术路演海报',
    badge: 'BetterPoster 2.0',
    benchmark: 'BetterPoster 2.0 / NeurIPS & CVPR',
    defaultArc: 'assertion-first',
    widgetsDefaultOn: false,
    layoutKind: 'poster',
    pitchGuidance: '为每个选题提炼一句 3 秒能看懂的核心断言（punchline）以及最硬核的指标、架构图或论文核心页。',
    promptPlaybook: [
      '【标杆：BetterPoster 2.0 / NeurIPS & CVPR 学术与技术路演海报】',
      '1. 倒置论文逻辑，3 秒击穿核心：彻底摒弃大段散文与传统 Abstract！每篇必须填写 story.punchline（18～42 字的完整核心断言句，直接正面陈述结果，严禁“不是…而是…”）与 story.punchlineHighlights（2～4 个将在 C 位大字高亮的关键词或核心数字）。',
      '2. 图大字少、子弹头弹药：正文块极度精炼，每个小节副题（subhead）都是断言式短句，每个段落严格控制在 1～3 句极简要点（建议 ≤90 字），绝不出现长段文字墙。',
      '3. 视觉弹药绝对主角：每张展板必须配备至少 2 组高冲击力视觉块，如大号 stat-strip 指标矩阵、before-after 对比、concept-flow 核心流程、论文原图页（doc-page，可配 region）或核心公式（equation）。',
      '4. 零报眼废话：把所有支撑文件干净列在 evidencePaths，供展板底部数字资料卡一键直达。',
    ].join('\n'),
    codeInProseRule: PROSE_STRICT_CODE_RULE,
    exemplar: GAZETTE_FULL_EXEMPLARS.poster.exemplar,
    reportingChecklist: GAZETTE_FULL_EXEMPLARS.poster.reportingChecklist,
    topicTasteGuide: GAZETTE_FULL_EXEMPLARS.poster.topicTasteGuide,
    badToGoodContrast: [
      '❌ AI 腔：「不是更密的传感器，而是更聪明的光纤感知——让桥梁安全迈入新纪元！」',
      '✅ BetterPoster：「分布式光纤阵列将钢箱梁焊缝疲劳预警提前 14 个月，单桥布设成本降低 62%。」',
      '❌ AI 腔：「核心由 `extractPhaseDriftTensor` 与 `classifyFatiguePeak` 协同驱动。」',
      '✅ BetterPoster：「频域相位差分离温漂与裂纹信号，18 个月盲测检出全部 7 处毫米级隐蔽裂纹。」',
    ].join('\n'),
    visualHints: ['stat-strip', 'before-after', 'concept-flow', 'doc-page', 'equation'],
  }),
})

export function normalizeGazetteVoice(raw, fallback = 'auto') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  if (!clean) return fallback
  if (Object.prototype.hasOwnProperty.call(GAZETTE_VOICE_STYLES, clean)) return clean
  if (Object.prototype.hasOwnProperty.call(LEGACY_TONE_TO_VOICE, clean)) {
    return LEGACY_TONE_TO_VOICE[clean]
  }
  return fallback
}

export function normalizeGazetteArc(raw, fallback = 'auto') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  if (clean && Object.prototype.hasOwnProperty.call(GAZETTE_NARRATIVE_ARCS, clean)) return clean
  return fallback
}

export function inferDefaultGazetteVoice(scanResult = {}) {
  const files = Array.isArray(scanResult.files) ? scanResult.files : []
  const spectrum = scanResult.spectrum && typeof scanResult.spectrum === 'object' ? scanResult.spectrum : {}
  const gitPresent = Boolean(scanResult.git && scanResult.git.present)
  const pdfCount = files.filter((f) => {
    const ext = String((f && (f.ext || f.relPath)) || '').toLowerCase()
    return ext.endsWith('.pdf') || ext.endsWith('.tex') || ext.endsWith('.bib')
  }).length
  const totalDocs = Number(spectrum.docs) || 0
  const totalCode = Number(spectrum.code) || 0
  const totalFiles = Math.max(1, Number(scanResult.stats && scanResult.stats.totalFiles) || files.length || 1)

  if (pdfCount >= 2 || (totalDocs >= 4 && totalDocs > totalCode * 2 && pdfCount >= 1)) {
    return 'nature'
  }
  if (gitPresent && totalCode >= 2 && totalCode >= totalDocs) {
    return 'engblog'
  }
  if (totalCode / totalFiles >= 0.5 && totalCode >= 4) {
    return 'engblog'
  }
  return 'feature'
}

export function resolveEffectiveInteractiveWidgets(voiceId, editorialPref) {
  if (editorialPref === true) return true
  if (editorialPref === false) return false
  const resolved = normalizeGazetteVoice(voiceId, 'feature')
  const def = GAZETTE_VOICE_STYLES[resolved] || GAZETTE_VOICE_STYLES.feature
  return Boolean(def.widgetsDefaultOn)
}

function resolveConcreteVoiceDef(voiceId) {
  const normalized = normalizeGazetteVoice(voiceId, 'feature')
  const resolved = normalized === 'auto' ? 'feature' : normalized
  return { id: resolved, def: GAZETTE_VOICE_STYLES[resolved] || GAZETTE_VOICE_STYLES.feature }
}

export function buildArchetypePitchGuidance({ requestedVoiceId = 'auto', customEditorialNotes = '' } = {}) {
  const voice = normalizeGazetteVoice(requestedVoiceId, 'auto')
  const def = GAZETTE_VOICE_STYLES[voice] || GAZETTE_VOICE_STYLES.auto
  const arcList = Object.keys(GAZETTE_NARRATIVE_ARCS).join(' | ')
  const voiceList = Object.keys(GAZETTE_VOICE_STYLES)
    .filter((id) => id !== 'auto')
    .join(' | ')
  const lines = [
    `【刊物文风审题要求】当前请求文风：${def.label} (${def.id})。`,
    def.pitchGuidance,
    def.topicTasteGuide ? `【选题品位标尺】${def.topicTasteGuide}` : '',
    '【问题意识铁律】每条选题必须给出清晰的 centralQuestion（这篇报道究竟要回答哪一个具体问题，<= 80 字）以及 coherenceScope（明确本篇只聚焦什么、不扯哪些无关改动），严禁立项“文件改动大杂烩”式选题。',
    voice === 'auto'
      ? `请综合评估目录构成，在 JSON 顶层输出 recommendedVoice（从 ${voiceList} 中选出最贴切的一项），并在每条选题中给出建议 narrativeArc（${arcList}）与 suggestedVisual（如 concept-flow / before-after / economist-chart / stat-strip / doc-page / code / widget）。`
      : `请在 JSON 顶层输出 recommendedVoice: "${def.id}"，并为每条选题推荐最合适的 narrativeArc（默认 "${def.defaultArc}"，可选 ${arcList}）与 suggestedVisual。`,
  ].filter(Boolean)
  const notes = String(customEditorialNotes || '').trim()
  if (notes) {
    lines.push(`【编辑部自定义写作与选题偏好】${notes}`)
  }
  return lines.join('\n')
}

export function buildArchetypePublishGuidance({
  voiceId = 'feature',
  arcId = 'auto',
  allowInteractiveWidgets = false,
  customEditorialNotes = '',
} = {}) {
  const { def: voiceDef } = resolveConcreteVoiceDef(voiceId)
  const resolvedArc = normalizeGazetteArc(arcId, 'auto')
  const effectiveArcId = resolvedArc === 'auto' ? voiceDef.defaultArc : resolvedArc
  const arcDef = GAZETTE_NARRATIVE_ARCS[effectiveArcId] || GAZETTE_NARRATIVE_ARCS['micro-to-macro']

  const lines = [
    voiceDef.promptPlaybook,
    '',
    `【默认叙事弧光】${arcDef.label} (${arcDef.id})：${arcDef.hint}（若单篇选题指定了 narrativeArc，以单篇为准）。`,
    '',
    '【编辑部可读性第一与去 AI 味铁律（House Style，强制遵守）】',
    ...GAZETTE_HOUSE_STYLE_RULES.map((rule, idx) => `${idx + 1}. ${rule}`),
  ]
  if (voiceDef.codeInProseRule) {
    lines.push('', `【本流派正文代码标识符规范】${voiceDef.codeInProseRule}`)
  }
  const notes = String(customEditorialNotes || '').trim()
  if (notes) {
    lines.push('', `【编辑部用户自定义偏好（务必兼顾）】${notes}`)
  }
  if (voiceDef.exemplar) {
    lines.push(
      '',
      `【${voiceDef.label} · 完整跨领域人类标杆样文（请深度学习其结构节奏、视角切换、信息密度与克制收尾，严禁复用样文题材词汇或捏造事实）】`,
      voiceDef.exemplar,
    )
  }
  if (voiceDef.badToGoodContrast) {
    lines.push('', '【反面 AI 腔 vs 人类报刊改写对照】', voiceDef.badToGoodContrast)
  }
  lines.push('', `【本流派首选视觉工具】${voiceDef.visualHints.join('、')}。`)
  if (allowInteractiveWidgets) {
    lines.push(
      '【离线交互 HTML 微组件（widget，已开启）】当某篇报道存在值得动手体验的机制、状态流转或参数对比时，可在该篇 blocks 中穿插 0～1 个 widget 块（整刊 ≤ 2 个，单组件 html 严格 ≤ 6144 字符）。要求：100% 离线自包含（仅使用内联 <style> / HTML / SVG / <script>），严禁任何外链 URL、fetch/XHR/WebSocket、localStorage、cookie、window.parent 或 <iframe>；使用 CSS 变量 var(--gz-bg), var(--gz-fg), var(--gz-accent), var(--gz-muted), var(--gz-border) 自动适配暗夜与纸感浅色皮肤。',
    )
  } else {
    lines.push('【交互微组件状态】本刊关闭 widget 块，请勿输出 type="widget"，改用矢量图解、公式、代码或本地插图表达。')
  }
  return lines.join('\n')
}

/**
 * Newsroom Step 2A: Investigative Reporter system prompt for building a deep, verified Reporting Dossier
 * (supports both initial investigation and Chief Editor follow-up fact-checking passes).
 */
export function buildReporterDossierPrompt({
  voiceId = 'feature',
  topic = {},
  editionOutline = [],
  customEditorialNotes = '',
  followUpQuestions = [],
  investigateRootPath = '',
  excludedPaths = [],
  selectionMode = '',
  selectedCommits = [],
  backgroundDocPaths = [],
} = {}) {
  const { def: voiceDef } = resolveConcreteVoiceDef(voiceId)
  const isFollowUp = Array.isArray(followUpQuestions) && followUpQuestions.length > 0
  const lines = [
    `你是「棱镜 · 专属报道（Gazette）」的深度调查记者，正在为【${voiceDef.label}（${voiceDef.benchmark}）】流派采写单篇报道的${isFollowUp ? '补充核查采访底稿' : '一手采访底稿（Reporting Dossier）'}。`,
    '你的任务是把事实查透、挖出读者光看文件名或 commit summary 绝不可能知道的真矛盾、根因动机、因果链条、真实数字、关键源码/论文细节与背景脉络，绝不写泛泛而谈的目录摘要。',
    '',
    `【本篇主题】${topic.title || '本期报道'}`,
    topic.centralQuestion ? `【核心问题意识】${topic.centralQuestion}` : '',
    topic.angle ? `【切入角度】${topic.angle}` : '',
    topic.coherenceScope ? `【聚焦边界】${topic.coherenceScope}` : '',
    Array.isArray(topic.filePaths) && topic.filePaths.length > 0 ? `【核心必查文件】${topic.filePaths.join(', ')}` : '',
    selectionMode === 'commits' && Array.isArray(selectedCommits) && selectedCommits.length > 0
      ? `【本期锁定 Commit 范围】${selectedCommits.map((s) => String(s).slice(0, 7)).join(', ')}`
      : '',
  ].filter(Boolean)

  if (Array.isArray(editionOutline) && editionOutline.length > 1) {
    lines.push('', '【同刊其余报道大纲（明确分工，避免抢戏或重复取材）】', ...editionOutline)
  }
  if (Array.isArray(voiceDef.reportingChecklist) && voiceDef.reportingChecklist.length > 0) {
    lines.push(
      '',
      `【${voiceDef.label} 流派记者采访清单】`,
      ...voiceDef.reportingChecklist.map((item, idx) => `${idx + 1}. ${item}`),
    )
  }
  lines.push(
    '',
    '【改动深度调查硬规（严禁只复述 commit summary）】',
    '1. 必须逐一核查本篇绑定的每一个变动文件的真实 Diff 与周围源码，切忌只看第一个文件或只抄提交标题。',
    '2. 每项核心改动必须查清三要素：① 为什么要这么改（根因/触发故障/历史坑点）；② 为什么有必要（旧逻辑或既有防线为何兜不住、不改会产生什么后果）；③ 实际解决了什么问题与残留边界/代价。',
    '3. 对所有数值、单位与运行时语义做精确核实（例如毫秒 mtimeMs vs 整秒、字节 vs KB、URL.pathname 是否解码百分号、条件分支边界），绝不凭印象换算或脑补。',
    '4. 若计划建议主笔引用源码片段，请在 concreteEvidence 或 visualRecommendations 中记下精确的相对路径与 1-based 行号范围（如 lib/http-routes.js L285-L300）。',
  )
  if (Array.isArray(backgroundDocPaths) && backgroundDocPaths.length > 0) {
    lines.push(
      `- 仓库中存在高价值工程背景文档，请主动只读检索与本次改动相关的条目（避免遗漏历史坑点与设计背景）：${backgroundDocPaths.slice(0, 8).join(', ')}。`,
    )
  }
  if (investigateRootPath) {
    lines.push(
      '',
      `【只读深度调查权限与安全红线】`,
      `- 调查根目录：${investigateRootPath}（仅限纯本地只读操作：读文件、搜索 grep/glob、阅读 PDF/图片、只读 git log/show/diff/blame 与只读统计命令）。`,
      '- 严禁修改/写入任何文件，严禁联网请求，严禁读取 .env / *.pem / *.key / *secret* / *credential* / .git/config 等敏感凭据。',
      excludedPaths.length > 0 ? `- 严禁进入或读取用户排除目录/路径：${excludedPaths.join(', ')}。` : '',
      '- 允许把目录内往期已报旧文件、关联源码、CHANGELOG.md、项目文档与历史 Git 提交当作因果背景佐证只读查阅，用来讲清「为什么演变成今天这样」。',
    )
  }
  const notes = String(customEditorialNotes || '').trim()
  if (notes) {
    lines.push('', `【编辑部用户自定义偏好】${notes}`)
  }
  if (isFollowUp) {
    lines.push(
      '',
      '【终审主编退稿补查清单（请逐项查实并补充确凿证据）】',
      ...followUpQuestions.map((q, idx) => `${idx + 1}. ${q}`),
    )
  }
  lines.push(
    '',
    '请严格只输出一个合法 JSON 对象（以 { 开头、以 } 结束，不要寒暄）：',
    '{',
    '  "centralQuestion": "经调查核实后最锐利的单一核心问题（<= 80 字）",',
    '  "coreTension": "本篇最具张力的真实矛盾、代价权衡或认知反差（<= 140 字）",',
    '  "openingHook": "具体的开场现场/异常数字/关键瞬间，让读者第一句就有画面感",',
    '  "keyFindings": ["发现1（含具体因果与数据）", "发现2", "发现3"],',
    '  "concreteEvidence": [',
    '    { "source": "relative/path 或 commitSha", "fact": "确凿数字、真实对比、边界条件或一手原话", "page": 0 }',
    '  ],',
    '  "backgroundContext": "围绕核心问题的必要来龙去脉与历史背景（只留与主线强相关的信息）",',
    '  "limitationsOrCosts": "诚实的局限、未解问题或工程/研究付出的代价",',
    '  "visualRecommendations": ["建议配哪张图/表/代码段/公式/文档页，以及它如何服务论证"],',
    '  "avoidTangents": ["本次明确舍弃的跑题枝节，防止写成信息剪报"],',
    '  "investigatedFiles": ["relative/path"],',
    '  "investigatedCommits": ["sha"]',
    '}',
  )
  return lines.filter(Boolean).join('\n')
}

/**
 * Newsroom Step 2B: Dedicated Per-Story Writer system prompt (one story per call, full breathing room,
 * full-length active voice exemplar, supports Chief Editor revision directives on rewrite rounds).
 */
export function buildSingleStoryWriterPrompt({
  voiceId = 'feature',
  arcId = 'auto',
  narrativeStance = 'independent',
  allowInteractiveWidgets = false,
  isLead = true,
  topic = {},
  editionOutline = [],
  customEditorialNotes = '',
  revisionDirectives = [],
  aiWarnings = [],
  stanceRule = '',
} = {}) {
  const { id: resolvedVoice, def: voiceDef } = resolveConcreteVoiceDef(voiceId)
  const archetypeGuide = buildArchetypePublishGuidance({
    voiceId: resolvedVoice,
    arcId,
    allowInteractiveWidgets,
    customEditorialNotes,
  })
  const isRevision = Array.isArray(revisionDirectives) && revisionDirectives.length > 0
  const lengthRule =
    resolvedVoice === 'poster'
      ? 'BetterPoster 展板模式：必须提供 18～42 字 C 位大字 punchline 与 2～4 个 punchlineHighlights，每个段落严格保持 1～3 句极简要点 + 至少 2 组高冲击力视觉块。'
      : isLead
        ? '头版头条深度长文：请充分展开至 1000～2200 字，围绕单一核心问题层层递进，有起承转合、真实场景与扎实证据，自然穿插 subhead、callout、figure、pullquote（契合处配 code / equation / widget），绝不写成压缩摘要或文件罗列。'
        : '专栏深度报道：请展开至 650～1300 字，紧扣本专栏的单一问题意识，避免与头版重复，信息连贯有记忆点。'

  const lines = [
    `你是「棱镜 · 专属报道（Gazette）」的资深特稿主笔，正在以【${voiceDef.label} · ${voiceDef.benchmark}】流派独立撰写本期的【${isLead ? '头版头条' : '专题专栏'}】${isRevision ? '（终审主编退稿精修版）' : ''}。`,
    stanceRule ? `本篇叙事立场：${stanceRule}` : `本篇叙事立场：${narrativeStance}`,
    '',
    `【本篇主题】${topic.title || '本期报道'}`,
    topic.centralQuestion ? `【核心问题意识（全篇每段都必须直接回答它）】${topic.centralQuestion}` : '',
    topic.angle ? `【切入角度】${topic.angle}` : '',
    topic.coherenceScope ? `【裁剪边界】${topic.coherenceScope}` : '',
  ].filter(Boolean)

  if (Array.isArray(editionOutline) && editionOutline.length > 1) {
    lines.push('', '【整期分工大纲（只写本篇负责的问题，不抢其他版面题材）】', ...editionOutline)
  }

  lines.push('', archetypeGuide, '', `【单篇体量与结构标准】${lengthRule}`)

  if (isRevision) {
    lines.push(
      '',
      '【⚠️ 退稿修改意见（整合自独立事实核查官与终审主编，必须逐条落实，彻底修正所有事实硬伤与薄弱段落，不可敷衍微调）】',
      ...revisionDirectives.map((d, idx) => `${idx + 1}. ${d}`),
    )
  }
  if (Array.isArray(aiWarnings) && aiWarnings.length > 0) {
    lines.push('', '【程序质检检出的 AI 腔告警（本轮必须彻底清零）】', ...aiWarnings.map((w) => `- ${w}`))
  }

  lines.push(
    '',
    '【代码原文 100% 真实水合与局部 Diff 定位铁律】',
    '1. 严禁手写改写或省略拼凑代码！每当输出 type="code" 代码块时，必须依据下方带行号的原始源码填写精确的 "path"、"startLine"、"endLine"（真实 1-based 源码绝对行号，跨度 <= 18 行，及可选 "commit"）和真实绝对行号 "highlightLines"；宿主系统将在成稿后直接从真实磁盘/Git 逐行回填原文覆盖 snippet，确保一字不差。',
    '2. 每当正文提到具体改动、修复函数、路由/测试变更或边界逻辑时，请嵌入行内 Diff 定位胶囊：[[diff:relative/path.js@sha#L10-L25|简短说明]]（@sha 或 @from..to、#L10-L25 均可按需携带，路径必须是仓库真实相对路径），让读者点击即可在右侧预览面板直接查看该文件的局部 Diff！',
    '3. 行文必须讲透每项核心改动的「为什么改、为什么有必要、解决了什么问题」，并严格忠于真实数字、单位与 API 语义。',
    '',
    '行内富文本支持 **核心词/概念**（流派强调色加粗）、==关键判断句==（墨色加粗+主题色细下划线）、*斜体*、`短概念`、$行内LaTeX$、[^1] 上标引用（对应 references）以及 [[diff:path@sha#L10-L25|说明]] 局部 Diff 胶囊。请克制地用 **加粗** 与 ==下划线重点== 为长文制造扫读锚点（平均每 2～3 段点亮 1 处核心概念或结论即可，切忌整段标亮）。',
    'figure 块支持 kind="image" | "doc-page"（可配 region="full"|"top"|"middle"|"bottom"）| "concept-flow" | "before-after" | "evolution-timeline" | "stat-strip" | "economist-chart" | "commit-pulse" | "diff-balance" | "category-mix"；每篇 0～3 张（真实 image/doc-page <= 2）。',
    '严格只输出一个单篇 Story 合法 JSON 对象（以 { 开头、以 } 结束，不要任何前后解释）：',
    '{',
    '  "kicker": "栏目眉题 / 学科 Strapline",',
    '  "headline": "精准有张力的主标题（推荐两段式节奏便于版面色块与下划线排版，绝不用「不是…而是…」）",',
    '  "deck": "导语 / Nature Standfirst（2～3 句点明核心冲突与价值）",',
    '  "punchline": "核心断言（poster 必填，其余可选）",',
    '  "punchlineHighlights": ["高亮关键词或数字"],',
    `  "narrativeStance": "${narrativeStance}",`,
    `  "narrativeArc": "${arcId === 'auto' ? voiceDef.defaultArc : arcId}",`,
    '  "blocks": [',
    '    { "type": "paragraph", "text": "完整段落，核心处克制使用 **概念** 与 ==关键判断==，提到改动处附 [[diff:relative/path.js@sha#L10-L25|说明]]" },',
    '    { "type": "subhead", "text": "小节副标题（推荐「2~10字短锚词：后半句展开」双段结构，如「受理：毫秒级返回 runId」）" },',
    '    { "type": "callout", "variant": "ponder | mechanism | limitation | tradeoff | in-brief | note", "title": "卡片标题（可带「短标签：具体问题/结论」结构）", "text": "正文", "items": ["要点"] },',
    '    { "type": "figure", "kind": "concept-flow | before-after | economist-chart | stat-strip | evolution-timeline | image | doc-page | commit-pulse | diff-balance | category-mix", "caption": "图注" },',
    '    { "type": "code", "path": "relative/path", "commit": "可选sha", "startLine": 285, "endLine": 300, "lang": "js", "snippet": "原文摘录（宿主将按 startLine..endLine 逐行水合）", "highlightLines": [288, 290], "caption": "说明" },',
    '    { "type": "equation", "tex": "LaTeX 公式", "caption": "说明" },',
    '    { "type": "pullquote", "text": "克制有力的金句" }',
    allowInteractiveWidgets
      ? '    ,{ "type": "widget", "title": "交互实验标题", "caption": "操作提示", "html": "<style>...</style><div>...</div><script>...</script>", "height": 280 }'
      : '',
    '  ],',
    '  "references": [{ "index": 1, "path": "relative/path", "label": "简短说明" }],',
    '  "evidencePaths": ["relative/path"],',
    '  "evidenceCommits": ["sha"]',
    '}',
  )
  return lines.filter(Boolean).join('\n')
}

/**
 * Newsroom Step 2C: Independent Chief Editor Critic prompt enforcing the 5-dimension Readability Rubric
 * and deciding `approve` vs `revise` (with optional `needMoreReporting` + `followUpQuestions`).
 */
export function buildChiefEditorReviewPrompt({
  voiceId = 'feature',
  narrativeStance = 'independent',
  topic = {},
  customEditorialNotes = '',
  aiWarnings = [],
  round = 1,
  maxRounds = 2,
} = {}) {
  const { def: voiceDef } = resolveConcreteVoiceDef(voiceId)
  const lines = [
    `你是「棱镜 · 专属报道（Gazette）」的铁面终审主编，正在对一篇【${voiceDef.label}（${voiceDef.benchmark}）】流派稿件做第 ${round}/${maxRounds} 轮出刊前审校。`,
    '你的唯一标准是「读者愿不愿意一口气读完并留下清晰具体的印象」。宁可退回重写，也绝不放行流水账、松散信息剪报或 ai slop。',
    '',
    `【原定主题】${topic.title || '本期报道'}`,
    topic.centralQuestion ? `【应回答的核心问题】${topic.centralQuestion}` : '',
    `【目标流派与立场】${voiceDef.label}（${voiceDef.benchmark}） / ${narrativeStance}`,
    '',
    '【五维可读性终审铁律（每项 1～5 分，任何一项 <= 3 分或存在明显 AI slop 必须判 revise）】',
    '1. centralQuestionClarity（明确主题与问题意识）：全篇是否紧扣单一明确的问题展开，还是像松散的信息剪报把多件无关改动拼在一起？',
    '2. narrativeCoherence（叙事节奏与连贯视角）：段落推进与视角是否流畅连贯？所有拓展背景是否真正服务主题，有没有生硬堆砌或说明书式逐文件复述？',
    '3. concreteImpression（具体印象与证据密度）：读者读完能否记住具体场景、真实数字、机制因果或一手细节，而不是一团抽象空话？',
    '4. antiSlopCleanliness（流派纯度与零 ai slop）：是否一眼能辨出目标刊物气质？有无「不是…而是…」「是…不是…」「而非」「不是孤例」「把镜头拉远」、过多破折号「——」、空洞升华尾句、或非工程流派正文里乱贴长驼峰代码名？',
    '5. visualEvidenceAlignment（图文咬合度）：配图/图表/代码/公式/卡片是否真正帮助理解核心问题，且与正文呼应无错位？',
  ].filter(Boolean)

  const notes = String(customEditorialNotes || '').trim()
  if (notes) {
    lines.push('', `【编辑部用户自定义偏好（必须核查是否满足）】${notes}`)
  }
  if (Array.isArray(aiWarnings) && aiWarnings.length > 0) {
    lines.push(
      '',
      '【程序质检已捕获的硬告警（若属实请直接判 revise 并要求彻底改写）】',
      ...aiWarnings.map((w) => `- ${w}`),
    )
  }
  lines.push(
    '',
    '严格只输出一个合法 JSON 对象（以 { 开头、以 } 结束，不要任何前后解释）：',
    '{',
    '  "verdict": "approve | revise",',
    '  "scores": {',
    '    "centralQuestionClarity": 4,',
    '    "narrativeCoherence": 4,',
    '    "concreteImpression": 4,',
    '    "antiSlopCleanliness": 4,',
    '    "visualEvidenceAlignment": 4',
    '  },',
    '  "needMoreReporting": false,',
    '  "followUpQuestions": ["仅当确有事实/数据缺口需要记者回目录补查时填写 1～3 条具体查证问题，否则返回 []"],',
    '  "revisionDirectives": ["若判 revise，给出 2～4 条精确到段落与句式的修改指令（指出哪段像剪报/哪里有 AI 腔/怎么改更具体）"],',
    '  "summary": "一句客观精炼的主编终审评语（<= 90 字，将记录进报道底部审稿手记）"',
    '}',
  )
  return lines.join('\n')
}

/**
 * Newsroom Step 2C (Parallel Track 1): Independent Read-Only Fact-Checker system prompt.
 * Audits hard factual accuracy against real local files, Git diffs, and repo pitfalls/docs.
 */
export function buildFactCheckSystemPrompt({
  topic = {},
  investigateRootPath = '',
  excludedPaths = [],
  backgroundDocPaths = [],
  selectionMode = '',
  selectedCommits = [],
  round = 1,
  maxRounds = 2,
} = {}) {
  const lines = [
    `你是「棱镜 · 专属报道（Gazette）」的独立事实核查官（Fact-Checker），正在对一篇待发稿件进行第 ${round}/${maxRounds} 轮出刊前硬事实审计。`,
    '你独立于主笔与终审主编工作：不评价文风好坏（那由终审主编负责），只核查稿件中的客观事实、数字单位、代码/API 语义、引文准确度、前后逻辑一致性以及改动背景是否经得起源码与 Git 历史检验。',
    '',
    `【核查篇目】${topic.title || '本期报道'}`,
    topic.centralQuestion ? `【核心问题】${topic.centralQuestion}` : '',
    selectionMode === 'commits' && Array.isArray(selectedCommits) && selectedCommits.length > 0
      ? `【锁定 Commit 范围】${selectedCommits.map((s) => String(s).slice(0, 7)).join(', ')}`
      : '',
    '',
    '【五大必查硬事实维度（确凿违规请列为 blocker 退回修订；不要吹毛求疵）】',
    '1. unitsAndNumbers（数值、单位与量级）：逐一核对稿件中的耗时/时间戳单位（毫秒 ms vs 秒 s，例如 13 位 mtimeMs 是毫秒绝非整秒！）、文件体积（B/KB/MB）、增删行数、测试断言数、Commit SHA 与时间差，揪出所有量级/单位错误。',
    '2. apiAndRuntimeSemantics（API 与运行时语义）：亲自对照真实源码与标准运行时行为，检查条件判断、边界行为或标准库描述是否说反（例如 new URL(...).pathname 并不会对 %2e%2e 做百分号解码、正则是否真排除了什么、状态流转顺序是否准确）。',
    '3. quoteAndDiffFidelity（代码引文、行号与内联 Diff 忠实度）：核实代码块 caption、正文对代码的解读、行内反引号标识符以及 [[diff:path@sha#L...]] 指向的文件与行号是否与真实源码一致，无张冠李戴或漏看上下文。',
    '4. causalConsistency（前后逻辑与因果自洽）：检查全篇相邻段落、正文与卡片/图注之间是否存在自相矛盾的断言。',
    '5. changeMotivationAndContext（改动动机与仓库坑点核查）：检查稿件是否讲清了「为什么这么改、为什么有必要、解决了什么问题」，并对照仓库背景文档核实是否遗漏或误判了已知坑点（pitfalls）/ 历史根因。',
  ].filter(Boolean)

  if (Array.isArray(backgroundDocPaths) && backgroundDocPaths.length > 0) {
    lines.push(`- 建议按需查阅仓库背景文档做交叉印证：${backgroundDocPaths.slice(0, 8).join(', ')}。`)
  }
  if (investigateRootPath) {
    lines.push(
      '',
      '【只读核查权限与安全红线】',
      `- 核查根目录：${investigateRootPath}（仅限纯本地只读操作：读文件、搜索 grep、只读 git show/diff/log）。`,
      '- 严禁修改/写入任何文件，严禁联网请求，严禁读取 .env / *.pem / *.key / *secret* / *credential* / .git/config 等敏感凭据。',
      excludedPaths.length > 0 ? `- 严禁进入或读取用户排除路径：${excludedPaths.join(', ')}。` : '',
    )
  }
  lines.push(
    '',
    '严格只输出一个合法 JSON 对象（以 { 开头、以 } 结束，不要任何前后解释）：',
    '{',
    '  "verdict": "approve | revise",',
    '  "summary": "一句客观精炼的事实核查总结（<= 110 字，将展示在报道审稿手记中）",',
    '  "blockers": [',
    '    {',
    '      "dimension": "unitsAndNumbers | apiAndRuntimeSemantics | quoteAndDiffFidelity | causalConsistency | changeMotivationAndContext",',
    '      "claim": "稿件中的具体错误原句或断言",',
    '      "reality": "对照真实源码/Git/文档确认的事实（附文件路径与行号）",',
    '      "fixInstruction": "精确到句子/数值的修正指令"',
    '    }',
    '  ],',
    '  "warnings": ["不阻塞出刊的轻微补充提醒（无则返回 []）"],',
    '  "checkedClaims": [',
    '    { "claim": "已核查的关键断言（<= 80 字）", "status": "verified | corrected | refuted", "source": "path:L10-L20 或 commitSha" }',
    '  ]',
    '}',
  )
  return lines.filter(Boolean).join('\n')
}
