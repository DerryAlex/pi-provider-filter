/**
 * Runtime filtering for Pi model accessors.
 *
 * Filtering is applied to ModelRuntime's read accessors. Patching the prototype
 * also covers `pi --list-models` before any session_start event fires, while an
 * instance patch covers alternate host layouts (for example bundled runtimes or
 * older ModelRegistry facades). Providers are never unregistered, so dynamic
 * providers registered later are filtered automatically.
 */
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import {
	type CompiledFilterConfig,
	isModelVisible,
} from "./filter.ts";

export interface ModelLike {
	provider: string;
	id: string;
}

export interface ProviderLike {
	id: string;
}

export interface UnfilteredSnapshot {
	models: readonly ModelLike[];
	providers: readonly ProviderLike[];
}

type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;
type PatchState = { active: boolean; original: AnyMethod };
type SymbolTable = Record<symbol, unknown>;

const PATCH_STATE = Symbol.for("pi.provider-filter.method-patch.v1");

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isModelLike(value: unknown): value is ModelLike {
	return (
		isRecord(value) &&
		typeof value.provider === "string" &&
		typeof value.id === "string"
	);
}

function isProviderLike(value: unknown): value is ProviderLike {
	return isRecord(value) && typeof value.id === "string";
}

function getMethod(target: Record<string, unknown>, name: string): AnyMethod | undefined {
	const value = target[name];
	return typeof value === "function" ? (value as AnyMethod) : undefined;
}

function getPatchState(method: AnyMethod): PatchState | undefined {
	return (method as unknown as SymbolTable)[PATCH_STATE] as PatchState | undefined;
}

function unwrapMethod(method: AnyMethod): AnyMethod {
	let current = method;
	for (;;) {
		const state = getPatchState(current);
		if (!state || state.active) return current;
		current = state.original;
	}
}

/** Return the deepest non-patched implementation, skipping our wrappers even while active. */
function deepestOriginal(method: AnyMethod): AnyMethod {
	let current = method;
	const seen = new Set<AnyMethod>();
	for (;;) {
		if (seen.has(current)) return current;
		seen.add(current);
		const state = getPatchState(current);
		if (!state) return current;
		current = state.original;
	}
}

/** Cooperatively patch one method so multiple instances can stack/restore. */
function installMethodPatch(
	target: Record<string, unknown>,
	name: string,
	handler: (original: AnyMethod, self: unknown, args: unknown[]) => unknown,
): () => void {
	const existing = getMethod(target, name);
	if (!existing) return () => undefined;

	const original = existing;
	const state: PatchState = { active: true, original };
	const wrapped = function (this: unknown, ...args: unknown[]): unknown {
		return state.active ? handler(original, this, args) : original.apply(this, args);
	} as AnyMethod & SymbolTable;
	wrapped[PATCH_STATE] = state;
	const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
	target[name] = wrapped;

	return () => {
		state.active = false;
		if (target[name] !== wrapped) return;
		if (hadOwn) {
			target[name] = unwrapMethod(original);
		} else {
			delete target[name];
		}
	};
}

function getRuntime(registry: unknown): Record<string, unknown> | undefined {
	if (!isRecord(registry)) return undefined;
	const runtime = registry.runtime;
	if (!isRecord(runtime)) return undefined;
	return getMethod(runtime, "getModels") ?? getMethod(runtime, "getAll")
		? runtime
		: undefined;
}

export function getModelFilterTarget(registry: unknown): Record<string, unknown> | undefined {
	if (!isRecord(registry)) return undefined;
	return getRuntime(registry) ?? registry;
}

type ModelRuntimeConstructor = new (...args: never[]) => object;

function getModelRuntimeConstructor(): ModelRuntimeConstructor | undefined {
	const value = (piCodingAgent as Record<string, unknown>).ModelRuntime;
	return typeof value === "function"
		? (value as ModelRuntimeConstructor)
		: undefined;
}

