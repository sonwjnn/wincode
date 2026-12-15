import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	getErrorMessage,
	isJsonValue,
	isNonEmptyString,
	isObjectLike,
	isPlainObject,
	logger,
	omitUndefined,
} from "@wincode/utils";
import {
	resourceSourcePrecedence,
	resourceSourcePriority,
} from "@/modules/application/resource-precedence";
import { COMMANDS } from "@/modules/commands/commands";
import { getCustomCommands } from "@/modules/commands/custom/loader";
import { isTrustedProjectRoot } from "@/modules/project-trust/project-resource-roots";
import { codingToolNames } from "@/modules/tools";
import type { ConfigRuntime, ConfigSource } from "@/shared/config/config-store";
import { getProjectRoots } from "@/shared/paths/project-roots";
import { resolveUserDataDir } from "@/shared/paths/user-data-dir";
import {
	validatePluginSessionStatePluginId,
	validatePluginSessionStateSchemaVersion,
} from "../sessions/session-plugin-state";
import {
	createPluginPromptSelectionBridge,
	type PluginPromptSelectionBridge,
} from "./prompt-selection";
import type {
	PluginAgentRegistration,
	PluginAPI,
	PluginBeforeAgentTurnHook,
	PluginBeforeCompactionHook,
	PluginBeforeSessionHistoryNavigationHook,
	PluginCompactionCompletedHook,
	PluginCompactionFailedHook,
	PluginDefinitionAPI,
	PluginEntryRenderer,
	PluginFactory,
	PluginJsonValue,
	PluginLoadContext,
	PluginMarkdownMessageType,
	PluginMarkdownTransformer,
	PluginMarkdownTransformerOptions,
	PluginMessageRenderer,
	PluginProcessStartHook,
	PluginProviderRegistration,
	PluginRendererOptions,
	PluginSessionHistoryNavigatedHook,
	PluginSessionShutdownHook,
	PluginSessionStartHook,
	PluginShortcutRegistration,
	PluginShutdownHook,
	PluginStatusPanelRegistration,
	PluginToolRenderer,
	PluginUIPromptHook,
} from "./public";
import {
	validatePluginAgent,
	validatePluginCommand,
	validatePluginProvider,
	validatePluginShortcut,
	validatePluginTool,
} from "./registration";
import {
	createPluginRuntime,
	type LoadedPlugin,
	type PluginCommandDescriptor,
	type PluginDiagnostic,
	type PluginProviderDescriptor,
	type PluginProviderSourceScope,
	type PluginResourceDescriptor,
	type PluginRuntime,
	type PluginToolDescriptor,
} from "./runtime";
import type { PluginCommand, PluginTool } from "./types";

export type PluginPackageReference = Readonly<{
	factory?: PluginFactory;
	id: string;
	specifier: string;
}>;

export type BundledPluginFactory = Readonly<{
	factory: PluginFactory;
	id: string;
}>;

export type LoadPluginsInput = Readonly<{
	bundledPlugins?: readonly BundledPluginFactory[];
	cliPaths: readonly string[];
	config: ConfigRuntime;
	disabledPluginIds?: readonly string[];
	distributionPlugins?: readonly PluginPackageReference[];
	deferProcessStart?: boolean;
	ignoreConfiguredPlugins?: boolean;
	reloadFileModules?: boolean;
	userDataDir?: string;
}>;

type MutablePluginRendererRegistration<Renderer> = Readonly<{
	priority: number;
	renderer: Renderer;
}>;

type MutablePluginMarkdownTransformerRegistration = Readonly<{
	messageTypes: readonly PluginMarkdownMessageType[];
	transformer: PluginMarkdownTransformer;
}>;

type MutablePluginDraft = {
	agents: Map<string, PluginAgentRegistration>;
	commands: Map<string, PluginCommand>;
	entryRenderers: MutablePluginRendererRegistration<PluginEntryRenderer>[];
	markdownTransformer?: MutablePluginMarkdownTransformerRegistration;
	messageRenderers: MutablePluginRendererRegistration<PluginMessageRenderer>[];
	toolRenderers: MutablePluginRendererRegistration<PluginToolRenderer>[];
	mcpServers: Map<string, PluginJsonValue>;
	providers: Map<string, PluginProviderRegistration>;
	resources: Map<string, PluginResourceDescriptor>;
	shortcuts: Map<string, PluginShortcutRegistration>;
	statusPanels: Map<string, PluginStatusPanelRegistration>;
	id: string;
	onBeforeAgentTurn?: PluginBeforeAgentTurnHook;
	onBeforeCompaction?: PluginBeforeCompactionHook;
	onBeforeSessionHistoryNavigation?: PluginBeforeSessionHistoryNavigationHook;
	onSessionHistoryNavigated?: PluginSessionHistoryNavigatedHook;
	onCompactionCompleted?: PluginCompactionCompletedHook;
	onCompactionFailed?: PluginCompactionFailedHook;
	onUIPromptStart?: PluginUIPromptHook;
	onUIPromptEnd?: PluginUIPromptHook;
	onStart?: PluginProcessStartHook;
	onSessionShutdown?: PluginSessionShutdownHook;
	onSessionStart?: PluginSessionStartHook;
	onShutdown?: PluginShutdownHook;
	sourcePath: string;
	tools: Map<string, PluginTool>;
	workspace: string;
	sessionStateVersion?: number;
};

type PluginPath = Readonly<{
	distributionId?: string;
	factory?: PluginFactory;
	knownPluginId?: string;
	moduleSpecifier?: string;
	path: string;
	precedence?: number;
	required?: boolean;
	source: string;
	sourceScope?: PluginProviderSourceScope;
}>;

const PLUGIN_KEY = "plugins";
const typescriptPluginExtensions = new Set([".ts", ".tsx", ".mts", ".cts"]);
const declarationFilePattern = /\.d\.(?:ts|mts|cts)$/u;
const isTypeScriptPluginPath = (candidatePath: string): boolean =>
	typescriptPluginExtensions.has(path.extname(candidatePath)) &&
	!declarationFilePattern.test(candidatePath);
