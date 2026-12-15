import {
	getErrorMessage,
	isNonEmptyString,
	logger,
	omitUndefined,
} from "@wincode/utils";
import { isValidSessionLogIdentifier } from "../sessions/session-log-identifiers";
import {
	copyPluginSessionHistoryPayload,
	type PluginSessionHistoryPersistence,
	validatePluginSessionHistoryType,
} from "../sessions/session-plugin-history";
import {
	type PluginSessionStateMutation,
	type PluginSessionStatePersistence,
	serializePluginSessionStateValue,
	validatePluginSessionStateKey,
	validatePluginSessionStateSchemaVersion,
} from "../sessions/session-plugin-state";
import type { SessionWriteOutcome } from "../sessions/session-write-outcome";
import { attachPluginHostContext } from "./host-context";
import {
	createPluginPromptSelectionBridge,
	type PluginPromptSelectionBridge,
	type PluginPromptSelectionTarget,
} from "./prompt-selection";
import type {
	PluginAgentRegistration,
	PluginBeforeAgentTurnHook,
	PluginBeforeAgentTurnInputContext,
	PluginBeforeCompactionHook,
	PluginBeforeCompactionResult,
	PluginBeforeSessionHistoryNavigationContext,
	PluginBeforeSessionHistoryNavigationHook,
	PluginCommandArgumentCompletion,
	PluginCommandContext,
	PluginCommandHandler,
	PluginCommandInputContext,
	PluginCommandRegistration,
	PluginCompactionCompletedContext,
	PluginCompactionCompletedHook,
	PluginCompactionCompletedInputContext,
	PluginCompactionFailedContext,
	PluginCompactionFailedHook,
	PluginCompactionFailedInputContext,
	PluginCompactionInputContext,
	PluginEntryRenderer,
	PluginInputSchema,
	PluginJsonValue,
	PluginMarkdownMessageType,
	PluginMarkdownTransformer,
	PluginMarkdownTransformerContext,
	PluginMcpServerRegistration,
	PluginMessageRenderer,
	PluginProcessContext,
	PluginProcessStartHook,
	PluginProviderRegistration,
	PluginRegistrationAPI,
	PluginSessionContext,
	PluginSessionHistory,
	PluginSessionHistoryNavigatedHook,
	PluginSessionHistoryNavigationInputContext,
	PluginSessionHistoryReader,
	PluginSessionShutdownHook,
	PluginSessionStartHook,
	PluginSessionState,
	PluginShortcutContext,
	PluginShortcutRegistration,
	PluginShutdownHook,
	PluginStatusPanelActionContext,
	PluginStatusPanelRegistration,
	PluginToolRegistration,
	PluginToolRegistrationAPI,
	PluginToolRenderer,
	PluginUI,
	PluginUIContext,
	PluginUICustomFactory,
	PluginUICustomOptions,
	PluginUIPromptContext,
	PluginUIPromptHook,
	PluginUIPromptKind,
} from "./public";
import {
	PluginSessionHistoryWriteError,
	PluginSessionStateVersionError,
	PluginSessionStateWriteError,
} from "./public";
import { validatePluginCommand, validatePluginTool } from "./registration";
import type { PluginCommand, PluginTool } from "./types";
import { unsupportedPluginUI } from "./ui/plugin-ui-default";
import type {
	PluginUIHandle,
	PluginUIHostBinding,
	PluginUIOwner,
	PluginUIUpdate,
} from "./ui/plugin-ui-host-contract";

export type PluginDiagnostic = Readonly<{
	message: string;
	severity?: "error";
	sourcePath: string;
}>;

export type PluginProviderSourceScope = "explicit" | "global" | "project";

export type PluginToolDescriptor = Readonly<{
	description: string;
	exclusiveInBatch?: true;
	executionMode?: PluginTool["executionMode"];
	handler: PluginTool["handler"];
	inputSchema: PluginTool["inputSchema"];
	localName: string;
	name: string;
	ownsRowShell?: boolean;
	renderCall?: PluginTool["renderCall"];
	renderResult?: PluginTool["renderResult"];
	pluginId: string;
	sourcePath: string;
}>;

export type PluginToolPresentationDescriptor = Readonly<
	Pick<
		PluginToolDescriptor,
		| "localName"
		| "name"
		| "ownsRowShell"
		| "renderCall"
		| "renderResult"
		| "pluginId"
		| "sourcePath"
	>
>;

export type PluginResourceDescriptor = Readonly<{
	name: string;
	value: unknown;
}>;

export type PluginCommandDescriptor = Readonly<{
	description: string;
	getArgumentCompletions?: PluginCommandArgumentCompletion;
	handler?: PluginCommandHandler;
	name: string;
	statusPanelId?: string;
	pluginId: string;
	sourcePath: string;
	value: string;
}>;

export type PluginStatusPanelDescriptor = PluginStatusPanelRegistration &
	Readonly<{ pluginId: string; sourcePath: string }>;

export type PluginRendererRegistration<Renderer> = Readonly<{
	priority: number;
	renderer: Renderer;
}>;

export type PluginRendererContribution<Renderer> = Readonly<{
	order: number;
	pluginId: string;
	priority: number;
	renderer: Renderer;
	sourcePath: string;
}>;

export type PluginToolRendererContribution =
	PluginRendererContribution<PluginToolRenderer>;
export type PluginMessageRendererContribution =
	PluginRendererContribution<PluginMessageRenderer>;
export type PluginEntryRendererContribution =
	PluginRendererContribution<PluginEntryRenderer>;

export type PluginMarkdownTransformerRegistration = Readonly<{
	messageTypes: readonly PluginMarkdownMessageType[];
	transformer: PluginMarkdownTransformer;
}>;

export type PluginMarkdownTransformerContribution = Readonly<{
	order: number;
	pluginId: string;
	sourcePath: string;
	messageTypes: readonly PluginMarkdownMessageType[];
	transformer: PluginMarkdownTransformer;
}>;

export type PluginProviderDescriptor = PluginProviderRegistration &
	Readonly<{
		pluginId: string;
		sourceIdentity: string;
		sourcePath: string;
		sourceScope?: PluginProviderSourceScope;
	}>;

export type LoadedPlugin = Readonly<{
	agents?: readonly PluginAgentRegistration[];
	commands: readonly PluginCommandDescriptor[];
	id: string;
	resources?: readonly PluginResourceDescriptor[];
	mcpServers?: readonly PluginMcpServerRegistration[];
	statusPanels?: readonly PluginStatusPanelRegistration[];
	providers?: readonly PluginProviderDescriptor[];
	messageRenderers?: readonly PluginRendererRegistration<PluginMessageRenderer>[];
	entryRenderers?: readonly PluginRendererRegistration<PluginEntryRenderer>[];
	markdownTransformer?: PluginMarkdownTransformerRegistration;
	toolRenderers?: readonly PluginRendererRegistration<PluginToolRenderer>[];
	shortcuts?: readonly PluginShortcutRegistration[];
	sourceIdentity?: string;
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
	tools: readonly PluginToolDescriptor[];
	workspace: string;
	sessionStateVersion?: number;
}>;

export type LoadedPluginReference = Readonly<{
	id: string;
	sourcePath: string;
}>;

