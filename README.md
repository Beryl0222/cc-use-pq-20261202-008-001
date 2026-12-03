# 展陈言语证据工作台

工作台供文史展览编辑核对展板、馆藏摘录、访客来信和情景脚本中的说话人、年代与主张。默认人物、关系和示例文稿为合成资料。程序适用于本地已整理的文稿，采用确定性的有限语法。它将归属不明或材料冲突交给编辑复核。

## 运行

需要 Node.js 22.16 以上的 22 系列和锁定的开发依赖。

- `npm run build` 编译程序。
- `npm test` 检查文本坐标、引语语境、词法判断、查找、复核和归档。
- `npm run acceptance` 在独立服务进程上完成导入、查找反证和校验证据包。
- `EXHIBIT_DB=./desk.sqlite PORT=8080 npm start` 运行本地工作台。省略数据库时为内存档案。
- `npm run archive -- --help` 查看离线命令。读写 SQLite 的命令共用同一个 `EXHIBIT_DB`。

HTTP 服务仅监听回环地址，面向同一办公机上的受信操作者。证据包的摘要用于比较内容，接收人应另行核对可信的来源摘要。可用 `EXHIBIT_REGISTRY` 指定人物和谓词 JSON。每个档案库固定一份词表，可在另一库试用新版。

## 输入

登记文稿时传入 `id,revision,parent,title,text,kind,lineage,passages,cues`。版本从 1 开始，之后的 parent 为紧邻的上一个版本。相同来源的转载由编辑登记同一 lineage。对照相同人物不表示两条材料是独立来源。

- 段落有 `id,start,end,world,anchor,narrator`，一份文档由不重叠的连续段落覆盖。anchor 为可选的年份区间 `{first,last}`。
- 引语标记包含 `start,end,speaker,addressee,world,anchor`，坐标覆盖引号内全部原文。标记者可从登记的人物 ID 或称谓注明说话人与受话人。嵌套引语在没有直接归属标记时不借用外层人物。
- 多人对话另用 `dialogues` 与 `turnMarks` 注明。`dialogues` 的每项为 `id,start,end,participants`，圈出一段对话及其候选人物，并可在中途另起新对话；`turnMarks` 的每项为 `id,start,end,dialogue,speaker,addressee,continuation`，落在某个引语轮次上，登记该轮已知的说话/受话关系，或用 `continuation:true` 记录“同一人连说”。两类标记都不得跨段或相互重叠，人物必须已登记。未显式圈出的连续同层引语会按段落自动归为一组对话。
- 文稿与证据坐标是 JavaScript 的 UTF-16 单元偏移，左闭右开。可查到原字形。表情或扩展汉字的代理对不可拆开；查找中的整片匹配 Unicode 字素规范化后会还原完整字素，不会把连字或合成字符切一半。
- 词表中人物有 `id,label,years,labels`，每个称谓声明适用年份。谓词有 `id,forms`。系统对匹配影子使用 NFKC 和小写，优先最长的合法词形。相同词形若可指多人，先根据年代排除不可能的候选，余下多位时返回候选。

## 解释与查找

支持中文引号、直角引号及尖双引号。段内标记只作用于准确匹配的引语。访客来信与情景脚本内部的套引仍按外层文体查阅。未闭合的引号有诊断。第一人称依赖当前话语中的明确信号，第三人称在同一作用域内找最近一组称谓。句中连接词、古文省略和不在词表的表达可能需要补标。数字年、中文年、到至区间和以可信上下文为基准的相对年支持检索。相对年份在当前话语片段独立累进。世界类型、肯定、否定、假设和疑问分开保留。

展册分开固定各稿版本和复核选择。复核 `accept` 接受当前输出，`suppress` 隐藏此条，`resolve` 只能从已识别的歧义人物中确定一位。复核依据包含原文字句、坐标、语境与词表指纹。旧展册不会被后来的文稿或复核覆盖。同人物、同谓词、相交年份内的历史肯定与否定才纳入反证核对，且双方必须来自不同 lineage。它们是待核对的文稿证据。

## 多人对话归属