const pluginIdentifierPattern = /^[a-z0-9_]+$/u;
const pluginMcpServerNamePattern = /^[A-Za-z0-9_-]{1,64}$/u;
const pluginResourceNamePattern = /^[a-z][a-z0-9_-]{0,63}$/u;
const RESERVED_TOOL_NAMES = new Set([...codingToolNames, "skill"]);
const defaultMarkdownMessageTypes = [
	"user",
	"assistant",
	"assistant-thinking",
] as const satisfies readonly PluginMarkdownMessageType[];
const markdownMessageTypes = [
	...defaultMarkdownMessageTypes,
	"summary",
] as const satisfies readonly PluginMarkdownMessageType[];

const isMarkdownMessageType = (
	value: unknown
): value is PluginMarkdownMessageType =>
	markdownMessageTypes.some((messageType) => messageType === value);

const own = (value: object, key: string): boolean => Object.hasOwn(value, key);

const messageFor = (error: unknown): string =>
	getErrorMessage(error, String(error));

const addDiagnostic = (
	diagnostics: PluginDiagnostic[],
	message: string,
	sourcePath: string,
	severity: "error" | "warning" = "error"
): void => {
	diagnostics.push({
		message,
		sourcePath,
		...(severity === "error" ? { severity } : {}),
	});
};

const highestPrecedenceSource = (
	sources: readonly ConfigSource[],
	scope: ConfigSource["scope"],
	key: string
): ConfigSource | undefined =>
	[...sources]
		.reverse()
		.find((source) => source.scope === scope && own(source.document, key));

const pathsFromSource = (
	source: ConfigSource,
	diagnostics: PluginDiagnostic[]
): readonly PluginPath[] => {
	const configuredPaths = source.document[PLUGIN_KEY];
	if (!Array.isArray(configuredPaths)) {
		addDiagnostic(
			diagnostics,
			`The ${PLUGIN_KEY} setting must be an array of file paths.`,
			source.path
		);
		return [];
	}
	return configuredPaths.flatMap((value) => {
		if (typeof value !== "string" || value.length === 0) {
			addDiagnostic(
				diagnostics,
				`Ignored an invalid Plugin path: ${String(value)}.`,
				source.path
			);
			return [];
		}
		if (source.scope !== "project" && !path.isAbsolute(value)) {
			addDiagnostic(
				diagnostics,
				`Ignored a persisted Plugin path that is not absolute: ${value}.`,
				source.path
			);
			return [];
		}
		return [
			{
				path:
					source.scope === "project"
						? path.resolve(path.dirname(source.path), value)
						: value,
				precedence: resourceSourcePriority({
					explicit: true,
					scope: source.scope,
				}),
				source: source.path,
				sourceScope: source.scope,
			},
		];
	});
};

const pluginPathsFromSources = (
	sources: readonly ConfigSource[],
	diagnostics: PluginDiagnostic[]
): readonly PluginPath[] =>
	(["global", "project"] as const).flatMap((scope) => {
		const source = highestPrecedenceSource(sources, scope, PLUGIN_KEY);
		return source === undefined ? [] : pathsFromSource(source, diagnostics);
	});