export type PluginRuntime = Readonly<{
	readonly diagnostics: readonly PluginDiagnostic[];
	getLoadedPlugins: () => readonly LoadedPluginReference[];
	disablePlugin: (pluginId: string, message: string) => void;
	executeCommand: (
		pluginId: string,
		name: string,
		context: PluginCommandInputContext
	) => Promise<string>;
	getAgentRegistrations: () => readonly PluginAgentRegistration[];
	getProviderRegistrations: (
		sessionId?: string
	) => readonly PluginProviderDescriptor[];
	getCommands: (sessionId?: string) => readonly PluginCommandDescriptor[];
	getToolDescriptors: {
		(sessionId: string): readonly PluginToolDescriptor[];
		(
			sessionId: string,
			options: Readonly<{ includeTurnRenderers: true }>
		): readonly PluginToolPresentationDescriptor[];
	};
	recordToolPresentationDescriptors?: (
		sessionId: string,
		tools: readonly PluginToolDescriptor[],
		registerTurnCleanup?: (cleanup: () => void) => void
	) => void;
	bindPromptSelectionTarget: (
		target: PluginPromptSelectionTarget
	) => () => void;
	bindPluginUIHost: (
		sessionId: string,
		host: PluginUIHostBinding
	) => () => void;
	notifyPluginUIUpdate: (sessionId: string, update: PluginUIUpdate) => void;
	getPluginUI: (pluginId: string, sessionId?: string) => PluginUI;
	getResource: <Resource = unknown>(
		pluginId: string,
		name: string
	) => Resource | undefined;
	getSessionHistoryForPlugin: (
		pluginId: string,
		sessionId: string
	) => PluginSessionHistory | undefined;
	getSessionStateForPlugin: (
		pluginId: string,
		sessionId: string
	) => PluginSessionState | undefined;
	getStatusPanels: () => readonly PluginStatusPanelDescriptor[];
	getToolRenderers: (
		sessionId?: string
	) => readonly PluginToolRendererContribution[];
	getMessageRenderers: (
		sessionId?: string
	) => readonly PluginMessageRendererContribution[];
	getEntryRenderers: (
		sessionId?: string
	) => readonly PluginEntryRendererContribution[];
	hasMarkdownTransformers: (
		messageType: PluginMarkdownMessageType,
		sessionId?: string
	) => boolean;
	transformMarkdown: (
		markdown: string,
		context: PluginMarkdownTransformerContext,
		sessionId?: string
	) => string;
	getRendererRevision: () => number;
	subscribeRendererChanges: (listener: () => void) => () => void;
	refreshStatusPanel: (pluginId: string, panelId: string) => Promise<void>;
	runStatusPanelAction: (
		pluginId: string,
		panelId: string,
		itemId: string,
		actionId: string,
		context?: PluginStatusPanelActionContext
	) => Promise<void>;
	registerBackgroundWork: (sessionId: string, work: Promise<unknown>) => void;
	hasBackgroundWork: (sessionId: string) => boolean;
	onBackgroundWorkChange: (
		sessionId: string,
		listener: () => void
	) => () => void;
	waitForBackgroundWork: (sessionId: string) => Promise<void>;
	resolveToolsForTurn: (
		context: PluginBeforeAgentTurnInputContext,
		hostContext?: unknown
	) => Promise<readonly PluginToolDescriptor[]>;
	/** The first Plugin decision that cancels or replaces the summary wins. */
	runBeforeCompactionHooks: (
		context: PluginCompactionInputContext
	) => Promise<{ cancel?: string; summary?: string } | undefined>;
	runBeforeSessionHistoryNavigation?: (
		context: PluginSessionHistoryNavigationInputContext
	) => Promise<string | undefined>;
	notifySessionHistoryNavigated?: (
		context: PluginSessionHistoryNavigationInputContext
	) => Promise<void>;
	/** Reports a committed compaction; a hook failure cannot undo it. */
	notifyCompactionCompleted: (
		context: PluginCompactionCompletedInputContext
	) => Promise<void>;
	notifyCompactionFailed: (
		context: PluginCompactionFailedInputContext
	) => Promise<void>;
	start: () => Promise<readonly PluginDiagnostic[]>;
	shutdown: () => Promise<void>;
	startSession: (
		context: PluginSessionContext,
		persistence?: PluginSessionStatePersistence,
		historyPersistence?: PluginSessionHistoryPersistence
	) => Promise<void>;
	stopSession: (context: PluginSessionContext) => Promise<void>;
}>;

type MutablePluginScope = {
	commands: Map<string, PluginCommandDescriptor>;
	maskedTools: Set<string>;
	tools: Map<string, PluginToolDescriptor>;
};

type SessionPluginState = {
	commands: Map<string, PluginCommandDescriptor>;
	context: PluginSessionContext;
	closed: boolean;
	disabled: Set<string>;
	generation: number;
	maskedTools: Set<string>;
	persistence?: PluginSessionStatePersistence;
	historyPersistence?: PluginSessionHistoryPersistence;
	started: Set<string>;
	startPromise: Promise<void>;
	storageError?: Error;
	stopPromise?: Promise<void>;
	toolPresentationDescriptors: Map<string, PluginToolPresentationDescriptor>;
	tools: Map<string, PluginToolDescriptor>;
};

type PluginUIHostRegistration = Readonly<{
	host: PluginUIHostBinding;
	shortcutUnsubscribers: Map<string, () => void>;
}>;

type PluginUIInvocation = "command" | "event";

type PluginUIHandleBinding = Readonly<{
	binding: PluginUIHostRegistration;
	handle: PluginUIHandle;
	pluginId: string;
}>;

type PluginUIPromptSpan = {
	context: PluginUIPromptContext;
	count: number;
};

class PluginRegistrationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PluginRegistrationError";
	}
}

const commandFailure = (name: string): Error =>
	new Error(`Plugin command "/${name}" failed.`);

const toolNameFor = (pluginId: string, localName: string): string =>
	`plugin_${pluginId}_${localName}`;

const commandKey = (name: string): string => name.toLowerCase();

/** Local Tool names are unique only within one Plugin. */
const sessionToolKey = (pluginId: string, localName: string): string =>
	JSON.stringify([pluginId, localName]);

const descriptorForTool = (
	plugin: LoadedPlugin,
	tool: PluginTool
): PluginToolDescriptor =>
	Object.freeze({
		description: tool.description,
		...omitUndefined({ executionMode: tool.executionMode }),
		...(tool.exclusiveInBatch === true ? { exclusiveInBatch: true } : {}),
		handler: tool.handler,
		inputSchema: tool.inputSchema,
		localName: tool.name,
		name: tool.modelName ?? toolNameFor(plugin.id, tool.name),
		...omitUndefined({
			ownsRowShell: tool.ownsRowShell,
			renderCall: tool.renderCall,
			renderResult: tool.renderResult,
		}),
		pluginId: plugin.id,
		sourcePath: plugin.sourcePath,
	});

const presentationDescriptorForTool = (
	tool: PluginToolDescriptor
): PluginToolPresentationDescriptor =>
	Object.freeze({
		localName: tool.localName,
		name: tool.name,
		...omitUndefined({
			ownsRowShell: tool.ownsRowShell,
			renderCall: tool.renderCall,
			renderResult: tool.renderResult,
		}),
		pluginId: tool.pluginId,
		sourcePath: tool.sourcePath,
	});

const descriptorForCommand = (
	plugin: LoadedPlugin,
	command: PluginCommand
): PluginCommandDescriptor =>
	Object.freeze({
		description: command.description,
		...omitUndefined({
			getArgumentCompletions: command.getArgumentCompletions,
		}),
		...omitUndefined({ handler: command.handler }),
		name: command.name,
		...omitUndefined({ statusPanelId: command.statusPanelId }),
		pluginId: plugin.id,
		sourcePath: plugin.sourcePath,
		value: `/${command.name}`,
	});

const logPluginFailure = async (
	message: string,
	plugin: LoadedPlugin,
	operation: string,
	error: unknown
): Promise<void> => {
	await logger.error(message, {
		cause: getErrorMessage(error, String(error)),
		operation: `plugin.${operation}`,
		pluginId: plugin.id,
		sourcePath: plugin.sourcePath,
	});
};

