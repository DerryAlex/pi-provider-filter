# pi-provider-filter

用于 [Pi](https://github.com/earendil-works/pi-coding-agent) 的有序 provider / model allow / block 规则扩展。

`pi-provider-filter` 通过过滤 Pi runtime 的模型读取接口生效。它同时覆盖内置 provider、`models.json` provider 以及其他扩展动态注册的 provider，并且**从不注销 provider**。

## 功能

- 有序的 `allow` / `block` 规则，可分别指定 `provider` 和 `model` pattern。
- **默认 allow**，**最后一条命中的规则生效**。
- 默认使用 glob 通配（`*` 与 `?`），不区分大小写。
- 支持 `/source/flags` 形式的 JavaScript 正则表达式，无需额外依赖。
- 提供 `/provider-filter` slash command，可追加规则、按序号删除规则并查看过滤结果。
- 过滤结果适用于 `pi --list-models`、`/model`、Ctrl+P 循环、交互式模型选择器、会话模型恢复以及 runtime 模型读取接口。
- 动态注册的 provider 会自动被过滤，不会调用 `unregisterProvider` 删除它们。
- 配置缺失或损坏时默认 fail-open，避免误把所有模型都藏掉。
- 方法补丁支持多个扩展实例叠加，并在会话结束时恢复原方法。

## 安装

通过 Pi 包管理器安装：

```bash
pi install npm:@derryalex/pi-provider-filter
```

在本地项目中使用 npm 安装：

```bash
npm install @derryalex/pi-provider-filter
```

在本仓库中做一次性测试：

```bash
pi -e ./index.ts --list-models
```

安装后重启 Pi，或执行 `/reload`。

## 配置

扩展按以下顺序查找并读取第一个存在的配置文件：

1. `<project>/.pi/provider-filter.json`（项目级，优先）
2. `<agent dir>/provider-filter.json`（全局）

agent 目录默认为 `~/.pi/agent`，并遵循 Pi 的 `PI_CODING_AGENT_DIR` / `--agent-dir` 设置。若配置文件不存在，slash command 会写入 `<agent dir>/provider-filter.json`。项目级配置优先于全局配置；如果选中的文件无效，则整份配置 fail-open，而不会回退读取另一个文件。

### 规则格式

```json
{
  "version": 1,
  "rules": [
    { "action": "block", "provider": "*", "model": "*" },
    { "action": "allow", "provider": "openrouter", "model": "openai/gpt-*" },
    { "action": "block", "provider": "openrouter", "model": "openai/gpt-*-luna" }
  ]
}
```

规则从上到下依次检查。没有任何规则命中时，默认 **allow**。多条规则同时命中时，**最后一条命中的规则生效**。

上面的例子只显示 OpenRouter 下非 luna 的 GPT 模型：

1. `block * *` 先隐藏全部模型。
2. `allow openrouter openai/gpt-*` 允许 OpenRouter 的 GPT 模型。
3. `block openrouter openai/gpt-*-luna` 再隐藏 Luna 变体。

如果希望其他 provider 保持可见，可以去掉第一条 `block * *`：

```json
{
  "version": 1,
  "rules": [
    { "action": "block", "provider": "openrouter", "model": "*" },
    { "action": "allow", "provider": "openrouter", "model": "openai/gpt-*" },
    { "action": "block", "provider": "openrouter", "model": "openai/gpt-*-luna" }
  ]
}
```

此时 OpenRouter 下只保留非 luna 的 GPT 模型，其他 provider 因为默认 allow 仍保持可见。

规则字段：

- `action`（必填）：`"allow"` 或 `"block"`。
- `provider`（可选）：provider id 的 pattern，省略时默认为 `"*"`。
- `model`（可选）：model id 的 pattern，省略时默认为 `"*"`。

单条规则格式无效时会被忽略并给出警告，其他有效规则继续生效。规则内出现未知字段时同样会忽略该规则，顶层出现未知字段则给出警告。顶层配置无效时整份配置 fail-open。

## Pattern 语法

不需要引入任何第三方依赖。

- **Glob（默认）：** `*` 匹配任意多个字符，`?` 匹配单个字符。默认自动锚定且不区分大小写；`.` 等正则元字符按字面匹配。
- **正则：** 使用 `/source/flags` 形式，会按 JavaScript `RegExp` 编译。`/` 是界定符，`i` 表示不区分大小写；不写 `i` 时区分大小写。

示例：

| Pattern | 类型 | 匹配结果 |
| --- | --- | --- |
| `openai/gpt-*` | Glob | 匹配 `openai/gpt-4o`、`openai/gpt-5-luna` |
| `gpt-?.5` | Glob | 匹配 `gpt-5.5`，不匹配 `gpt-55` |
| `qwen3.8-*` | Glob | 匹配 `qwen3.8-max`，不匹配 `qwen3x8-max` |
| `/^qwen(4\|3\.8)-/i` | 正则（不区分大小写） | 匹配 `qwen4-max`、`QWEN3.8-flash` |
| `/^Qwen4-/` | 正则（区分大小写） | 匹配 `Qwen4-max`，不匹配 `qwen4-max` |

正则 flags 遵循 JavaScript `RegExp` 语法，支持 `d`、`g`、`i`、`m`、`s`、`u`、`v`、`y`；`g` / `y` 的状态会在每次匹配前重置。在 JSON 字符串中反斜杠需要转义，例如 `"/^qwen3\\.8-/i"`。在 slash command 中反斜杠会被保留，可以直接输入正则。

## Slash command

```text
/provider-filter status
/provider-filter list
/provider-filter allow <provider>[/<model>]
/provider-filter block <provider>[/<model>]
/provider-filter allow <provider> <model>
/provider-filter block <provider> <model>
/provider-filter remove <index...>
/provider-filter reload
/provider-filter reset
/provider-filter help
```

示例：

```text
/provider-filter block openrouter/*
/provider-filter allow openrouter/openai/gpt-*
/provider-filter block openrouter openai/gpt-*-luna
/provider-filter remove 2
/provider-filter status
```

- `allow` 和 `block` 会将规则**追加**到有序列表末尾；后追加的规则可以覆盖之前的规则。
- 单个参数可以用 `/` 组合 provider 和 model：`openrouter/openai/gpt-*` 表示 provider `openrouter`、model `openai/gpt-*`；`openrouter/*` 表示 provider `openrouter`、model `*`。
- 当 pattern 包含 `/` 正则界定符或需要明确分隔时，使用两个参数：`block openrouter /^openai\/gpt-(?!.*luna).*$/i`。
- `remove` 使用 `status` / `list` 中显示的 1-based 规则序号。
- `reset` 清除全部规则。
- 命令会原子写入当前生效的配置文件，修改立即生效，无需重启。如果新增规则隐藏了当前正在使用的模型，命令会给出警告。

## 工作原理

Pi 目前没有公开 API 可以从 provider 目录中移除模型，因此本扩展采用过滤 runtime 读取接口的方式：

- 在扩展加载阶段就为 `ModelRuntime` 原型上的模型读取方法安装补丁，因此 `pi --list-models`（它发生在 `session_start` 之前）也会被过滤。
- 补丁覆盖 `getModels`、`getModel`、`getModelsOfType`、`getModelOfType`、`getAllModels`、`getAvailable`、`getAvailableOfType`、`getAllAvailable` 和 `getAvailableSnapshot`。
- 当宿主没有可识别的 `ModelRuntime` 时，会安装 `ModelRegistry` 实例级回退补丁，覆盖 `getAll`、`getAvailable`、`find` 以及按类型读取的方法。
- 在 TUI 会话中还会补丁 `ModelSelectorComponent`，过滤 `scopedModels` 中可能残留的隐藏模型回退项。

扩展不会注册、覆盖或注销任何 provider。provider 定义、认证信息和 `/login` 列表保持完整；被隐藏的 provider 只是因为没有可见模型而从模型列表中消失。可见性按模型逐个计算：初始为 allow，按顺序应用所有命中的规则，最后一条命中的规则决定结果。所有补丁会在 `session_shutdown` 时恢复；多个实例叠加时也能各自安全恢复。

由于依赖 Pi runtime 的内部方法名而非公开过滤 API，未来 Pi 大版本升级后可能需要更新补丁列表。如果补丁无法安装，扩展会 fail-open。

## 开发

```bash
pi -e ./index.ts --list-models
npm pack --dry-run
npm publish --dry-run
```

## License

MIT
