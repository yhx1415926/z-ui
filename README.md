# Z-UI 个人账本

自用记账网站，管理多国家、多银行、多账户、多卡片的资金。React + Ant Design 前端，Hono 后端；可在 Mac 本地运行，也可部署到 Cloudflare Workers + D1（免费版够用）。暗色、极暗、亮色三套主题，支持手机。

![总览](docs/screenshots/dashboard.png)

## 功能

- **登录安全**：只有你一个账号。Passkey（指纹 / Face ID）为主，密码 + Google Authenticator 备用，另有恢复码。查看完整卡号、修改安全设置前需要 5 分钟内再验证一次；连续输错会锁定，登录记录写入安全日志。
- **账户结构**：机构（按国家分组）→ 账户 → 卡片。
  - 一个账户可以有多个币种，每个币种可单独设置是否计入总资产。
  - 每个币种可设「余额日期」：填那天结束时的余额，只有之后的流水才会增减余额。
- **卡片**：完整卡号和安全码用 AES-256-GCM 加密保存，列表只显示后四位。支持虚拟卡（挂在实体卡下，可设限额、锁定商户）。
- **流水**：收入、支出、转账、余额调整。
  - **外币消费**：例如用人民币余额付美元订阅，填原币金额即可，实际扣款留空则按当前汇率换算。
  - **跨币种转账**记录实际到账金额，并显示**汇损**；转账**手续费**单独记一笔支出。
  - **销售税**：美元支出按税区（默认纽约 8.875%）自动算出含税额。
  - **账户默认值**：例如某账户新建流水自动选「餐饮」分类、打上标签。
  - 带 `hidden` 标签的琐碎消费不在列表显示，但照常计入统计。
- **账单**：一次性和订阅两种。支持试用价 / 优惠价（如前 3 期 $5），试用结束前提醒你取消；可以补记过去的期数。
- **信用卡**：录入账单、记录还款，自动算出未还金额。显示额度使用率，超额会提醒。
- **统计**：月度收支图，按分类、标签、机构排行；多币种可折合成一种货币，可计入股票收益。

## 特色功能

### 📷 截图导入（Codex 识图）

把支付宝、微信、银行 App 的账单截图拖进「流水 → 导入」（也可以 ⌘V 粘贴），由 Mac 上的 Codex 识别成流水草稿：

- 自动对应账户和卡（按卡号后四位、账户名），参考你以前的记账习惯选分类。
- **入账前一定先核对**：可以逐行修改、多行批量修改，也可以让 Codex 按你的意见返工（只返工选中的行也行）。
- 自动标出可能重复的流水、缺少的信息和 Codex 没把握的地方。
- 入账要么全部成功，要么一笔都不写。

### 📈 美股

- 在投资账户记录买卖，可指定扣款账户（买入扣钱、卖出入账）；按平均成本算浮动盈亏和已实现盈亏。
- 总览和统计里，投资账户按「现金 + 持仓市值」计算。
- 自选列表：当日走势、涨跌幅，多周期图表（1 天到 10 年）。
- **价格提醒**：设「涨到 / 跌到」某价位，到了就提醒（铃铛 + 邮件）；部署在 Cloudflare 上时，交易时段每 30 分钟自动检查一次。
- 代码输错（如 APPL）会给出建议，一键改正所有相关交易。

### 📧 邮件通知

可以分别开关以下提醒，标题和正文都能用模板修改，每个事件只发一封：

- 账单即将扣款、账单逾期未付
- 信用卡账单待还、超出信用额度
- 自动还款完成、自动还款余额不足
- 股价到达设定价位、卡片即将过期

邮件通过 Cloudflare 电子邮件路由发到你的私人邮箱，免费；本地运行时不发送。

### 💳 自动还款

在信用卡上绑定还款账户（全额或最低还款），到期日自动记一笔还款；绑定账户余额不够时提前提醒。币种不同时按汇率换算。

### 💱 多币种与汇率

一键同步汇率（也可手动填写）。总资产可折合成任意币种；汇率页可以任选两种货币换算。

## 本地运行

需要 Node.js 24：

```bash
npm install
npm run create-admin      # 设置密码、绑定验证器、保存恢复码
npm run dev               # 打开 http://localhost:5173
```

- 首次运行会生成 `.env`，**务必备份其中的 `APP_ENC_KEY`**，丢了卡号就解不开。
- 只能用 `http://localhost` 访问，否则 Passkey 不可用。
- 数据在 `data/z-ui.db`，复制这个文件就是备份。

## 开启截图导入

1. 安装 [Codex CLI](https://github.com/openai/codex) 并登录。
2. 在「安全 → API 令牌」创建令牌，复制 `.env.codex.example` 为 `.env.codex` 并填好：
   ```bash
   ZUI_URL=http://localhost:8787    # 部署后改成你的域名
   ZUI_IMPORT_TOKEN=zui_…
   ```
3. 运行 `npm run codex-import` 并保持开着。

这个令牌只能提交草稿：不能登录，看不到余额和卡号，也不能入账。截图和账户名会发给 OpenAI。

## 部署到 Cloudflare

```bash
npx wrangler login
npx wrangler d1 create z-ui              # 把 database_id 填进 wrangler.jsonc，并改好其中标 TODO 的域名
npx wrangler secret put APP_ENC_KEY      # 要搬本地数据就填 .env 里的值
npx wrangler secret put SESSION_PEPPER   # 同上
npx wrangler secret put SETUP_TOKEN      # 一次性初始化口令
npm run cf:deploy                        # 以后更新也只跑这一条
```

然后打开 `https://你的域名/setup/<SETUP_TOKEN>` 创建账号，再到「安全」页重新注册 Passkey。

- **挡爬虫**：免费版每天 10 万次请求，建议用 Cloudflare Access 只放行自己的邮箱。用截图导入时，给 `/api/agent/` 单独建一个 Access 应用，策略选 Service Auth，并把 Service Token 填进 `.env.codex`（不要用 Bypass，否则任何请求都会消耗额度）。
- **更新前备份**：`npx wrangler d1 export z-ui --remote --output=backup.sql`
- **搬本地数据**：`npm run d1:export`，再执行 `npx wrangler d1 execute z-ui --remote --file=data/d1-import.sql`（线上密钥必须和本地一致）。
- **邮件通知**：在 Cloudflare 启用电子邮件路由并验证收件邮箱，去掉 `wrangler.jsonc` 中 `send_email` 的注释后重新部署，再到「邮件通知」页设置。

## 测试

```bash
npm test && npm run typecheck && npm run lint
npm run test:e2e                                        # 首次先运行 npx playwright install chromium
SHOTS=1 npx playwright test e2e/readme-shots.spec.ts    # 用虚构数据重新生成 README 截图
```

## 致谢

本项目由 gpt6-astra、claude-opus5.5、grok4.7、Gemini-4-argon 分别提交成品，最终采纳 opus5.5 版本。