/** Owns immutable factory registrations and replaceable scoped registrations. */
export const createPluginRuntime = (
	plugins: readonly LoadedPlugin[],
	initialDiagnostics: readonly PluginDiagnostic[],
	reservedCommandNames: readonly string[] = [],
	reservedToolNames: readonly string[] = [],
	promptSelectionBridge: PluginPromptSelectionBridge = createPluginPromptSelectionBridge()
): PluginRuntime => {
	const diagnostics = [...initialDiagnostics];
	const disabledPlugins = new Set<string>();
	const sessionStates = new Map<string, SessionPluginState>();
	const rendererListeners = new Set<() => void>();
	let rendererRevision = 0;
	let renderersClosed = false;
	const collectRendererContributions = <Renderer>(
		getRegistrations: (
			plugin: LoadedPlugin
		) => readonly PluginRendererRegistration<Renderer>[] | undefined
	): readonly PluginRendererContribution<Renderer>[] => {
		const contributions: PluginRendererContribution<Renderer>[] = [];
		for (const plugin of plugins) {
			for (const registration of getRegistrations(plugin) ?? []) {
				contributions.push(
					Object.freeze({
						order: contributions.length,
						pluginId: plugin.id,
						priority: registration.priority,
						renderer: registration.renderer,
						sourcePath: plugin.sourcePath,
					})
				);
			}
		}
		return Object.freeze(
			contributions.sort(
				(left, right) =>
					right.priority - left.priority || left.order - right.order
			)
		);
	};
	const toolRenderers = collectRendererContributions(
		(plugin) => plugin.toolRenderers
	);
	const messageRenderers = collectRendererContributions(
		(plugin) => plugin.messageRenderers
	);
	const entryRenderers = collectRendererContributions(
		(plugin) => plugin.entryRenderers
	);
	const markdownTransformers: PluginMarkdownTransformerContribution[] = [];
	for (const plugin of plugins) {
		const registration = plugin.markdownTransformer;
		if (registration === undefined) {
			continue;
		}
		markdownTransformers.push(
			Object.freeze({
				messageTypes: registration.messageTypes,
				order: markdownTransformers.length,
				pluginId: plugin.id,
				sourcePath: plugin.sourcePath,
				transformer: registration.transformer,
			})
		);
	}
	const notifyRendererChanges = (): void => {
		rendererRevision += 1;
		for (const listener of [...rendererListeners]) {
			try {
				listener();
			} catch {
				// A renderer observer cannot interfere with Plugin lifecycle.
			}
		}
	};
	const backgroundWork = new Map<string, Set<Promise<void>>>();
	const backgroundWorkErrors = new Map<string, unknown[]>();
	const backgroundWorkListeners = new Map<string, Set<() => void>>();
	const pluginUIHosts = new Map<string, PluginUIHostRegistration>();
	// Host chrome outlives a Session view, but this registry must not retain an unmounted host.
	const pluginUIHostReferences = new Set<WeakRef<PluginUIHostBinding>>();
	const forEachPluginUIHost = (
		visit: (host: PluginUIHostBinding) => void
	): void => {
		for (const reference of pluginUIHostReferences) {
			const host = reference.deref();
			if (host === undefined) {
				pluginUIHostReferences.delete(reference);
				continue;
			}
			visit(host);
		}
	};
	const trackPluginUIHost = (host: PluginUIHostBinding): void => {
		let tracked = false;
		for (const reference of pluginUIHostReferences) {
			const currentHost = reference.deref();
			if (currentHost === undefined) {
				pluginUIHostReferences.delete(reference);
			} else if (currentHost === host) {
				tracked = true;
			}
		}
		if (!tracked) {
			pluginUIHostReferences.add(new WeakRef(host));
		}
	};
	const pluginUIHandles = new Map<string, Map<string, PluginUIHandleBinding>>();
	const pluginUIPromptSpans = new Map<string, PluginUIPromptSpan>();
	const closingPluginUISessions = new Set<string>();
	const notifyBackgroundWorkChange = (sessionId: string): void => {
		for (const listener of [
			...(backgroundWorkListeners.get(sessionId) ?? []),
		]) {
			try {
				listener();
			} catch {
				// A listener cannot interrupt Plugin work or another Session.
			}
		}
	};
	const reservedCommands = new Set(reservedCommandNames.map(commandKey));
	const reservedTools = new Set(reservedToolNames);
	let shutdownPromise: Promise<void> | undefined;
	let startPromise: Promise<readonly PluginDiagnostic[]> | undefined;
	const processStartAttemptedPlugins = new Set<string>();
	let processStarted = false;

	const addDiagnostic = (plugin: LoadedPlugin, message: string): void => {
		diagnostics.push({ message, sourcePath: plugin.sourcePath });
		void logger.warn("Plugin registration diagnostic", {
			message,
			operation: "plugin.registration",
			pluginId: plugin.id,
			sourcePath: plugin.sourcePath,
		});
	};
	const reportUIPromptHookFailure = (
		plugin: LoadedPlugin,
		operation: "prompt-start" | "prompt-end",
		error: unknown
	): void => {
		void logPluginFailure(
			`Plugin UI prompt ${operation} hook failed`,
			plugin,
			`ui-${operation}`,
			error
		).catch(() => undefined);
	};
	const notifyUIPromptHook = (
		plugin: LoadedPlugin,
		hook: PluginUIPromptHook | undefined,
		context: PluginUIPromptContext,
		operation: "prompt-start" | "prompt-end"
	): void => {
		if (hook === undefined) {
			return;
		}
		void Promise.resolve()
			.then(() => hook(context))
			.catch((error: unknown) =>
				reportUIPromptHookFailure(plugin, operation, error)
			);
	};
	const beginUIPrompt = (
		plugin: LoadedPlugin,
		state: SessionPluginState,
		kind: PluginUIPromptKind,
		title: string
	): (() => void) => {
		const sessionId = state.context.sessionId;
		const key = JSON.stringify([plugin.id, sessionId]);
		const context: PluginUIPromptContext = Object.freeze({
			executionMode: state.context.executionMode,
			kind,
			pluginId: plugin.id,
			reason: "ui_prompt",
			sessionId,
			title,
		});
		let span = pluginUIPromptSpans.get(key);
		if (span === undefined) {
			span = { context, count: 0 };
			pluginUIPromptSpans.set(key, span);
			notifyUIPromptHook(
				plugin,
				plugin.onUIPromptStart,
				context,
				"prompt-start"
			);
		}
		span.count += 1;
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			span.count -= 1;
			if (span.count === 0) {
				pluginUIPromptSpans.delete(key);
				notifyUIPromptHook(
					plugin,
					plugin.onUIPromptEnd,
					span.context,
					"prompt-end"
				);
			}
		};
	};
	const closePluginUIShortcuts = (
		sessionId: string,
		binding?: PluginUIHostRegistration,
		pluginId?: string
	): void => {
		const activeBinding = binding ?? pluginUIHosts.get(sessionId);
		if (activeBinding === undefined) {
			return;
		}
		for (const [
			ownerPluginId,
			unsubscribe,
		] of activeBinding.shortcutUnsubscribers) {
			if (pluginId !== undefined && ownerPluginId !== pluginId) {
				continue;
			}
			unsubscribe();
			activeBinding.shortcutUnsubscribers.delete(ownerPluginId);
		}
	};
	const closePluginUIHandles = (
		sessionId: string,
		binding?: PluginUIHostRegistration,
		pluginId?: string
	): void => {
		closePluginUIShortcuts(sessionId, binding, pluginId);
		const handles = pluginUIHandles.get(sessionId);
		if (handles === undefined) {
			return;
		}
		for (const [handleKey, entry] of handles) {
			if (
				(pluginId !== undefined && entry.pluginId !== pluginId) ||
				(binding !== undefined && entry.binding !== binding)
			) {
				continue;
			}
			try {
				entry.handle.close();
			} catch {
				// UI cleanup must not block Session or Plugin shutdown.
			}
			handles.delete(handleKey);
		}
		if (handles.size === 0) {
			pluginUIHandles.delete(sessionId);
		}
	};
	const clearPluginUIContributions = (pluginId: string): void => {
		forEachPluginUIHost((host) => host.clearPlugin?.(pluginId));
	};
	const getPluginUI = (
		pluginId: string,
		sessionId?: string,
		invocation: PluginUIInvocation = "event"
	): PluginUI => {
		if (sessionId === undefined) {
			return unsupportedPluginUI;
		}
		const plugin = plugins.find((candidate) => candidate.id === pluginId);
		const state = sessionStates.get(sessionId);
		const binding = pluginUIHosts.get(sessionId);
		if (
			plugin === undefined ||
			state === undefined ||
			state.closed ||
			disabledPlugins.has(pluginId) ||
			state.disabled.has(pluginId) ||
			closingPluginUISessions.has(sessionId) ||
			(state.context.executionMode !== undefined &&
				state.context.executionMode !== "interactive" &&
				state.context.executionMode !== "rpc") ||
			binding === undefined
		) {
			return unsupportedPluginUI;
		}
		let handles = pluginUIHandles.get(sessionId);
		if (handles === undefined) {
			handles = new Map();
			pluginUIHandles.set(sessionId, handles);
		}
		const handleKey = `${pluginId}:${invocation}`;
		const current = handles.get(handleKey);
		if (current?.binding === binding) {
			return current.handle.ui;
		}
		current?.handle.close();
		const handle = binding.host.create(
			{ pluginId, sessionId } satisfies PluginUIOwner,
			(kind, title) => beginUIPrompt(plugin, state, kind, title),
			invocation
		);
		handles.set(handleKey, { binding, handle, pluginId });
		return handle.ui;
	};
	const start = async (): Promise<readonly PluginDiagnostic[]> => {
		if (shutdownPromise !== undefined) {
			await shutdownPromise;
		}
		if (renderersClosed) {
			renderersClosed = false;
			notifyRendererChanges();
		}
		if (processStarted) {
			return [];
		}
		if (startPromise !== undefined) {
			return startPromise;
		}
		const starting = (async () => {
			const startDiagnostics: PluginDiagnostic[] = [];
			for (const plugin of plugins) {
				if (plugin.onStart === undefined || disabledPlugins.has(plugin.id)) {
					continue;
				}
				processStartAttemptedPlugins.add(plugin.id);
				try {
					await plugin.onStart({
						sourcePath: plugin.sourcePath,
						workspace: plugin.workspace,
					});
				} catch (error) {
					const diagnostic = {
						message: `Plugin process start hook failed: ${getErrorMessage(error, String(error))}`,
						severity: "error" as const,
						sourcePath: plugin.sourcePath,
					};
					diagnostics.push(diagnostic);
					startDiagnostics.push(diagnostic);
					disabledPlugins.add(plugin.id);
					notifyRendererChanges();
					await logPluginFailure(
						"Plugin process start hook failed; disabled for this runtime",
						plugin,
						"process-start",
						error
					);
				}
			}
			processStarted = true;
			return Object.freeze(startDiagnostics);
		})();
		startPromise = starting;
		try {
			return await starting;
		} finally {
			if (startPromise === starting) {
				startPromise = undefined;
			}
		}
	};
	const waitForStartToSettle = async (): Promise<void> => {
		const starting = startPromise;
		if (starting !== undefined) {
			await starting.catch(() => []);
		}
	};
	const isEnabledForSession = (
		plugin: LoadedPlugin,
		sessionId?: string
	): boolean =>
		!disabledPlugins.has(plugin.id) &&
		(sessionId === undefined ||
			!sessionStates.get(sessionId)?.disabled.has(plugin.id));
	const activeRenderersForSession = <Renderer>(
		renderers: readonly PluginRendererContribution<Renderer>[],
		sessionId?: string
	): readonly PluginRendererContribution<Renderer>[] => {
		if (renderersClosed) {
			return [];
		}
		return renderers.filter((renderer) => {
			const plugin = plugins.find(({ id }) => id === renderer.pluginId);
			return plugin !== undefined && isEnabledForSession(plugin, sessionId);
		});
	};
	const getToolRenderers = (
		sessionId?: string
	): readonly PluginToolRendererContribution[] =>
		activeRenderersForSession(toolRenderers, sessionId);
	const getMessageRenderers = (
		sessionId?: string
	): readonly PluginMessageRendererContribution[] =>
		activeRenderersForSession(messageRenderers, sessionId);
	const getEntryRenderers = (
		sessionId?: string
	): readonly PluginEntryRendererContribution[] =>
		activeRenderersForSession(entryRenderers, sessionId);
	const hasMarkdownTransformers = (
		messageType: PluginMarkdownMessageType,
		sessionId?: string
	): boolean =>
		!renderersClosed &&
		markdownTransformers.some((contribution) => {
			const plugin = plugins.find(({ id }) => id === contribution.pluginId);
			return (
				plugin !== undefined &&
				isEnabledForSession(plugin, sessionId) &&
				contribution.messageTypes.includes(messageType)
			);
		});
	const transformMarkdown = (
		markdown: string,
		context: PluginMarkdownTransformerContext,
		sessionId?: string
	): string => {
		let transformed = markdown;
		if (renderersClosed) {
			return transformed;
		}
		for (const contribution of markdownTransformers) {
			const plugin = plugins.find(({ id }) => id === contribution.pluginId);
			if (
				plugin === undefined ||
				!isEnabledForSession(plugin, sessionId) ||
				!contribution.messageTypes.includes(context.messageType)
			) {
				continue;
			}
			try {
				const next = contribution.transformer(transformed, context);
				if (typeof next !== "string") {
					throw new Error(
						"Plugin Markdown Transformers must return a string synchronously."
					);
				}
				transformed = next;
			} catch (error) {
				void logger.error(
					"Plugin Markdown transformer failed; preserving the last successful output",
					{
						cause: getErrorMessage(error, String(error)),
						operation: "plugin.ui.markdown.transform",
						pluginId: contribution.pluginId,
						sourcePath: contribution.sourcePath,
						messageType: context.messageType,
					}
				);
			}
		}
		return transformed;
	};
	const registerPluginShortcuts = (
		plugin: LoadedPlugin,
		sessionId: string,
		binding: PluginUIHostRegistration
	): void => {
		const shortcuts = plugin.shortcuts ?? [];
		const state = sessionStates.get(sessionId);
		const registerShortcut = binding.host.registerShortcut;
		if (
			shortcuts.length === 0 ||
			registerShortcut === undefined ||
			binding.shortcutUnsubscribers.has(plugin.id) ||
			state === undefined ||
			state.closed ||
			closingPluginUISessions.has(sessionId) ||
			!state.started.has(plugin.id) ||
			!isEnabledForSession(plugin, sessionId) ||
			(state.context.executionMode !== undefined &&
				state.context.executionMode !== "interactive")
		) {
			return;
		}
		const unsubscribers: (() => void)[] = [];
		try {
			for (const registration of shortcuts) {
				unsubscribers.push(
					registerShortcut(
						{ pluginId: plugin.id, sessionId },
						registration.shortcut,
						() => {
							const activeState = sessionStates.get(sessionId);
							if (
								pluginUIHosts.get(sessionId) !== binding ||
								activeState !== state ||
								activeState.closed ||
								closingPluginUISessions.has(sessionId) ||
								!activeState.started.has(plugin.id) ||
								!isEnabledForSession(plugin, sessionId)
							) {
								return;
							}
							const ui = getPluginUI(plugin.id, sessionId);
							if (ui === unsupportedPluginUI) {
								return;
							}
							const context = Object.freeze({
								pluginId: plugin.id,
								sessionId,
								shortcut: registration.shortcut,
								ui,
							}) satisfies PluginShortcutContext;
							try {
								void Promise.resolve(registration.handler(context)).catch(
									(error: unknown) =>
										logPluginFailure(
											"Plugin keyboard shortcut failed",
											plugin,
											"shortcut",
											error
										)
								);
							} catch (error) {
								void logPluginFailure(
									"Plugin keyboard shortcut failed",
									plugin,
									"shortcut",
									error
								);
							}
						}
					)
				);
			}
		} catch (error) {
			for (const unsubscribe of unsubscribers) {
				unsubscribe();
			}
			void logPluginFailure(
				"Plugin keyboard shortcut registration failed",
				plugin,
				"shortcut-registration",
				error
			);
			return;
		}
		binding.shortcutUnsubscribers.set(plugin.id, () => {
			for (const unsubscribe of unsubscribers) {
				unsubscribe();
			}
		});
	};
	const commandsForPlugin = (
		plugin: LoadedPlugin,
		sessionId?: string
	): readonly PluginCommandDescriptor[] => {
		const commands = new Map(
			plugin.commands.map((command) => [commandKey(command.name), command])
		);
		const session =
			sessionId === undefined ? undefined : sessionStates.get(sessionId);
		if (session !== undefined && !session.disabled.has(plugin.id)) {
			for (const command of session.commands.values()) {
				if (command.pluginId === plugin.id) {
					commands.set(commandKey(command.name), command);
				}
			}
		}
		return [...commands.values()];
	};
	const allCommands = (
		sessionId?: string
	): readonly PluginCommandDescriptor[] =>
		plugins
			.filter((plugin) => isEnabledForSession(plugin, sessionId))
			.flatMap((plugin) => commandsForPlugin(plugin, sessionId));
	const createScopeApi = (
		plugin: LoadedPlugin,
		scope: MutablePluginScope,
		options: Readonly<{
			commandsAllowed: boolean;
			sessionId?: string;
			turnToolOwners?: Map<string, string>;
		}>
	): PluginToolRegistrationAPI | PluginRegistrationAPI => {
		const registerTool = <Schema extends PluginInputSchema>(
			candidate: PluginToolRegistration<Schema>
		): void => {
			try {
				const tool = validatePluginTool(candidate);
				const modelName = tool.modelName ?? toolNameFor(plugin.id, tool.name);
				const owner =
					options.turnToolOwners?.get(modelName) ??
					findToolOwner(modelName, options.sessionId);
				if (
					reservedTools.has(modelName) ||
					(owner !== undefined && owner !== plugin.id)
				) {
					throw new Error(
						`Plugin Tool name '${modelName}' is owned by another capability.`
					);
				}
				const duplicate = [
					...scope.tools.values(),
					...pluginToolsForSession(plugin, options.sessionId ?? ""),
				].find(
					(existing) =>
						existing.name === modelName && existing.localName !== tool.name
				);
				if (duplicate !== undefined) {
					throw new Error(
						`Plugin Tool name '${modelName}' is already registered by local Tool '${duplicate.localName}' in this Plugin.`
					);
				}
				scope.tools.set(tool.name, descriptorForTool(plugin, tool));
				scope.maskedTools.delete(tool.name);
			} catch (error) {
				const message = getErrorMessage(error, String(error));
				addDiagnostic(plugin, message);
				throw new PluginRegistrationError(message);
			}
		};
		const unregisterTool = (name: string): void => {
			if (!isNonEmptyString(name)) {
				const message = "Plugin Tool name must be a non-empty string.";
				addDiagnostic(plugin, message);
				throw new PluginRegistrationError(message);
			}
			scope.tools.delete(name);
			scope.maskedTools.add(name);
		};
		if (!options.commandsAllowed) {
			return Object.freeze({ registerTool, unregisterTool });
		}
		const registerCommand = (candidate: PluginCommandRegistration): void => {
			try {
				const command = validatePluginCommand(candidate);
				const key = commandKey(command.name);
				if (reservedCommands.has(key)) {
					throw new Error(
						`Plugin Command '/${command.name}' collides with an active command.`
					);
				}
				const collision = allCommands(options.sessionId).find(
					(existing) =>
						commandKey(existing.name) === key && existing.pluginId !== plugin.id
				);
				if (collision !== undefined) {
					throw new Error(
						`Plugin Command '/${command.name}' is owned by Plugin '${collision.pluginId}'.`
					);
				}
				scope.commands.set(key, descriptorForCommand(plugin, command));
			} catch (error) {
				const message = getErrorMessage(error, String(error));
				addDiagnostic(plugin, message);
				throw new PluginRegistrationError(message);
			}
		};
		return Object.freeze({ registerTool, unregisterTool, registerCommand });
	};
	const pluginToolsForSession = (
		plugin: LoadedPlugin,
		sessionId: string
	): readonly PluginToolDescriptor[] => {
		const state = sessionStates.get(sessionId);
		if (state?.disabled.has(plugin.id)) {
			return [];
		}
		const tools = new Map(plugin.tools.map((tool) => [tool.localName, tool]));
		if (state === undefined) {
			return [...tools.values()];
		}
		for (const localName of tools.keys()) {
			if (state.maskedTools.has(sessionToolKey(plugin.id, localName))) {
				tools.delete(localName);
			}
		}
		for (const tool of state.tools.values()) {
			if (tool.pluginId === plugin.id) {
				tools.set(tool.localName, tool);
			}
		}
		return [...tools.values()];
	};
	const findToolOwner = (
		modelName: string,
		sessionId?: string
	): string | undefined => {
		for (const candidate of plugins) {
			if (
				pluginToolsForSession(candidate, sessionId ?? "").some(
					(tool) => tool.name === modelName
				)
			) {
				return candidate.id;
			}
		}
	};
	const assertPluginSessionCapabilityActive = (
		state: SessionPluginState,
		generation: number,
		capability: "State" | "History"
	): void => {
		if (
			state.closed ||
			state.generation !== generation ||
			sessionStates.get(state.context.sessionId) !== state
		) {
			throw new Error(
				`Plugin Session ${capability} capability is no longer active.`
			);
		}
	};
	const pluginSessionStateFor = (
		plugin: LoadedPlugin,
		state: SessionPluginState | undefined
	): PluginSessionState | undefined => {
		if (state === undefined) {
			return;
		}
		const schemaVersion = plugin.sessionStateVersion;
		const persistence = state.persistence;
		if (schemaVersion === undefined || persistence === undefined) {
			return;
		}
		validatePluginSessionStateSchemaVersion(schemaVersion);
		const generation = state.generation;
		const assertActive = (): void =>
			assertPluginSessionCapabilityActive(state, generation, "State");
		const writeErrorFor = (
			writeOutcome: SessionWriteOutcome
		): PluginSessionStateWriteError => {
			const error = new PluginSessionStateWriteError(writeOutcome);
			if (
				writeOutcome.kind === "indeterminate" ||
				(writeOutcome.kind === "committed" &&
					writeOutcome.projection === "blocked")
			) {
				state.storageError ??=
					persistence.reportWriteOutcome?.(writeOutcome) ?? error;
				return new PluginSessionStateWriteError(
					writeOutcome,
					state.storageError
				);
			}
			return error;
		};
		return Object.freeze({
			read: async (key) => {
				validatePluginSessionStateKey(key);
				assertActive();
				const current = await persistence.read(plugin.id, key);
				assertActive();
				if (current === undefined) {
					return { kind: "absent" as const };
				}
				if (current.schemaVersion !== schemaVersion) {
					return {
						kind: "incompatible" as const,
						schemaVersion: current.schemaVersion,
					};
				}
				return {
					kind: "value" as const,
					schemaVersion: current.schemaVersion,
					value: structuredClone(current.value),
				};
			},
			set: async (key, value, operationId) => {
				validatePluginSessionStateKey(key);
				if (!isValidSessionLogIdentifier(operationId)) {
					throw new Error("Plugin Session State operation ID is invalid.");
				}
				const copiedValue = JSON.parse(
					serializePluginSessionStateValue(value)
				) as PluginJsonValue;
				assertActive();
				const mutation: PluginSessionStateMutation = {
					key,
					kind: "set",
					operationId,
					schemaVersion,
					expectedHistoryGeneration: generation,
					value: copiedValue,
				};
				const result = await persistence.mutate(plugin.id, mutation);
				assertActive();
				if (result.kind === "schema-version-mismatch") {
					throw new PluginSessionStateVersionError(result.storedSchemaVersion);
				}
				if (
					result.writeOutcome.kind !== "committed" ||
					result.writeOutcome.projection !== "ready"
				) {
					throw writeErrorFor(result.writeOutcome);
				}
			},
			delete: async (key, operationId) => {
				validatePluginSessionStateKey(key);
				if (!isValidSessionLogIdentifier(operationId)) {
					throw new Error("Plugin Session State operation ID is invalid.");
				}
				assertActive();
				const mutation: PluginSessionStateMutation = {
					key,
					kind: "delete",
					operationId,
					schemaVersion,
					expectedHistoryGeneration: generation,
				};
				const result = await persistence.mutate(plugin.id, mutation);
				assertActive();
				if (result.kind === "schema-version-mismatch") {
					throw new PluginSessionStateVersionError(result.storedSchemaVersion);
				}
				if (
					result.writeOutcome.kind !== "committed" ||
					result.writeOutcome.projection !== "ready"
				) {
					throw writeErrorFor(result.writeOutcome);
				}
			},
		});
	};
	const pluginSessionHistoryFor = (
		plugin: LoadedPlugin,
		state: SessionPluginState | undefined
	): PluginSessionHistory | undefined => {
		if (state?.historyPersistence === undefined) {
			return;
		}
		const persistence = state.historyPersistence;
		const generation = state.generation;
		const assertActive = (): void =>
			assertPluginSessionCapabilityActive(state, generation, "History");
		const writeErrorFor = (writeOutcome: SessionWriteOutcome): Error => {
			const error = new PluginSessionHistoryWriteError(writeOutcome);
			if (
				writeOutcome.kind === "indeterminate" ||
				(writeOutcome.kind === "committed" &&
					writeOutcome.projection === "blocked")
			) {
				state.storageError ??=
					persistence.reportWriteOutcome?.(writeOutcome) ?? error;
				return new PluginSessionHistoryWriteError(
					writeOutcome,
					state.storageError
				);
			}
			return error;
		};
		return Object.freeze({
			append: async (type, value, operationId) => {
				validatePluginSessionHistoryType(type);
				if (!isValidSessionLogIdentifier(operationId)) {
					throw new Error("Plugin Session History operation ID is invalid.");
				}
				const payload = copyPluginSessionHistoryPayload(value);
				assertActive();
				const result = await persistence.append(plugin.id, {
					expectedHistoryGeneration: generation,
					operationId,
					payload,
					type,
				});
				assertActive();
				if (
					result.writeOutcome.kind !== "committed" ||
					result.writeOutcome.projection !== "ready"
				) {
					throw writeErrorFor(result.writeOutcome);
				}
				return result.entryId;
			},
			read: async (options) => {
				assertActive();
				const page = await persistence.read(plugin.id, options);
				assertActive();
				return structuredClone(page);
			},
		});
	};
	const contextForPlugin = <Context extends PluginSessionContext>(
		plugin: LoadedPlugin,
		state: SessionPluginState | undefined,
		context: Context
	): Context & PluginUIContext => {
		const {
			sessionHistory: _ignoredHistory,
			sessionState: _ignoredState,
			...base
		} = context;
		const sessionHistory = pluginSessionHistoryFor(plugin, state);
		const sessionState =
			state === undefined ? undefined : pluginSessionStateFor(plugin, state);
		return Object.freeze({
			...base,
			...omitUndefined({ sessionHistory, sessionState }),
			ui: getPluginUI(plugin.id, context.sessionId, "event"),
		}) as Context & PluginUIContext;
	};
	const initializePluginSession = async (
		plugin: LoadedPlugin,
		state: SessionPluginState
	): Promise<void> => {
		if (disabledPlugins.has(plugin.id)) {
			return;
		}
		const scope: MutablePluginScope = {
			commands: new Map(),
			maskedTools: new Set(),
			tools: new Map(),
		};
		const publishScope = (): void => {
			for (const [name, tool] of scope.tools) {
				state.tools.set(sessionToolKey(plugin.id, name), tool);
			}
			for (const name of scope.maskedTools) {
				state.maskedTools.add(sessionToolKey(plugin.id, name));
			}
			for (const [name, command] of scope.commands) {
				state.commands.set(name, command);
			}
		};
		try {
			await plugin.onSessionStart?.(
				contextForPlugin(plugin, state, state.context),
				createScopeApi(plugin, scope, {
					commandsAllowed: true,
					sessionId: state.context.sessionId,
				}) as PluginRegistrationAPI
			);
			publishScope();
			state.started.add(plugin.id);
			const binding = pluginUIHosts.get(state.context.sessionId);
			if (binding !== undefined) {
				registerPluginShortcuts(plugin, state.context.sessionId, binding);
			}
		} catch (error) {
			if (error instanceof PluginRegistrationError) {
				publishScope();
				state.started.add(plugin.id);
				const binding = pluginUIHosts.get(state.context.sessionId);
				if (binding !== undefined) {
					registerPluginShortcuts(plugin, state.context.sessionId, binding);
				}
				return;
			}
			state.disabled.add(plugin.id);
			notifyRendererChanges();
			closePluginUIHandles(state.context.sessionId, undefined, plugin.id);
			addDiagnostic(
				plugin,
				`Plugin Session start hook failed; disabled for this Session: ${getErrorMessage(error, String(error))}`
			);
			await logPluginFailure(
				"Plugin Session start hook failed; disabled for this Session",
				plugin,
				"session-start",
				error
			);
		}
	};
	const startSession = async (
		context: PluginSessionContext,
		persistence?: PluginSessionStatePersistence,
		historyPersistence?: PluginSessionHistoryPersistence
	): Promise<void> => {
		const existing = sessionStates.get(context.sessionId);
		if (existing !== undefined) {
			await existing.startPromise;
			return;
		}
		const deferred = Promise.withResolvers<void>();
		const state: SessionPluginState = {
			commands: new Map(),
			context,
			closed: false,
			disabled: new Set(),
			generation: persistence?.getHistoryGeneration() ?? 0,
			...omitUndefined({ historyPersistence, persistence }),
			maskedTools: new Set(),
			started: new Set(),
			startPromise: deferred.promise,
			toolPresentationDescriptors: new Map(),
			tools: new Map(),
		};
		sessionStates.set(context.sessionId, state);
		void (async () => {
			for (const plugin of plugins) {
				await initializePluginSession(plugin, state);
			}
		})().then(deferred.resolve, deferred.reject);
		await state.startPromise;
	};
	const stopSession = async (context: PluginSessionContext): Promise<void> => {
		const state = sessionStates.get(context.sessionId);
		if (state === undefined) {
			return;
		}
		closingPluginUISessions.add(context.sessionId);
		closePluginUIHandles(context.sessionId);
		if (state.stopPromise !== undefined) {
			return state.stopPromise;
		}
		const closing = (async () => {
			try {
				await state.startPromise;
				for (const plugin of [...plugins].reverse()) {
					if (
						!state.started.has(plugin.id) ||
						plugin.onSessionShutdown === undefined
					) {
						continue;
					}
					try {
						await plugin.onSessionShutdown(
							contextForPlugin(plugin, state, context)
						);
					} catch (error) {
						await logPluginFailure(
							"Plugin Session shutdown hook failed",
							plugin,
							"session-shutdown",
							error
						);
					}
				}
			} finally {
				state.closed = true;
				closingPluginUISessions.delete(context.sessionId);
				if (sessionStates.get(context.sessionId) === state) {
					sessionStates.delete(context.sessionId);
				}
			}
		})();
		state.stopPromise = closing;
		return closing;
	};
	const resolvePluginToolsForTurn = async (
		plugin: LoadedPlugin,
		context: PluginBeforeAgentTurnInputContext,
		hostContext: unknown,
		turnToolOwners: Map<string, string>
	): Promise<readonly PluginToolDescriptor[] | null> => {
		if (!isEnabledForSession(plugin, context.sessionId)) {
			return null;
		}
		const scope: MutablePluginScope = {
			commands: new Map(),
			maskedTools: new Set(),
			tools: new Map(),
		};
		if (plugin.onBeforeAgentTurn !== undefined) {
			try {
				const pluginContext = contextForPlugin(
					plugin,
					sessionStates.get(context.sessionId),
					context
				);
				await plugin.onBeforeAgentTurn(
					hostContext === undefined
						? pluginContext
						: attachPluginHostContext(pluginContext, hostContext),
					createScopeApi(plugin, scope, {
						commandsAllowed: false,
						sessionId: context.sessionId,
						turnToolOwners,
					}) as PluginToolRegistrationAPI
				);
			} catch (error) {
				addDiagnostic(
					plugin,
					`Plugin pre-Agent-Turn hook failed; its tools were omitted for this Turn: ${getErrorMessage(error, String(error))}`
				);
				return null;
			}
		}
		const storageError = sessionStates.get(context.sessionId)?.storageError;
		if (storageError !== undefined) {
			throw storageError;
		}
		const tools = new Map(
			pluginToolsForSession(plugin, context.sessionId).map((tool) => [
				tool.localName,
				tool,
			])
		);
		for (const name of scope.maskedTools) {
			tools.delete(name);
		}
		for (const [name, tool] of scope.tools) {
			tools.set(name, tool);
		}
		const pluginTools = [...tools.values()];
		for (const tool of pluginTools) {
			turnToolOwners.set(tool.name, plugin.id);
		}
		return pluginTools;
	};
	const resolveToolsForTurn = async (
		context: PluginBeforeAgentTurnInputContext,
		hostContext?: unknown
	): Promise<readonly PluginToolDescriptor[]> => {
		const resolved: PluginToolDescriptor[] = [];
		const turnToolOwners = new Map<string, string>();
		for (const plugin of plugins) {
			for (const tool of pluginToolsForSession(plugin, context.sessionId)) {
				turnToolOwners.set(tool.name, plugin.id);
			}
		}
		for (const plugin of plugins) {
			const pluginTools = await resolvePluginToolsForTurn(
				plugin,
				context,
				hostContext,
				turnToolOwners
			);
			if (pluginTools !== null) {
				resolved.push(...pluginTools);
			}
		}
		return Object.freeze(resolved);
	};
	const statusPanelFor = (
		pluginId: string,
		panelId: string
	): PluginStatusPanelDescriptor | undefined => {
		const plugin = plugins.find((candidate) => candidate.id === pluginId);
		const panel = plugin?.statusPanels?.find(({ id }) => id === panelId);
		return plugin === undefined || panel === undefined
			? undefined
			: Object.freeze({ ...panel, pluginId, sourcePath: plugin.sourcePath });
	};
	const requestCompactionDecision = async (
		plugin: LoadedPlugin,
		context: PluginCompactionInputContext
	): Promise<PluginBeforeCompactionResult> => {
		const state = sessionStates.get(context.sessionId);
		try {
			const decision = await plugin.onBeforeCompaction?.(
				contextForPlugin(plugin, state, context)
			);
			if (state?.storageError !== undefined) {
				throw state.storageError;
			}
			return decision;
		} catch (error) {
			if (state?.storageError !== undefined) {
				throw state.storageError;
			}
			await logPluginFailure(
				"Plugin pre-compaction hook failed; compaction continued",
				plugin,
				"before-compaction",
				error
			);
			return;
		}
	};
	const compactionDecisionFor = async (
		plugin: LoadedPlugin,
		context: PluginCompactionInputContext
	): Promise<{ cancel?: string; summary?: string } | undefined> => {
		if (
			plugin.onBeforeCompaction === undefined ||
			!isEnabledForSession(plugin, context.sessionId)
		) {
			return;
		}
		const decision = await requestCompactionDecision(plugin, context);
		const cancel =
			typeof decision?.cancel === "string" ? decision.cancel.trim() : "";
		if (cancel.length > 0) {
			return Object.freeze({ cancel });
		}
		if (
			typeof decision?.summary !== "string" ||
			decision.summary.trim().length === 0
		) {
			return;
		}
		return Object.freeze({ summary: decision.summary });
	};
	const runBeforeCompactionHooks = async (
		context: PluginCompactionInputContext
	): Promise<{ cancel?: string; summary?: string } | undefined> => {
		let summary: string | undefined;
		for (const plugin of plugins) {
			const decision = await compactionDecisionFor(plugin, context);
			if (decision === undefined) {
				continue;
			}
			if (decision.cancel !== undefined) {
				return decision;
			}
			summary ??= decision.summary;
		}
		return summary === undefined ? undefined : Object.freeze({ summary });
	};
	const notifyCompactionHooks = async (
		operation: "completed" | "failed",
		context:
			| PluginCompactionCompletedInputContext
			| PluginCompactionFailedInputContext
	): Promise<void> => {
		for (const plugin of plugins) {
			if (!isEnabledForSession(plugin, context.sessionId)) {
				continue;
			}
			try {
				const state = sessionStates.get(context.sessionId);
				const pluginContext = contextForPlugin(plugin, state, context);
				if (operation === "completed") {
					await plugin.onCompactionCompleted?.(
						pluginContext as PluginCompactionCompletedContext
					);
				} else {
					await plugin.onCompactionFailed?.(
						pluginContext as PluginCompactionFailedContext
					);
				}
			} catch (error) {
				await logPluginFailure(
					`Plugin compaction ${operation} hook failed`,
					plugin,
					`compaction-${operation}`,
					error
				);
			}
		}
	};
	const beforeNavigationContextForPlugin = (
		plugin: LoadedPlugin,
		state: SessionPluginState,
		context: PluginSessionHistoryNavigationInputContext
	): PluginBeforeSessionHistoryNavigationContext => {
		const pluginContext = contextForPlugin(plugin, state, context);
		const sessionHistory = pluginContext.sessionHistory;
		const sessionState = pluginContext.sessionState;
		return Object.freeze({
			...pluginContext,
			...(sessionHistory === undefined
				? {}
				: {
						sessionHistory: Object.freeze({
							read: sessionHistory.read,
						}) satisfies PluginSessionHistoryReader,
					}),
			...(sessionState === undefined
				? {}
				: { sessionState: Object.freeze({ read: sessionState.read }) }),
		});
	};
	const runBeforeSessionHistoryNavigation = async (
		context: PluginSessionHistoryNavigationInputContext
	): Promise<string | undefined> => {
		const state = sessionStates.get(context.sessionId);
		if (state === undefined) {
			return;
		}
		await state.startPromise;
		for (const plugin of plugins) {
			if (
				plugin.onBeforeSessionHistoryNavigation === undefined ||
				!isEnabledForSession(plugin, context.sessionId)
			) {
				continue;
			}
			try {
				const decision = await plugin.onBeforeSessionHistoryNavigation(
					beforeNavigationContextForPlugin(plugin, state, context)
				);
				if (decision?.cancel !== undefined) {
					return decision.cancel;
				}
			} catch (error) {
				await logPluginFailure(
					"Plugin pre-navigation hook failed",
					plugin,
					"session-history-navigation-before",
					error
				);
				throw error;
			}
		}
	};
	const notifySessionHistoryNavigated = async (
		context: PluginSessionHistoryNavigationInputContext
	): Promise<void> => {
		const state = sessionStates.get(context.sessionId);
		if (state === undefined) {
			return;
		}
		await state.startPromise;
		state.context = context;
		state.generation = context.historyGeneration;
		let failure: Error | undefined;
		for (const plugin of plugins) {
			if (
				plugin.onSessionHistoryNavigated === undefined ||
				!isEnabledForSession(plugin, context.sessionId)
			) {
				continue;
			}
			try {
				await plugin.onSessionHistoryNavigated(
					contextForPlugin(plugin, state, context)
				);
			} catch (error) {
				await logPluginFailure(
					"Plugin post-navigation hook failed",
					plugin,
					"session-history-navigation-after",
					error
				);
				failure ??=
					error instanceof Error
						? error
						: new Error(`Plugin '${plugin.id}' post-navigation hook failed.`);
			}
		}
		if (failure !== undefined) {
			throw failure;
		}
	};

	function getToolDescriptors(
		sessionId: string
	): readonly PluginToolDescriptor[];
	function getToolDescriptors(
		sessionId: string,
		options: Readonly<{ includeTurnRenderers: true }>
	): readonly PluginToolPresentationDescriptor[];
	function getToolDescriptors(
		sessionId: string,
		options?: Readonly<{ includeTurnRenderers?: true }>
	): readonly (PluginToolDescriptor | PluginToolPresentationDescriptor)[] {
		const availableTools = plugins
			.filter((plugin) => isEnabledForSession(plugin, sessionId))
			.flatMap((plugin) => pluginToolsForSession(plugin, sessionId));
		if (options?.includeTurnRenderers !== true) {
			return Object.freeze(availableTools);
		}
		const presentationDescriptors = new Map<
			string,
			PluginToolPresentationDescriptor
		>(
			availableTools.map((tool) => [
				tool.name,
				presentationDescriptorForTool(tool),
			])
		);
		const state = sessionStates.get(sessionId);
		for (const descriptor of state?.toolPresentationDescriptors.values() ??
			[]) {
			if (
				!(
					disabledPlugins.has(descriptor.pluginId) ||
					state?.disabled.has(descriptor.pluginId)
				)
			) {
				presentationDescriptors.set(descriptor.name, descriptor);
			}
		}
		return Object.freeze([...presentationDescriptors.values()]);
	}
	const recordToolPresentationDescriptors = (
		sessionId: string,
		tools: readonly PluginToolDescriptor[],
		registerTurnCleanup?: (cleanup: () => void) => void
	): void => {
		const state = sessionStates.get(sessionId);
		if (state === undefined || state.closed) {
			return;
		}
		state.toolPresentationDescriptors.clear();
		const turnDescriptors = new Map<string, PluginToolPresentationDescriptor>();
		for (const tool of tools) {
			const plugin = plugins.find(({ id }) => id === tool.pluginId);
			if (plugin === undefined || !isEnabledForSession(plugin, sessionId)) {
				continue;
			}
			const descriptor = presentationDescriptorForTool(tool);
			state.toolPresentationDescriptors.set(tool.name, descriptor);
			turnDescriptors.set(tool.name, descriptor);
		}
		registerTurnCleanup?.(() => {
			if (sessionStates.get(sessionId) !== state) {
				return;
			}
			for (const [name, descriptor] of turnDescriptors) {
				if (state.toolPresentationDescriptors.get(name) === descriptor) {
					state.toolPresentationDescriptors.delete(name);
				}
			}
		});
	};

	const shutdownStartedPlugins = async (): Promise<void> => {
		for (const plugin of [...plugins].reverse()) {
			if (
				!processStartAttemptedPlugins.has(plugin.id) ||
				plugin.onShutdown === undefined
			) {
				continue;
			}
			const context: PluginProcessContext = {
				sourcePath: plugin.sourcePath,
				workspace: plugin.workspace,
			};
			try {
				await plugin.onShutdown(context);
			} catch (error) {
				await logPluginFailure(
					"Plugin shutdown hook failed",
					plugin,
					"shutdown",
					error
				);
			}
		}
		processStartAttemptedPlugins.clear();
		processStarted = false;
	};

	return Object.freeze({
		get diagnostics() {
			return Object.freeze([...diagnostics]);
		},

		bindPromptSelectionTarget: promptSelectionBridge.bindPromptSelectionTarget,
		bindPluginUIHost(sessionId, host) {
			trackPluginUIHost(host);
			const binding: PluginUIHostRegistration = Object.freeze({
				host,
				shortcutUnsubscribers: new Map(),
			});
			const previous = pluginUIHosts.get(sessionId);
			if (previous !== undefined) {
				closePluginUIHandles(sessionId, previous);
			}
			pluginUIHosts.set(sessionId, binding);
			for (const plugin of plugins) {
				registerPluginShortcuts(plugin, sessionId, binding);
			}
			return () => {
				if (pluginUIHosts.get(sessionId) !== binding) {
					return;
				}
				closePluginUIHandles(sessionId, binding);
				pluginUIHosts.delete(sessionId);
			};
		},
		notifyPluginUIUpdate(sessionId, update) {
			pluginUIHosts.get(sessionId)?.host.update?.(update);
		},
		getPluginUI,
		disablePlugin(pluginId, message) {
			const plugin = plugins.find(({ id }) => id === pluginId);
			if (plugin === undefined || disabledPlugins.has(pluginId)) {
				return;
			}
			disabledPlugins.add(pluginId);
			for (const state of sessionStates.values()) {
				for (const [name, descriptor] of state.toolPresentationDescriptors) {
					if (descriptor.pluginId === pluginId) {
						state.toolPresentationDescriptors.delete(name);
					}
				}
			}
			notifyRendererChanges();
			const sessionIds = new Set([
				...pluginUIHandles.keys(),
				...pluginUIHosts.keys(),
			]);
			for (const sessionId of sessionIds) {
				closePluginUIHandles(sessionId, undefined, pluginId);
			}
			clearPluginUIContributions(pluginId);
			addDiagnostic(plugin, message);
		},
		async executeCommand(pluginId, name, context) {
			const plugin = plugins.find(({ id }) => id === pluginId);
			const command =
				plugin === undefined
					? undefined
					: commandsForPlugin(plugin, context.sessionId).find(
							(candidate) => candidate.name === name
						);
			if (
				plugin === undefined ||
				command === undefined ||
				!isEnabledForSession(plugin, context.sessionId)
			) {
				throw commandFailure(name);
			}
			try {
				if (command.handler === undefined) {
					throw new Error("Plugin command is a Status Panel command.");
				}
				const state =
					context.sessionId === undefined
						? undefined
						: sessionStates.get(context.sessionId);
				const sessionHistory =
					state === undefined
						? undefined
						: pluginSessionHistoryFor(plugin, state);
				const sessionState =
					state === undefined
						? undefined
						: pluginSessionStateFor(plugin, state);
				const {
					sessionHistory: _ignoredHistory,
					sessionState: _ignoredState,
					...base
				} = context;
				const eventUI = getPluginUI(plugin.id, context.sessionId, "event");
				const commandUI = getPluginUI(plugin.id, context.sessionId, "command");
				let commandInvocationActive = true;
				const ui: PluginUI = Object.freeze({
					...eventUI,
					custom: <Value>(
						factory: PluginUICustomFactory<Value>,
						options?: PluginUICustomOptions
					) =>
						commandInvocationActive
							? commandUI.custom(factory, options)
							: eventUI.custom(factory, options),
				});
				try {
					const pluginContext: PluginCommandContext = Object.freeze({
						...base,
						...omitUndefined({ sessionHistory, sessionState }),
						ui,
					});
					const result = await command.handler(pluginContext);
					if (typeof result !== "string") {
						throw new Error("Plugin Command returned invalid text.");
					}
					return result;
				} finally {
					commandInvocationActive = false;
				}
			} catch (error) {
				await logPluginFailure(
					"Plugin command failed",
					plugin,
					"command",
					error
				);
				throw commandFailure(name);
			}
		},
		getLoadedPlugins() {
			return Object.freeze(
				plugins
					.filter((plugin) => isEnabledForSession(plugin))
					.map(({ id, sourcePath }) => Object.freeze({ id, sourcePath }))
			);
		},
		getToolRenderers,
		getMessageRenderers,
		getEntryRenderers,
		hasMarkdownTransformers,
		transformMarkdown,
		getRendererRevision: () => rendererRevision,
		subscribeRendererChanges(listener) {
			rendererListeners.add(listener);
			return () => rendererListeners.delete(listener);
		},
		getAgentRegistrations() {
			return Object.freeze(
				plugins
					.filter((plugin) => isEnabledForSession(plugin))
					.flatMap((plugin) => plugin.agents ?? [])
			);
		},
		getProviderRegistrations(sessionId) {
			return Object.freeze(
				plugins
					.filter((plugin) => isEnabledForSession(plugin, sessionId))
					.flatMap((plugin) => plugin.providers ?? [])
			);
		},
		getCommands(sessionId) {
			return Object.freeze(allCommands(sessionId));
		},
		getToolDescriptors,
		recordToolPresentationDescriptors,
		getResource<Resource>(pluginId: string, name: string) {
			const resource = plugins
				.find((plugin) => plugin.id === pluginId)
				?.resources?.find((candidate) => candidate.name === name)?.value;
			return resource as Resource | undefined;
		},
		getSessionHistoryForPlugin(pluginId, sessionId) {
			const plugin = plugins.find((candidate) => candidate.id === pluginId);
			const state = sessionStates.get(sessionId);
			if (
				plugin === undefined ||
				state === undefined ||
				!isEnabledForSession(plugin, sessionId)
			) {
				return;
			}
			return pluginSessionHistoryFor(plugin, state);
		},
		getSessionStateForPlugin(pluginId, sessionId) {
			const plugin = plugins.find((candidate) => candidate.id === pluginId);
			const state = sessionStates.get(sessionId);
			if (
				plugin === undefined ||
				state === undefined ||
				!isEnabledForSession(plugin, sessionId)
			) {
				return;
			}
			return pluginSessionStateFor(plugin, state);
		},
		getStatusPanels() {
			return Object.freeze(
				plugins
					.filter((plugin) => isEnabledForSession(plugin))
					.flatMap((plugin) =>
						(plugin.statusPanels ?? []).map((panel) =>
							Object.freeze({
								...panel,
								pluginId: plugin.id,
								sourcePath: plugin.sourcePath,
							})
						)
					)
			);
		},
		async refreshStatusPanel(pluginId, panelId) {
			const plugin = plugins.find((candidate) => candidate.id === pluginId);
			const panel = statusPanelFor(pluginId, panelId);
			if (
				plugin !== undefined &&
				panel !== undefined &&
				isEnabledForSession(plugin)
			) {
				await panel.refresh?.();
			}
		},
		async runStatusPanelAction(pluginId, panelId, itemId, actionId, context) {
			const plugin = plugins.find((candidate) => candidate.id === pluginId);
			const panel = statusPanelFor(pluginId, panelId);
			if (
				plugin === undefined ||
				panel === undefined ||
				!isEnabledForSession(plugin)
			) {
				throw new Error(`Plugin Status Panel '${panelId}' is unavailable.`);
			}
			await panel.runAction(itemId, actionId, context);
		},
		registerBackgroundWork(sessionId, work) {
			let sessionWork = backgroundWork.get(sessionId);
			if (sessionWork === undefined) {
				sessionWork = new Set();
				backgroundWork.set(sessionId, sessionWork);
			}
			const tracked = Promise.resolve(work).then(
				() => undefined,
				(error: unknown) => {
					const errors = backgroundWorkErrors.get(sessionId) ?? [];
					errors.push(error);
					backgroundWorkErrors.set(sessionId, errors);
				}
			);
			sessionWork.add(tracked);
			notifyBackgroundWorkChange(sessionId);
			void tracked.then(() => {
				sessionWork?.delete(tracked);
				if (sessionWork?.size === 0) {
					backgroundWork.delete(sessionId);
				}
				notifyBackgroundWorkChange(sessionId);
			});
		},
		hasBackgroundWork(sessionId) {
			return (backgroundWork.get(sessionId)?.size ?? 0) > 0;
		},
		onBackgroundWorkChange(sessionId, listener) {
			let listeners = backgroundWorkListeners.get(sessionId);
			if (listeners === undefined) {
				listeners = new Set();
				backgroundWorkListeners.set(sessionId, listeners);
			}
			listeners.add(listener);
			return () => {
				listeners?.delete(listener);
				if (listeners?.size === 0) {
					backgroundWorkListeners.delete(sessionId);
				}
			};
		},
		async waitForBackgroundWork(sessionId) {
			while (true) {
				const sessionWork = backgroundWork.get(sessionId);
				if (sessionWork === undefined || sessionWork.size === 0) {
					break;
				}
				await Promise.all([...sessionWork]);
			}
			const errors = backgroundWorkErrors.get(sessionId);
			backgroundWorkErrors.delete(sessionId);
			if (errors?.length) {
				throw errors[0];
			}
		},
		resolveToolsForTurn,
		runBeforeCompactionHooks,
		runBeforeSessionHistoryNavigation,
		notifySessionHistoryNavigated,
		notifyCompactionCompleted: (context) =>
			notifyCompactionHooks("completed", context),
		notifyCompactionFailed: (context) =>
			notifyCompactionHooks("failed", context),
		start,
		async shutdown() {
			if (shutdownPromise !== undefined) {
				return shutdownPromise;
			}
			renderersClosed = true;
			notifyRendererChanges();
			const closing = (async () => {
				await waitForStartToSettle();
				for (const [sessionId, state] of [...sessionStates]) {
					await stopSession(state.context);
					if (sessionStates.has(sessionId)) {
						sessionStates.delete(sessionId);
					}
				}
				for (const [sessionId, binding] of pluginUIHosts) {
					pluginUIHosts.delete(sessionId);
					closePluginUIHandles(sessionId, binding);
				}
				forEachPluginUIHost((host) => {
					for (const plugin of plugins) {
						host.clearPlugin?.(plugin.id);
					}
				});
				pluginUIHostReferences.clear();
				await shutdownStartedPlugins();
			})();
			shutdownPromise = closing;
			try {
				await closing;
			} finally {
				if (shutdownPromise === closing) {
					shutdownPromise = undefined;
				}
			}
		},
		startSession,
		stopSession,
	});
};