const createRegistrationAPI = (
	plugin: MutablePluginDraft,
	isOpen: () => boolean,
	diagnostics: PluginDiagnostic[],
	toolNames: ReadonlySet<string>,
	commandNames: ReadonlySet<string>,
	customCommandNames: ReadonlySet<string>
): PluginDefinitionAPI => {
	const assertOpen = (): void => {
		if (!isOpen()) {
			throw new Error("Plugin registration is closed.");
		}
	};
	const registerSessionStartHook = (hook: PluginSessionStartHook): void => {
		assertOpen();
		if (typeof hook !== "function" || plugin.onSessionStart !== undefined) {
			throw new Error("Plugin hook 'onSessionStart' must be registered once.");
		}
		plugin.onSessionStart = hook;
	};
	const registerSessionShutdownHook = (
		hook: PluginSessionShutdownHook
	): void => {
		assertOpen();
		if (typeof hook !== "function" || plugin.onSessionShutdown !== undefined) {
			throw new Error(
				"Plugin hook 'onSessionShutdown' must be registered once."
			);
		}
		plugin.onSessionShutdown = hook;
	};
	const registerBeforeSessionHistoryNavigationHook = (
		hook: PluginBeforeSessionHistoryNavigationHook
	): void => {
		assertOpen();
		if (
			typeof hook !== "function" ||
			plugin.onBeforeSessionHistoryNavigation !== undefined
		) {
			throw new Error(
				"Plugin hook 'onBeforeSessionHistoryNavigation' must be registered once."
			);
		}
		plugin.onBeforeSessionHistoryNavigation = hook;
	};
	const registerSessionHistoryNavigatedHook = (
		hook: PluginSessionHistoryNavigatedHook
	): void => {
		assertOpen();
		if (
			typeof hook !== "function" ||
			plugin.onSessionHistoryNavigated !== undefined
		) {
			throw new Error(
				"Plugin hook 'onSessionHistoryNavigated' must be registered once."
			);
		}
		plugin.onSessionHistoryNavigated = hook;
	};
	const registerResource = (name: string, value: unknown): void => {
		assertOpen();
		if (!pluginResourceNamePattern.test(name) || value === undefined) {
			throw new Error(
				"Plugin Resources require a short name and defined value."
			);
		}
		if (plugin.resources.has(name)) {
			throw new Error(`Plugin Resource '${name}' is already registered.`);
		}
		plugin.resources.set(name, Object.freeze({ name, value }));
	};
	const registerMcpServer = (name: string, config: PluginJsonValue): void => {
		assertOpen();
		if (
			!(
				pluginMcpServerNamePattern.test(name) &&
				isPlainObject(config) &&
				isJsonValue(config, { maxDepth: 32, rejectToJSON: true })
			)
		) {
			throw new Error("Plugin MCP Servers require a name and JSON object.");
		}
		if (plugin.mcpServers.has(name)) {
			throw new Error(`Plugin MCP Server '${name}' is already registered.`);
		}
		plugin.mcpServers.set(name, structuredClone(config));
	};
	const registerStatusPanel = (
		candidate: PluginStatusPanelRegistration
	): void => {
		assertOpen();
		if (
			!isObjectLike(candidate) ||
			Array.isArray(candidate) ||
			!pluginResourceNamePattern.test(candidate.id) ||
			!isNonEmptyString(candidate.title) ||
			typeof candidate.getSnapshot !== "function" ||
			typeof candidate.subscribe !== "function" ||
			typeof candidate.runAction !== "function" ||
			(candidate.refresh !== undefined &&
				typeof candidate.refresh !== "function")
		) {
			throw new Error(
				"Plugin Status Panels require an id, title, and status operations."
			);
		}
		if (plugin.statusPanels.has(candidate.id)) {
			throw new Error(
				`Plugin Status Panel '${candidate.id}' is already registered.`
			);
		}
		plugin.statusPanels.set(candidate.id, Object.freeze({ ...candidate }));
	};
	const registerProcessLifecycleHook = (
		hook: PluginProcessStartHook | PluginShutdownHook,
		hookName: "onStart" | "onShutdown",
		alreadyRegistered: boolean,
		register: () => void
	): void => {
		assertOpen();
		if (typeof hook !== "function" || alreadyRegistered) {
			throw new Error(`Plugin hook '${hookName}' must be registered once.`);
		}
		register();
	};
	return Object.freeze({
		registerMcpServer,
		registerAgent(agent) {
			assertOpen();
			try {
				const validated = validatePluginAgent(agent);
				if (plugin.agents.has(validated.agent.id)) {
					throw new Error(
						`Plugin Agent '${validated.agent.id}' is already registered.`
					);
				}
				plugin.agents.set(validated.agent.id, validated);
			} catch (error) {
				addDiagnostic(
					diagnostics,
					`Plugin Agent registration failed: ${messageFor(error)}`,
					plugin.sourcePath
				);
				throw error;
			}
		},
		registerResource,
		registerStatusPanel,
		onSessionStart(handler) {
			registerSessionStartHook(handler);
		},
		onSessionShutdown(handler) {
			registerSessionShutdownHook(handler);
		},
		onBeforeSessionHistoryNavigation(handler) {
			registerBeforeSessionHistoryNavigationHook(handler);
		},
		onSessionHistoryNavigated(handler) {
			registerSessionHistoryNavigatedHook(handler);
		},
		onBeforeAgentTurn(handler) {
			assertOpen();
			if (
				typeof handler !== "function" ||
				plugin.onBeforeAgentTurn !== undefined
			) {
				throw new Error(
					"Plugin hook 'onBeforeAgentTurn' must be registered once."
				);
			}
			plugin.onBeforeAgentTurn = handler;
		},
		onBeforeCompaction(handler) {
			assertOpen();
			if (
				typeof handler !== "function" ||
				plugin.onBeforeCompaction !== undefined
			) {
				throw new Error(
					"Plugin hook 'onBeforeCompaction' must be registered once."
				);
			}
			plugin.onBeforeCompaction = handler;
		},
		onCompactionCompleted(handler) {
			assertOpen();
			if (
				typeof handler !== "function" ||
				plugin.onCompactionCompleted !== undefined
			) {
				throw new Error(
					"Plugin hook 'onCompactionCompleted' must be registered once."
				);
			}
			plugin.onCompactionCompleted = handler;
		},
		onCompactionFailed(handler) {
			assertOpen();
			if (
				typeof handler !== "function" ||
				plugin.onCompactionFailed !== undefined
			) {
				throw new Error(
					"Plugin hook 'onCompactionFailed' must be registered once."
				);
			}
			plugin.onCompactionFailed = handler;
		},
		onUIPromptStart(handler) {
			assertOpen();
			if (
				typeof handler !== "function" ||
				plugin.onUIPromptStart !== undefined
			) {
				throw new Error(
					"Plugin hook 'onUIPromptStart' must be registered once."
				);
			}
			plugin.onUIPromptStart = handler;
		},
		onUIPromptEnd(handler) {
			assertOpen();
			if (typeof handler !== "function" || plugin.onUIPromptEnd !== undefined) {
				throw new Error("Plugin hook 'onUIPromptEnd' must be registered once.");
			}
			plugin.onUIPromptEnd = handler;
		},
		onStart(handler) {
			registerProcessLifecycleHook(
				handler,
				"onStart",
				plugin.onStart !== undefined,
				() => {
					plugin.onStart = handler;
				}
			);
		},
		onShutdown(handler) {
			registerProcessLifecycleHook(
				handler,
				"onShutdown",
				plugin.onShutdown !== undefined,
				() => {
					plugin.onShutdown = handler;
				}
			);
		},
		registerShortcut(shortcut, options) {
			assertOpen();
			try {
				const validated = validatePluginShortcut(shortcut, options);
				if (plugin.shortcuts.has(validated.shortcut)) {
					throw new Error(
						`Plugin Shortcut '${validated.shortcut}' is already registered by this Plugin.`
					);
				}
				plugin.shortcuts.set(validated.shortcut, validated);
			} catch (error) {
				addDiagnostic(
					diagnostics,
					`Plugin Shortcut registration failed: ${messageFor(error)}`,
					plugin.sourcePath
				);
				throw error;
			}
		},
		registerProvider(provider) {
			assertOpen();
			try {
				const validated = validatePluginProvider(provider);
				if (plugin.providers.has(validated.providerId)) {
					throw new Error(
						`Plugin Provider '${validated.providerId}' is already registered by this Plugin.`
					);
				}
				plugin.providers.set(validated.providerId, validated);
			} catch (error) {
				addDiagnostic(
					diagnostics,
					`Plugin Provider registration failed: ${messageFor(error)}`,
					plugin.sourcePath
				);
				throw error;
			}
		},
		registerCommand(command) {
			assertOpen();
			try {
				const validated = validatePluginCommand(command);
				const key = validated.name.toLowerCase();
				if (commandNames.has(key)) {
					if (customCommandNames.has(key)) {
						addDiagnostic(
							diagnostics,
							`Plugin Command '/${validated.name}' was skipped because a custom command uses the same name.`,
							plugin.sourcePath,
							"warning"
						);
						return;
					}
					throw new Error(
						`Plugin Command '/${validated.name}' collides with an active command.`
					);
				}
				plugin.commands.set(key, validated);
			} catch (error) {
				addDiagnostic(
					diagnostics,
					`Plugin Command registration failed: ${messageFor(error)}`,
					plugin.sourcePath
				);
				throw error;
			}
		},
		registerTool(tool) {
			assertOpen();
			try {
				const validated = validatePluginTool(tool);
				const modelName =
					validated.modelName ?? `plugin_${plugin.id}_${validated.name}`;
				if (toolNames.has(modelName)) {
					throw new Error(
						`Plugin Tool name '${modelName}' collides with an active tool.`
					);
				}
				plugin.tools.set(validated.name, validated);
			} catch (error) {
				addDiagnostic(
					diagnostics,
					`Plugin Tool registration failed: ${messageFor(error)}`,
					plugin.sourcePath
				);
				throw error;
			}
		},
		unregisterTool(name) {
			assertOpen();
			plugin.tools.delete(name);
		},
	});
};

