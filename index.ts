/**
 * pi-provider-filter
 *
 * Ordered allow/block rules for Pi providers and models. Rules are evaluated
 * in order with default allow, and the last matching rule wins. Filtering is
 * done at the runtime model-accessor layer, so it works for built-in providers,
 * models.json providers, and providers registered dynamically by other
 * extensions. No provider is ever unregistered.
 */
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	type ConfigLocation,
	type LoadedConfig,
	describeConfigLocation,
	loadConfigFromDisk,
	loadConfigFromDiskSync,
	resolveConfigLocation,
	writeConfigFile,
} from "./config.ts";
import {
	type CompiledFilterConfig,
	type ProviderFilterConfig,
	type RuleAction,
	cloneFilterConfig,
	emptyFilterConfig,
	isFilterActive,
	isModelVisible,
	isRegexPattern,
	parseProviderFilterConfig,
} from "./filter.ts";
import {
	type ModelFilterPatch,
	type ModelLike,
	type ProviderLike,
	getModelFilterTarget,
	getModelRuntime,
	installModelFilterPatch,
	installModelRuntimePrototypePatch,
	installSelectorPatch,
	isModelRuntimeInstance,
	readUnfilteredSnapshot,
} from "./patch.ts";

const COMMAND_NAME = "provider-filter";

const SUBCOMMANDS = [
	"status",
	"list",
	"allow",
	"block",
	"remove",
	"reload",
	"reset",
	"help",
] as const;

const HELP_TEXT = `Usage: /provider-filter <subcommand>

Commands:
  status                         Show rules, config path, and visibility counts
  list                           Show every provider with visible/total model counts
  allow <provider>[/<model>]     Append an allow rule (model defaults to "*")
  block <provider>[/<model>]     Append a block rule (model defaults to "*")
  allow <provider> <model>       Append an allow rule with explicit patterns
  block <provider> <model>       Append a block rule with explicit patterns
  remove <index...>              Remove rules by 1-based index
  reload                         Re-read the config file
  reset                          Clear all rules
  help                           Show this help

Evaluation:
  Rules are checked in order. Default: allow.
  The last matching rule wins.

Patterns:
  Glob (default): * matches any sequence, ? matches one character.
                  Matching is case-insensitive; regex punctuation is literal.
  Regex:          /source/flags, for example /^qwen(4|3\\.8)-/i
                  Flags follow JavaScript RegExp; i means case-insensitive.
  In a rule, provider and model each match separately.`;

function notify(
	ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	message: string,
	type: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, type);
	} else if (type === "error" || type === "warning") {
		// Print and JSON modes use stdout for agent output / event streams.
		// Keep non-UI diagnostics on stderr and stay silent for informational messages.
		console.error(`[provider-filter] ${message}`);
	}
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function splitCommandArgs(input: string): string[] {
	const args: string[] = [];
	let current = "";
	let started = false;
	let quote: "'" | '"' | undefined;

	for (let index = 0; index < input.length; index += 1) {
		const char = input[index]!;
		if (quote) {
			if (char === quote) {
				quote = undefined;
				continue;
			}
			current += char;
			started = true;
			continue;
		}

		if (char === " " || char === "\t" || char === "\n" || char === "\r") {
			if (started) {
				args.push(current);
				current = "";
				started = false;
			}
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
			continue;
		}
		// Slash-command input is not shell input. Preserve backslashes so regex
		// patterns such as /^qwen3\.8-/i survive unchanged; use quotes for spaces.
		current += char;
		started = true;
	}

	if (quote) throw new Error("unterminated quote in command arguments");
	if (started) args.push(current);
	return args;
}

