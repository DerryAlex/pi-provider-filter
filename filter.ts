/**
 * Pure configuration parsing and visibility evaluation for pi-provider-filter.
 *
 * Rules are evaluated in order. The default is allow, and the last matching
 * rule wins. Each pattern is a case-insensitive glob by default (`*`, `?`), or
 * a JavaScript regular expression using `/source/flags` syntax.
 */

export type RuleAction = "allow" | "block";

export interface FilterRule {
	action: RuleAction;
	provider: string;
	model: string;
}

export interface ProviderFilterConfig {
	version?: 1;
	rules: FilterRule[];
}

export interface CompiledPattern {
	raw: string;
	regex: RegExp;
}

export interface CompiledRule {
	action: RuleAction;
	provider: CompiledPattern;
	model: CompiledPattern;
}

export interface CompiledFilterConfig {
	rules: readonly CompiledRule[];
	/** True when at least one valid rule is active. */
	active: boolean;
	warnings: readonly string[];
}

export interface ParseFilterResult {
	config: ProviderFilterConfig | null;
	compiled: CompiledFilterConfig | null;
	errors: string[];
	warnings: string[];
}

const REGEX_LITERAL = /^\/([\s\S]+)\/([dgimsuvy]*)$/u;
const CONFIG_KEYS = new Set(["$schema", "version", "rules"]);
const RULE_KEYS = new Set(["action", "provider", "model"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function globToRegExpSource(glob: string): string {
	let source = "";
	for (const char of glob) {
		if (char === "*") {
			source += "[\\s\\S]*";
		} else if (char === "?") {
			source += "[\\s\\S]";
		} else {
			source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
		}
	}
	return source;
}

/** True when the pattern uses JavaScript `/source/flags` regex-literal syntax. */
export function isRegexPattern(raw: string): boolean {
	return REGEX_LITERAL.test(raw.trim());
}

/**
 * Compile one pattern.
 *
 * - `/source/flags` uses JavaScript RegExp syntax and flags (for example `i`
 *   means case-insensitive).
 * - Every other pattern is an anchored, case-insensitive glob.
 */
export function compilePattern(raw: string, label = "pattern"): CompiledPattern {
	const pattern = raw.trim();
	if (!pattern) throw new Error(`${label} must be a non-empty string`);

	const regexLiteral = REGEX_LITERAL.exec(pattern);
	if (regexLiteral) {
		const source = regexLiteral[1] ?? "";
		const flags = regexLiteral[2] ?? "";
		try {
			return { raw: pattern, regex: new RegExp(source, flags) };
		} catch (error) {
			throw new Error(`${label} "${pattern}" is not a valid regex: ${describeError(error)}`);
		}
	}

	try {
		return {
			raw: pattern,
			regex: new RegExp(`^${globToRegExpSource(pattern)}$`, "i"),
		};
	} catch (error) {
		throw new Error(`${label} "${pattern}" is not a valid glob: ${describeError(error)}`);
	}
}

export function patternMatches(pattern: CompiledPattern, value: string): boolean {
	pattern.regex.lastIndex = 0;
	return pattern.regex.test(value);
}

export function emptyFilterConfig(): ProviderFilterConfig {
	return { version: 1, rules: [] };
}

export function cloneFilterConfig(config: ProviderFilterConfig): ProviderFilterConfig {
	return {
		...(config.version === undefined ? {} : { version: config.version }),
		rules: config.rules.map((rule) => ({ ...rule })),
	};
}

export function normalizeConfigForStorage(
	config: ProviderFilterConfig,
): ProviderFilterConfig {
	return {
		version: 1,
		rules: config.rules.map((rule) => ({
			action: rule.action,
			provider: rule.provider.trim(),
			model: rule.model.trim(),
		})),
	};
}

export function parseProviderFilterConfig(value: unknown): ParseFilterResult {
	const errors: string[] = [];
	const warnings: string[] = [];

	if (value === undefined || value === null) {
		return { config: null, compiled: null, errors, warnings };
	}
	if (!isRecord(value)) {
		return {
			config: null,
			compiled: null,
			errors: ["the configuration must be a JSON object"],
			warnings,
		};
	}

	if (value.version !== undefined && value.version !== 1) {
		errors.push(`unsupported version ${JSON.stringify(value.version)} (expected 1)`);
	}
	for (const key of Object.keys(value)) {
		if (!CONFIG_KEYS.has(key)) {
			warnings.push(`unknown top-level field "${key}" ignored`);
		}
	}

	const rawRules: FilterRule[] = [];
	const compiledRules: CompiledRule[] = [];

	if (value.rules !== undefined) {
		if (!Array.isArray(value.rules)) {
			errors.push('"rules" must be an array of rule objects');
		} else {
			for (let index = 0; index < value.rules.length; index += 1) {
				const rawRule = value.rules[index];
				const label = `rules[${index}]`;
				if (!isRecord(rawRule)) {
					warnings.push(`${label} must be an object; rule ignored`);
					continue;
				}
				const unknownKeys = Object.keys(rawRule).filter((key) => !RULE_KEYS.has(key));
				if (unknownKeys.length > 0) {
					warnings.push(
						`${label} contains unknown field${unknownKeys.length === 1 ? "" : "s"} ${unknownKeys.map((key) => JSON.stringify(key)).join(", ")}; rule ignored`,
					);
					continue;
				}

				const action = rawRule.action;
				if (action !== "allow" && action !== "block") {
					warnings.push(`${label}.action must be "allow" or "block"; rule ignored`);
					continue;
				}

				const providerValue = rawRule.provider ?? "*";
				const modelValue = rawRule.model ?? "*";
				if (typeof providerValue !== "string" || providerValue.trim().length === 0) {
					warnings.push(`${label}.provider must be a non-empty string; rule ignored`);
					continue;
				}
				if (typeof modelValue !== "string" || modelValue.trim().length === 0) {
					warnings.push(`${label}.model must be a non-empty string; rule ignored`);
					continue;
				}

				const provider = providerValue.trim();
				const model = modelValue.trim();
				let providerPattern: CompiledPattern;
				let modelPattern: CompiledPattern;
				try {
					providerPattern = compilePattern(provider, `${label}.provider`);
				} catch (error) {
					warnings.push(`${describeError(error)}; rule ignored`);
					continue;
				}
				try {
					modelPattern = compilePattern(model, `${label}.model`);
				} catch (error) {
					warnings.push(`${describeError(error)}; rule ignored`);
					continue;
				}

				rawRules.push({ action, provider, model });
				compiledRules.push({ action, provider: providerPattern, model: modelPattern });
			}
		}
	}

	if (errors.length > 0) {
		return { config: null, compiled: null, errors, warnings };
	}

	const config: ProviderFilterConfig = {
		version: 1,
		rules: rawRules,
	};
	const compiled: CompiledFilterConfig = {
		rules: compiledRules,
		active: compiledRules.length > 0,
		warnings: [...warnings],
	};
	return { config, compiled, errors: [], warnings };
}

export function isFilterActive(config: CompiledFilterConfig | null): boolean {
	return config?.active === true;
}

/**
 * Default allow; rules are evaluated in order and the last matching rule wins.
 */
export function isModelVisible(
	config: CompiledFilterConfig | null,
	providerId: string,
	modelId: string,
): boolean {
	if (!config || !config.active) return true;
	let visible = true;
	for (const rule of config.rules) {
		if (
			patternMatches(rule.provider, providerId) &&
			patternMatches(rule.model, modelId)
		) {
			visible = rule.action === "allow";
		}
	}
	return visible;
}