const createPluginAPI = (
	context: PluginLoadContext,
	setDraft: (draft: MutablePluginDraft) => void,
	isOpen: () => boolean,
	diagnostics: PluginDiagnostic[],
	toolNames: ReadonlySet<string>,
	commandNames: ReadonlySet<string>,
	customCommandNames: ReadonlySet<string>,
	promptSelectionBridge: PluginPromptSelectionBridge
): PluginAPI => {
	let draft: MutablePluginDraft | undefined;
	let definitionAPI: PluginDefinitionAPI | undefined;
	const assertOpen = (): void => {
		if (!isOpen()) {
			throw new Error("Plugin registration is closed.");
		}
	};
	const requireDraft = (): MutablePluginDraft => {
		if (draft === undefined) {
			throw new Error(
				"Define the Plugin before registering its contributions."
			);
		}
		return draft;
	};
	const rendererPriority = (options?: PluginRendererOptions): number => {
		if (options === undefined) {
			return 0;
		}
		if (
			!isPlainObject(options) ||
			Object.keys(options).some((key) => key !== "priority") ||
			(options.priority !== undefined &&
				(typeof options.priority !== "number" ||
					!Number.isFinite(options.priority)))
		) {
			throw new Error("Plugin Renderer priority must be a finite number.");
		}
		return options.priority ?? 0;
	};
	const markdownTransformerMessageTypes = (
		options?: PluginMarkdownTransformerOptions
	): readonly PluginMarkdownMessageType[] => {
		if (options === undefined) {
			return defaultMarkdownMessageTypes;
		}
		if (
			!isPlainObject(options) ||
			Object.keys(options).some((key) => key !== "messageTypes") ||
			(options.messageTypes !== undefined &&
				(!Array.isArray(options.messageTypes) ||
					options.messageTypes.some(
						(messageType) => !isMarkdownMessageType(messageType)
					)))
		) {
			throw new Error("Plugin Markdown Transformer messageTypes are invalid.");
		}
		return Object.freeze([
			...(options.messageTypes ?? defaultMarkdownMessageTypes),
		]);
	};
	return Object.freeze({
		setModel: promptSelectionBridge.setModel,
		setThinkingLevel: promptSelectionBridge.setThinkingLevel,
		registerShortcut(shortcut, options) {
			assertOpen();
			if (definitionAPI === undefined) {
				throw new Error("Define the Plugin before registering its shortcuts.");
			}
			definitionAPI.registerShortcut(shortcut, options);
		},
		registerToolRenderer(renderer, options) {
			assertOpen();
			if (typeof renderer !== "function") {
				throw new Error("Plugin Tool Renderers require a resolver function.");
			}
			const plugin = requireDraft();
			plugin.toolRenderers.push({
				priority: rendererPriority(options),
				renderer,
			});
			return { success: true };
		},
		registerMessageRenderer(renderer, options) {
			assertOpen();
			if (typeof renderer !== "function") {
				throw new Error(
					"Plugin Message Renderers require a resolver function."
				);
			}
			const plugin = requireDraft();
			plugin.messageRenderers.push({
				priority: rendererPriority(options),
				renderer,
			});
			return { success: true };
		},
		registerEntryRenderer(renderer, options) {
			assertOpen();
			if (typeof renderer !== "function") {
				throw new Error("Plugin Entry Renderers require a resolver function.");
			}
			const plugin = requireDraft();
			plugin.entryRenderers.push({
				priority: rendererPriority(options),
				renderer,
			});
			return { success: true };
		},
		registerMarkdownTransformer(transformer, options) {
			assertOpen();
			if (typeof transformer !== "function") {
				throw new Error("Plugin Markdown Transformers require a function.");
			}
			const plugin = requireDraft();
			plugin.markdownTransformer = {
				messageTypes: markdownTransformerMessageTypes(options),
				transformer,
			};
		},
		definePlugin(identity) {
			if (
				!(isOpen() && isObjectLike(identity)) ||
				Array.isArray(identity) ||
				!isNonEmptyString(identity.id)
			) {
				throw new Error("A Plugin must declare one non-empty identifier.");
			}
			if (identity.sessionStateVersion !== undefined) {
				validatePluginSessionStatePluginId(identity.id);
				validatePluginSessionStateSchemaVersion(identity.sessionStateVersion);
			}
			const nextDraft: MutablePluginDraft = {
				agents: new Map(),
				commands: new Map(),
				entryRenderers: [],
				messageRenderers: [],
				toolRenderers: [],
				mcpServers: new Map(),
				providers: new Map(),
				resources: new Map(),
				shortcuts: new Map(),
				statusPanels: new Map(),
				id: identity.id,
				...omitUndefined({ sessionStateVersion: identity.sessionStateVersion }),
				sourcePath: context.sourcePath,
				tools: new Map(),
				workspace: context.workspace,
			};
			setDraft(nextDraft);
			draft = nextDraft;
			definitionAPI = createRegistrationAPI(
				nextDraft,
				isOpen,
				diagnostics,
				toolNames,
				commandNames,
				customCommandNames
			);
			return definitionAPI;
		},
	});
};

