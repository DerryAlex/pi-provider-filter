# pi-provider-filter

Ordered provider/model allow and block rules for [Pi](https://github.com/earendil-works/pi-coding-agent).

`pi-provider-filter` filters the model catalog returned by Pi's runtime read accessors. It works with built-in providers, `models.json` providers, and providers registered dynamically by other extensions, without ever unregistering a provider.

## Features

- Ordered `allow` / `block` rules with separate `provider` and `model` patterns.
- **Default allow** and **last matching rule wins**.
- Glob patterns (`*` and `?`) by default, with case-insensitive matching.
- JavaScript regular expressions using `/source/flags` syntax, with no extra dependencies.
- A `/provider-filter` slash command for appending rules, removing rules by index, and inspecting visibility.
- Filtering applies to `pi --list-models`, `/model`, Ctrl+P cycling, the interactive model selector, model restoration, and the runtime's model accessors.
- Dynamic providers are filtered automatically and are never removed with `unregisterProvider`.
- Safe by default: missing or malformed configuration fails open instead of hiding every model.
- Cooperative method patching: multiple copies of the extension can be loaded and restored independently.

## Installation

Install through Pi's package manager:

```bash
pi install npm:@derryalex/pi-provider-filter
```

Install with npm in a local project:

```bash
npm install @derryalex/pi-provider-filter
```

For a one-off test from this repository:

```bash
pi -e ./index.ts --list-models
```

Then restart Pi or run `/reload`.

## Configuration

The extension reads the first existing file in this order:

1. `<project>/.pi/provider-filter.json` (project, preferred)
2. `<agent dir>/provider-filter.json` (global)

The agent directory is `~/.pi/agent` by default and follows Pi's `PI_CODING_AGENT_DIR` / `--agent-dir` setting. When no file exists, commands create `<agent dir>/provider-filter.json`. A project configuration takes priority over a global configuration. If the selected file is invalid, filtering fails open rather than falling back to another file.

### Rule format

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

Rules are checked from top to bottom. If no rule matches, the model is **allowed**. If multiple rules match, the **last matching rule wins**.

The example above shows only OpenRouter GPT models except `-luna`:

1. `block * *` hides everything initially.
2. `allow openrouter openai/gpt-*` allows OpenRouter GPT models.
3. `block openrouter openai/gpt-*-luna` hides the Luna variants again.

If other providers should remain visible, omit the first `block * *` rule. For example:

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

This hides OpenRouter models other than GPT, hides Luna, and leaves other providers allowed by default.

Rule fields:

- `action` (required): `"allow"` or `"block"`.
- `provider` (optional): pattern for the provider id; defaults to `"*"`.
- `model` (optional): pattern for the model id; defaults to `"*"`.

Malformed individual rules are ignored with a warning; valid rules continue to apply. Unknown fields inside a rule also cause that rule to be ignored, and unknown top-level fields produce warnings. A malformed top-level configuration fails open for the whole file.

## Pattern syntax

Patterns do not require any third-party dependency.

- **Glob (default):** `*` matches any sequence of characters and `?` matches one character. Matching is anchored and case-insensitive. Regex punctuation such as `.` is literal in a glob.
- **Regex:** `/source/flags` is compiled as a JavaScript `RegExp`. `/` is the delimiter, and `i` means case-insensitive. Without `i`, a regex is case-sensitive.

Examples:

| Pattern | Kind | Matches |
| --- | --- | --- |
| `openai/gpt-*` | Glob | `openai/gpt-4o`, `openai/gpt-5-luna` |
| `gpt-?.5` | Glob | `gpt-5.5`, not `gpt-55` |
| `qwen3.8-*` | Glob | `qwen3.8-max`, not `qwen3x8-max` |
| `/^qwen(4\|3\.8)-/i` | Regex (case-insensitive) | `qwen4-max`, `QWEN3.8-flash` |
| `/^Qwen4-/` | Regex (case-sensitive) | `Qwen4-max`, not `qwen4-max` |

Regex flags follow JavaScript `RegExp` syntax. Supported flags are `d`, `g`, `i`, `m`, `s`, `u`, `v`, and `y`; `g`/`y` state is reset before every match. In JSON strings, backslashes must be escaped, for example `"/^qwen3\\.8-/i"`. In slash commands, backslashes are preserved so regex patterns can be typed directly.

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

Examples:

```text
/provider-filter block openrouter/*
/provider-filter allow openrouter/openai/gpt-*
/provider-filter block openrouter openai/gpt-*-luna
/provider-filter remove 2
/provider-filter status
```

- `allow` and `block` **append** a rule to the end of the ordered list. This is how later rules override earlier rules.
- One argument may combine provider and model with `/`: `openrouter/openai/gpt-*` becomes provider `openrouter` and model `openai/gpt-*`. `openrouter/*` means provider `openrouter`, model `*`.
- Use two arguments when a pattern contains `/` regex delimiters or otherwise needs explicit separation: `block openrouter /^openai\/gpt-(?!.*luna).*$/i`.
- `remove` takes 1-based rule indices shown by `status`/`list`.
- `reset` removes all rules.
- Changes made by the command are written atomically to the active configuration file and take effect immediately; no restart is required. If the currently active model becomes hidden, the command shows a warning.

## How it works

Pi does not provide an official API for removing models from a provider's catalog. This extension filters the read side of the model runtime instead:

- `ModelRuntime` prototype read accessors are patched during extension loading, which is early enough to affect `pi --list-models` (that command runs before `session_start`).
- The patched accessors include `getModels`, `getModel`, `getModelsOfType`, `getModelOfType`, `getAllModels`, `getAvailable`, `getAvailableOfType`, `getAllAvailable`, and `getAvailableSnapshot`.
- A `ModelRegistry` fallback is installed when the host does not expose a recognizable `ModelRuntime`, covering `getAll`, `getAvailable`, `find`, and type-specific accessors.
- Pi's interactive `ModelSelectorComponent` is patched for TUI sessions so stale scoped-model fallback entries are filtered as well.

No provider is registered, replaced, or unregistered. Provider definitions, authentication, and `/login` remain intact; hidden providers simply disappear from model lists because none of their models are returned. Visibility is evaluated per model: start with `allow`, then apply every matching rule in order, so the last match determines the result. Patches are restored on `session_shutdown` and can be stacked safely when multiple extension instances are loaded.

Because this relies on Pi's internal runtime accessor names rather than a public filtering API, a future Pi major release could require an update to the patch list. The extension fails open if it cannot install the patch.

## Development

```bash
pi -e ./index.ts --list-models
npm pack --dry-run
npm publish --dry-run
```

## License

MIT
