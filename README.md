# magpie-surplus

[Surplus Intelligence](https://www.surplusintelligence.ai) 的 [Magpie](https://usemagpie.ai) 供应商插件：填 API key 就能用，不用自己配置接口地址。非官方插件。

## 安装

```bash
magpie plugin add github:colojayce/magpie-surplus
```

也可以在 Magpie 的“插件”页添加 `github:colojayce/magpie-surplus`。

1. 在“供应商”里找到 **Surplus**，填入 `inf_` 开头的 key。[在这里创建 key](https://www.surplusintelligence.ai/app/buy/keys)。
2. 等几秒，模型会自动出现。没有的话手动刷新一次模型列表（命令行：`magpie provider models surplus`）。
3. 在 Agent 里选 `surplus/<模型>`。

可以添加多个 key，每个 key 是一个账号，由 Magpie 负责切换。管理 key（`inf_admin_`）和卖家 key（`si_seller_`）不能用。

## 能看到什么

| 项目 | 说明 |
|---|---|
| 账户余额 | 整个 Surplus 账户的余额。同一账户的多个 key 共用，不要相加 |
| 预算 | 这个 key 自己的上限和已用金额。读不到时会写明，不会显示成 0 |
| 端点 | 这个 key 能不能用 Chat、Responses、Messages |
| 限频 | 每分钟次数；调用过之后还会显示剩余次数 |

卡片上有两个按钮：“重新检测端点”（在 Surplus 里改过 key 之后点一下）和“充值”（打开 Surplus 的充值页）。

余额和预算只在 Magpie 自己刷新用量时读取，插件没有定时任务。模型列表和价格缓存 10 分钟，手动刷新会立即重新读取模型列表。

模型只列文本模型。显示的价格是这个 key 当前能用到的最低报价，实际扣费以 Surplus 为准。

## 协议

Claude 系列首选 Messages，GPT 系列首选 Responses，其他模型首选 Chat；三种都能直接转发。Agent 用的协议在这个 key 上没有开通时，由 Magpie 转换。

Magpie 对同一个模型只采用第一个 key 声明的协议，所以建议几个 key 勾选相同的端点。

## 端点是怎么检测的

Surplus 没有接口能查 key 开通了哪些端点，所以插件会向每个端点发一个空请求 `{}`。请求里没有模型名，不会调用模型，也不会扣费。被拒绝就是没有开通。只在第一次读取模型列表和点“重新检测端点”时检测，没有定时任务。

## 隐私

请求和回答原样转发，不修改、不保存、不写日志，流式内容边收边发。key 由 Magpie 保存在本机，只发给 `api.surplusintelligence.ai`。

## 开发

```bash
npm test   # 使用本机的模拟服务，不需要 key
```

图标是 Surplus Intelligence 的标志，权利归其所有，仅用来标明所连接的服务。

代码使用 MIT 许可证。