const loadedPluginFromDraft = (
	draft: MutablePluginDraft,
	toolNames: Set<string>,
	commandNames: Set<string>,
	sourceScope?: PluginProviderSourceScope
): LoadedPlugin => {
	if (!pluginIdentifierPattern.test(draft.id)) {
		throw new Error(
			"Plugin Identifier must contain only lowercase ASCII letters, digits, and underscores."
		);
	}
	const tools = [...draft.tools.values()];
	const commands = [...draft.commands.values()];
	const localToolNames = new Set<string>();
	const localModelNames = new Set<string>();
	for (const tool of tools) {
		if (localToolNames.has(tool.name)) {
			throw new Error(
				`Plugin Tool '${tool.name}' is registered more than once.`
			);
		}
		localToolNames.add(tool.name);
		const modelName = tool.modelName ?? `plugin_${draft.id}_${tool.name}`;
		if (localModelNames.has(modelName)) {
			throw new Error(
				`Plugin Tool model-visible name '${modelName}' is registered more than once.`
			);
		}
		localModelNames.add(modelName);
		if (toolNames.has(modelName)) {
			throw new Error(
				`Plugin Tool name '${modelName}' collides with an active tool.`
			);
		}
	}
	const localCommandNames = new Set<string>();
	for (const command of commands) {
		const normalizedName = command.name.toLowerCase();
		if (localCommandNames.has(normalizedName)) {
			throw new Error(
				`Plugin Command '/${command.name}' is registered more than once.`
			);
		}
		if (commandNames.has(normalizedName)) {
			throw new Error(
				`Plugin Command '/${command.name}' collides with an active command.`
			);
		}
		localCommandNames.add(normalizedName);
	}
	for (const tool of tools) {
		toolNames.add(tool.modelName ?? `plugin_${draft.id}_${tool.name}`);
	}
	for (const command of commands) {
		commandNames.add(command.name.toLowerCase());
	}
	const registeredTools: PluginToolDescriptor[] = tools.map((tool) =>
		Object.freeze({
			action: `plugin:${draft.id}:${tool.name}`,
			description: tool.description,
			...omitUndefined({ executionMode: tool.executionMode }),
			...(tool.exclusiveInBatch === true ? { exclusiveInBatch: true } : {}),
			handler: tool.handler,
			inputSchema: tool.inputSchema,
			localName: tool.name,
			name: tool.modelName ?? `plugin_${draft.id}_${tool.name}`,
			...omitUndefined({
				ownsRowShell: tool.ownsRowShell,
				renderCall: tool.renderCall,
				renderResult: tool.renderResult,
			}),
			pluginId: draft.id,
			sourcePath: draft.sourcePath,
		})
	);
	const registeredCommands: PluginCommandDescriptor[] = commands.map(
		(command) =>
			Object.freeze({
				description: command.description,
				...omitUndefined({
					getArgumentCompletions: command.getArgumentCompletions,
				}),
				...(command.handler === undefined ? {} : { handler: command.handler }),
				name: command.name,
				...(command.statusPanelId === undefined
					? {}
					: { statusPanelId: command.statusPanelId }),
				pluginId: draft.id,
				sourcePath: draft.sourcePath,
				value: `/${command.name}`,
			})
	);
	const sourceIdentity = pluginSourceIdentity(draft.sourcePath);
	const registeredProviders: PluginProviderDescriptor[] = [
		...draft.providers.values(),
	].map((provider) =>
		Object.freeze({
			...provider,
			pluginId: draft.id,
			sourceIdentity,
			sourcePath: draft.sourcePath,
			sourceScope: sourceScope ?? "explicit",
		})
	);
	return Object.freeze({
		agents: Object.freeze([...draft.agents.values()]),
		commands: Object.freeze(registeredCommands),
		entryRenderers: Object.freeze([...draft.entryRenderers]),
		markdownTransformer: draft.markdownTransformer,
		messageRenderers: Object.freeze([...draft.messageRenderers]),
		toolRenderers: Object.freeze([...draft.toolRenderers]),
		mcpServers: Object.freeze(
			[...draft.mcpServers].map(([name, config]) =>
				Object.freeze({ config, name, ownerPluginId: draft.id })
			)
		),
		id: draft.id,
		resources: Object.freeze([...draft.resources.values()]),
		shortcuts: Object.freeze([...draft.shortcuts.values()]),
		statusPanels: Object.freeze([...draft.statusPanels.values()]),
		providers: Object.freeze(registeredProviders),
		sourceIdentity,
		onBeforeAgentTurn: draft.onBeforeAgentTurn,
		onBeforeCompaction: draft.onBeforeCompaction,
		onBeforeSessionHistoryNavigation: draft.onBeforeSessionHistoryNavigation,
		onSessionHistoryNavigated: draft.onSessionHistoryNavigated,
		onCompactionCompleted: draft.onCompactionCompleted,
		onCompactionFailed: draft.onCompactionFailed,
		onUIPromptStart: draft.onUIPromptStart,
		onUIPromptEnd: draft.onUIPromptEnd,
		onStart: draft.onStart,
		onSessionShutdown: draft.onSessionShutdown,
		onSessionStart: draft.onSessionStart,
		onShutdown: draft.onShutdown,
		sourcePath: draft.sourcePath,
		tools: Object.freeze(registeredTools),
		workspace: draft.workspace,
		...omitUndefined({ sessionStateVersion: draft.sessionStateVersion }),
	});
};

const isFactory = (value: unknown): value is PluginFactory =>
	typeof value === "function";

const loadFactory = (sourcePath: string): unknown => {
	// This is the sole runtime-loading path for explicitly enabled TypeScript Plugins.
	const loaded = require(sourcePath) as unknown;
	if (typeof loaded === "function") {
		return loaded;
	}
	return isObjectLike(loaded) ? loaded.default : undefined;
};

const isSharedDependencyModule = (sourcePath: string): boolean =>
	path.resolve(sourcePath).split(path.sep).includes("node_modules");

const canonicalPath = (sourcePath: string): string => {
	try {
		return fs.realpathSync(sourcePath);
	} catch {
		return path.resolve(sourcePath);
	}
};

export const pluginSourceIdentity = (sourcePath: string): string => {
	if (sourcePath.startsWith("factory:")) {
		return sourcePath;
	}
	try {
		return fs.realpathSync(sourcePath);
	} catch {
		throw new Error("Plugin source path could not be resolved.");
	}
};

const isWithinDirectory = (directory: string, sourcePath: string): boolean => {
	const relative = path.relative(
		canonicalPath(directory),
		canonicalPath(sourcePath)
	);
	return (
		relative === "" ||
		(relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative))
	);
};

const pluginModuleCacheIds = new Map<string, ReadonlySet<string>>();

const invalidatePluginModuleCache = async (
	resolvedPath: string
): Promise<void> => {
	const moduleIds = new Set(pluginModuleCacheIds.get(resolvedPath));
	for (const moduleId of await localDependencyModuleIds(resolvedPath)) {
		moduleIds.add(moduleId);
	}
	for (const moduleId of moduleIds) {
		delete require.cache[moduleId];
	}
};