一段对话按引语轮次（`turns`）组织，每轮记录候选人物、说话人与受话人及其确定性（`resolved` 确知 / `possible` 仅可能）和使候选成立的原文区间 `evidenceSpans`，并可查回前置轮次 `priorTurns` 与内层转述 `nestedScopes`。归属规则如下：

- 框架小句中的“X 问/谓 Y 曰”按句法分工：动词前为主语（说话人），受事动词后为受话人；“曰/言/云”之后是引语内容而非人物。裸引语没有现场言语标记时不臆测说话人。
- 第一人称（我、吾、余、本人）指本轮说话人，第二人称（你、汝、尔、妳）指本轮受话人，每一轮能确定的称谓与人称都指到相应的人。
- “答”轮的说话人取上一轮的受话人；“又曰/续说”按现场依据判为同一人连说。只有在两人对话且缺乏其他依据时，才把对家列为“可能”候选，绝不按奇偶轮次硬分。上一轮问谁与本轮谁回答并不强制一致。
- 内层转述（如访客引述友人旧语）独立成轮；转述闭合后，上一层对话的双方仍可接续说话。访客或情景脚本中的套引即使另贴标签，也不会被提升为历史声音，现代文本不能进入历史反证。
- 同一轮出现互不相容的明确说话关系时，只在该轮就地标注 `incompatible-speaker`/`incompatible-addressee` 并把各方降为候选，不会改写其他轮次已核过的事实；紧邻的“连说”轮继承这些候选但同样保持“可能”。
- 单轮复核只重新约束相邻轮次的候选（证据中以 `dialogue.derived` 标识），不重写它们已封存的事实。当一条反向说法的归属随歧义候选变化时，反证结果以 `conditional:true` 标出，提示编辑它是否足以与别的史料构成反证需人工判断。

检索可分别按实际说话人 `person` 与受话人 `addressee` 命中，并以 `certainty` 区分确知（`resolved`）与仅可能（`possible`）。证据包附带该轮的前置轮次与内部引文，供离线独立复核。`tests/dialogue.test.ts` 与 `tests/support.ts` 中的 `dialogueMaterial` 给出可复现的对话材料与核对方法：`npm test` 会逐轮断言说话人、受话人、人称指代、转述闭合、冲突隔离、检索区分与证据包内容。

检索按中文字及相邻双字、拉丁词和词频排序。可以按人物、谓词、语气、话语类型或年份过滤，也可要求完整短语。默认同一来源只返回排名第一的证据和同组数量。按年可以查看各方实际主张和时间不明的证据。版本对照按同文稿、同段落、同一谓词的原文双字交集配对，用于编辑审读。文字改动过多、调换段落或相似词重复时可能需要人工核对配对。

## 接口

- `GET /health`、`GET /registry` 查看服务与词表版本。
- `POST /documents` 保存文稿。 `GET /documents/{id}` 分页列版本，`GET /documents/{id}/{revision}` 查看原文与证据。
- `POST /documents/{id}/{revision}/window` 使用 `start,end` 查看原文窗口。 `GET /documents/{id}/{revision}/audit` 检查段落的引语、时间与人物警告。
- `POST /reviews` 按原文依据登记复核。 `POST /editions` 传入 `id,documents,reviews` 固定展册。
- `POST /bundles` 用 `id,documents,reviews,edition` 原子导入。重复使用同一编号与内容返回相同回执。
- `GET /editions/{id}` 查看展册。 `GET /editions/{id}/replay` 复算并校验。 `GET /editions/{id}/conflicts` 查看独立材料中的反证。
- `POST /editions/{id}/search` 检索。 `POST /editions/{id}/concordance` 按源对读。 `GET /editions/{id}/timeline` 按 `person,verb,from,to` 查询。
- `POST /editions/{id}/triage` 复核待办，可选择 `reason,includeAccepted,limit,cursor`。游标绑定封存展册和筛选条件。
- `POST /editions/{id}/packets` 用 `bases` 选择证据，`POST /verify` 校验其中单个证据包。
- `POST /editions/{id}/compare` 传 `after` 比对另一版。 `POST /editions/{id}/quality` 按固定的文稿版本和确切原文触发坐标比较人工标注，区分漏检、额外结果和属性不一致。
