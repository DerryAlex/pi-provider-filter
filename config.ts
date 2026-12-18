import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	type CompiledFilterConfig,
	type ProviderFilterConfig,
	normalizeConfigForStorage,
	parseProviderFilterConfig,
} from "./filter.ts";

export const CONFIG_FILENAME = "provider-filter.json";

export type ConfigScope = "project" | "global";

export interface ConfigLocation {
	/** File that is read and, when possible, updated. */
	path: string;
	scope: ConfigScope;
	projectPath: string;
	globalPath: string;
}

export interface LoadedConfig {
	location: ConfigLocation;
	exists: boolean;
	config: ProviderFilterConfig | null;
	compiled: CompiledFilterConfig | null;
	errors: string[];
	warnings: string[];
}

export interface WriteResult {
	path: string;
	config: ProviderFilterConfig;
	compiled: CompiledFilterConfig;
	warnings: string[];
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve the active config file.
 *
 * Project-local config (`.pi/provider-filter.json`) takes priority over global
 * config in the Pi agent directory. When no file exists yet, commands create
 * the global `provider-filter.json`.
 */
export function resolveConfigLocation(
	cwd: string,
	agentDir: string = getAgentDir(),
): ConfigLocation {
	const projectPath = join(cwd, CONFIG_DIR_NAME, CONFIG_FILENAME);
	const globalPath = join(agentDir, CONFIG_FILENAME);
	if (existsSync(projectPath)) {
		return { path: projectPath, scope: "project", projectPath, globalPath };
	}
	return { path: globalPath, scope: "global", projectPath, globalPath };
}

export function describeConfigLocation(location: ConfigLocation): string {
	return location.scope;
}

function missingConfig(location: ConfigLocation): LoadedConfig {
	return {
		location,
		exists: false,
		config: null,
		compiled: null,
		errors: [],
		warnings: [],
	};
}

function unreadableConfig(location: ConfigLocation, error: unknown): LoadedConfig {
	return {
		location,
		exists: true,
		config: null,
		compiled: null,
		errors: [`cannot read ${location.path}: ${describeError(error)}`],
		warnings: [],
	};
}

function parseConfigText(location: ConfigLocation, text: string): LoadedConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch (error) {
		return {
			location,
			exists: true,
			config: null,
			compiled: null,
			errors: [`invalid JSON in ${location.path}: ${describeError(error)}`],
			warnings: [],
		};
	}

	const result = parseProviderFilterConfig(parsed);
	return {
		location,
		exists: true,
		config: result.config,
		compiled: result.compiled,
		errors: result.errors,
		warnings: result.warnings,
	};
}

export async function loadConfigFromDisk(location: ConfigLocation): Promise<LoadedConfig> {
	if (!existsSync(location.path)) return missingConfig(location);

	let text: string;
	try {
		text = await readFile(location.path, "utf8");
	} catch (error) {
		return unreadableConfig(location, error);
	}
	return parseConfigText(location, text);
}

/**
 * Synchronous variant used during extension initialization. It makes sure
 * filtering is armed before `pi --list-models`, which runs before session_start.
 */
export function loadConfigFromDiskSync(location: ConfigLocation): LoadedConfig {
	if (!existsSync(location.path)) return missingConfig(location);

	let text: string;
	try {
		text = readFileSync(location.path, "utf8");
	} catch (error) {
		return unreadableConfig(location, error);
	}
	return parseConfigText(location, text);
}

/** Validate and atomically write the filter configuration. */
export async function writeConfigFile(
	config: ProviderFilterConfig,
	path: string,
): Promise<WriteResult> {
	const parsed = parseProviderFilterConfig(config);
	if (parsed.errors.length > 0 || !parsed.config || !parsed.compiled) {
		throw new Error(
			`Refusing to write invalid provider filter config: ${parsed.errors.join("; ")}`,
		);
	}
	if (parsed.warnings.length > 0) {
		throw new Error(
			`Refusing to write invalid provider filter config: ${parsed.warnings.join("; ")}`,
		);
	}

	const normalized = normalizeConfigForStorage(parsed.config);
	const directory = dirname(path);
	const temporaryPath = join(
		directory,
		`.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
	);

	try {
		await mkdir(directory, { recursive: true });
		await writeFile(temporaryPath, `${JSON.stringify(normalized, null, 2)}\n`, {
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		await chmod(temporaryPath, 0o600);
		await rename(temporaryPath, path);
	} catch (error) {
		await unlink(temporaryPath).catch(() => undefined);
		throw new Error(`Cannot write provider filter config to ${path}: ${describeError(error)}`);
	}

	return {
		path,
		config: normalized,
		compiled: parsed.compiled,
		warnings: parsed.warnings,
	};
}