const SOURCE_CODE_EXTENSIONS = new Set([
	".cjs",
	".cts",
	".js",
	".jsx",
	".mjs",
	".mts",
	".ts",
	".tsx",
]);

const importLoaderForPath = (
	sourcePath: string
): "js" | "jsx" | "ts" | "tsx" => {
	const extension = path.extname(sourcePath);
	if (extension === ".tsx") {
		return "tsx";
	}
	if (extension === ".jsx") {
		return "jsx";
	}
	if ([".js", ".mjs", ".cjs"].includes(extension)) {
		return "js";
	}
	return "ts";
};

const resolveLocalImport = (
	specifier: string,
	importerPath: string
): string | undefined => {
	if (!(specifier.startsWith(".") || path.isAbsolute(specifier))) {
		return;
	}
	const absolutePath = path.resolve(path.dirname(importerPath), specifier);
	if (isSharedDependencyModule(absolutePath)) {
		return;
	}
	try {
		return require.resolve(absolutePath);
	} catch {
		return;
	}
};

const localImportsForFile = async (sourcePath: string): Promise<string[]> => {
	try {
		const source = await Bun.file(sourcePath).text();
		const imports = new Bun.Transpiler({
			loader: importLoaderForPath(sourcePath),
		}).scanImports(source);
		return imports.flatMap(({ path: specifier }) => {
			const resolvedPath = resolveLocalImport(specifier, sourcePath);
			return resolvedPath === undefined ? [] : [resolvedPath];
		});
	} catch {
		// Cache tracking is best-effort after the Plugin itself has loaded.
		return [];
	}
};

const cachedModuleIdsForPath = (sourcePath: string): Set<string> => {
	const canonicalSourcePath = canonicalPath(sourcePath);
	const moduleIds = new Set<string>();
	for (const [moduleId, module] of Object.entries(require.cache)) {
		if (
			module !== undefined &&
			canonicalPath(module.filename) === canonicalSourcePath
		) {
			moduleIds.add(moduleId);
		}
	}
	return moduleIds;
};

// Resolve transitive relative imports directly: Bun does not populate
// `require.cache` parent/child links for transpiled TypeScript modules.
const localDependencyModuleIds = async (
	resolvedPath: string
): Promise<Set<string>> => {
	const moduleIds = new Set<string>([resolvedPath]);
	const visitedPaths = new Set<string>();
	const pendingPaths = [resolvedPath];
	while (pendingPaths.length > 0) {
		const pendingPath = pendingPaths.pop();
		if (pendingPath === undefined || isSharedDependencyModule(pendingPath)) {
			continue;
		}
		const sourcePath = canonicalPath(pendingPath);
		if (visitedPaths.has(sourcePath) || isSharedDependencyModule(sourcePath)) {
			continue;
		}
		visitedPaths.add(sourcePath);
		for (const moduleId of cachedModuleIdsForPath(sourcePath)) {
			moduleIds.add(moduleId);
		}
		if (SOURCE_CODE_EXTENSIONS.has(path.extname(sourcePath))) {
			pendingPaths.push(...(await localImportsForFile(sourcePath)));
		}
	}
	return moduleIds;
};

const rememberPluginModuleCache = async (
	resolvedPath: string,
	previousModuleIds: ReadonlySet<string>,
	workspace: string
): Promise<void> => {
	const moduleIds = new Set<string>([resolvedPath]);
	const localRoots = [path.dirname(resolvedPath), path.resolve(workspace)];
	for (const [moduleId, module] of Object.entries(require.cache)) {
		if (
			module === undefined ||
			previousModuleIds.has(moduleId) ||
			isSharedDependencyModule(module.filename) ||
			!localRoots.some((root) => isWithinDirectory(root, module.filename))
		) {
			continue;
		}
		moduleIds.add(moduleId);
	}
	for (const moduleId of await localDependencyModuleIds(resolvedPath)) {
		moduleIds.add(moduleId);
	}
	pluginModuleCacheIds.set(resolvedPath, moduleIds);
};

const installationError = (candidate: PluginPath, reason: string): Error =>
	new Error(
		`Required distributed Plugin '${candidate.distributionId}' from '${candidate.moduleSpecifier}' could not be loaded: ${reason}. Install the Plugin package or disable it with --no-plugin ${candidate.distributionId}.`
	);

const resolvePluginCandidate = (
	candidate: PluginPath,
	diagnostics: PluginDiagnostic[]
): PluginPath | undefined => {
	if (
		candidate.moduleSpecifier === undefined ||
		candidate.factory !== undefined
	) {
		return candidate;
	}
	try {
		return {
			...candidate,
			path: fileURLToPath(import.meta.resolve(candidate.moduleSpecifier)),
		};
	} catch (error) {
		if (candidate.required === true) {
			throw installationError(candidate, messageFor(error));
		}
		addDiagnostic(
			diagnostics,
			`Could not resolve Plugin package '${candidate.moduleSpecifier}': ${messageFor(error)}`,
			candidate.path,
			"error"
		);
		return;
	}
};

const factoryForCandidate = async (
	candidate: PluginPath,
	diagnostics: PluginDiagnostic[],
	reloadFileModules: boolean,
	workspace: string
): Promise<PluginFactory | undefined> => {
	if (candidate.factory !== undefined) {
		return candidate.factory;
	}
	if (!isTypeScriptPluginPath(candidate.path)) {
		if (candidate.required === true) {
			throw installationError(
				candidate,
				"the package entry is not an executable TypeScript Plugin"
			);
		}
		addDiagnostic(
			diagnostics,
			"Plugin path must point to an executable TypeScript file (.ts, .tsx, .mts, or .cts).",
			candidate.path,
			"error"
		);
		return;
	}
	let factory: unknown;
	try {
		const resolvedPath = require.resolve(candidate.path);
		const isReloadableFilePlugin =
			candidate.moduleSpecifier === undefined &&
			!isSharedDependencyModule(resolvedPath);
		if (reloadFileModules && isReloadableFilePlugin) {
			await invalidatePluginModuleCache(resolvedPath);
		}
		const previousModuleIds = new Set(Object.keys(require.cache));
		factory = loadFactory(resolvedPath);
		if (isReloadableFilePlugin) {
			await rememberPluginModuleCache(
				resolvedPath,
				previousModuleIds,
				workspace
			);
		}
	} catch (error) {
		if (candidate.required === true) {
			throw installationError(candidate, messageFor(error));
		}
		addDiagnostic(
			diagnostics,
			`Could not load Plugin from ${candidate.source}: ${messageFor(error)}`,
			candidate.path,
			"error"
		);
		return;
	}
	if (!isFactory(factory)) {
		if (candidate.required === true) {
			throw installationError(
				candidate,
				"the entry does not export a default factory"
			);
		}
		addDiagnostic(
			diagnostics,
			"Plugin file must export a default factory function.",
			candidate.path,
			"error"
		);
		return;
	}
	return factory;
};