function getModelRuntimePrototype(): Record<string, unknown> | undefined {
	const constructor = getModelRuntimeConstructor();
	const prototype = constructor?.prototype as unknown;
	return isRecord(prototype) ? prototype : undefined;
}

export function isModelRuntimeInstance(value: unknown): value is object {
	const constructor = getModelRuntimeConstructor();
	return constructor !== undefined && value instanceof constructor;
}

function filterModelList(
	value: unknown,
	config: CompiledFilterConfig | null,
): unknown {
	if (!config?.active || !Array.isArray(value)) return value;
	return value.filter(
		(model) => !isModelLike(model) || isModelVisible(config, model.provider, model.id),
	);
}

function filterModelLookup(
	value: unknown,
	config: CompiledFilterConfig | null,
): unknown {
	if (!config || !isModelLike(value)) return value;
	return isModelVisible(config, value.provider, value.id) ? value : undefined;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function filterListResult(
	result: unknown,
	getConfig: () => CompiledFilterConfig | null,
): unknown {
	if (isPromiseLike(result)) {
		return Promise.resolve(result).then((resolved) =>
			filterModelList(resolved, getConfig()),
		);
	}
	return filterModelList(result, getConfig());
}

interface RawAccessors {
	getProviders?: AnyMethod;
	getAllModels?: AnyMethod;
	getModels?: AnyMethod;
	getAll?: AnyMethod;
}

function captureRawAccessors(target: Record<string, unknown>): RawAccessors {
	const raw = (name: string): AnyMethod | undefined => {
		const method = getMethod(target, name);
		return method ? deepestOriginal(method) : undefined;
	};
	return {
		getProviders: raw("getProviders"),
		getAllModels: raw("getAllModels"),
		getModels: raw("getModels"),
		getAll: raw("getAll"),
	};
}

function snapshotFrom(instance: object, readers: RawAccessors): UnfilteredSnapshot {
	let rawModels: unknown = [];
	try {
		const reader = readers.getAllModels ?? readers.getModels ?? readers.getAll;
		if (reader) rawModels = reader.call(instance);
	} catch {
		rawModels = [];
	}
	const models = Array.isArray(rawModels)
		? rawModels.filter(isModelLike).map((model) => ({
				provider: model.provider,
				id: model.id,
			}))
		: [];

	let rawProviders: unknown = [];
	try {
		rawProviders = readers.getProviders?.call(instance) ?? [];
	} catch {
		rawProviders = [];
	}
	const providerIds = new Set<string>();
	if (Array.isArray(rawProviders)) {
		for (const provider of rawProviders) {
			if (isProviderLike(provider)) providerIds.add(provider.id);
		}
	}
	for (const model of models) providerIds.add(model.provider);

	return {
		models,
		providers: [...providerIds]
			.sort((left, right) => left.localeCompare(right))
			.map((id) => ({ id })),
	};
}

export interface ModelFilterPatch {
	readonly target: object;
	readonly restore: () => void;
	/** First argument defaults to the patch target (useful for prototype patches). */
	readonly snapshotFor: (instance?: object) => UnfilteredSnapshot;
	readonly snapshot: () => UnfilteredSnapshot;
}

function emptyPatch(): ModelFilterPatch {
	const empty = () => ({ models: [], providers: [] });
	return { target: {}, restore: () => undefined, snapshotFor: empty, snapshot: empty };
}

function installAccessorFilterPatch(
	target: Record<string, unknown>,
	getConfig: () => CompiledFilterConfig | null,
): ModelFilterPatch {
	const readers = captureRawAccessors(target);
	const restores: Array<() => void> = [];

	const patch = (
		name: string,
		handler: (original: AnyMethod, self: unknown, args: unknown[]) => unknown,
	): void => {
		restores.push(installMethodPatch(target, name, handler));
	};

	try {
		patch("getModels", (original, self, args) =>
			filterModelList(original.apply(self, args), getConfig()),
		);
		patch("getAvailableSnapshot", (original, self, args) =>
			filterModelList(original.apply(self, args), getConfig()),
		);
		patch("getModelsOfType", (original, self, args) =>
			filterModelList(original.apply(self, args), getConfig()),
		);
		patch("getAllModels", (original, self, args) =>
			filterModelList(original.apply(self, args), getConfig()),
		);
		patch("getAll", (original, self, args) =>
			filterModelList(original.apply(self, args), getConfig()),
		);

		for (const name of ["getAvailable", "getAvailableOfType", "getAllAvailable"]) {
			patch(name, (original, self, args) =>
				filterListResult(original.apply(self, args), getConfig),
			);
		}

		const lookupHandler = (
			providerIndex: number,
			modelIndex: number,
		): ((original: AnyMethod, self: unknown, args: unknown[]) => unknown) => {
			return (original, self, args) => {
				const config = getConfig();
				const provider = args[providerIndex];
				const modelId = args[modelIndex];
				if (
					config &&
					typeof provider === "string" &&
					typeof modelId === "string" &&
					!isModelVisible(config, provider, modelId)
				) {
					return undefined;
				}
				return filterModelLookup(original.apply(self, args), config);
			};
		};

		patch("getModel", lookupHandler(0, 1));
		patch("find", lookupHandler(0, 1));
		patch("getModelOfType", lookupHandler(1, 2));
	} catch (error) {
		for (const restore of restores.reverse()) restore();
		throw error;
	}

	const snapshotFor = (instance: object = target): UnfilteredSnapshot =>
		snapshotFrom(instance, readers);

	return {
		target,
		restore: () => {
			for (const restore of restores.reverse()) restore();
			restores.length = 0;
		},
		snapshotFor,
		snapshot: () => snapshotFor(target),
	};
}

export function getModelRuntime(registry: unknown): object | undefined {
	return getRuntime(registry);
}

export function installModelRuntimePrototypePatch(
	getConfig: () => CompiledFilterConfig | null,
): ModelFilterPatch | undefined {
	const prototype = getModelRuntimePrototype();
	return prototype ? installAccessorFilterPatch(prototype, getConfig) : undefined;
}

export function installModelFilterPatch(
	registry: unknown,
	getConfig: () => CompiledFilterConfig | null,
): ModelFilterPatch {
	const target = getModelFilterTarget(registry);
	return target ? installAccessorFilterPatch(target, getConfig) : emptyPatch();
}

export function readUnfilteredSnapshot(registry: unknown): UnfilteredSnapshot {
	const target = getModelFilterTarget(registry);
	if (!target) return { models: [], providers: [] };
	return snapshotFrom(target, captureRawAccessors(target));
}

/**
 * Filter scoped-model fallback entries in Pi's interactive ModelSelector.
 * Only called for TUI sessions; failure is non-fatal.
 */
export async function installSelectorPatch(
	getConfig: () => CompiledFilterConfig | null,
): Promise<() => void> {
	try {
		const module = await import("@earendil-works/pi-coding-agent");
		const component = (module as Record<string, unknown>).ModelSelectorComponent;
		if (typeof component !== "function") return () => undefined;
		const prototype = (component as { prototype?: unknown }).prototype;
		if (!isRecord(prototype)) return () => undefined;

		return installMethodPatch(
			prototype,
			"loadModelsFromSnapshot",
			(original, self, args) => {
				const config = getConfig();
				const holder = self as { scopedModels?: unknown };
				const scoped = holder.scopedModels;
				let filtered = false;
				if (config && Array.isArray(scoped)) {
					const visible = scoped.filter((item) => {
						if (!isRecord(item) || !isRecord(item.model)) return true;
						const model = item.model;
						if (
							typeof model.provider !== "string" ||
							typeof model.id !== "string"
						) {
							return true;
						}
						return isModelVisible(config, model.provider, model.id);
					});
					if (visible.length !== scoped.length) {
						holder.scopedModels = visible;
						filtered = true;
					}
				}
				try {
					return original.apply(self, args);
				} finally {
					if (filtered) holder.scopedModels = scoped;
				}
			},
		);
	} catch {
		return () => undefined;
	}
}