function unique(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		const trimmed = value.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function formatLimited(values: readonly string[], limit = 20): string {
	if (values.length === 0) return "(none)";
	if (values.length <= limit) return values.join(", ");
	return `${values.slice(0, limit).join(", ")}, … +${values.length - limit} more`;
}

interface VisibilitySummary {
	allProviders: readonly string[];
	allModels: readonly ModelLike[];
	visibleModels: readonly ModelLike[];
	hiddenModels: readonly ModelLike[];
	visibleProviders: readonly string[];
	hiddenProviders: readonly string[];
	modelsByProvider: ReadonlyMap<
		string,
		{ total: number; visible: ModelLike[] }
	>;
}

function computeVisibility(
	config: CompiledFilterConfig | null,
	snapshot: { models: readonly ModelLike[]; providers: readonly ProviderLike[] },
): VisibilitySummary {
	const allModels = snapshot.models;
	const providerSet = new Set<string>();
	for (const provider of snapshot.providers) providerSet.add(provider.id);
	for (const model of allModels) providerSet.add(model.provider);
	const allProviders = [...providerSet].sort((left, right) =>
		left.localeCompare(right),
	);

	const modelsByProvider = new Map<
		string,
		{ total: number; visible: ModelLike[] }
	>();
	for (const provider of allProviders) {
		modelsByProvider.set(provider, { total: 0, visible: [] });
	}

	const visibleModels: ModelLike[] = [];
	const hiddenModels: ModelLike[] = [];
	for (const model of allModels) {
		const visible = isModelVisible(config, model.provider, model.id);
		if (visible) visibleModels.push(model);
		else hiddenModels.push(model);

		const entry = modelsByProvider.get(model.provider) ?? {
			total: 0,
			visible: [],
		};
		entry.total += 1;
		if (visible) entry.visible.push(model);
		modelsByProvider.set(model.provider, entry);
	}

	const visibleProviders: string[] = [];
	const hiddenProviders: string[] = [];
	for (const provider of allProviders) {
		const count = modelsByProvider.get(provider);
		const visible = !count || count.total === 0 || count.visible.length > 0;
		if (visible) visibleProviders.push(provider);
		else hiddenProviders.push(provider);
	}

	return {
		allProviders,
		allModels,
		visibleModels,
		hiddenModels,
		visibleProviders,
		hiddenProviders,
		modelsByProvider,
	};
}

function summaryLines(
	config: CompiledFilterConfig | null,
	visibility: VisibilitySummary,
): string[] {
	const lines = [
		`Providers: ${visibility.allProviders.length} total, ${visibility.visibleProviders.length} visible, ${visibility.hiddenProviders.length} hidden`,
		`Models: ${visibility.allModels.length} total, ${visibility.visibleModels.length} visible, ${visibility.hiddenModels.length} hidden`,
	];
	if (config?.active && visibility.hiddenProviders.length > 0) {
		lines.push(`Hidden providers: ${formatLimited(visibility.hiddenProviders)}`);
	}
	return lines;
}

interface RuleInput {
	provider: string;
	model: string;
}

function parseRuleInput(args: readonly string[]): RuleInput | undefined {
	if (args.length === 0 || args.length > 2) return undefined;
	if (args.length === 2) {
		const provider = args[0]!.trim();
		const model = args[1]!.trim();
		return provider && model ? { provider, model } : undefined;
	}

	const token = args[0]!.trim();
	if (!token) return undefined;
	if (isRegexPattern(token)) return { provider: token, model: "*" };

	const slash = token.indexOf("/");
	if (slash >= 0) {
		const provider = token.slice(0, slash).trim();
		const model = token.slice(slash + 1).trim();
		return provider && model ? { provider, model } : undefined;
	}
	return { provider: token, model: "*" };
}

function validateRule(action: RuleAction, input: RuleInput): string | undefined {
	const result = parseProviderFilterConfig({
		version: 1,
		rules: [{ action, provider: input.provider, model: input.model }],
	});
	if (result.errors.length > 0) return result.errors.join("; ");
	if (result.warnings.length > 0) return result.warnings.join("; ");
	return result.compiled?.rules.length === 1 ? undefined : "rule is invalid";
}

export default function providerFilterExtension(pi: ExtensionAPI): void {
	let rawConfig: ProviderFilterConfig | null = null;
	let compiledConfig: CompiledFilterConfig | null = null;
	let configLocation: ConfigLocation | null = null;
	let configErrors: string[] = [];
	let configWarnings: string[] = [];
	let prototypePatch: ModelFilterPatch | undefined;
	let modelPatch: ModelFilterPatch | undefined;
	let selectorRestore: (() => void) | undefined;
	let reportedWarningSignature: string | undefined;
	const knownProviders = new Set<string>();

	const getConfig = (): CompiledFilterConfig | null => compiledConfig;

	function applyLoadedState(loaded: LoadedConfig): void {
		configLocation = loaded.location;
		rawConfig = loaded.config;
		compiledConfig = loaded.compiled;
		configErrors = loaded.errors;
		configWarnings = loaded.warnings;
	}

	function ensurePrototypePatch(): void {
		if (prototypePatch) return;
		try {
			prototypePatch = installModelRuntimePrototypePatch(getConfig);
		} catch {
			prototypePatch = undefined;
		}
	}

	function runtimeFor(ctx: ExtensionContext): object | undefined {
		const runtime = getModelRuntime(ctx.modelRegistry);
		if (runtime) return runtime;
		return isModelRuntimeInstance(ctx.modelRegistry)
			? ctx.modelRegistry
			: undefined;
	}

	function snapshot(ctx: ExtensionContext): {
		models: readonly ModelLike[];
		providers: readonly ProviderLike[];
	} {
		const runtime = runtimeFor(ctx);
		if (runtime && prototypePatch && isModelRuntimeInstance(runtime)) {
			return prototypePatch.snapshotFor(runtime);
		}
		if (modelPatch) return modelPatch.snapshot();
		return readUnfilteredSnapshot(ctx.modelRegistry);
	}

	function refreshKnownProviders(ctx: ExtensionContext): void {
		const view = snapshot(ctx);
		knownProviders.clear();
		for (const provider of view.providers) knownProviders.add(provider.id);
		for (const model of view.models) knownProviders.add(model.provider);
	}

	async function ensurePatches(ctx: ExtensionContext): Promise<void> {
		ensurePrototypePatch();
		const runtime = runtimeFor(ctx);
		const coveredByPrototype =
			runtime !== undefined &&
			prototypePatch !== undefined &&
			isModelRuntimeInstance(runtime);

		if (coveredByPrototype) {
			modelPatch?.restore();
			modelPatch = undefined;
		} else {
			const target = getModelFilterTarget(ctx.modelRegistry);
			if (target && (!modelPatch || modelPatch.target !== target)) {
				modelPatch?.restore();
				modelPatch = undefined;
				try {
					modelPatch = installModelFilterPatch(ctx.modelRegistry, getConfig);
				} catch (error) {
					notify(
						ctx,
						`Could not install provider-filter fallback patch: ${describeError(error)}`,
						"error",
					);
				}
			}
		}
		if (ctx.mode === "tui" && !selectorRestore) {
			selectorRestore = await installSelectorPatch(getConfig);
		}
	}

	async function loadState(ctx: ExtensionContext): Promise<void> {
		const location = resolveConfigLocation(ctx.cwd, getAgentDir());
		const loaded = await loadConfigFromDisk(location);
		applyLoadedState(loaded);
		await ensurePatches(ctx);
		refreshKnownProviders(ctx);
	}

	function reportConfigIssues(
		ctx: ExtensionContext,
		force: boolean,
	): void {
		const messages = [
			...configErrors.map((error) => `Error: ${error}`),
			...configWarnings.map((warning) => `Warning: ${warning}`),
		];
		if (messages.length === 0) return;
		const signature = JSON.stringify([
			configLocation?.path,
			configErrors,
			configWarnings,
		]);
		if (!force && signature === reportedWarningSignature) return;
		reportedWarningSignature = signature;
		const path = configLocation?.path ?? resolveConfigLocation(ctx.cwd, getAgentDir()).path;
		notify(
			ctx,
			`Provider filter (${path}):\n${messages.join("\n")}`,
			configErrors.length > 0 ? "error" : "warning",
		);
	}

	async function loadForMutation(
		ctx: ExtensionCommandContext,
	): Promise<{ location: ConfigLocation; config: ProviderFilterConfig } | undefined> {
		const location = resolveConfigLocation(ctx.cwd, getAgentDir());
		const loaded = await loadConfigFromDisk(location);
		if (loaded.errors.length > 0 || loaded.warnings.length > 0) {
			const issues = [...loaded.errors, ...loaded.warnings];
			notify(
				ctx,
				`Cannot update provider filter because ${location.path} has invalid entries:\n${issues.join("\n")}`,
				"error",
			);
			return undefined;
		}
		return {
			location,
			config: loaded.config
				? cloneFilterConfig(loaded.config)
				: emptyFilterConfig(),
		};
	}

	async function commitConfig(
		ctx: ExtensionCommandContext,
		location: ConfigLocation,
		config: ProviderFilterConfig,
		successMessage: string,
	): Promise<boolean> {
		let written;
		try {
			written = await writeConfigFile(config, location.path);
		} catch (error) {
			notify(ctx, describeError(error), "error");
			return false;
		}

		configLocation = location;
		rawConfig = written.config;
		compiledConfig = written.compiled;
		configErrors = [];
		configWarnings = written.warnings;
		reportedWarningSignature = JSON.stringify([
			location.path,
			[],
			configWarnings,
		]);
		await ensurePatches(ctx);
		refreshKnownProviders(ctx);

		const visibility = computeVisibility(compiledConfig, snapshot(ctx));
		const lines = [
			successMessage,
			`Config: ${location.path} (${describeConfigLocation(location)})`,
			...summaryLines(compiledConfig, visibility),
			...configWarnings.map((warning) => `Warning: ${warning}`),
		];
		if (
			compiledConfig &&
			ctx.model &&
			!isModelVisible(compiledConfig, ctx.model.provider, ctx.model.id)
		) {
			lines.push(
				`Warning: active model ${ctx.model.provider}/${ctx.model.id} is now hidden; choose another model with /model.`,
			);
		}
		notify(ctx, lines.join("\n"), configWarnings.length > 0 ? "warning" : "info");
		return true;
	}

	function showStatus(ctx: ExtensionCommandContext, detailed: boolean): void {
		const visibility = computeVisibility(compiledConfig, snapshot(ctx));
		const path =
			configLocation?.path ?? resolveConfigLocation(ctx.cwd, getAgentDir()).path;
		const locationLabel = configLocation
			? ` (${describeConfigLocation(configLocation)})`
			: "";

		const lines: string[] = [];
		if (configErrors.length > 0) {
			lines.push("Provider filter: invalid configuration (fail-open; all models visible)");
		} else if (!rawConfig) {
			lines.push("Provider filter: not configured (all models visible)");
		} else if (!isFilterActive(compiledConfig)) {
			lines.push("Provider filter: inactive (no rules; all models visible)");
		} else {
			const count = compiledConfig?.rules.length ?? 0;
			lines.push(
				`Provider filter: active (${count} rule${count === 1 ? "" : "s"}; default allow, last match wins)`,
			);
		}
		lines.push(`Config: ${path}${locationLabel}`);

		if (rawConfig) {
			if (rawConfig.rules.length === 0) {
				lines.push("Rules: (none)");
			} else {
				lines.push("Rules (in order; last match wins; default allow):");
				rawConfig.rules.forEach((rule, index) => {
					lines.push(
						`  ${index + 1}. ${rule.action.padEnd(5)} provider=${rule.provider} model=${rule.model}`,
					);
				});
			}
		}
		lines.push(...summaryLines(compiledConfig, visibility));

		if (ctx.model) {
			const visible =
				!compiledConfig ||
				isModelVisible(compiledConfig, ctx.model.provider, ctx.model.id);
			lines.push(
				`Current model: ${ctx.model.provider}/${ctx.model.id} (${visible ? "visible" : "hidden"})`,
			);
		}

		if (configErrors.length > 0) {
			lines.push("Config errors:");
			for (const error of configErrors) lines.push(`  ${error}`);
		}
		if (configWarnings.length > 0) {
			lines.push("Warnings:");
			for (const warning of configWarnings) lines.push(`  ${warning}`);
		}

		if (detailed) {
			lines.push("", "Provider details:");
			const providerLines: string[] = [];
			for (const provider of visibility.allProviders) {
				const counts = visibility.modelsByProvider.get(provider) ?? {
					total: 0,
					visible: [],
				};
				const visible = counts.total === 0 || counts.visible.length > 0;
				providerLines.push(
					`  ${provider.padEnd(28)} ${counts.visible.length}/${counts.total} models  ${visible ? "visible" : "hidden"}`,
				);
			}
			if (providerLines.length === 0) {
				lines.push("  (no providers discovered yet)");
			} else {
				lines.push(...providerLines.slice(0, 50));
				if (providerLines.length > 50) {
					lines.push(`  … +${providerLines.length - 50} more`);
				}
			}
		}

		notify(
			ctx,
			lines.join("\n"),
			configErrors.length > 0 ? "error" : configWarnings.length > 0 ? "warning" : "info",
		);
	}

	async function handleCommand(
		rawArgs: string,
		ctx: ExtensionCommandContext,
	): Promise<void> {
		let args: string[];
		try {
			args = splitCommandArgs(rawArgs.trim());
		} catch (error) {
			notify(ctx, describeError(error), "error");
			return;
		}
		const subcommand = (args[0] ?? "status").toLowerCase();
		const rest = args.slice(1);

		switch (subcommand) {
			case "status":
				showStatus(ctx, false);
				return;
			case "list":
				showStatus(ctx, true);
				return;
			case "help":
				notify(ctx, HELP_TEXT, "info");
				return;
			case "reload": {
				await loadState(ctx);
				reportConfigIssues(ctx, true);
				const visibility = computeVisibility(compiledConfig, snapshot(ctx));
				const lines = [
					`Reloaded provider filter from ${configLocation?.path ?? "(unknown)"}`,
					...summaryLines(compiledConfig, visibility),
				];
				if (configErrors.length === 0 && configWarnings.length === 0) {
					notify(ctx, lines.join("\n"), "info");
				}
				return;
			}
			case "allow":
			case "block": {
				const action = subcommand as RuleAction;
				const input = parseRuleInput(rest);
				if (!input) {
					notify(
						ctx,
						`Usage: /provider-filter ${action} <provider>[/<model>] or <provider> <model>`,
						"warning",
					);
					return;
				}
				const invalid = validateRule(action, input);
				if (invalid) {
					notify(ctx, invalid, "error");
					return;
				}
				const loaded = await loadForMutation(ctx);
				if (!loaded) return;
				await ctx.waitForIdle();
				loaded.config.rules.push({
					action,
					provider: input.provider,
					model: input.model,
				});
				await commitConfig(
					ctx,
					loaded.location,
					loaded.config,
					`Appended rule #${loaded.config.rules.length}: ${action} provider=${input.provider} model=${input.model}`,
				);
				return;
			}
			case "remove": {
				const rawIndices = rest.map((value) => Number(value));
				if (
					rest.length === 0 ||
					rawIndices.some((value) => !Number.isInteger(value) || value < 1)
				) {
					notify(ctx, "Usage: /provider-filter remove <index...>", "warning");
					return;
				}
				const loaded = await loadForMutation(ctx);
				if (!loaded) return;
				const total = loaded.config.rules.length;
				if (total === 0) {
					notify(ctx, "No rules to remove.", "warning");
					return;
				}
				const indices = [...new Set(rawIndices)].sort((a, b) => a - b);
				const invalidIndices = indices.filter((index) => index > total);
				if (invalidIndices.length > 0) {
					notify(
						ctx,
						`Rule index out of range (1..${total}): ${invalidIndices.join(", ")}`,
						"warning",
					);
					return;
				}
				const removed = indices.map((index) => ({
					index,
					rule: loaded.config.rules[index - 1]!,
				}));
				await ctx.waitForIdle();
				for (const index of [...indices].sort((a, b) => b - a)) {
					loaded.config.rules.splice(index - 1, 1);
				}
				await commitConfig(
					ctx,
					loaded.location,
					loaded.config,
					`Removed rule(s): ${removed
						.map(
							({ index, rule }) =>
								`#${index} ${rule.action} provider=${rule.provider} model=${rule.model}`,
						)
						.join("; ")}`,
				);
				return;
			}
			case "reset":
			case "clear": {
				if (compiledConfig?.active && ctx.hasUI) {
					const confirmed = await ctx.ui.confirm(
						"Reset provider filter?",
						"Remove all provider and model rules?",
					);
					if (!confirmed) return;
				}
				const location = resolveConfigLocation(ctx.cwd, getAgentDir());
				await ctx.waitForIdle();
				await commitConfig(
					ctx,
					location,
					emptyFilterConfig(),
					"Provider filter cleared.",
				);
				return;
			}
			default:
				notify(
					ctx,
					`Unknown /provider-filter subcommand "${subcommand}". Use /provider-filter help.`,
					"warning",
				);
		}
	}

	function getArgumentCompletions(
		argumentPrefix: string,
	): Array<{ value: string; label: string; description?: string }> | null {
		const endsWithWhitespace = /\s$/u.test(argumentPrefix);
		const tokens = argumentPrefix.trimStart().split(/\s+/u).filter(Boolean);
		const active = endsWithWhitespace ? "" : (tokens.pop() ?? "");
		const prior = tokens;
		const full = (candidate: string): string =>
			prior.length > 0 ? `${prior.join(" ")} ${candidate}` : candidate;
		const matches = (values: readonly string[]): Array<{
			value: string;
			label: string;
			description?: string;
		}> | null => {
			const lower = active.toLowerCase();
			const filtered = values.filter((value) => value.toLowerCase().startsWith(lower));
			return filtered.length > 0
				? filtered.map((value) => ({ value: full(value), label: value }))
				: null;
		};

		if (prior.length === 0) return matches(SUBCOMMANDS);
		const subcommand = prior[0]!.toLowerCase();
		const rules = rawConfig?.rules ?? [];
		if (subcommand === "allow" || subcommand === "block") {
			if (prior.length === 1) {
				return matches(
					unique([
						"*",
						...rules.map((rule) => rule.provider),
						...knownProviders,
					]),
				);
			}
			if (prior.length === 2) {
				return matches(unique(["*", ...rules.map((rule) => rule.model)]));
			}
			return null;
		}
		if (subcommand === "remove" && prior.length >= 1) {
			return matches(rules.map((_, index) => String(index + 1)));
		}
		return null;
	}

	pi.on("session_start", async (_event, ctx) => {
		await loadState(ctx);
		reportConfigIssues(ctx, false);
		if (
			compiledConfig &&
			ctx.model &&
			!isModelVisible(compiledConfig, ctx.model.provider, ctx.model.id)
		) {
			notify(
				ctx,
				`Provider filter hides the active model ${ctx.model.provider}/${ctx.model.id}. Choose another model with /model or adjust /provider-filter.`,
				"warning",
			);
		}
	});

	pi.on("session_shutdown", () => {
		modelPatch?.restore();
		modelPatch = undefined;
		prototypePatch?.restore();
		prototypePatch = undefined;
		selectorRestore?.();
		selectorRestore = undefined;
	});

	pi.on("model_select", (event, ctx) => {
		if (
			compiledConfig &&
			!isModelVisible(compiledConfig, event.model.provider, event.model.id)
		) {
			notify(
				ctx,
				`Provider filter hides ${event.model.provider}/${event.model.id}. Use /provider-filter to adjust.`,
				"warning",
			);
		}
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Manage ordered provider/model allow and block rules",
		getArgumentCompletions,
		handler: async (args, ctx) => {
			try {
				await handleCommand(args, ctx);
			} catch (error) {
				notify(ctx, `Provider filter command failed: ${describeError(error)}`, "error");
			}
		},
	});

	// Extension factories run before `pi --list-models` (and before session_start).
	// Load the config and arm the ModelRuntime prototype patch synchronously so the
	// CLI's model list is filtered as well.
	try {
		const initialCwd = process.cwd();
		applyLoadedState(
			loadConfigFromDiskSync(resolveConfigLocation(initialCwd, getAgentDir())),
		);
	} catch {
		// Fall back to unfiltered startup; session_start will retry loading and report issues.
	}
	ensurePrototypePatch();
}