const disabledPluginsFromSources = (
	sources: readonly ConfigSource[],
	diagnostics: PluginDiagnostic[]
): readonly string[] => {
	let disabledPlugins: string[] = [];
	for (const source of sources) {
		if (!own(source.document, "disabledPlugins")) {
			continue;
		}
		const value = source.document.disabledPlugins;
		if (!Array.isArray(value)) {
			disabledPlugins = [];
			addDiagnostic(
				diagnostics,
				"The disabledPlugins setting must be an array of Plugin Identifiers.",
				source.path
			);
			continue;
		}
		disabledPlugins = value.filter((pluginId): pluginId is string => {
			if (
				typeof pluginId === "string" &&
				pluginIdentifierPattern.test(pluginId)
			) {
				return true;
			}
			addDiagnostic(
				diagnostics,
				`Ignored an invalid disabled Plugin Identifier: ${String(pluginId)}.`,
				source.path
			);
			return false;
		});
	}
	return disabledPlugins;
};

type PluginSourceResolution = Readonly<{
	disabledPluginIds: readonly string[];
	paths: readonly PluginPath[];
}>;

const sourcePaths = async (
	input: LoadPluginsInput,
	diagnostics: PluginDiagnostic[]
): Promise<PluginSourceResolution> => {
	const snapshot = input.ignoreConfiguredPlugins
		? undefined
		: await input.config.configStore.getSnapshot(input.config.workspace);
	const configured =
		snapshot === undefined
			? []
			: pluginPathsFromSources(snapshot.sources, diagnostics);
	const cli = input.cliPaths.map((value) => ({
		path: path.resolve(input.config.workspace, value),
		precedence: resourceSourcePrecedence("user-explicit"),
		source: "--plugin",
		sourceScope: "explicit" as const,
	}));
	// Plugin IDs are first-wins; load higher-precedence classes first. Stable
	// ordering preserves CLI-before-configured order within user-explicit paths.
	return {
		disabledPluginIds:
			snapshot === undefined
				? []
				: disabledPluginsFromSources(snapshot.sources, diagnostics),
		paths: [...cli, ...configured].toSorted(
			(first, second) =>
				(second.precedence ?? resourceSourcePrecedence("package")) -
				(first.precedence ?? resourceSourcePrecedence("package"))
		),
	};
};

const reportDiagnostics = async (
	diagnostics: readonly PluginDiagnostic[]
): Promise<void> => {
	for (const diagnostic of diagnostics) {
		await logger.warn("Plugin diagnostic", {
			message: diagnostic.message,
			operation: "plugin.load",
			sourcePath: diagnostic.sourcePath,
		});
	}
};

type PluginCandidatePlan = Readonly<{
	candidates: readonly PluginPath[];
	customCommandNames: readonly string[];
	disabledPluginIds: Set<string>;
	reservedCommandNames: readonly string[];
}>;

type PluginLoadState = Readonly<{
	commandNames: Set<string>;
	customCommandNames: Set<string>;
	diagnostics: PluginDiagnostic[];
	disabledPluginIds: Set<string>;
	loadedPlugins: LoadedPlugin[];
	pluginSources: Map<string, string>;
	toolNames: Set<string>;
}>;

type PluginFactoryResult = Readonly<{
	draft: MutablePluginDraft | undefined;
	succeeded: boolean;
}>;

const createCandidatePlan = async (
	input: LoadPluginsInput,
	diagnostics: PluginDiagnostic[]
): Promise<PluginCandidatePlan> => {
	const sourceResolution = await sourcePaths(input, diagnostics);
	const disabledPluginIds = new Set([
		...sourceResolution.disabledPluginIds,
		...(input.disabledPluginIds ?? []),
	]);
	const seenPaths = new Set<string>();
	const distinctPaths = sourceResolution.paths.filter((candidate) => {
		if (seenPaths.has(candidate.path)) {
			return false;
		}
		seenPaths.add(candidate.path);
		return true;
	});
	const candidates = [
		...distinctPaths,
		...(input.bundledPlugins ?? []).map(({ factory, id }) => ({
			factory,
			knownPluginId: id,
			path: `factory:${id}`,
			source: `Plugin factory '${id}'`,
		})),
		...(input.distributionPlugins ?? []).map(({ factory, id, specifier }) => ({
			...(factory === undefined ? {} : { factory }),
			distributionId: id,
			knownPluginId: id,
			moduleSpecifier: specifier,
			path: factory === undefined ? specifier : `factory:${id}`,
			required: true,
			source: `distributed Plugin '${id}' from '${specifier}'`,
		})),
	];
	const customCommands =
		candidates.length === 0 ? [] : await getCustomCommands(input.config);
	const customCommandNames = customCommands.map(({ name }) =>
		name.toLowerCase()
	);
	return {
		candidates,
		customCommandNames,
		disabledPluginIds,
		reservedCommandNames: [
			...COMMANDS.map(({ name }) => name.toLowerCase()),
			...customCommandNames,
		],
	};
};

const shouldSkipCandidate = (
	candidate: PluginPath,
	state: PluginLoadState
): boolean => {
	const pluginId = candidate.knownPluginId;
	if (pluginId === undefined) {
		return false;
	}
	if (state.disabledPluginIds.has(pluginId)) {
		addDiagnostic(
			state.diagnostics,
			`Default Plugin '${pluginId}' was explicitly disabled before loading.`,
			candidate.path,
			"warning"
		);
		return true;
	}
	const selectedSource = state.pluginSources.get(pluginId);
	if (selectedSource === undefined) {
		return false;
	}
	addDiagnostic(
		state.diagnostics,
		`Default Plugin '${pluginId}' was replaced by explicitly enabled source '${selectedSource}'.`,
		candidate.path,
		"warning"
	);
	return true;
};

const runPluginFactory = async (
	candidate: PluginPath,
	factory: PluginFactory,
	input: LoadPluginsInput,
	state: PluginLoadState,
	promptSelectionBridge: PluginPromptSelectionBridge
): Promise<PluginFactoryResult> => {
	let draft: MutablePluginDraft | undefined;
	let registrationOpen = true;
	const setDraft = (next: MutablePluginDraft): void => {
		if (draft !== undefined) {
			throw new Error("A Plugin factory may define only one Plugin.");
		}
		draft = next;
	};
	const context: PluginLoadContext = {
		config: Object.freeze({
			getSnapshot: () =>
				input.config.configStore.getSnapshot(input.config.workspace),
			refreshSnapshot: () =>
				input.config.configStore.refreshSnapshot(input.config.workspace),
		}),
		configFiles: Object.freeze({
			getSnapshot: (namespace) =>
				input.config.configStore.getNamespaceSnapshot(
					input.config.workspace,
					namespace
				),
			refreshSnapshot: (namespace) =>
				input.config.configStore.refreshNamespaceSnapshot(
					input.config.workspace,
					namespace
				),
			setValue: (namespace, scope, configPath, value, targetPath) =>
				input.config.configStore.setNamespaceValue(
					input.config.workspace,
					scope,
					namespace,
					configPath,
					value,
					targetPath
				),
		}),
		getMcpServerRegistrations: () =>
			Object.freeze(
				state.loadedPlugins.flatMap(
					(loadedPlugin) => loadedPlugin.mcpServers ?? []
				)
			),
		sourcePath: candidate.path,
		trustedProjectRoots: getProjectRoots(input.config.workspace).filter(
			(projectRoot) =>
				isTrustedProjectRoot(projectRoot, input.config.trustedProjectRoots)
		),
		userDataDir: input.userDataDir ?? resolveUserDataDir(),
		workspace: input.config.workspace,
	};
	try {
		await factory(
			createPluginAPI(
				context,
				setDraft,
				() => registrationOpen,
				state.diagnostics,
				state.toolNames,
				state.commandNames,
				state.customCommandNames,
				promptSelectionBridge
			),
			context
		);
		return { draft, succeeded: true };
	} catch (error) {
		addDiagnostic(
			state.diagnostics,
			`Plugin factory failed: ${messageFor(error)}`,
			candidate.path,
			"error"
		);
		if (candidate.required === true) {
			throw installationError(candidate, messageFor(error));
		}
		return { draft: undefined, succeeded: false };
	} finally {
		registrationOpen = false;
	}
};

const publishPluginDraft = async (
	candidate: PluginPath,
	{ draft, succeeded }: PluginFactoryResult,
	state: PluginLoadState
): Promise<void> => {
	if (!succeeded) {
		return;
	}
	if (draft === undefined) {
		if (candidate.required === true) {
			throw installationError(
				candidate,
				"the factory did not declare a Plugin Identifier"
			);
		}
		addDiagnostic(
			state.diagnostics,
			"Plugin factory did not declare a Plugin Identifier.",
			candidate.path,
			"error"
		);
		return;
	}
	if (
		candidate.distributionId !== undefined &&
		draft.id !== candidate.distributionId
	) {
		throw installationError(
			candidate,
			`the entry declared Identifier '${draft.id}' instead of '${candidate.distributionId}'`
		);
	}
	const earlierSource = state.pluginSources.get(draft.id);
	if (earlierSource !== undefined) {
		addDiagnostic(
			state.diagnostics,
			`Duplicate Plugin Identifier '${draft.id}' was disabled; '${earlierSource}' was loaded first.`,
			candidate.path,
			"warning"
		);
		return;
	}
	try {
		const loaded = loadedPluginFromDraft(
			draft,
			state.toolNames,
			state.commandNames,
			candidate.sourceScope
		);
		state.pluginSources.set(loaded.id, candidate.path);
		state.loadedPlugins.push(loaded);
	} catch (error) {
		addDiagnostic(
			state.diagnostics,
			`Plugin registration was disabled: ${messageFor(error)}`,
			candidate.path
		);
	}
};

/** Resolves configured and distributed candidates, then publishes each valid Plugin atomically. */
export const loadPlugins = async (
	input: LoadPluginsInput
): Promise<PluginRuntime> => {
	const promptSelectionBridge = createPluginPromptSelectionBridge();
	const diagnostics: PluginDiagnostic[] = [];
	const plan = await createCandidatePlan(input, diagnostics);
	const state: PluginLoadState = {
		commandNames: new Set(plan.reservedCommandNames),
		customCommandNames: new Set(plan.customCommandNames),
		diagnostics,
		disabledPluginIds: plan.disabledPluginIds,
		loadedPlugins: [],
		pluginSources: new Map(),
		toolNames: new Set<string>(RESERVED_TOOL_NAMES),
	};

	const createRuntime = () =>
		createPluginRuntime(
			state.loadedPlugins,
			diagnostics,
			plan.reservedCommandNames,
			[...RESERVED_TOOL_NAMES],
			promptSelectionBridge
		);
	try {
		for (const unresolvedCandidate of plan.candidates) {
			if (shouldSkipCandidate(unresolvedCandidate, state)) {
				continue;
			}
			const candidate = resolvePluginCandidate(
				unresolvedCandidate,
				diagnostics
			);
			if (candidate === undefined) {
				continue;
			}
			const factory = await factoryForCandidate(
				candidate,
				diagnostics,
				input.reloadFileModules === true,
				input.config.workspace
			);
			if (factory === undefined) {
				continue;
			}
			const factoryResult = await runPluginFactory(
				candidate,
				factory,
				input,
				state,
				promptSelectionBridge
			);
			await publishPluginDraft(candidate, factoryResult, state);
		}
	} catch (error) {
		await createRuntime().shutdown();
		throw error;
	}

	const runtime = createRuntime();
	if (input.deferProcessStart !== true) {
		await runtime.start();
	}
	await reportDiagnostics(runtime.diagnostics);
	return runtime;
};
